import type { ActorContext } from "@cubby/schemas/context";
import {
  keepSeparateDuplicatesOutputSchema,
  mergeDuplicatesOutputSchema,
  type KeepSeparateDuplicatesInput,
  type KeepSeparateDuplicatesOutput,
  type KeepSeparateSkippedRow,
  type MergeDuplicateMergedRow,
  type MergeDuplicatesInput,
  type MergeDuplicatesOutput,
  type MergeDuplicateSkippedRow,
} from "@cubby/schemas/duplicates";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { and, eq, inArray } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import {
  needsYouQuestion,
  type NeedsYouQuestionAction,
  type NeedsYouQuestionRow,
} from "~/server/db/tables/needs-you";
import { loadQuestionHooks } from "~/server/entity-kernel/plugins";
import { AppError, createAppError } from "~/server/errors/app-error";
import { reportServerError } from "~/server/errors/report-error";

import type {
  DetectedDuplicate,
  DuplicateCandidateBase,
  DuplicateEvidenceItem,
} from "./core";
import type { DuplicateTypeRegistry } from "./registry";
import {
  extractMetadataMemberIds,
  LIKELY_DUPLICATES_CLUSTER_KEY,
  LIKELY_DUPLICATE_KEEP_SEPARATE_ACTION_ID,
  parseLikelyDuplicateMetadata,
  type LikelyDuplicateMetadata,
} from "./storage";

type ValidatedCandidateRow = {
  readonly row: NeedsYouQuestionRow;
  readonly meta: LikelyDuplicateMetadata;
  readonly action: NeedsYouQuestionAction;
};

/**
 * Keep one or many duplicate rows separate in one serialized call.
 * Reuses `answerNeedsYouQuestion` inside per-row savepoints under `withMoneyLock`,
 * re-reads live evidence once per entity type for all requested members before
 * applying any row, and skips + reports rows that are missing, unsupported, or
 * whose evidence changed relative to that snapshot.
 */
export async function keepSeparateDuplicates(
  db: Database,
  registry: DuplicateTypeRegistry,
  actor: ActorContext,
  memberPartyId: string,
  input: KeepSeparateDuplicatesInput,
): Promise<KeepSeparateDuplicatesOutput> {
  const { openNeedsYouInScope, answerNeedsYouQuestion } =
    await loadQuestionHooks();
  const requestedIds = [...new Set(input.questionIds)];
  const isBulk = requestedIds.length > 1;

  const result = await withMoneyLock(db, async (tx) => {
    const q = repositoryQueries(tx);
    const openRows = await q
      .select()
      .from(needsYouQuestion)
      .where(
        and(
          eq(needsYouQuestion.clusterKey, LIKELY_DUPLICATES_CLUSTER_KEY),
          inArray(needsYouQuestion.id, requestedIds),
          openNeedsYouInScope({
            memberPartyId,
            directMember: true,
            includePossibleDuplicates: true,
          }),
        ),
      );

    const rowById = new Map<string, NeedsYouQuestionRow>(
      openRows.map((row) => [row.id, row]),
    );

    const validatedById = new Map<string, ValidatedCandidateRow>();
    const memberIdsByEntity = new Map<ShortcodeEntity, Set<string>>();

    for (const questionId of requestedIds) {
      const row = rowById.get(questionId);
      if (!row) continue;

      const meta = parseLikelyDuplicateMetadata(row.metadata);
      const entry = meta ? registry.get(meta.entity) : undefined;
      const action = row.actions.find(
        (candidate) =>
          candidate.id === LIKELY_DUPLICATE_KEEP_SEPARATE_ACTION_ID &&
          candidate.kind === "keep_distinct",
      );
      if (!meta || !entry || !action) continue;

      validatedById.set(questionId, { row, meta, action });
      let idSet = memberIdsByEntity.get(meta.entity);
      if (!idSet) {
        idSet = new Set();
        memberIdsByEntity.set(meta.entity, idSet);
      }
      for (const id of extractMetadataMemberIds(meta.members)) {
        idSet.add(id);
      }
    }

    // Re-read live evidence once per entity type under the lock before applying
    // any answer so earlier rows in this call cannot mark later rows stale.
    const liveByEntityAndKey = new Map<
      string,
      DetectedDuplicate<
        DuplicateCandidateBase<string>,
        DuplicateEvidenceItem,
        string
      >
    >();
    for (const [entity, idSet] of memberIdsByEntity) {
      const entry = registry.get(entity);
      if (!entry || idSet.size === 0) continue;
      const liveBatch = await entry.detector.detect(tx, {
        kind: "ids",
        ids: [...idSet],
      });
      for (const candidate of liveBatch.results) {
        liveByEntityAndKey.set(`${entity}::${candidate.key}`, candidate);
      }
    }

    const appliedIds: string[] = [];
    const skipped: KeepSeparateSkippedRow[] = [];

    for (const questionId of requestedIds) {
      const row = rowById.get(questionId);
      if (!row) {
        skipped.push({
          questionId,
          reason: "not_found",
          detail: "Row is already answered, dismissed, or not found.",
        });
        continue;
      }

      const validated = validatedById.get(questionId);
      if (!validated) {
        skipped.push({
          questionId,
          reason: "unsupported",
          detail: "Row does not offer a supported keep-separate action.",
        });
        continue;
      }

      if (isBulk && validated.meta.rank === "possible") {
        skipped.push({
          questionId,
          reason: "bulk_possible_refused",
          detail: "Possible matches can only be answered one at a time.",
        });
        continue;
      }

      const live = liveByEntityAndKey.get(
        `${validated.meta.entity}::${validated.meta.candidateKey}`,
      );
      if (
        !live ||
        live.rank === "none" ||
        live.digest !== validated.meta.digest ||
        live.rank !== validated.meta.rank
      ) {
        skipped.push({
          questionId,
          reason: "stale_evidence",
          detail: "The facts changed. Check this pair again.",
        });
        continue;
      }

      try {
        await repositoryTransactionDatabase(tx, async (savepoint) => {
          await answerNeedsYouQuestion(
            savepoint,
            actor,
            { questionId: validated.row.id, actionId: validated.action.id },
            { memberPartyId, includePossibleDuplicates: true },
          );
        });
        appliedIds.push(validated.row.id);
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        if (error.reason === "JOB_NOT_FOUND") {
          skipped.push({
            questionId,
            reason: "not_found",
            detail: error.message,
          });
          continue;
        }
        if (error.reason === "CONSTRAINT_VIOLATION") {
          skipped.push({
            questionId,
            reason: "stale_evidence",
            detail: error.message,
          });
          continue;
        }
        throw error;
      }
    }

    return { appliedIds, skipped };
  });

  return keepSeparateDuplicatesOutputSchema.parse(result);
}

const LIKELY_DUPLICATE_MERGE_ACTION_ID = "merge";

function classifyMergeAppError(
  questionId: string,
  error: AppError,
): MergeDuplicateSkippedRow {
  if (error.reason === "JOB_NOT_FOUND" || error.code === "NOT_FOUND") {
    return {
      questionId,
      reason: "not_found",
      detail: "One of the records is no longer available.",
    };
  }
  if (error.reason === "PURCHASE_MERGE_ORDER_COLLISION") {
    return {
      questionId,
      reason: "merge_failed",
      detail:
        "These records share an order number. Merge them from the record page to choose how to combine the order.",
    };
  }
  if (
    error.reason === "CONSTRAINT_VIOLATION" &&
    /distinct|separate/iu.test(error.message)
  ) {
    return {
      questionId,
      reason: "marked_distinct",
      detail: "These records were marked separate.",
    };
  }
  return {
    questionId,
    reason: "merge_failed",
    detail: error.message,
  };
}

type SingleMergeRowOutcome =
  | { readonly kind: "merged"; readonly item: MergeDuplicateMergedRow }
  | { readonly kind: "skipped"; readonly item: MergeDuplicateSkippedRow };

/**
 * Merge one or many duplicate rows, running each row in its own transaction
 * under `withMoneyLock` so a failing or stale row never affects the others.
 *
 * Enforces on the server:
 * - Only registered types declaring a `merge` hook can merge.
 * - Bulk calls (`rows.length > 1`) accept only `proof` and `likely` rows;
 *   `possible` rows are accepted only on their own (`rows.length === 1`).
 * - Inside each row's transaction, re-checks that the row is still open,
 *   unchanged (matching live evidence digest and rank), and not marked separate.
 */
export async function mergeDuplicates(
  db: Database,
  registry: DuplicateTypeRegistry,
  actor: ActorContext,
  memberPartyId: string,
  input: MergeDuplicatesInput,
): Promise<MergeDuplicatesOutput> {
  const { markNeedsYouAnswered, openNeedsYouInScope } =
    await loadQuestionHooks();
  const isBulk = input.rows.length > 1;
  const seenQuestionIds = new Set<string>();
  const merged: MergeDuplicateMergedRow[] = [];
  const skipped: MergeDuplicateSkippedRow[] = [];

  for (const requested of input.rows) {
    const { questionId, keepId } = requested;
    if (seenQuestionIds.has(questionId)) {
      skipped.push({
        questionId,
        reason: "not_found",
        detail: "Row was already included earlier in this batch.",
      });
      continue;
    }
    seenQuestionIds.add(questionId);

    try {
      const outcome = await withMoneyLock(
        db,
        async (tx): Promise<SingleMergeRowOutcome> => {
          const q = repositoryQueries(tx);
          const [row] = await q
            .select()
            .from(needsYouQuestion)
            .where(
              and(
                eq(needsYouQuestion.clusterKey, LIKELY_DUPLICATES_CLUSTER_KEY),
                eq(needsYouQuestion.id, questionId),
                openNeedsYouInScope({
                  memberPartyId,
                  directMember: true,
                  includePossibleDuplicates: true,
                }),
              ),
            )
            .for("update");

          if (!row) {
            return {
              kind: "skipped",
              item: {
                questionId,
                reason: "not_found",
                detail: "Row is already answered, dismissed, or not found.",
              },
            };
          }

          const meta = parseLikelyDuplicateMetadata(row.metadata);
          const entry = meta ? registry.get(meta.entity) : undefined;
          if (!meta || !entry || !entry.merge) {
            return {
              kind: "skipped",
              item: {
                questionId,
                reason: "unsupported",
                detail: "Merging is not available for this record type.",
              },
            };
          }

          if (isBulk && meta.rank === "possible") {
            return {
              kind: "skipped",
              item: {
                questionId,
                reason: "bulk_possible_refused",
                detail: "Possible matches can only be merged one at a time.",
              },
            };
          }

          const memberIds = extractMetadataMemberIds(meta.members);

          const liveBatch = await entry.detector.detect(
            tx,
            { kind: "ids", ids: memberIds },
            { includeNone: true },
          );
          const live = liveBatch.results.find(
            (candidate) => candidate.key === meta.candidateKey,
          );
          if (
            live?.evidence.some(
              (evidence) => evidence.code === "marked_distinct",
            )
          ) {
            return {
              kind: "skipped",
              item: {
                questionId,
                reason: "marked_distinct",
                detail: "These records were marked separate.",
              },
            };
          }
          if (
            !live ||
            live.rank === "none" ||
            live.digest !== meta.digest ||
            live.rank !== meta.rank
          ) {
            return {
              kind: "skipped",
              item: {
                questionId,
                reason: "stale_evidence",
                detail: "The facts changed. Check this pair again.",
              },
            };
          }

          const displayById = await entry.loadDisplay(tx, memberIds);
          const displays = memberIds.map((id) => displayById.get(id));
          if (displays.some((display) => display === undefined)) {
            return {
              kind: "skipped",
              item: {
                questionId,
                reason: "stale_evidence",
                detail: "The facts changed. Check this pair again.",
              },
            };
          }

          const parsedKeep = parseShortcode(keepId);
          const normalizedKeep = parsedKeep?.shortcode ?? keepId;
          const targetDisplay = displays.find(
            (display) =>
              display!.shortcode.toUpperCase() === normalizedKeep.toUpperCase(),
          );
          if (!targetDisplay) {
            return {
              kind: "skipped",
              item: {
                questionId,
                reason: "invalid_keep_id",
                detail: "Chosen record is not part of this duplicate row.",
              },
            };
          }

          const donorDisplays = displays.filter(
            (display) => display!.id !== targetDisplay.id,
          );
          if (donorDisplays.length === 0) {
            return {
              kind: "skipped",
              item: {
                questionId,
                reason: "stale_evidence",
                detail: "The facts changed. Check this pair again.",
              },
            };
          }

          const mergeResult = await entry.merge(tx, {
            targetId: targetDisplay.id,
            targetShortcode: targetDisplay.shortcode,
            donorIds: donorDisplays.map((display) => display!.id),
            donorShortcodes: donorDisplays.map((display) => display!.shortcode),
            actor,
          });

          const answered = await markNeedsYouAnswered(tx, {
            id: row.id,
            actionId: LIKELY_DUPLICATE_MERGE_ACTION_ID,
            userId: actor.userId,
          });
          // Throw, so the merge rolls back instead of saving behind a skipped row.
          if (!answered)
            throw createAppError(
              "JOB_NOT_FOUND",
              "Row is already answered, dismissed, or not found.",
            );

          return {
            kind: "merged",
            item: {
              questionId: row.id,
              receiptId: mergeResult.receiptId,
              survivor: {
                entity: meta.entity,
                id: mergeResult.survivor.shortcode,
                label: mergeResult.survivor.label,
              },
            },
          };
        },
      );

      if (outcome.kind === "merged") merged.push(outcome.item);
      else skipped.push(outcome.item);
    } catch (error) {
      if (error instanceof AppError) {
        skipped.push(classifyMergeAppError(questionId, error));
        continue;
      }
      // Earlier rows are already saved: report this one and keep their Undo.
      reportServerError(error, { operation: "duplicates.merge" });
      skipped.push({
        questionId,
        reason: "merge_failed",
        detail: "Something went wrong, so nothing changed. Try again.",
      });
    }
  }

  return mergeDuplicatesOutputSchema.parse({ merged, skipped });
}
