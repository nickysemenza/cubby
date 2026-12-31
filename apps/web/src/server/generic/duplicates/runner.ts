import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import { and, eq, gt, inArray, lte, or, sql } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  needsYouQuestion,
  needsYouQuestionStatus,
  needsYouQuestionUrgency,
  type NeedsYouQuestionRow,
} from "~/server/db/tables/needs-you";
import { createLogger } from "~/server/observability/log";

import type {
  DetectedDuplicate,
  DuplicateCandidateBase,
  DuplicateEvidenceItem,
  DuplicateRank,
} from "./core";
import type {
  AnyDuplicateTypeEntry,
  DuplicateMemberDisplay,
  DuplicateTypeRegistry,
} from "./registry";
import {
  buildLikelyDuplicateActions,
  buildLikelyDuplicateMetadata,
  buildLikelyDuplicatePrompt,
  extractMetadataMemberIds,
  isAutoClosedDuplicateRow,
  isMemberSettledDuplicateRow,
  LIKELY_DUPLICATES_CLUSTER_KEY,
  likelyDuplicateDedupeKey,
  likelyDuplicateMetadataEqual,
  likelyDuplicateMetadataSchema,
  parseLikelyDuplicateMetadata,
  primaryMemberId,
  secondaryMemberId,
  type LikelyDuplicateMetadata,
} from "./storage";

const log = createLogger("duplicates");

const RANK_PRIORITY: Readonly<Record<DuplicateRank, number>> = {
  proof: 0,
  likely: 1,
  possible: 2,
  none: 3,
};

/** Serializable cursor persisted across bounded catch-up pages. */
export type DuplicateSweepCursorState = {
  readonly entity: string;
  readonly afterId: string | null;
  /** Cumulative newly opened + reopened rows across pages of this entity's sweep. */
  readonly openedInSweep: number;
};

/** Structured report emitted when a type's sweep-wide volume budget is reached. */
export type DuplicateBudgetHitReport = {
  readonly entity: ShortcodeEntity;
  readonly volumeBudget: number;
  readonly openedInSweep: number;
  readonly suppressed: number;
};

export type SweepDuplicateTypePageOptions = {
  readonly afterId?: string | null;
  readonly limit?: number;
  /** Rows already opened/reopened on earlier pages of this same full sweep. */
  readonly openedInSweep?: number;
  /** Run even when `entry.active` is false (reserved for tests and explicit cutover). */
  readonly allowInactive?: boolean;
  /** Optional observer called when the sweep-wide volume budget is hit. */
  readonly onBudgetHit?: (report: DuplicateBudgetHitReport) => void;
};

export type SweepDuplicateTypePageResult = {
  readonly entity: ShortcodeEntity;
  readonly skippedInactive: boolean;
  readonly scannedCandidates: number;
  readonly opened: number;
  readonly reopened: number;
  readonly updated: number;
  readonly unchanged: number;
  readonly closed: number;
  readonly suppressedByBudget: number;
  readonly budgetHit: boolean;
  readonly openedInSweep: number;
  readonly nextAfterId: string | null;
};

export type SweepRegisteredDuplicatesPageOptions = {
  readonly cursor?: DuplicateSweepCursorState | null;
  readonly limit?: number;
  readonly onBudgetHit?: (report: DuplicateBudgetHitReport) => void;
};

export type SweepRegisteredDuplicatesPageResult = {
  readonly page: SweepDuplicateTypePageResult | null;
  readonly nextCursor: DuplicateSweepCursorState | null;
};

export type EvaluateDuplicateIdsOptions = {
  /** Run even when `entry.active` is false (defaults to false so inactive types stay silent). */
  readonly allowInactive?: boolean;
  readonly onBudgetHit?: (report: DuplicateBudgetHitReport) => void;
};

export type EvaluateDuplicateIdsResult = {
  readonly entity: ShortcodeEntity;
  readonly skippedInactive: boolean;
  readonly scannedCandidates: number;
  readonly opened: number;
  readonly reopened: number;
  readonly updated: number;
  readonly unchanged: number;
  readonly closed: number;
  readonly suppressedByBudget: number;
  readonly budgetHit: boolean;
};

type PlannedWrite =
  | {
      readonly kind: "insert";
      readonly dedupeKey: string;
      readonly meta: LikelyDuplicateMetadata;
    }
  | {
      readonly kind: "reopen";
      readonly rowId: string;
      readonly meta: LikelyDuplicateMetadata;
    }
  | {
      readonly kind: "update";
      readonly rowId: string;
      readonly meta: LikelyDuplicateMetadata;
    };

function buildStoredMetadataPayload(
  entity: ShortcodeEntity,
  meta: LikelyDuplicateMetadata,
  displayById: ReadonlyMap<string, DuplicateMemberDisplay>,
): Record<string, unknown> {
  const base: Record<string, unknown> = {
    duplicateList: likelyDuplicateMetadataSchema.parse(meta),
  };
  if (meta.members.kind === "group") {
    base.candidates = meta.members.donorIds.map((donorId) => {
      const display = displayById.get(donorId);
      return {
        entity,
        id: donorId,
        shortcode: display?.shortcode ?? donorId,
        ...(display?.label ? { label: display.label } : {}),
      };
    });
  }
  return base;
}

function reportBudgetHit(
  report: DuplicateBudgetHitReport,
  callback?: (report: DuplicateBudgetHitReport) => void,
): void {
  log.warn("Duplicate sweep volume budget reached", {
    entity: report.entity,
    volumeBudget: report.volumeBudget,
    openedInSweep: report.openedInSweep,
    suppressed: report.suppressed,
  });
  callback?.(report);
}

/**
 * Reconcile a set of live detections against existing `NeedsYouQuestion` rows
 * for one entity type. Shared by both paged sweeps and targeted `evaluateIds`.
 */
async function reconcileDetectedDuplicates(
  db: Database,
  entry: AnyDuplicateTypeEntry,
  detected: readonly DetectedDuplicate<
    DuplicateCandidateBase<string>,
    DuplicateEvidenceItem,
    string
  >[],
  openInScope: readonly NeedsYouQuestionRow[],
  options: {
    readonly openedInSweep: number;
    readonly onBudgetHit?: (report: DuplicateBudgetHitReport) => void;
  },
): Promise<{
  readonly opened: number;
  readonly reopened: number;
  readonly updated: number;
  readonly unchanged: number;
  readonly closed: number;
  readonly suppressedByBudget: number;
  readonly budgetHit: boolean;
  readonly openedInSweep: number;
}> {
  const q = repositoryQueries(db);

  // Order proof -> likely -> possible so high-confidence matches always consume
  // budget ahead of low-confidence possible matches on a page.
  const ordered = [...detected]
    .filter((item) => item.rank !== "none")
    .sort((left, right) => {
      const rankDiff = RANK_PRIORITY[left.rank] - RANK_PRIORITY[right.rank];
      if (rankDiff !== 0) return rankDiff;
      return left.key < right.key ? -1 : left.key > right.key ? 1 : 0;
    });

  const detectedKeys = ordered.map((item) =>
    likelyDuplicateDedupeKey(item.key),
  );
  const detectedKeySet = new Set(detectedKeys);

  const existingByKey = new Map<string, NeedsYouQuestionRow>();
  for (const row of openInScope) {
    existingByKey.set(row.dedupeKey, row);
  }
  const missingKeys = detectedKeys.filter((key) => !existingByKey.has(key));
  if (missingKeys.length > 0) {
    const existingRows = await q
      .select()
      .from(needsYouQuestion)
      .where(inArray(needsYouQuestion.dedupeKey, missingKeys));
    for (const row of existingRows) {
      existingByKey.set(row.dedupeKey, row);
    }
  }

  let openedInSweep = options.openedInSweep;
  let unchanged = 0;
  let suppressedByBudget = 0;
  let budgetHit = false;
  const writes: PlannedWrite[] = [];

  for (const item of ordered) {
    const dedupeKey = likelyDuplicateDedupeKey(item.key);
    const existing = existingByKey.get(dedupeKey);
    const nextMeta = buildLikelyDuplicateMetadata(item);

    if (!existing) {
      if (openedInSweep >= entry.volumeBudget) {
        budgetHit = true;
        suppressedByBudget += 1;
        continue;
      }
      openedInSweep += 1;
      writes.push({ kind: "insert", dedupeKey, meta: nextMeta });
      continue;
    }

    // Member-answered or member-dismissed rows never reopen or mutate.
    if (isMemberSettledDuplicateRow(existing)) {
      unchanged += 1;
      continue;
    }

    const existingMeta = parseLikelyDuplicateMetadata(existing.metadata);

    if (existing.status === needsYouQuestionStatus.enum.open) {
      if (existingMeta) {
        // Preserve any cached AI note only when the underlying evidence digest is unchanged.
        const comparableNext =
          existingMeta.digest === nextMeta.digest && existingMeta.aiNote
            ? { ...nextMeta, aiNote: existingMeta.aiNote }
            : nextMeta;
        if (likelyDuplicateMetadataEqual(existingMeta, comparableNext)) {
          unchanged += 1;
          continue;
        }
        writes.push({
          kind: "update",
          rowId: existing.id,
          meta: comparableNext,
        });
      } else {
        writes.push({ kind: "update", rowId: existing.id, meta: nextMeta });
      }
      continue;
    }

    if (isAutoClosedDuplicateRow(existing)) {
      // An automatically closed row reopens ONLY when its evidence digest changes.
      if (existingMeta && existingMeta.digest === nextMeta.digest) {
        unchanged += 1;
        continue;
      }
      if (openedInSweep >= entry.volumeBudget) {
        budgetHit = true;
        suppressedByBudget += 1;
        continue;
      }
      openedInSweep += 1;
      writes.push({ kind: "reopen", rowId: existing.id, meta: nextMeta });
      continue;
    }

    unchanged += 1;
  }

  // Load display shortcodes ONLY for rows that actually need a write so a
  // no-change re-run performs zero display queries and zero writes.
  let opened = 0;
  let reopened = 0;
  let updated = 0;
  if (writes.length > 0) {
    const neededIds = [
      ...new Set(
        writes.flatMap((write) => extractMetadataMemberIds(write.meta.members)),
      ),
    ];
    const displayById = await entry.loadDisplay(db, neededIds);
    const now = new Date();

    for (const write of writes) {
      const primaryId = primaryMemberId(write.meta.members);
      const secondaryId = secondaryMemberId(write.meta.members);
      const primaryDisplay = displayById.get(primaryId);
      const secondaryDisplay = secondaryId
        ? displayById.get(secondaryId)
        : undefined;
      if (!primaryDisplay || (secondaryId && !secondaryDisplay)) {
        // Record vanished concurrently before write; skip safely.
        continue;
      }
      const metadata = buildStoredMetadataPayload(
        entry.entity,
        write.meta,
        displayById,
      );
      const actions = buildLikelyDuplicateActions(
        entry.entity,
        write.meta.members,
      );
      const prompt = buildLikelyDuplicatePrompt(
        entry.singularLabel,
        write.meta.members,
      );

      if (write.kind === "insert") {
        const inserted = await q
          .insert(needsYouQuestion)
          .values({
            dedupeKey: write.dedupeKey,
            kind: "duplicate_or_conflict",
            status: needsYouQuestionStatus.enum.open,
            urgency: needsYouQuestionUrgency.enum.missing_fact,
            clusterKey: LIKELY_DUPLICATES_CLUSTER_KEY,
            prompt,
            primaryEntity: entry.entity,
            primaryEntityId: primaryId,
            primaryShortcode: primaryDisplay.shortcode,
            secondaryEntity: secondaryId ? entry.entity : null,
            secondaryEntityId: secondaryId,
            secondaryShortcode: secondaryDisplay?.shortcode ?? null,
            memberPartyId: null,
            actions,
            metadata,
          })
          .onConflictDoNothing({ target: needsYouQuestion.dedupeKey })
          .returning({ id: needsYouQuestion.id });
        if (inserted.length > 0) opened += 1;
      } else if (write.kind === "reopen") {
        const rows = await q
          .update(needsYouQuestion)
          .set({
            status: needsYouQuestionStatus.enum.open,
            urgency: needsYouQuestionUrgency.enum.missing_fact,
            prompt,
            primaryShortcode: primaryDisplay.shortcode,
            secondaryEntity: secondaryId ? entry.entity : null,
            secondaryEntityId: secondaryId,
            secondaryShortcode: secondaryDisplay?.shortcode ?? null,
            actions,
            metadata,
            updatedAt: now,
          })
          .where(
            and(
              eq(needsYouQuestion.id, write.rowId),
              eq(
                needsYouQuestion.status,
                needsYouQuestionStatus.enum.dismissed,
              ),
              sql`${needsYouQuestion.answeredByUserId} IS NULL`,
              sql`${needsYouQuestion.answeredAt} IS NULL`,
            ),
          )
          .returning({ id: needsYouQuestion.id });
        if (rows.length > 0) reopened += 1;
      } else {
        const rows = await q
          .update(needsYouQuestion)
          .set({
            prompt,
            primaryShortcode: primaryDisplay.shortcode,
            secondaryEntity: secondaryId ? entry.entity : null,
            secondaryEntityId: secondaryId,
            secondaryShortcode: secondaryDisplay?.shortcode ?? null,
            actions,
            metadata,
            updatedAt: now,
          })
          .where(
            and(
              eq(needsYouQuestion.id, write.rowId),
              eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
            ),
          )
          .returning({ id: needsYouQuestion.id });
        if (rows.length > 0) updated += 1;
      }
    }
  }

  // Auto-close open rows in scope that no longer rank, unless the volume budget
  // tripped (when budget hits, stop opening and keep existing rows intact).
  let closed = 0;
  if (!budgetHit) {
    const staleOpenRows = openInScope.filter(
      (row) => !detectedKeySet.has(row.dedupeKey),
    );
    if (staleOpenRows.length > 0) {
      const now = new Date();
      for (const row of staleOpenRows) {
        const existingMeta = parseLikelyDuplicateMetadata(row.metadata);
        const nextMetadata: Record<string, unknown> = existingMeta
          ? {
              ...row.metadata,
              duplicateList: likelyDuplicateMetadataSchema.parse({
                ...existingMeta,
                closedBy: "auto",
              }),
            }
          : { ...row.metadata };
        const rows = await q
          .update(needsYouQuestion)
          .set({
            status: needsYouQuestionStatus.enum.dismissed,
            metadata: nextMetadata,
            updatedAt: now,
          })
          .where(
            and(
              eq(needsYouQuestion.id, row.id),
              eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
            ),
          )
          .returning({ id: needsYouQuestion.id });
        if (rows.length > 0) closed += 1;
      }
    }
  } else {
    reportBudgetHit(
      {
        entity: entry.entity,
        volumeBudget: entry.volumeBudget,
        openedInSweep,
        suppressed: suppressedByBudget,
      },
      options.onBudgetHit,
    );
  }

  return {
    opened,
    reopened,
    updated,
    unchanged,
    closed,
    suppressedByBudget,
    budgetHit,
    openedInSweep,
  };
}

/**
 * Run one bounded sweep page for a single registered duplicate type using its
 * keyset cursor. Respects `entry.active`, sweep-wide volume budget, zero-write
 * idempotence, and automatic closing of rows in the scanned keyset interval
 * `(afterId, pageEndId]` that no longer rank.
 */
export async function sweepDuplicateTypePage(
  db: Database,
  entry: AnyDuplicateTypeEntry,
  options: SweepDuplicateTypePageOptions = {},
): Promise<SweepDuplicateTypePageResult> {
  const initialOpened = options.openedInSweep ?? 0;
  if (!entry.active && !options.allowInactive) {
    return {
      entity: entry.entity,
      skippedInactive: true,
      scannedCandidates: 0,
      opened: 0,
      reopened: 0,
      updated: 0,
      unchanged: 0,
      closed: 0,
      suppressedByBudget: 0,
      budgetHit: false,
      openedInSweep: initialOpened,
      nextAfterId: null,
    };
  }

  const afterId = options.afterId ?? null;
  const detected = await entry.detector.detect(db, {
    kind: "sweep",
    afterId,
    limit: options.limit,
  });
  const pageEndId = detected.nextCursor?.afterId ?? null;

  // Every pair has `primaryEntityId = min(leftId, rightId)` and every group has
  // `primaryEntityId = targetId`, both of which are the sweep anchor. Open rows
  // whose `primaryEntityId` lies in `(afterId, pageEndId]` (or `> afterId` on
  // the last page) belong strictly to this page.
  const openInPage = await repositoryQueries(db)
    .select()
    .from(needsYouQuestion)
    .where(
      and(
        eq(needsYouQuestion.clusterKey, LIKELY_DUPLICATES_CLUSTER_KEY),
        eq(needsYouQuestion.primaryEntity, entry.entity),
        eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
        afterId ? gt(needsYouQuestion.primaryEntityId, afterId) : undefined,
        pageEndId
          ? lte(needsYouQuestion.primaryEntityId, pageEndId)
          : undefined,
      ),
    );

  const outcome = await reconcileDetectedDuplicates(
    db,
    entry,
    detected.results,
    openInPage,
    {
      openedInSweep: initialOpened,
      onBudgetHit: options.onBudgetHit,
    },
  );

  return {
    entity: entry.entity,
    skippedInactive: false,
    scannedCandidates: detected.results.length,
    ...outcome,
    // Stop walking further pages of this entity once the sweep budget trips so
    // existing rows on later pages stay untouched.
    nextAfterId: outcome.budgetHit ? null : pageEndId,
  };
}

/**
 * Walk every active registered duplicate type one bounded keyset page per call.
 * Intended for the existing `purchase_discovery` catch-up loop (`catch-up.ts`).
 */
export async function sweepRegisteredDuplicatesPage(
  db: Database,
  registry: DuplicateTypeRegistry,
  options: SweepRegisteredDuplicatesPageOptions = {},
): Promise<SweepRegisteredDuplicatesPageResult> {
  const active = registry.activeEntries;
  if (active.length === 0) {
    return { page: null, nextCursor: null };
  }

  const cursor = options.cursor ?? null;
  let index = cursor
    ? active.findIndex((entry) => entry.entity === cursor.entity)
    : 0;
  if (index < 0) index = 0;

  const entry = active[index]!;
  const sameEntity = cursor?.entity === entry.entity;
  const page = await sweepDuplicateTypePage(db, entry, {
    afterId: sameEntity ? cursor.afterId : null,
    limit: options.limit,
    openedInSweep: sameEntity ? cursor.openedInSweep : 0,
    onBudgetHit: options.onBudgetHit,
  });

  if (page.nextAfterId !== null) {
    return {
      page,
      nextCursor: {
        entity: entry.entity,
        afterId: page.nextAfterId,
        openedInSweep: page.openedInSweep,
      },
    };
  }

  const nextEntry = active[index + 1];
  return {
    page,
    nextCursor: nextEntry
      ? {
          entity: nextEntry.entity,
          afterId: null,
          openedInSweep: 0,
        }
      : null,
  };
}

/**
 * Evaluate duplicate candidates touching specific record ids for one registered
 * type (for import paths to call incrementally). Respects `entry.active` unless
 * `allowInactive` is passed.
 */
export async function evaluateDuplicateIds(
  db: Database,
  registry: DuplicateTypeRegistry,
  entity: ShortcodeEntity,
  ids: readonly string[],
  options: EvaluateDuplicateIdsOptions = {},
): Promise<EvaluateDuplicateIdsResult> {
  const entry = registry.get(entity);
  if (!entry) {
    throw new Error(`No duplicate type registered for entity "${entity}"`);
  }
  const uniqueIds = [...new Set(ids)];
  if ((!entry.active && !options.allowInactive) || uniqueIds.length === 0) {
    return {
      entity,
      skippedInactive: !entry.active && !options.allowInactive,
      scannedCandidates: 0,
      opened: 0,
      reopened: 0,
      updated: 0,
      unchanged: 0,
      closed: 0,
      suppressedByBudget: 0,
      budgetHit: false,
    };
  }

  const detected = await entry.detector.detect(db, {
    kind: "ids",
    ids: uniqueIds,
  });

  const openTouchingIds = await repositoryQueries(db)
    .select()
    .from(needsYouQuestion)
    .where(
      and(
        eq(needsYouQuestion.clusterKey, LIKELY_DUPLICATES_CLUSTER_KEY),
        eq(needsYouQuestion.primaryEntity, entry.entity),
        eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
        or(
          inArray(needsYouQuestion.primaryEntityId, uniqueIds),
          inArray(needsYouQuestion.secondaryEntityId, uniqueIds),
          sql`EXISTS (
            SELECT 1
            FROM jsonb_array_elements(coalesce(${needsYouQuestion.metadata}->'candidates', '[]'::jsonb)) AS c(elem)
            WHERE c.elem->>'id' = ANY(${textArrayParam(uniqueIds)})
          )`,
        ),
      ),
    );

  const outcome = await reconcileDetectedDuplicates(
    db,
    entry,
    detected.results,
    openTouchingIds,
    {
      openedInSweep: 0,
      onBudgetHit: options.onBudgetHit,
    },
  );

  return {
    entity,
    skippedInactive: false,
    scannedCandidates: detected.results.length,
    opened: outcome.opened,
    reopened: outcome.reopened,
    updated: outcome.updated,
    unchanged: outcome.unchanged,
    closed: outcome.closed,
    suppressedByBudget: outcome.suppressedByBudget,
    budgetHit: outcome.budgetHit,
  };
}
