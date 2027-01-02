import {
  runBlankReasonOf,
  runBlankSummaryOf,
  type DataQualityBlankReason,
} from "@cubby/schemas/data-quality";
import { runTargetState } from "@cubby/schemas/purchase-import";
import { mailImportOutcome } from "@cubby/schemas/suggestion";
import {
  QUIET_HOURS_END,
  STALE_RUN_GRACE_MINUTES,
} from "@cubby/schemas/values/client-constants";
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { groupBy } from "es-toolkit";
import { z } from "zod";

import {
  householdDateTime,
  householdLocalDate,
  quietHoursEnd,
} from "~/lib/household-date";
import { hasText } from "~/lib/text-whitespace";
import type { Database, DrizzleTransaction } from "~/server/db";
import {
  browserOrderLocator,
  browserRepairProposal,
} from "~/server/db/browser-companion-schema";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import { entityExternalId } from "~/server/db/external-identifier-tables";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  decision,
  decisionCurrentState,
  email,
  emailPurchaseLink,
  entityAttachment,
  expense,
  image,
  inventoryEntry,
  photoRunImage,
  product,
  purchase,
  run,
  runOperation,
  sourceOrderObservation,
  vendor,
} from "~/server/db/schema";
import { loadRunQualityCheckHooks } from "~/server/entity-kernel/plugins";
import { filled, not, present } from "~/server/generic/data-quality/repo/rules";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

/** Bump when the rules or their declared scoring metadata change. */
const RUN_QUALITY_RULES_VERSION = 3;

/** Run purposes whose saved results Cubby verifies against live records. */
export const CHECKED_RUN_PURPOSES = [
  "mail_import",
  "file_import",
  "purchase_repair",
  "purchase_validation",
  "product_enrichment",
  "photo_inventory",
] as const;

type CheckedRunPurpose = (typeof CHECKED_RUN_PURPOSES)[number];
const checkedRunPurposeSet = new Set<string>(CHECKED_RUN_PURPOSES);
const isCheckedRunPurpose = (purpose: string): purpose is CheckedRunPurpose =>
  checkedRunPurposeSet.has(purpose);

export type RunVerificationTarget = {
  kind:
    | "target_outcome"
    | "commit_purchase_import"
    | "photo_run_image"
    | "mail_admitted_source"
    | "repair_write"
    | "itemization"
    | "product_research_fact"
    | "repair_proposal";
  verified: boolean;
};

export type RunBlankContext = {
  blankReason: DataQualityBlankReason;
  blankSummary: string;
};

type GenericOutcomeTarget = {
  state: string | null;
  outcome: string | null;
  completedAt: string | null;
  warning: string | null;
};

/** Whether a saved target receipt itself reached a settled terminal outcome. */
export const targetSettled = (target: GenericOutcomeTarget) =>
  (target.state === "completed" ||
    target.state === "skipped" ||
    target.state === "unavailable") &&
  target.outcome !== null &&
  target.completedAt !== null &&
  (target.state === "completed" || hasText(target.warning));

const PURCHASE_DIFF_FIELDS = [
  "orderId",
  "statedTotal",
  "date",
  "vendorId",
] as const;
const PRODUCT_DIFF_FIELDS = [
  "name",
  "model",
  "brandId",
  "categoryId",
  "size",
  "color",
] as const;

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const isPrimitiveOrNull = (value: unknown): boolean =>
  value === null ||
  typeof value === "string" ||
  typeof value === "number" ||
  typeof value === "boolean";

function valuesMatch(live: unknown, expected: unknown): boolean {
  if (expected === null) return live === null || live === undefined;
  if (live === null || live === undefined) return false;
  if (live instanceof Date && typeof expected === "string") {
    return (
      live.toISOString() === expected ||
      live.toISOString().slice(0, 10) === expected.slice(0, 10)
    );
  }
  if (
    typeof live === "number" ||
    typeof live === "bigint" ||
    typeof expected === "number"
  ) {
    return Number(live) === Number(expected);
  }
  return String(live) === String(expected);
}

function extractDiffExpected(
  raw: unknown,
): { ok: true; value: unknown } | { ok: false } {
  if (isPlainRecord(raw) && Object.hasOwn(raw, "to")) {
    const target = raw.to;
    return isPrimitiveOrNull(target)
      ? { ok: true, value: target }
      : { ok: false };
  }
  return isPrimitiveOrNull(raw) ? { ok: true, value: raw } : { ok: false };
}

/**
 * Compares structured `diff` fields on a `target_outcome` receipt against the
 * current live DB record. Refuses null, empty, or unsupported diffs so
 * unproven or mutated results never pass verification.
 */
export function diffMatchesLiveRecord(
  diff: unknown,
  liveRow: Record<string, unknown>,
  allowedFields: readonly string[],
): boolean {
  if (!isPlainRecord(diff)) return false;
  const entries = Object.entries(diff);
  if (entries.length === 0) return false;
  const allowed = new Set(allowedFields);
  for (const [key, raw] of entries) {
    if (!allowed.has(key)) return false;
    const expected = extractDiffExpected(raw);
    if (!expected.ok) return false;
    if (!valuesMatch(liveRow[key], expected.value)) return false;
  }
  return true;
}

const mailSourceEntrySchema = z.object({
  orderMailId: z.uuid(),
  checksum: z.string().optional(),
});

const mailInputSourcesSchema = z.object({
  sources: z.array(mailSourceEntrySchema),
});

const mailTransferResultSchema = z.object({
  sources: z.array(z.object({ orderMailId: z.uuid() })),
});

const commitItemSchema = z.object({
  outcome: z.string(),
  purchaseId: z.string().nullable().optional(),
});

const commitResultSchema = z.object({
  items: z.array(commitItemSchema),
});

const repairWriteValueSchema = z.object({
  kind: z.enum([
    "fill_from_billing",
    "save_order_page",
    "link_products",
    "save_product_cover",
  ]),
  purchaseId: z.string(),
  undo: z
    .object({
      expenseShortcode: z.string().optional(),
      productShortcode: z.string().optional(),
      attachedImageShortcode: z.string().optional(),
      vendorId: z.string().optional(),
      orderKey: z.string().optional(),
      after: z
        .object({
          orderId: z.string().nullable().optional(),
          name: z.string().nullable().optional(),
          lineBasis: z.string().nullable().optional(),
          productId: z.string().nullable().optional(),
          productQuantity: z.number().nullable().optional(),
          productQuantityUnit: z.string().nullable().optional(),
          locatorDetailUrl: z.string().nullable().optional(),
          locatorVerifiedAt: z.string().nullable().optional(),
          locatorPurchaseId: z.string().nullable().optional(),
          locatorOrderId: z.string().nullable().optional(),
        })
        .optional(),
    })
    .optional(),
  line: z
    .object({
      expenseId: z.string(),
    })
    .optional(),
});

type RepairWriteRecord = z.output<typeof repairWriteValueSchema>;

const itemizationReceiptSchema = z.object({
  receiptRef: z.string(),
  runId: z.string(),
  createdExpenseIds: z.array(z.string()),
});

const productResearchFactSchema = z.object({
  runId: z.string(),
  productId: z.uuid(),
  after: z.string().optional(),
  fact: z.object({
    field: z.enum([
      "brand",
      "category",
      "model",
      "size",
      "color",
      "identifier",
    ]),
    value: z.unknown(),
  }),
});

type ProductResearchFactRecord = z.output<typeof productResearchFactSchema>;

const identifierFactValueSchema = z.object({
  source: z.string(),
  kind: z.string(),
  externalId: z.string(),
});

const SETTLED_COMMIT_OUTCOMES = new Set(["created", "updated", "replayed"]);
const ACTIVE_EMAIL_LINK_KINDS = ["accepted", "linked"] as const;
const SETTLED_MAIL_JUDGMENTS = new Set(["imported", "linked", "unrelated"]);
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const isUuid = (value: string | null | undefined): value is string =>
  typeof value === "string" && UUID_RE.test(value);
const isNonEmptyText = (value: string | null | undefined): value is string =>
  hasText(value);

// `related.expense` is `detailOnly: true`, so only live detail hydration invokes
// `pairs`, immediately after `prepareRelated` primes this lazy hook.
let acceptedOrderLinesForObservations: ((observations: SQL) => SQL) | undefined;

export const runChecks = defineStoredEntityChecks({
  entity: "run",
  table: run,
  rulesVersion: RUN_QUALITY_RULES_VERSION,
  load: loadRunQualityRecords,
  prepareRelated: async () => {
    if (!acceptedOrderLinesForObservations) {
      const hooks = await loadRunQualityCheckHooks();
      acceptedOrderLinesForObservations =
        hooks.acceptedOrderLinesForObservationsSql;
    }
  },
  related: {
    expense: {
      // Retained observations can outlive import receipts. Only detail pays the
      // single scan for runId until it has a leading index.
      detailOnly: true,
      pairs: (requested) => {
        if (!acceptedOrderLinesForObservations) {
          throw new Error(
            "Run quality hooks were not loaded before resolving related expenses.",
          );
        }
        return sql`WITH lines AS MATERIALIZED (
        SELECT line."runId", line."expenseId", line."purchaseId"
        FROM ${acceptedOrderLinesForObservations(requested(sql`observation."runId"`))} line
      )
      SELECT DISTINCT lines."runId" AS "ownerId", bound.id AS "relatedId"
      FROM lines JOIN "Expense" bound ON bound.id=lines."expenseId"
        AND bound."purchaseId"=lines."purchaseId" AND ${notDeleted("bound")}`;
      },
    },
  },
  facts: {
    actorName: "actor",
    endedAt: "end time",
    retiredAt: "retired",
    outcomes: "verified target results",
  },
  checks: {
    run_attribution: { pass: { actorName: filled } },
    run_timeline: {
      pass: {
        any: [
          {
            endedAt: null,
            status: not("completed", "failed", "dispatch_failed"),
          },
          {
            endedAt: present,
            custom: {
              label: "ended on or after it started",
              test: (r) => r.endedAt !== null && r.endedAt >= r.startedAt,
            },
          },
        ],
      },
    },
    run_target_outcomes: {
      // Only completed, non-retired Runs of a checked purpose that have saved
      // verification targets are scored. Failed, stuck, cancelled, waiting,
      // running, needs-review, unchecked-purpose, and old Runs without saved
      // target receipts stay not_applicable (blank score, never 100).
      when: {
        status: "completed",
        retiredAt: null,
        purpose: CHECKED_RUN_PURPOSES,
        outcomes: filled,
      },
      pass: {
        custom: {
          label: "every saved target is settled and matches its live record",
          test: (r) => r.outcomes.every((target) => target.verified),
        },
      },
    },
  },
});

const STALE_RUN_GRACE_MS = STALE_RUN_GRACE_MINUTES * 60_000;

function isFutureTimestamp(value: unknown, nowMs: number): boolean {
  if (typeof value !== "string" || !value.trim()) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > nowMs;
}

function hasScheduledWait(progress: unknown, nowMs: number): boolean {
  if (!isPlainRecord(progress)) return false;
  const dbRetry = isPlainRecord(progress.databaseRetry)
    ? progress.databaseRetry.until
    : null;
  return (
    isFutureTimestamp(progress.waitingUntil, nowMs) ||
    isFutureTimestamp(dbRetry, nowMs) ||
    isFutureTimestamp(progress.fundingWaitUntil, nowMs) ||
    isFutureTimestamp(progress.deferredUntil, nowMs)
  );
}

function isRunStalled(
  row: {
    status: string;
    purpose: string;
    routine: boolean;
    failureCode: string | null;
    heartbeatAt: Date | null;
    updatedAt: Date;
    progress: unknown;
  },
  now: Date,
): boolean {
  if (row.status !== "running" || row.purpose === "agent_work") return false;
  if (
    row.purpose === "mail_discovery" &&
    row.failureCode === "quota_exhausted"
  ) {
    return false;
  }
  const nowMs = now.getTime();
  if (hasScheduledWait(row.progress, nowMs)) return false;
  const cutoff = new Date(nowMs - STALE_RUN_GRACE_MS);
  if (row.routine) {
    const morning = householdDateTime(
      householdLocalDate(now),
      QUIET_HOURS_END * 60,
    );
    if (quietHoursEnd(now) || cutoff < morning) return false;
  }
  const lastActivity = row.heartbeatAt ?? row.updatedAt;
  return lastActivity.getTime() <= cutoff.getTime();
}

function transferredOrderMailIdsFor(
  transfers: readonly { result: unknown }[],
): Set<string> {
  const ids = new Set<string>();
  for (const transfer of transfers) {
    const parsed = mailTransferResultSchema.safeParse(transfer.result);
    if (!parsed.success) continue;
    for (const source of parsed.data.sources) ids.add(source.orderMailId);
  }
  return ids;
}

function mailProgressCountsFor(
  row: { id: string; input: unknown },
  outcomes: readonly {
    id: string;
    completedAt: Date | null;
    targetEntityId: string | null;
    judgmentKind: string | null;
  }[],
  transfers: readonly { result: unknown }[],
): { savedCount: number | null; totalCount: number | null } {
  const newest = new Map<string, string | null>();
  const sorted = [...outcomes].sort((a, b) => {
    const diff =
      (b.completedAt?.getTime() ?? 0) - (a.completedAt?.getTime() ?? 0);
    return diff !== 0 ? diff : b.id.localeCompare(a.id);
  });
  for (const entry of sorted) {
    if (entry.targetEntityId && !newest.has(entry.targetEntityId)) {
      newest.set(entry.targetEntityId, entry.judgmentKind);
    }
  }
  let savedCount = 0;
  for (const kind of newest.values()) {
    if (kind && SETTLED_MAIL_JUDGMENTS.has(kind)) savedCount += 1;
  }
  const transferred = transferredOrderMailIdsFor(transfers);
  const parsedInput = mailInputSourcesSchema.safeParse(row.input);
  const admittedCount = parsedInput.success
    ? parsedInput.data.sources.filter((s) => !transferred.has(s.orderMailId))
        .length
    : null;
  const totalCount =
    admittedCount !== null && admittedCount > 0
      ? admittedCount
      : newest.size > 0
        ? newest.size
        : null;
  if (totalCount === null && savedCount === 0) {
    return { savedCount: null, totalCount: null };
  }
  return { savedCount, totalCount };
}

/**
 * Batch-load authoritative lifecycle `blankReason` and `blankSummary` for Runs
 * so list, detail, checklist breakdown, web, and iPhone agree on state and
 * saved progress (excluding unresolved/needs-member emails from saved counts).
 */
export async function loadRunBlankContexts(
  db: Database | DrizzleTransaction,
  ids: readonly string[],
  now = new Date(),
): Promise<Map<string, RunBlankContext>> {
  if (!ids.length) return new Map();
  const database = unwrapDb(db);
  const rows = await database
    .select({
      id: run.id,
      status: run.status,
      purpose: run.purpose,
      routine: run.routine,
      failureCode: run.failureCode,
      heartbeatAt: run.heartbeatAt,
      updatedAt: run.updatedAt,
      progress: run.progress,
      input: run.input,
      ordersSeen: run.ordersSeen,
      imported: run.imported,
      updated: run.updated,
      skipped: run.skipped,
    })
    .from(run)
    .where(and(notDeleted(run), sql`${run.id} = ANY(${uuidArrayParam(ids)})`));

  const mailRunIds = rows
    .filter((r) => r.purpose === "mail_import")
    .map((r) => r.id);
  const photoRunIds = rows
    .filter((r) => r.purpose === "photo_inventory")
    .map((r) => r.id);

  const [mailOutcomes, mailTransfers, photoCounts] = await Promise.all([
    mailRunIds.length
      ? database
          .select({
            id: runOperation.id,
            runId: runOperation.runId,
            completedAt: runOperation.completedAt,
            targetEntityId: runOperation.targetEntityId,
            judgmentKind: sql<
              string | null
            >`${runOperation.result}#>>'{mailOutcome,judgment,kind}'`,
          })
          .from(runOperation)
          .where(
            and(
              sql`${runOperation.runId} = ANY(${uuidArrayParam(mailRunIds)})`,
              eq(runOperation.kind, "target_outcome"),
              eq(runOperation.state, "completed"),
              eq(runOperation.targetEntityKind, "email"),
            ),
          )
      : Promise.resolve([]),
    mailRunIds.length
      ? database
          .select({
            runId: runOperation.runId,
            result: runOperation.result,
          })
          .from(runOperation)
          .where(
            and(
              sql`${runOperation.runId} = ANY(${uuidArrayParam(mailRunIds)})`,
              eq(runOperation.kind, "mail_source_transfer"),
              eq(runOperation.state, "completed"),
            ),
          )
      : Promise.resolve([]),
    photoRunIds.length
      ? database
          .select({
            runId: photoRunImage.runId,
            saved: sql<number>`count(*) FILTER (WHERE ${photoRunImage.state} IN (${runTargetState.enum.completed}, ${runTargetState.enum.skipped}))::int`,
            total: sql<number>`count(*)::int`,
          })
          .from(photoRunImage)
          .where(
            sql`${photoRunImage.runId} = ANY(${uuidArrayParam(photoRunIds)})`,
          )
          .groupBy(photoRunImage.runId)
      : Promise.resolve([]),
  ]);

  const mailOutcomesByRun = groupBy(mailOutcomes, (o) => o.runId);
  const mailTransfersByRun = groupBy(mailTransfers, (t) => t.runId);
  const photoCountByRun = new Map(photoCounts.map((p) => [p.runId, p]));

  const contexts = new Map<string, RunBlankContext>();
  for (const row of rows) {
    const stalled = isRunStalled(row, now);
    const blankReason = runBlankReasonOf({ status: row.status, stalled });
    let savedCount: number | null = null;
    let totalCount: number | null = null;
    if (row.purpose === "mail_import") {
      const counts = mailProgressCountsFor(
        row,
        mailOutcomesByRun[row.id] ?? [],
        mailTransfersByRun[row.id] ?? [],
      );
      savedCount = counts.savedCount;
      totalCount = counts.totalCount;
    } else if (row.purpose === "photo_inventory") {
      const counts = photoCountByRun.get(row.id);
      if (counts && counts.total > 0) {
        savedCount = counts.saved;
        totalCount = counts.total;
      }
    } else {
      const saved = row.imported + row.updated + row.skipped;
      if (row.ordersSeen > 0) {
        savedCount = saved;
        totalCount = row.ordersSeen;
      } else if (saved > 0) {
        savedCount = saved;
      }
    }
    const blankSummary = runBlankSummaryOf(
      { status: row.status, stalled, savedCount, totalCount },
      blankReason,
    );
    contexts.set(row.id, { blankReason, blankSummary });
  }
  return contexts;
}

type EntityIdentityRow = {
  id: string;
  kind: string;
  shortcode: string | null;
  deletedAt: Date | null;
  mergedIntoId: string | null;
};

/** Resolve an entity id to its live canonical id (following merges), or null if deleted/missing. */
function resolveLiveCanonicalId(
  id: string | null | undefined,
  byId: ReadonlyMap<string, EntityIdentityRow>,
  expectedKind?: string,
): string | null {
  if (!id) return null;
  let current = byId.get(id);
  const seen = new Set<string>();
  while (current && current.mergedIntoId && !seen.has(current.id)) {
    seen.add(current.id);
    current = byId.get(current.mergedIntoId);
  }
  if (!current || current.deletedAt !== null) return null;
  if (expectedKind && current.kind !== expectedKind) return null;
  return current.id;
}

function resolveCanonicalShortcode(
  shortcode: string | null | undefined,
  byShortcode: ReadonlyMap<string, EntityIdentityRow>,
  byId: ReadonlyMap<string, EntityIdentityRow>,
  expectedKind?: string,
): string | null {
  if (!isNonEmptyText(shortcode)) return null;
  const ref = byShortcode.get(shortcode);
  return resolveLiveCanonicalId(ref?.id, byId, expectedKind);
}

async function selectIdentities(
  database: ReturnType<typeof unwrapDb>,
  ids: readonly string[],
  shortcodes: readonly string[],
): Promise<EntityIdentityRow[]> {
  const where =
    ids.length && shortcodes.length
      ? sql`${entityIdentity.id} = ANY(${uuidArrayParam(ids)}) OR ${entityIdentity.shortcode} = ANY(${textArrayParam(shortcodes)})`
      : ids.length
        ? sql`${entityIdentity.id} = ANY(${uuidArrayParam(ids)})`
        : sql`${entityIdentity.shortcode} = ANY(${textArrayParam(shortcodes)})`;
  return database
    .select({
      id: entityIdentity.id,
      kind: entityIdentity.kind,
      shortcode: entityIdentity.shortcode,
      deletedAt: entityIdentity.deletedAt,
      mergedIntoId: entityIdentity.mergedIntoId,
    })
    .from(entityIdentity)
    .where(where);
}

async function loadCanonicalEntities(
  database: ReturnType<typeof unwrapDb>,
  ids: readonly string[],
  shortcodes: readonly string[],
) {
  const cleanIds = [...new Set(ids.filter(isUuid))];
  const cleanCodes = [...new Set(shortcodes.filter(hasText))];
  const byId = new Map<string, EntityIdentityRow>();
  const byShortcode = new Map<string, EntityIdentityRow>();
  if (!cleanIds.length && !cleanCodes.length) {
    return { byId, byShortcode };
  }
  const addRows = (rows: readonly EntityIdentityRow[]) => {
    for (const row of rows) {
      byId.set(row.id, row);
      if (row.shortcode) byShortcode.set(row.shortcode, row);
    }
  };
  addRows(await selectIdentities(database, cleanIds, cleanCodes));
  for (let hop = 0; hop < 4; hop++) {
    const missingTargets = [
      ...new Set(
        [...byId.values()]
          .map((row) => row.mergedIntoId)
          .filter(
            (targetId): targetId is string =>
              targetId !== null && !byId.has(targetId),
          ),
      ),
    ];
    if (!missingTargets.length) break;
    addRows(await selectIdentities(database, missingTargets, []));
  }
  return { byId, byShortcode };
}

type LoadedRunRow = {
  id: string;
  shortcode: string;
  actorName: string;
  status: string;
  purpose: string;
  startedAt: Date;
  endedAt: Date | null;
  retiredAt: Date | null;
  ledgerPartyId: string | null;
  input: unknown;
};

type LoadedRunReceipts = Awaited<ReturnType<typeof loadRunReceipts>>;
type TargetOutcomeRow = LoadedRunReceipts["targetOutcomeRows"][number];
type PhotoRunImageRow = LoadedRunReceipts["photoRows"][number];

async function loadRunReceipts(
  database: ReturnType<typeof unwrapDb>,
  checkedRuns: readonly LoadedRunRow[],
) {
  const idsFor = (predicate: (r: LoadedRunRow) => boolean) =>
    checkedRuns.filter(predicate).map((r) => r.id);

  const mailRunIds = idsFor((r) => r.purpose === "mail_import");
  const photoRunIds = idsFor((r) => r.purpose === "photo_inventory");
  const commitRunIds = idsFor(
    (r) => r.purpose === "mail_import" || r.purpose === "file_import",
  );
  const repairRunIds = idsFor((r) => r.purpose === "purchase_repair");
  const researchFactRunIds = idsFor(
    (r) =>
      r.purpose === "purchase_repair" || r.purpose === "product_enrichment",
  );
  const genericOutcomeRunIds = idsFor((r) => r.purpose !== "photo_inventory");

  const [
    targetOutcomeRows,
    transferRows,
    commitOpRows,
    photoRows,
    repairWriteRows,
    itemizationRows,
    productFactRows,
    repairProposalRows,
    childReceiptRepairRows,
  ] = await Promise.all([
    genericOutcomeRunIds.length
      ? database
          .select({
            id: runOperation.id,
            runId: runOperation.runId,
            completedAt: runOperation.completedAt,
            targetEntityKind: runOperation.targetEntityKind,
            targetEntityId: runOperation.targetEntityId,
            state: sql<
              string | null
            >`${runOperation.result}->${"target"}->>${"state"}`,
            outcome: sql<
              string | null
            >`${runOperation.result}->${"target"}->>${"outcome"}`,
            targetCompletedAt: sql<
              string | null
            >`${runOperation.result}->${"target"}->>${"completedAt"}`,
            warning: sql<
              string | null
            >`${runOperation.result}->${"target"}->>${"warning"}`,
            diff: sql<unknown>`${runOperation.result}->${"target"}->${"diff"}`,
            mailJudgment: sql<unknown>`${runOperation.result}#>'{"mailOutcome","judgment"}'`,
          })
          .from(runOperation)
          .where(
            and(
              sql`${runOperation.runId} = ANY(${uuidArrayParam(genericOutcomeRunIds)})`,
              eq(runOperation.kind, "target_outcome"),
              eq(runOperation.state, "completed"),
            ),
          )
      : Promise.resolve([]),
    mailRunIds.length
      ? database
          .select({
            runId: runOperation.runId,
            result: runOperation.result,
          })
          .from(runOperation)
          .where(
            and(
              sql`${runOperation.runId} = ANY(${uuidArrayParam(mailRunIds)})`,
              eq(runOperation.kind, "mail_source_transfer"),
              eq(runOperation.state, "completed"),
            ),
          )
      : Promise.resolve([]),
    commitRunIds.length
      ? database
          .select({
            runId: runOperation.runId,
            state: runOperation.state,
            result: runOperation.result,
          })
          .from(runOperation)
          .where(
            and(
              sql`${runOperation.runId} = ANY(${uuidArrayParam(commitRunIds)})`,
              eq(runOperation.kind, "commit_purchase_import"),
            ),
          )
      : Promise.resolve([]),
    photoRunIds.length
      ? database
          .select({
            runId: photoRunImage.runId,
            imageId: photoRunImage.imageId,
            state: photoRunImage.state,
            outcome: photoRunImage.outcome,
            completedAt: sql<string | null>`${photoRunImage.completedAt}::text`,
            warning: photoRunImage.skipReason,
            commitReceipt: photoRunImage.commitReceipt,
          })
          .from(photoRunImage)
          .where(
            sql`${photoRunImage.runId} = ANY(${uuidArrayParam(photoRunIds)})`,
          )
      : Promise.resolve([]),
    repairRunIds.length
      ? database
          .select({
            runId: decisionCurrentState.subjectKey,
            kind: decisionCurrentState.kind,
            value: decisionCurrentState.value,
          })
          .from(decisionCurrentState)
          .where(
            and(
              eq(decisionCurrentState.subjectType, "repairWrite"),
              eq(decisionCurrentState.channel, "assignment"),
              eq(decisionCurrentState.field, "repairWrite"),
              eq(decisionCurrentState.kind, "set"),
              sql`${decisionCurrentState.subjectKey} = ANY(${textArrayParam(repairRunIds)})`,
            ),
          )
      : Promise.resolve([]),
    repairRunIds.length
      ? database
          .select({
            subject: decision.subject,
            value: decision.value,
          })
          .from(decision)
          .where(
            and(
              eq(decision.channel, "assignment"),
              eq(decision.slot, "itemization"),
              eq(decision.kind, "set"),
              sql`(${decision.value}->>'runId') = ANY(${textArrayParam(repairRunIds)})`,
              sql`NOT EXISTS (
                SELECT 1 FROM "Decision" undone
                WHERE undone.subject = ${decision.subject}
                  AND undone.channel = ${decision.channel}
                  AND undone.slot = ${decision.slot}
                  AND undone.kind = ${"none"}
                  AND undone.value->>'receiptRef' = ${decision.value}->>'receiptRef'
              )`,
            ),
          )
      : Promise.resolve([]),
    researchFactRunIds.length
      ? database
          .select({
            value: decisionCurrentState.value,
          })
          .from(decisionCurrentState)
          .where(
            and(
              eq(decisionCurrentState.channel, "assignment"),
              eq(decisionCurrentState.field, "productResearchFact"),
              eq(decisionCurrentState.kind, "set"),
              sql`(${decisionCurrentState.value}->>'runId') = ANY(${textArrayParam(researchFactRunIds)})`,
            ),
          )
      : Promise.resolve([]),
    repairRunIds.length
      ? database
          .select({
            runId: browserRepairProposal.runId,
            status: browserRepairProposal.status,
            purchaseId: browserRepairProposal.purchaseId,
            productId: browserRepairProposal.productId,
          })
          .from(browserRepairProposal)
          .where(
            sql`${browserRepairProposal.runId} = ANY(${uuidArrayParam(repairRunIds)})`,
          )
      : Promise.resolve([]),
    repairRunIds.length
      ? database
          .select({
            parentRunId: run.parentRunId,
            state: runOperation.state,
            result: runOperation.result,
          })
          .from(run)
          .innerJoin(runOperation, eq(runOperation.runId, run.id))
          .where(
            and(
              notDeleted(run),
              eq(run.purpose, "mail_import"),
              sql`${run.input} ? 'receiptRepair'`,
              sql`${run.parentRunId} = ANY(${uuidArrayParam(repairRunIds)})`,
              eq(runOperation.kind, "commit_purchase_import"),
            ),
          )
      : Promise.resolve([]),
  ]);

  return {
    targetOutcomeRows,
    transferRows,
    commitOpRows,
    photoRows,
    repairWriteRows,
    itemizationRows,
    productFactRows,
    repairProposalRows,
    childReceiptRepairRows,
  };
}

type CollectedReferences = {
  entityIds: Set<string>;
  entityShortcodes: Set<string>;
  mailOutcomeEmailIds: Set<string>;
  admittedOrderMailIds: Set<string>;
  expenseIdsToCheck: Set<string>;
  expenseShortcodesToCheck: Set<string>;
  photoImageIds: Set<string>;
  productIdsForExternalIds: Set<string>;
  inventoryShortcodes: Set<string>;
  locatorOrderKeys: Set<string>;
  parsedRepairWrites: Array<{ runId: string; write: RepairWriteRecord }>;
  parsedItemizations: Array<{
    purchaseId: string | null;
    receipt: z.output<typeof itemizationReceiptSchema>;
  }>;
  parsedProductFacts: ProductResearchFactRecord[];
};

function collectMailOutcomeRefs(
  rows: readonly TargetOutcomeRow[],
  refs: CollectedReferences,
) {
  for (const row of rows) {
    if (row.targetEntityId) {
      refs.entityIds.add(row.targetEntityId);
      if (row.targetEntityKind === "email") {
        refs.mailOutcomeEmailIds.add(row.targetEntityId);
      }
    }
    const parsed = mailImportOutcome.safeParse(row.mailJudgment);
    if (
      parsed.success &&
      parsed.data.kind === "linked" &&
      parsed.data.shipmentId
    ) {
      refs.entityShortcodes.add(parsed.data.shipmentId);
    }
  }
}

function collectRepairWriteRefs(
  rows: LoadedRunReceipts["repairWriteRows"],
  refs: CollectedReferences,
) {
  for (const row of rows) {
    const parsed = repairWriteValueSchema.safeParse(row.value);
    if (!parsed.success) continue;
    const write = parsed.data;
    refs.parsedRepairWrites.push({ runId: row.runId, write });
    if (isUuid(write.purchaseId)) refs.entityIds.add(write.purchaseId);
    if (isUuid(write.line?.expenseId))
      refs.expenseIdsToCheck.add(write.line.expenseId);
    if (isNonEmptyText(write.undo?.expenseShortcode)) {
      refs.expenseShortcodesToCheck.add(write.undo.expenseShortcode);
    }
    if (isNonEmptyText(write.undo?.productShortcode)) {
      refs.entityShortcodes.add(write.undo.productShortcode);
    }
    if (isNonEmptyText(write.undo?.attachedImageShortcode)) {
      refs.entityShortcodes.add(write.undo.attachedImageShortcode);
    }
    if (isUuid(write.undo?.vendorId)) refs.entityIds.add(write.undo.vendorId);
    if (isUuid(write.undo?.after?.productId))
      refs.entityIds.add(write.undo.after.productId);
    if (isUuid(write.undo?.after?.locatorPurchaseId)) {
      refs.entityIds.add(write.undo.after.locatorPurchaseId);
    }
    if (isNonEmptyText(write.undo?.orderKey)) {
      refs.locatorOrderKeys.add(write.undo.orderKey);
    }
  }
}

function collectReceiptReferences(
  checkedRuns: readonly LoadedRunRow[],
  receipts: LoadedRunReceipts,
): CollectedReferences {
  const refs: CollectedReferences = {
    entityIds: new Set(),
    entityShortcodes: new Set(),
    mailOutcomeEmailIds: new Set(),
    admittedOrderMailIds: new Set(),
    expenseIdsToCheck: new Set(),
    expenseShortcodesToCheck: new Set(),
    photoImageIds: new Set(),
    productIdsForExternalIds: new Set(),
    inventoryShortcodes: new Set(),
    locatorOrderKeys: new Set(),
    parsedRepairWrites: [],
    parsedItemizations: [],
    parsedProductFacts: [],
  };

  for (const runRow of checkedRuns) {
    if (runRow.purpose !== "mail_import") continue;
    const parsedInput = mailInputSourcesSchema.safeParse(runRow.input);
    if (!parsedInput.success) continue;
    for (const source of parsedInput.data.sources) {
      refs.admittedOrderMailIds.add(source.orderMailId);
    }
  }

  collectMailOutcomeRefs(receipts.targetOutcomeRows, refs);

  for (const op of [
    ...receipts.commitOpRows,
    ...receipts.childReceiptRepairRows,
  ]) {
    const parsed = commitResultSchema.safeParse(op.result);
    if (!parsed.success) continue;
    for (const item of parsed.data.items) {
      if (isNonEmptyText(item.purchaseId))
        refs.entityShortcodes.add(item.purchaseId);
    }
  }

  for (const row of receipts.photoRows) {
    refs.photoImageIds.add(row.imageId);
    refs.entityIds.add(row.imageId);
    if (isNonEmptyText(row.commitReceipt?.productId)) {
      refs.entityShortcodes.add(row.commitReceipt.productId);
    }
    if (isNonEmptyText(row.commitReceipt?.inventoryId)) {
      refs.inventoryShortcodes.add(row.commitReceipt.inventoryId);
      refs.entityShortcodes.add(row.commitReceipt.inventoryId);
    }
  }

  collectRepairWriteRefs(receipts.repairWriteRows, refs);

  for (const row of receipts.itemizationRows) {
    const parsed = itemizationReceiptSchema.safeParse(row.value);
    if (!parsed.success) continue;
    const purchaseIdStr = row.subject.startsWith("purchaseItemization:")
      ? row.subject.slice("purchaseItemization:".length)
      : null;
    if (isUuid(purchaseIdStr)) refs.entityIds.add(purchaseIdStr);
    for (const expId of parsed.data.createdExpenseIds) {
      if (isUuid(expId)) refs.expenseIdsToCheck.add(expId);
    }
    refs.parsedItemizations.push({
      purchaseId: purchaseIdStr,
      receipt: parsed.data,
    });
  }

  for (const row of receipts.productFactRows) {
    const parsed = productResearchFactSchema.safeParse(row.value);
    if (!parsed.success) continue;
    refs.parsedProductFacts.push(parsed.data);
    refs.entityIds.add(parsed.data.productId);
    if (parsed.data.fact.field === "identifier") {
      refs.productIdsForExternalIds.add(parsed.data.productId);
    }
    if (parsed.data.fact.field === "brand" && isUuid(parsed.data.after)) {
      refs.entityIds.add(parsed.data.after);
    }
  }

  for (const proposal of receipts.repairProposalRows) {
    if (proposal.purchaseId) refs.entityIds.add(proposal.purchaseId);
    if (proposal.productId) refs.entityIds.add(proposal.productId);
  }

  return refs;
}

type LivePurchaseRow = {
  id: string;
  shortcode: string;
  orderId: string | null;
  statedTotal: bigint | null;
  date: string | null;
  vendorId: string | null;
  vendorName: string | null;
  runId: string | null;
};

type LiveProductRow = {
  id: string;
  name: string;
  model: string | null;
  brandId: string | null;
  categoryId: string | null;
  size: string | null;
  color: string | null;
};

type LiveEmailRow = {
  id: string;
  orderMailId: string | null;
  checksum: string;
  status: string;
};

type LiveExpenseRow = {
  id: string;
  shortcode: string;
  purchaseId: string | null;
  productId: string | null;
  name: string;
  cost: bigint | null;
  lineBasis: string;
  productQuantity: number | null;
  productQuantityUnit: string | null;
};

type LiveAttachmentRow = {
  entityId: string;
  imageId: string;
  purpose: string | null;
};

type LiveObservationRow = {
  runId: string | null;
  emailId: string | null;
  purchaseId: string | null;
};

type LiveOrderLocatorRow = {
  ledgerPartyId: string;
  vendorId: string;
  orderKey: string;
  orderId: string | null;
  purchaseId: string | null;
  detailUrl: string | null;
  verifiedAt: Date | null;
};

type RunVerificationContext = {
  identityById: ReadonlyMap<string, EntityIdentityRow>;
  identityByShortcode: ReadonlyMap<string, EntityIdentityRow>;
  livePurchaseById: ReadonlyMap<string, LivePurchaseRow>;
  liveProductById: ReadonlyMap<string, LiveProductRow>;
  liveEmailById: ReadonlyMap<string, LiveEmailRow>;
  liveEmailByOrderMailId: ReadonlyMap<string, LiveEmailRow>;
  acceptedLinksByEmail: ReadonlyMap<string, readonly string[]>;
  observationsByEmail: ReadonlyMap<string, readonly LiveObservationRow[]>;
  observationsByPurchase: ReadonlySet<string>;
  liveImageIds: ReadonlySet<string>;
  attachmentsByProduct: ReadonlyMap<string, readonly LiveAttachmentRow[]>;
  liveInventoryByShortcode: ReadonlyMap<
    string,
    { id: string; shortcode: string; productId: string | null }
  >;
  liveExpenseById: ReadonlyMap<string, LiveExpenseRow>;
  liveExpenseByShortcode: ReadonlyMap<string, LiveExpenseRow>;
  liveExpensesByPurchase: ReadonlyMap<string, readonly LiveExpenseRow[]>;
  externalIdsByProduct: ReadonlyMap<
    string,
    readonly { source: string; kind: string; externalId: string }[]
  >;
  locatorsByKey: ReadonlyMap<string, readonly LiveOrderLocatorRow[]>;
  targetOutcomesByRun: Record<string, TargetOutcomeRow[] | undefined>;
  transfersByRun: Record<string, LoadedRunReceipts["transferRows"] | undefined>;
  commitsByRun: Record<string, LoadedRunReceipts["commitOpRows"] | undefined>;
  photosByRun: Record<string, PhotoRunImageRow[] | undefined>;
  repairWritesByRun: Record<
    string,
    Array<{ runId: string; write: RepairWriteRecord }> | undefined
  >;
  itemizationsByRun: Record<
    string,
    CollectedReferences["parsedItemizations"] | undefined
  >;
  productFactsByRun: Record<string, ProductResearchFactRecord[] | undefined>;
  proposalsByRun: Record<
    string,
    LoadedRunReceipts["repairProposalRows"] | undefined
  >;
  childCommitsByParent: Record<
    string,
    Array<{ state: string; result: unknown; parentRunId: string }> | undefined
  >;
};

async function loadEmailsForVerification(
  database: ReturnType<typeof unwrapDb>,
  emailIds: readonly string[],
  orderMailIds: readonly string[],
): Promise<LiveEmailRow[]> {
  if (!emailIds.length && !orderMailIds.length) return [];
  const predicate =
    emailIds.length && orderMailIds.length
      ? sql`${email.id} = ANY(${uuidArrayParam(emailIds)}) OR ${email.orderMailId} = ANY(${uuidArrayParam(orderMailIds)})`
      : emailIds.length
        ? sql`${email.id} = ANY(${uuidArrayParam(emailIds)})`
        : sql`${email.orderMailId} = ANY(${uuidArrayParam(orderMailIds)})`;
  return database
    .select({
      id: email.id,
      orderMailId: email.orderMailId,
      checksum: email.checksum,
      status: email.status,
    })
    .from(email)
    .where(and(notDeleted(email), predicate));
}

async function loadExpensesForVerification(
  database: ReturnType<typeof unwrapDb>,
  purchaseIds: readonly string[],
  expenseIds: readonly string[],
  expenseShortcodes: readonly string[],
): Promise<LiveExpenseRow[]> {
  const clauses: SQL[] = [];
  if (purchaseIds.length) {
    clauses.push(
      sql`${expense.purchaseId} = ANY(${uuidArrayParam(purchaseIds)})`,
    );
  }
  if (expenseIds.length) {
    clauses.push(sql`${expense.id} = ANY(${uuidArrayParam(expenseIds)})`);
  }
  if (expenseShortcodes.length) {
    clauses.push(
      sql`${expense.shortcode} = ANY(${textArrayParam(expenseShortcodes)})`,
    );
  }
  if (!clauses.length) return [];
  return database
    .select({
      id: expense.id,
      shortcode: expense.shortcode,
      purchaseId: expense.purchaseId,
      productId: expense.productId,
      name: expense.name,
      cost: expense.cost,
      lineBasis: expense.lineBasis,
      productQuantity: expense.productQuantity,
      productQuantityUnit: expense.productQuantityUnit,
    })
    .from(expense)
    .where(and(notDeleted(expense), sql`(${sql.join(clauses, sql` OR `)})`));
}

function collectProductAttachmentIds(
  receipts: LoadedRunReceipts,
  refs: CollectedReferences,
  identityById: ReadonlyMap<string, EntityIdentityRow>,
  identityByShortcode: ReadonlyMap<string, EntityIdentityRow>,
): Set<string> {
  const ids = new Set<string>();
  for (const row of receipts.photoRows) {
    if (row.outcome !== "attached") continue;
    const canonical = resolveCanonicalShortcode(
      row.commitReceipt?.productId,
      identityByShortcode,
      identityById,
      "product",
    );
    if (canonical) ids.add(canonical);
  }
  for (const { write } of refs.parsedRepairWrites) {
    if (write.kind !== "save_product_cover") continue;
    const canonical = resolveCanonicalShortcode(
      write.undo?.productShortcode,
      identityByShortcode,
      identityById,
      "product",
    );
    if (canonical) ids.add(canonical);
  }
  return ids;
}

function addToListMap<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

async function loadMailLinksAndObservations(
  database: ReturnType<typeof unwrapDb>,
  checkedRuns: readonly LoadedRunRow[],
  refs: CollectedReferences,
) {
  const liveEmails = await loadEmailsForVerification(
    database,
    [...refs.mailOutcomeEmailIds],
    [...refs.admittedOrderMailIds],
  );
  const allEmailIds = [...new Set(liveEmails.map((row) => row.id))];
  const checkedRunIds = checkedRuns.map((r) => r.id);

  const [rawEmailLinks, rawEmailObservations] = await Promise.all([
    allEmailIds.length
      ? database
          .select({
            emailId: emailPurchaseLink.emailId,
            purchaseId: emailPurchaseLink.purchaseId,
          })
          .from(emailPurchaseLink)
          .where(
            and(
              sql`${emailPurchaseLink.emailId} = ANY(${uuidArrayParam(allEmailIds)})`,
              inArray(emailPurchaseLink.kind, [...ACTIVE_EMAIL_LINK_KINDS]),
            ),
          )
      : Promise.resolve([]),
    allEmailIds.length || checkedRunIds.length
      ? database
          .select({
            runId: sourceOrderObservation.runId,
            emailId: sourceOrderObservation.emailId,
            purchaseId: sourceOrderObservation.purchaseId,
          })
          .from(sourceOrderObservation)
          .where(
            allEmailIds.length && checkedRunIds.length
              ? sql`${sourceOrderObservation.emailId} = ANY(${uuidArrayParam(allEmailIds)}) OR ${sourceOrderObservation.runId} = ANY(${uuidArrayParam(checkedRunIds)})`
              : allEmailIds.length
                ? sql`${sourceOrderObservation.emailId} = ANY(${uuidArrayParam(allEmailIds)})`
                : sql`${sourceOrderObservation.runId} = ANY(${uuidArrayParam(checkedRunIds)})`,
          )
      : Promise.resolve([]),
  ]);

  for (const link of rawEmailLinks) refs.entityIds.add(link.purchaseId);
  for (const obs of rawEmailObservations) {
    if (obs.purchaseId) refs.entityIds.add(obs.purchaseId);
  }
  return { liveEmails, rawEmailLinks, rawEmailObservations };
}

function classifyCanonicalIds(
  identityById: ReadonlyMap<string, EntityIdentityRow>,
  photoImageIds: ReadonlySet<string>,
) {
  const purchaseIds = new Set<string>();
  const productIds = new Set<string>();
  const imageIds = new Set<string>(photoImageIds);
  for (const row of identityById.values()) {
    const canonical = resolveLiveCanonicalId(row.id, identityById);
    const target = canonical ? identityById.get(canonical) : undefined;
    if (!target) continue;
    if (target.kind === "purchase") purchaseIds.add(target.id);
    else if (target.kind === "product") productIds.add(target.id);
    else if (target.kind === "image") imageIds.add(target.id);
  }
  return { purchaseIds, productIds, imageIds };
}

async function loadLiveDomainTables(
  database: ReturnType<typeof unwrapDb>,
  ids: {
    purchaseIds: ReadonlySet<string>;
    productIds: ReadonlySet<string>;
    imageIds: ReadonlySet<string>;
    attachmentProductIds: ReadonlySet<string>;
  },
  refs: CollectedReferences,
) {
  const [
    livePurchases,
    liveProducts,
    liveImages,
    liveAttachments,
    liveInventories,
    liveExpenses,
    liveExternalIds,
    purchaseObservations,
    liveLocators,
  ] = await Promise.all([
    ids.purchaseIds.size
      ? database
          .select({
            id: purchase.id,
            shortcode: purchase.shortcode,
            orderId: purchase.orderId,
            statedTotal: purchase.statedTotal,
            date: purchase.date,
            vendorId: purchase.vendorId,
            vendorName: vendor.name,
            runId: purchase.runId,
          })
          .from(purchase)
          .leftJoin(vendor, eq(vendor.id, purchase.vendorId))
          .where(
            and(
              notDeleted(purchase),
              sql`${purchase.id} = ANY(${uuidArrayParam([...ids.purchaseIds])})`,
            ),
          )
      : Promise.resolve([]),
    ids.productIds.size
      ? database
          .select({
            id: product.id,
            name: product.name,
            model: product.model,
            brandId: product.brandId,
            categoryId: product.categoryId,
            size: product.size,
            color: product.color,
          })
          .from(product)
          .where(
            and(
              notDeleted(product),
              sql`${product.id} = ANY(${uuidArrayParam([...ids.productIds])})`,
            ),
          )
      : Promise.resolve([]),
    ids.imageIds.size
      ? database
          .select({ id: image.id })
          .from(image)
          .where(
            and(
              notDeleted(image),
              sql`${image.id} = ANY(${uuidArrayParam([...ids.imageIds])})`,
            ),
          )
      : Promise.resolve([]),
    ids.attachmentProductIds.size
      ? database
          .select({
            entityId: entityAttachment.entityId,
            imageId: entityAttachment.imageId,
            purpose: entityAttachment.purpose,
          })
          .from(entityAttachment)
          .where(
            and(
              notDeleted(entityAttachment),
              eq(entityAttachment.entityKind, "product"),
              sql`${entityAttachment.entityId} = ANY(${uuidArrayParam([...ids.attachmentProductIds])})`,
            ),
          )
      : Promise.resolve([]),
    refs.inventoryShortcodes.size
      ? database
          .select({
            id: inventoryEntry.id,
            shortcode: inventoryEntry.shortcode,
            productId: inventoryEntry.productId,
          })
          .from(inventoryEntry)
          .where(
            and(
              notDeleted(inventoryEntry),
              sql`${inventoryEntry.shortcode} = ANY(${textArrayParam([...refs.inventoryShortcodes])})`,
            ),
          )
      : Promise.resolve([]),
    loadExpensesForVerification(
      database,
      [...ids.purchaseIds],
      [...refs.expenseIdsToCheck],
      [...refs.expenseShortcodesToCheck],
    ),
    refs.productIdsForExternalIds.size
      ? database
          .select({
            entityId: entityExternalId.entityId,
            source: entityExternalId.source,
            kind: entityExternalId.kind,
            externalId: entityExternalId.externalId,
          })
          .from(entityExternalId)
          .where(
            and(
              notDeleted(entityExternalId),
              eq(entityExternalId.entityKind, "product"),
              sql`${entityExternalId.entityId} = ANY(${uuidArrayParam([...refs.productIdsForExternalIds])})`,
            ),
          )
      : Promise.resolve([]),
    ids.purchaseIds.size
      ? database
          .selectDistinct({ purchaseId: sourceOrderObservation.purchaseId })
          .from(sourceOrderObservation)
          .where(
            sql`${sourceOrderObservation.purchaseId} = ANY(${uuidArrayParam([...ids.purchaseIds])})`,
          )
      : Promise.resolve([]),
    refs.locatorOrderKeys.size
      ? database
          .select({
            ledgerPartyId: browserOrderLocator.ledgerPartyId,
            vendorId: browserOrderLocator.vendorId,
            orderKey: browserOrderLocator.orderKey,
            orderId: browserOrderLocator.orderId,
            purchaseId: browserOrderLocator.purchaseId,
            detailUrl: browserOrderLocator.detailUrl,
            verifiedAt: browserOrderLocator.verifiedAt,
          })
          .from(browserOrderLocator)
          .where(
            sql`${browserOrderLocator.orderKey} = ANY(${textArrayParam([...refs.locatorOrderKeys])})`,
          )
      : Promise.resolve([]),
  ]);

  return {
    livePurchases,
    liveProducts,
    liveImages,
    liveAttachments,
    liveInventories,
    liveExpenses,
    liveExternalIds,
    purchaseObservations,
    liveLocators,
  };
}

async function supplementReferencedIdentities(
  database: ReturnType<typeof unwrapDb>,
  domain: Awaited<ReturnType<typeof loadLiveDomainTables>>,
  identityById: Map<string, EntityIdentityRow>,
  identityByShortcode: Map<string, EntityIdentityRow>,
) {
  const extraIds = new Set<string>();
  for (const exp of domain.liveExpenses) {
    if (exp.productId && !identityById.has(exp.productId)) {
      extraIds.add(exp.productId);
    }
  }
  for (const prod of domain.liveProducts) {
    if (prod.brandId && !identityById.has(prod.brandId)) {
      extraIds.add(prod.brandId);
    }
  }
  for (const loc of domain.liveLocators) {
    if (loc.purchaseId && !identityById.has(loc.purchaseId)) {
      extraIds.add(loc.purchaseId);
    }
    if (!identityById.has(loc.vendorId)) {
      extraIds.add(loc.vendorId);
    }
  }
  if (!extraIds.size) return;
  const extra = await loadCanonicalEntities(database, [...extraIds], []);
  for (const [id, row] of extra.byId) identityById.set(id, row);
  for (const [code, row] of extra.byShortcode) {
    identityByShortcode.set(code, row);
  }
}

function buildVerificationLookups(
  mailData: Awaited<ReturnType<typeof loadMailLinksAndObservations>>,
  domain: Awaited<ReturnType<typeof loadLiveDomainTables>>,
  identityById: ReadonlyMap<string, EntityIdentityRow>,
) {
  const livePurchaseById = new Map<string, LivePurchaseRow>(
    domain.livePurchases.map((p) => [p.id, p]),
  );
  const liveEmailByOrderMailId = new Map<string, LiveEmailRow>();
  for (const row of mailData.liveEmails) {
    if (row.orderMailId) liveEmailByOrderMailId.set(row.orderMailId, row);
  }

  const acceptedLinksByEmail = new Map<string, string[]>();
  for (const link of mailData.rawEmailLinks) {
    const canonical = resolveLiveCanonicalId(
      link.purchaseId,
      identityById,
      "purchase",
    );
    if (canonical && livePurchaseById.has(canonical)) {
      addToListMap(acceptedLinksByEmail, link.emailId, canonical);
    }
  }

  const observationsByEmail = new Map<string, LiveObservationRow[]>();
  const observationsByPurchase = new Set<string>();
  for (const obs of mailData.rawEmailObservations) {
    if (obs.emailId) addToListMap(observationsByEmail, obs.emailId, obs);
    const canonical = resolveLiveCanonicalId(
      obs.purchaseId,
      identityById,
      "purchase",
    );
    if (canonical) observationsByPurchase.add(canonical);
  }
  for (const obs of domain.purchaseObservations) {
    const canonical = resolveLiveCanonicalId(
      obs.purchaseId,
      identityById,
      "purchase",
    );
    if (canonical) observationsByPurchase.add(canonical);
  }

  const liveExpensesByPurchase = new Map<string, LiveExpenseRow[]>();
  for (const exp of domain.liveExpenses) {
    const canonical = resolveLiveCanonicalId(
      exp.purchaseId,
      identityById,
      "purchase",
    );
    if (canonical) addToListMap(liveExpensesByPurchase, canonical, exp);
  }

  const attachmentsByProduct = new Map<string, LiveAttachmentRow[]>();
  for (const att of domain.liveAttachments) {
    addToListMap(attachmentsByProduct, att.entityId, att);
  }

  const externalIdsByProduct = new Map<
    string,
    Array<{ source: string; kind: string; externalId: string }>
  >();
  for (const ext of domain.liveExternalIds) {
    addToListMap(externalIdsByProduct, ext.entityId, ext);
  }

  const locatorsByKey = new Map<string, LiveOrderLocatorRow[]>();
  for (const loc of domain.liveLocators) {
    addToListMap(locatorsByKey, loc.orderKey, loc);
  }

  return {
    livePurchaseById,
    liveProductById: new Map<string, LiveProductRow>(
      domain.liveProducts.map((p) => [p.id, p]),
    ),
    liveEmailById: new Map<string, LiveEmailRow>(
      mailData.liveEmails.map((e) => [e.id, e]),
    ),
    liveEmailByOrderMailId,
    acceptedLinksByEmail,
    observationsByEmail,
    observationsByPurchase,
    liveImageIds: new Set<string>(domain.liveImages.map((r) => r.id)),
    attachmentsByProduct,
    liveInventoryByShortcode: new Map<
      string,
      { id: string; shortcode: string; productId: string | null }
    >(domain.liveInventories.map((r) => [r.shortcode, r])),
    liveExpenseById: new Map<string, LiveExpenseRow>(
      domain.liveExpenses.map((e) => [e.id, e]),
    ),
    liveExpenseByShortcode: new Map<string, LiveExpenseRow>(
      domain.liveExpenses.map((e) => [e.shortcode, e]),
    ),
    liveExpensesByPurchase,
    externalIdsByProduct,
    locatorsByKey,
  };
}

async function loadLiveVerificationContext(
  database: ReturnType<typeof unwrapDb>,
  checkedRuns: readonly LoadedRunRow[],
  receipts: LoadedRunReceipts,
  refs: CollectedReferences,
): Promise<RunVerificationContext> {
  const mailData = await loadMailLinksAndObservations(
    database,
    checkedRuns,
    refs,
  );
  const { byId: identityById, byShortcode: identityByShortcode } =
    await loadCanonicalEntities(
      database,
      [...refs.entityIds],
      [...refs.entityShortcodes],
    );
  const classified = classifyCanonicalIds(identityById, refs.photoImageIds);
  const attachmentProductIds = collectProductAttachmentIds(
    receipts,
    refs,
    identityById,
    identityByShortcode,
  );
  for (const fact of refs.parsedProductFacts) {
    if (fact.fact.field !== "identifier") continue;
    const canonical = resolveLiveCanonicalId(
      fact.productId,
      identityById,
      "product",
    );
    if (canonical) refs.productIdsForExternalIds.add(canonical);
  }
  const domain = await loadLiveDomainTables(
    database,
    { ...classified, attachmentProductIds },
    refs,
  );
  await supplementReferencedIdentities(
    database,
    domain,
    identityById,
    identityByShortcode,
  );
  const lookups = buildVerificationLookups(mailData, domain, identityById);

  return {
    identityById,
    identityByShortcode,
    ...lookups,
    targetOutcomesByRun: groupBy(receipts.targetOutcomeRows, (r) => r.runId),
    transfersByRun: groupBy(receipts.transferRows, (r) => r.runId),
    commitsByRun: groupBy(receipts.commitOpRows, (r) => r.runId),
    photosByRun: groupBy(receipts.photoRows, (r) => r.runId),
    repairWritesByRun: groupBy(refs.parsedRepairWrites, (r) => r.runId),
    itemizationsByRun: groupBy(refs.parsedItemizations, (r) => r.receipt.runId),
    productFactsByRun: groupBy(refs.parsedProductFacts, (r) => r.runId),
    proposalsByRun: groupBy(receipts.repairProposalRows, (r) => r.runId),
    childCommitsByParent: groupBy(
      receipts.childReceiptRepairRows.flatMap((row) =>
        row.parentRunId !== null
          ? [
              {
                state: row.state,
                result: row.result,
                parentRunId: row.parentRunId,
              },
            ]
          : [],
      ),
      (row): string => row.parentRunId,
    ),
  };
}

function verifyCommitOps(
  ops: readonly { state: string; result: unknown }[],
  ctx: RunVerificationContext,
  options: { requireLinesAndSource: boolean },
): { targets: RunVerificationTarget[]; purchaseIds: Set<string> } {
  const targets: RunVerificationTarget[] = [];
  const purchaseIds = new Set<string>();
  for (const op of ops) {
    if (op.state !== "completed") {
      targets.push({ kind: "commit_purchase_import", verified: false });
      continue;
    }
    const parsed = commitResultSchema.safeParse(op.result);
    if (!parsed.success || parsed.data.items.length === 0) {
      targets.push({ kind: "commit_purchase_import", verified: false });
      continue;
    }
    for (const item of parsed.data.items) {
      const canonicalId = resolveCanonicalShortcode(
        item.purchaseId,
        ctx.identityByShortcode,
        ctx.identityById,
        "purchase",
      );
      const livePurchase = canonicalId
        ? ctx.livePurchaseById.get(canonicalId)
        : undefined;
      let verified =
        SETTLED_COMMIT_OUTCOMES.has(item.outcome) &&
        canonicalId !== null &&
        livePurchase !== undefined;
      if (verified && canonicalId && options.requireLinesAndSource) {
        const hasLines =
          (ctx.liveExpensesByPurchase.get(canonicalId)?.length ?? 0) > 0;
        const hasSource = ctx.observationsByPurchase.has(canonicalId);
        verified = hasLines && hasSource;
      }
      if (verified && canonicalId) purchaseIds.add(canonicalId);
      targets.push({ kind: "commit_purchase_import", verified });
    }
  }
  return { targets, purchaseIds };
}

function verifyGenericOutcome(
  row: TargetOutcomeRow,
  ctx: RunVerificationContext,
): RunVerificationTarget {
  const settled = targetSettled({
    state: row.state,
    outcome: row.outcome,
    completedAt: row.targetCompletedAt,
    warning: row.warning,
  });
  if (!settled) return { kind: "target_outcome", verified: false };

  const canonicalId = resolveLiveCanonicalId(
    row.targetEntityId,
    ctx.identityById,
    row.targetEntityKind ?? undefined,
  );
  if (!canonicalId) return { kind: "target_outcome", verified: false };

  const isSkip = row.state !== "completed";
  if (row.targetEntityKind === "purchase") {
    const live = ctx.livePurchaseById.get(canonicalId);
    if (!live) return { kind: "target_outcome", verified: false };
    if (isSkip && (row.diff === null || row.diff === undefined)) {
      return { kind: "target_outcome", verified: true };
    }
    return {
      kind: "target_outcome",
      verified: diffMatchesLiveRecord(row.diff, live, PURCHASE_DIFF_FIELDS),
    };
  }
  if (row.targetEntityKind === "product") {
    const live = ctx.liveProductById.get(canonicalId);
    if (!live) return { kind: "target_outcome", verified: false };
    if (isSkip && (row.diff === null || row.diff === undefined)) {
      return { kind: "target_outcome", verified: true };
    }
    return {
      kind: "target_outcome",
      verified: diffMatchesLiveRecord(row.diff, live, PRODUCT_DIFF_FIELDS),
    };
  }
  return { kind: "target_outcome", verified: true };
}

function verifyProductFact(
  entry: ProductResearchFactRecord,
  ctx: RunVerificationContext,
): RunVerificationTarget {
  const canonicalId = resolveLiveCanonicalId(
    entry.productId,
    ctx.identityById,
    "product",
  );
  const live = canonicalId ? ctx.liveProductById.get(canonicalId) : undefined;
  if (!canonicalId || !live) {
    return { kind: "product_research_fact", verified: false };
  }
  const { field, value } = entry.fact;
  if (field === "brand") {
    if (!hasText(entry.after)) {
      return { kind: "product_research_fact", verified: false };
    }
    const expectedBrand = resolveLiveCanonicalId(
      entry.after,
      ctx.identityById,
      "vendor",
    );
    const liveBrand = resolveLiveCanonicalId(
      live.brandId,
      ctx.identityById,
      "vendor",
    );
    return {
      kind: "product_research_fact",
      verified: expectedBrand !== null && liveBrand === expectedBrand,
    };
  }
  if (field === "category") {
    return {
      kind: "product_research_fact",
      verified: hasText(entry.after) && live.categoryId === entry.after,
    };
  }
  if (field === "model" || field === "size" || field === "color") {
    const expected = entry.after ?? (typeof value === "string" ? value : null);
    return {
      kind: "product_research_fact",
      verified: hasText(expected) && live[field] === expected,
    };
  }
  const key = identifierFactValueSchema.safeParse(value);
  if (!key.success) return { kind: "product_research_fact", verified: false };
  if (hasText(entry.after) && key.data.externalId !== entry.after) {
    return { kind: "product_research_fact", verified: false };
  }
  const rows = ctx.externalIdsByProduct.get(canonicalId) ?? [];
  const matched = rows.some(
    (item) =>
      item.source === key.data.source &&
      item.kind === key.data.kind &&
      item.externalId === key.data.externalId,
  );
  return { kind: "product_research_fact", verified: matched };
}

function verifyPhotoRunImage(
  photo: PhotoRunImageRow,
  ctx: RunVerificationContext,
): RunVerificationTarget {
  if (!targetSettled(photo)) {
    return { kind: "photo_run_image", verified: false };
  }
  if (photo.outcome === "skipped") {
    return { kind: "photo_run_image", verified: true };
  }
  if (photo.outcome !== "attached") {
    return { kind: "photo_run_image", verified: false };
  }
  if (!ctx.liveImageIds.has(photo.imageId)) {
    return { kind: "photo_run_image", verified: false };
  }
  const canonicalProductId = resolveCanonicalShortcode(
    photo.commitReceipt?.productId,
    ctx.identityByShortcode,
    ctx.identityById,
    "product",
  );
  const expectedPurpose = photo.commitReceipt?.purpose;
  if (!canonicalProductId || !hasText(expectedPurpose)) {
    return { kind: "photo_run_image", verified: false };
  }
  const attachments = ctx.attachmentsByProduct.get(canonicalProductId) ?? [];
  const attachedWithPurpose = attachments.some(
    (att) => att.imageId === photo.imageId && att.purpose === expectedPurpose,
  );
  if (!attachedWithPurpose) {
    return { kind: "photo_run_image", verified: false };
  }
  const inventoryCode = photo.commitReceipt?.inventoryId;
  if (isNonEmptyText(inventoryCode)) {
    const liveInv = ctx.liveInventoryByShortcode.get(inventoryCode);
    const invProductId = resolveLiveCanonicalId(
      liveInv?.productId,
      ctx.identityById,
      "product",
    );
    if (!liveInv || invProductId !== canonicalProductId) {
      return { kind: "photo_run_image", verified: false };
    }
  }
  return { kind: "photo_run_image", verified: true };
}

function lineSignature(name: string | null, costCents: number | null): string {
  return `${name ?? ""}\u0000${costCents === null ? "null" : String(costCents)}`;
}

function importedLinesMatchLive(
  savedLines: readonly { name: string | null; cost: number | null }[],
  savedTotal: number | null,
  liveExpenses: readonly LiveExpenseRow[],
): boolean {
  if (liveExpenses.length === 0) return false;
  if (savedLines.length > 0) {
    if (liveExpenses.length !== savedLines.length) return false;
    const expectedSigs = savedLines
      .map((line) =>
        lineSignature(
          line.name,
          line.cost === null ? null : Math.round(line.cost * 100),
        ),
      )
      .sort();
    const actualSigs = liveExpenses
      .map((exp) =>
        lineSignature(exp.name, exp.cost === null ? null : Number(exp.cost)),
      )
      .sort();
    for (let i = 0; i < expectedSigs.length; i += 1) {
      if (expectedSigs[i] !== actualSigs[i]) return false;
    }
  }
  if (savedTotal !== null) {
    const hasPriced = liveExpenses.some((exp) => exp.cost !== null);
    if (!hasPriced) return false;
    const actualTotalCents = liveExpenses.reduce(
      (sum, exp) => sum + (exp.cost === null ? 0 : Number(exp.cost)),
      0,
    );
    if (actualTotalCents !== Math.round(savedTotal * 100)) return false;
  }
  return true;
}

function resolveImportedMailPurchases(
  runId: string,
  emailId: string,
  committedPurchaseIds: ReadonlySet<string>,
  ctx: RunVerificationContext,
): string[] | null {
  const emailObs = ctx.observationsByEmail.get(emailId) ?? [];
  const runObs = emailObs.filter((obs) => obs.runId === runId);
  if (runObs.length > 0) {
    const resolved = new Set<string>();
    for (const obs of runObs) {
      const canonical = resolveLiveCanonicalId(
        obs.purchaseId,
        ctx.identityById,
        "purchase",
      );
      if (!canonical || !ctx.livePurchaseById.has(canonical)) return null;
      resolved.add(canonical);
    }
    return [...resolved];
  }
  const accepted = [...new Set(ctx.acceptedLinksByEmail.get(emailId) ?? [])];
  if (committedPurchaseIds.size > 0) {
    const intersection = accepted.filter((id) => committedPurchaseIds.has(id));
    return intersection.length > 0 ? intersection : null;
  }
  return accepted.length > 0 ? accepted : null;
}

function verifyLinkedMailPurchases(
  emailId: string,
  savedPurchases: readonly { orderId: string | null; vendor: string | null }[],
  shipmentCode: string | undefined,
  ctx: RunVerificationContext,
): boolean {
  if (shipmentCode) {
    const liveShipment = resolveCanonicalShortcode(
      shipmentCode,
      ctx.identityByShortcode,
      ctx.identityById,
      "shipment",
    );
    if (!liveShipment) return false;
  }
  const linkedIds = new Set<string>(
    ctx.acceptedLinksByEmail.get(emailId) ?? [],
  );
  for (const obs of ctx.observationsByEmail.get(emailId) ?? []) {
    const canonical = resolveLiveCanonicalId(
      obs.purchaseId,
      ctx.identityById,
      "purchase",
    );
    if (canonical && ctx.livePurchaseById.has(canonical)) {
      linkedIds.add(canonical);
    }
  }
  if (savedPurchases.length === 0) {
    return linkedIds.size > 0 || Boolean(shipmentCode);
  }
  const liveLinked = [...linkedIds]
    .map((id) => ctx.livePurchaseById.get(id))
    .filter((p): p is LivePurchaseRow => p !== undefined);
  const used = new Set<string>();
  for (const expected of savedPurchases) {
    const match = liveLinked.find(
      (candidate) =>
        !used.has(candidate.id) &&
        valuesMatch(candidate.orderId, expected.orderId) &&
        valuesMatch(candidate.vendorName, expected.vendor),
    );
    if (!match) return false;
    used.add(match.id);
  }
  return true;
}

function verifyMailOutcomeReceipt(
  runId: string,
  emailId: string,
  receipt: TargetOutcomeRow,
  committedPurchaseIds: ReadonlySet<string>,
  ctx: RunVerificationContext,
): RunVerificationTarget {
  const settled = targetSettled({
    state: receipt.state,
    outcome: receipt.outcome,
    completedAt: receipt.targetCompletedAt,
    warning: receipt.warning,
  });
  const liveMail = ctx.liveEmailById.get(emailId);
  if (!settled || !liveMail) return { kind: "target_outcome", verified: false };

  const parsedJudgment = mailImportOutcome.safeParse(receipt.mailJudgment);
  if (!parsedJudgment.success) {
    return { kind: "target_outcome", verified: false };
  }
  const judgment = parsedJudgment.data;
  if (judgment.kind === "unresolved") {
    return { kind: "target_outcome", verified: false };
  }
  if (judgment.kind === "unrelated") {
    return {
      kind: "target_outcome",
      verified:
        liveMail.status === "excluded" || liveMail.status === "completed",
    };
  }
  if (liveMail.status !== "completed") {
    return { kind: "target_outcome", verified: false };
  }
  if (judgment.kind === "imported") {
    const purchaseIds = resolveImportedMailPurchases(
      runId,
      emailId,
      committedPurchaseIds,
      ctx,
    );
    if (!purchaseIds) return { kind: "target_outcome", verified: false };
    const expenses = purchaseIds.flatMap(
      (id) => ctx.liveExpensesByPurchase.get(id) ?? [],
    );
    return {
      kind: "target_outcome",
      verified: importedLinesMatchLive(
        judgment.lines,
        judgment.total,
        expenses,
      ),
    };
  }
  return {
    kind: "target_outcome",
    verified: verifyLinkedMailPurchases(
      emailId,
      judgment.purchases,
      judgment.shipmentId,
      ctx,
    ),
  };
}

function verifyMailImportRun(
  row: LoadedRunRow,
  ctx: RunVerificationContext,
): RunVerificationTarget[] {
  const outcomes: RunVerificationTarget[] = [];
  const commitCheck = verifyCommitOps(ctx.commitsByRun[row.id] ?? [], ctx, {
    requireLinesAndSource: true,
  });
  outcomes.push(...commitCheck.targets);

  const newestByEmail = new Map<string, TargetOutcomeRow>();
  const rawOutcomes = [...(ctx.targetOutcomesByRun[row.id] ?? [])].sort(
    (a, b) => {
      const diff =
        (b.completedAt?.getTime() ?? 0) - (a.completedAt?.getTime() ?? 0);
      return diff !== 0 ? diff : b.id.localeCompare(a.id);
    },
  );
  for (const receipt of rawOutcomes) {
    if (receipt.targetEntityKind !== "email" || !receipt.targetEntityId) {
      outcomes.push(verifyGenericOutcome(receipt, ctx));
      continue;
    }
    if (!newestByEmail.has(receipt.targetEntityId)) {
      newestByEmail.set(receipt.targetEntityId, receipt);
    }
  }

  // Admitted roster uses `Email.orderMailId`; map each admitted source to its live `Email.id`.
  const transferred = transferredOrderMailIdsFor(
    ctx.transfersByRun[row.id] ?? [],
  );
  const parsedInput = mailInputSourcesSchema.safeParse(row.input);
  if (parsedInput.success) {
    for (const source of parsedInput.data.sources) {
      if (transferred.has(source.orderMailId)) continue;
      const liveMail = ctx.liveEmailByOrderMailId.get(source.orderMailId);
      const checksumMatches =
        !source.checksum || liveMail?.checksum === source.checksum;
      if (!liveMail || !checksumMatches || !newestByEmail.has(liveMail.id)) {
        outcomes.push({ kind: "mail_admitted_source", verified: false });
      }
    }
  }

  for (const [emailId, receipt] of newestByEmail) {
    outcomes.push(
      verifyMailOutcomeReceipt(
        row.id,
        emailId,
        receipt,
        commitCheck.purchaseIds,
        ctx,
      ),
    );
  }
  return outcomes;
}

function verifyFileImportRun(
  row: LoadedRunRow,
  ctx: RunVerificationContext,
): RunVerificationTarget[] {
  const commitCheck = verifyCommitOps(ctx.commitsByRun[row.id] ?? [], ctx, {
    requireLinesAndSource: true,
  });
  return [
    ...commitCheck.targets,
    ...(ctx.targetOutcomesByRun[row.id] ?? []).map((receipt) =>
      verifyGenericOutcome(receipt, ctx),
    ),
  ];
}

function resolveRepairedExpense(
  write: RepairWriteRecord,
  canonicalPurchaseId: string,
  ctx: RunVerificationContext,
): LiveExpenseRow | null {
  const exp = write.line?.expenseId
    ? ctx.liveExpenseById.get(write.line.expenseId)
    : isNonEmptyText(write.undo?.expenseShortcode)
      ? ctx.liveExpenseByShortcode.get(write.undo.expenseShortcode)
      : undefined;
  if (!exp) return null;
  const expPurchase = resolveLiveCanonicalId(
    exp.purchaseId,
    ctx.identityById,
    "purchase",
  );
  return expPurchase === canonicalPurchaseId ? exp : null;
}

function expectedRepairProductId(
  write: RepairWriteRecord,
  ctx: RunVerificationContext,
): string | null {
  if (isUuid(write.undo?.after?.productId)) {
    return resolveLiveCanonicalId(
      write.undo.after.productId,
      ctx.identityById,
      "product",
    );
  }
  return resolveCanonicalShortcode(
    write.undo?.productShortcode,
    ctx.identityByShortcode,
    ctx.identityById,
    "product",
  );
}

function verifyFillFromBilling(
  write: RepairWriteRecord,
  canonicalPurchaseId: string,
  ctx: RunVerificationContext,
): boolean {
  const exp = resolveRepairedExpense(write, canonicalPurchaseId, ctx);
  if (!exp) return false;
  const after = write.undo?.after;
  const expectedName = after?.name;
  if (hasText(expectedName) && exp.name !== expectedName) return false;
  const rawBasis = after?.lineBasis;
  const expectedBasis = isNonEmptyText(rawBasis) ? rawBasis : "item_line";
  if (exp.lineBasis !== expectedBasis) return false;
  if (
    isUuid(after?.productId) ||
    isNonEmptyText(write.undo?.productShortcode)
  ) {
    const expectedProduct = expectedRepairProductId(write, ctx);
    const liveProduct = resolveLiveCanonicalId(
      exp.productId,
      ctx.identityById,
      "product",
    );
    if (!expectedProduct || liveProduct !== expectedProduct) return false;
  }
  return true;
}

function verifySaveOrderPage(
  runRow: LoadedRunRow,
  write: RepairWriteRecord,
  livePurchase: LivePurchaseRow,
  ctx: RunVerificationContext,
): boolean {
  const after = write.undo?.after;
  if (!after) return false;
  if (hasText(after.orderId) && livePurchase.orderId !== after.orderId) {
    return false;
  }
  const orderKey = write.undo?.orderKey;
  const expectedUrl = after.locatorDetailUrl;
  if (!isNonEmptyText(orderKey) || !isNonEmptyText(expectedUrl)) return false;

  const expectedVendor = resolveLiveCanonicalId(
    write.undo?.vendorId ?? livePurchase.vendorId,
    ctx.identityById,
    "vendor",
  );
  const rawLocatorPurchaseId = after.locatorPurchaseId;
  const expectedLocatorPurchase = hasText(rawLocatorPurchaseId)
    ? resolveLiveCanonicalId(rawLocatorPurchaseId, ctx.identityById, "purchase")
    : null;
  if (hasText(rawLocatorPurchaseId) && !expectedLocatorPurchase) {
    return false;
  }
  const expectedLocatorOrderId = after.locatorOrderId;

  const candidates = ctx.locatorsByKey.get(orderKey) ?? [];
  return candidates.some((loc) => {
    if (runRow.ledgerPartyId && loc.ledgerPartyId !== runRow.ledgerPartyId) {
      return false;
    }
    const locVendor = resolveLiveCanonicalId(
      loc.vendorId,
      ctx.identityById,
      "vendor",
    );
    if (expectedVendor && locVendor !== expectedVendor) return false;
    if (loc.detailUrl !== expectedUrl || loc.verifiedAt === null) return false;
    if (
      hasText(expectedLocatorOrderId) &&
      loc.orderId !== expectedLocatorOrderId
    ) {
      return false;
    }
    if (expectedLocatorPurchase) {
      const locPurchase = resolveLiveCanonicalId(
        loc.purchaseId,
        ctx.identityById,
        "purchase",
      );
      if (locPurchase !== expectedLocatorPurchase) return false;
    }
    return true;
  });
}

function verifyLinkProducts(
  write: RepairWriteRecord,
  canonicalPurchaseId: string,
  ctx: RunVerificationContext,
): boolean {
  const exp = resolveRepairedExpense(write, canonicalPurchaseId, ctx);
  if (!exp) return false;
  const expectedProduct = expectedRepairProductId(write, ctx);
  const liveProduct = resolveLiveCanonicalId(
    exp.productId,
    ctx.identityById,
    "product",
  );
  if (!expectedProduct || liveProduct !== expectedProduct) return false;
  const after = write.undo?.after;
  if (
    after?.productQuantity !== undefined &&
    after.productQuantity !== null &&
    !valuesMatch(exp.productQuantity, after.productQuantity)
  ) {
    return false;
  }
  if (
    after?.productQuantityUnit !== undefined &&
    after.productQuantityUnit !== null &&
    exp.productQuantityUnit !== after.productQuantityUnit
  ) {
    return false;
  }
  return true;
}

function verifySaveProductCover(
  write: RepairWriteRecord,
  ctx: RunVerificationContext,
): boolean {
  const canonicalProdId = resolveCanonicalShortcode(
    write.undo?.productShortcode,
    ctx.identityByShortcode,
    ctx.identityById,
    "product",
  );
  if (!canonicalProdId || !ctx.liveProductById.has(canonicalProdId)) {
    return false;
  }
  const canonicalImageId = resolveCanonicalShortcode(
    write.undo?.attachedImageShortcode,
    ctx.identityByShortcode,
    ctx.identityById,
    "image",
  );
  if (!canonicalImageId || !ctx.liveImageIds.has(canonicalImageId)) {
    return false;
  }
  const attachments = ctx.attachmentsByProduct.get(canonicalProdId) ?? [];
  return attachments.some((att) => att.imageId === canonicalImageId);
}

function verifyRepairWrite(
  runRow: LoadedRunRow,
  write: RepairWriteRecord,
  ctx: RunVerificationContext,
): RunVerificationTarget {
  if (write.kind === "save_product_cover") {
    return {
      kind: "repair_write",
      verified: verifySaveProductCover(write, ctx),
    };
  }
  const canonicalPurchaseId = resolveLiveCanonicalId(
    write.purchaseId,
    ctx.identityById,
    "purchase",
  );
  const livePurchase = canonicalPurchaseId
    ? ctx.livePurchaseById.get(canonicalPurchaseId)
    : undefined;
  if (!canonicalPurchaseId || !livePurchase) {
    return { kind: "repair_write", verified: false };
  }
  if (write.kind === "fill_from_billing") {
    return {
      kind: "repair_write",
      verified: verifyFillFromBilling(write, canonicalPurchaseId, ctx),
    };
  }
  if (write.kind === "save_order_page") {
    return {
      kind: "repair_write",
      verified: verifySaveOrderPage(runRow, write, livePurchase, ctx),
    };
  }
  return {
    kind: "repair_write",
    verified: verifyLinkProducts(write, canonicalPurchaseId, ctx),
  };
}

function verifyPurchaseRepairRun(
  row: LoadedRunRow,
  ctx: RunVerificationContext,
): RunVerificationTarget[] {
  const outcomes: RunVerificationTarget[] = [];
  for (const { write } of ctx.repairWritesByRun[row.id] ?? []) {
    outcomes.push(verifyRepairWrite(row, write, ctx));
  }
  for (const { purchaseId, receipt } of ctx.itemizationsByRun[row.id] ?? []) {
    const canonicalPurchaseId = resolveLiveCanonicalId(
      purchaseId,
      ctx.identityById,
      "purchase",
    );
    const allExpensesLive =
      canonicalPurchaseId !== null &&
      ctx.livePurchaseById.has(canonicalPurchaseId) &&
      receipt.createdExpenseIds.length > 0 &&
      receipt.createdExpenseIds.every((expId) => {
        const exp = ctx.liveExpenseById.get(expId);
        if (!exp) return false;
        const expPurchase = resolveLiveCanonicalId(
          exp.purchaseId,
          ctx.identityById,
          "purchase",
        );
        return expPurchase === canonicalPurchaseId;
      });
    outcomes.push({ kind: "itemization", verified: allExpensesLive });
  }
  for (const fact of ctx.productFactsByRun[row.id] ?? []) {
    outcomes.push(verifyProductFact(fact, ctx));
  }
  const childCommitCheck = verifyCommitOps(
    ctx.childCommitsByParent[row.id] ?? [],
    ctx,
    { requireLinesAndSource: true },
  );
  outcomes.push(...childCommitCheck.targets);
  for (const proposal of ctx.proposalsByRun[row.id] ?? []) {
    if (proposal.status !== "applied") continue;
    const purchaseOk =
      proposal.purchaseId === null ||
      resolveLiveCanonicalId(
        proposal.purchaseId,
        ctx.identityById,
        "purchase",
      ) !== null;
    const productOk =
      proposal.productId === null ||
      resolveLiveCanonicalId(
        proposal.productId,
        ctx.identityById,
        "product",
      ) !== null;
    outcomes.push({
      kind: "repair_proposal",
      verified: purchaseOk && productOk,
    });
  }
  for (const receipt of ctx.targetOutcomesByRun[row.id] ?? []) {
    outcomes.push(verifyGenericOutcome(receipt, ctx));
  }
  return outcomes;
}

function verifyRunOutcomes(
  row: LoadedRunRow,
  ctx: RunVerificationContext,
): RunVerificationTarget[] {
  switch (row.purpose) {
    case "photo_inventory":
      return (ctx.photosByRun[row.id] ?? []).map((photo) =>
        verifyPhotoRunImage(photo, ctx),
      );
    case "mail_import":
      return verifyMailImportRun(row, ctx);
    case "file_import":
      return verifyFileImportRun(row, ctx);
    case "purchase_repair":
      return verifyPurchaseRepairRun(row, ctx);
    case "product_enrichment":
      return [
        ...(ctx.targetOutcomesByRun[row.id] ?? []).map((receipt) =>
          verifyGenericOutcome(receipt, ctx),
        ),
        ...(ctx.productFactsByRun[row.id] ?? []).map((fact) =>
          verifyProductFact(fact, ctx),
        ),
      ];
    case "purchase_validation":
      return (ctx.targetOutcomesByRun[row.id] ?? []).map((receipt) =>
        verifyGenericOutcome(receipt, ctx),
      );
    default:
      return [];
  }
}

async function loadRunQualityRecords(
  db: Database | DrizzleTransaction,
  ids: readonly string[],
) {
  if (!ids.length) return [];
  const database = unwrapDb(db);
  const runs = await database
    .select({
      id: run.id,
      shortcode: run.shortcode,
      actorName: run.actorName,
      status: run.status,
      purpose: run.purpose,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      retiredAt: run.retiredAt,
      ledgerPartyId: run.ledgerPartyId,
      input: run.input,
    })
    .from(run)
    .where(and(notDeleted(run), sql`${run.id} = ANY(${uuidArrayParam(ids)})`));

  const checkedRuns = runs.filter(
    (row) =>
      row.status === "completed" &&
      row.retiredAt === null &&
      isCheckedRunPurpose(row.purpose),
  );
  if (!checkedRuns.length) {
    return runs.map((row) => ({
      ...row,
      outcomes: [] as RunVerificationTarget[],
    }));
  }

  const receipts = await loadRunReceipts(database, checkedRuns);
  const refs = collectReceiptReferences(checkedRuns, receipts);
  const ctx = await loadLiveVerificationContext(
    database,
    checkedRuns,
    receipts,
    refs,
  );
  const checkedSet = new Set(checkedRuns.map((row) => row.id));
  return runs.map((row) => ({
    ...row,
    outcomes: checkedSet.has(row.id) ? verifyRunOutcomes(row, ctx) : [],
  }));
}
