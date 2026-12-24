import { entitySchema } from "@cubby/schemas/entity";
import { retainedMailContent } from "@cubby/schemas/mailbox-research";
import { runPurpose, runStatus } from "@cubby/schemas/run-fields";
import { ENDED_RUN_STATUSES } from "@cubby/schemas/run-work-progress";
import { and, asc, eq, isNull, isNotNull, or, sql } from "drizzle-orm";
import { z } from "zod";

import { PURCHASE_AGENT_TURN_FEATURE } from "~/domains/run/server/repo/run-work-retirement";
import {
  buildCaptureSearchText,
  extractEmailCaptureEvidence,
  putShipmentCaptureContent,
} from "~/domains/shipment/server/repo/capture-content-storage";
import { RAW_RETAINING_ANSWER_FEATURES } from "~/server/ai/policy/answer-raw";
import {
  aiUsageRaw as u,
  aiUsageRawDay,
  aiUsageRawMetricsSql,
} from "~/server/ai/repo/ai-usage-aggregation";
import type { Database } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  aiUsage,
  appSettings,
  shipmentSourceCapture,
} from "~/server/db/schema";
import type { ObjectBlobStorage } from "~/server/generic/blob-storage/repo/blob-storage";

const DAY_MS = 24 * 60 * 60 * 1000;

const EPHEMERAL_ANSWER_RETENTION_DAYS = 30;
const AI_USAGE_RAW_RETENTION_DAYS = 14;
/** Non-image Answers keep `raw` this long; nothing reads it after the call. */
const ANSWER_RAW_RETENTION_DAYS = 7;
/** Ended Runs' `claim_next_work` results drop their Email copy after this. */
const CLAIM_RESULT_RETENTION_DAYS = 14;
/** Completed Runs' mail handling receipts are pruned after this; failed/cancelled keep 30d for retry safety. */
const COMPLETED_MAIL_HANDLING_RECEIPT_RETENTION_DAYS = 14;
const ENDED_MAIL_HANDLING_RECEIPT_RETENTION_DAYS = 30;
/** Superseded classification observations are pruned after this. */
const CLASSIFICATION_OBSERVATION_RETENTION_DAYS = 14;
const MAIL_DISCOVERY_INPUT_RETENTION_DAYS = 7;
/** Documented 14-day checkpoint retention window for ended mail_discovery progress (ADR 0034). */
const MAIL_DISCOVERY_PROGRESS_RETENTION_DAYS = 14;
const FAILED_MAIL_DISCOVERY_INPUT_RETENTION_DAYS = 30;
const FAILED_AI_REFRESH_INPUT_RETENTION_DAYS = 30;
/** Transient display progress (`liveProgress`, `progressHistory`) on ended Runs. */
const ENDED_RUN_LIVE_PROGRESS_RETENTION_DAYS = 14;

/**
 * Bulky checkpoint and transient coordination keys stripped from ended
 * `mail_discovery` `Run.progress` while preserving summary/provenance fields
 * so `mailboxDiscoveryProgress.safeParse` continues to pass.
 */
const MAIL_DISCOVERY_COMPACT_PROGRESS_KEYS = [
  "page",
  "admissionRecovery",
  "databaseRetry",
  "slotYield",
  "historyPause",
  "admissionRequestedAt",
  "fundingWaitUntil",
  "fundingReleasedAt",
  "memberRequestedAt",
] as const;

/** A Run evicted mid-turn replays its stored model turn instead of paying again. */
const AGENT_TURN_ANSWER_RETENTION_DAYS = 7;

const RETIRED_ANSWER_FEATURES = ["entity.embedding"] as const;

// Random UUID for the rolling keyset cursor of `pruneSupersededClassificationObservations`.
const OBSERVATION_PRUNE_CURSOR_SETTINGS_ID =
  "9f3e7b14-6d2a-4c81-a5d3-8e4b19c0f726";
const observationPruneCursorSchema = z.object({
  createdAt: z.string(),
  id: z.uuid(),
});
type ObservationPruneCursor = z.infer<typeof observationPruneCursorSchema>;

async function readObservationPruneCursor(
  db: Database,
): Promise<ObservationPruneCursor | null> {
  const [row] = await getDb(db)
    .select({ metadata: appSettings.metadata })
    .from(appSettings)
    .where(eq(appSettings.id, OBSERVATION_PRUNE_CURSOR_SETTINGS_ID))
    .limit(1);
  const parsed = observationPruneCursorSchema.safeParse(row?.metadata);
  return parsed.success ? parsed.data : null;
}

async function writeObservationPruneCursor(
  db: Database,
  cursor: ObservationPruneCursor | null,
): Promise<void> {
  const metadata: Record<string, string> = cursor
    ? { createdAt: cursor.createdAt, id: cursor.id }
    : {};
  await getDb(db)
    .insert(appSettings)
    .values({ id: OBSERVATION_PRUNE_CURSOR_SETTINGS_ID, metadata })
    .onConflictDoUpdate({
      target: appSettings.id,
      set: { metadata, updatedAt: new Date() },
    });
}

const rawRetainingAnswerFeaturesSql = sql.join(
  RAW_RETAINING_ANSWER_FEATURES.map((value) =>
    sql.raw(`'${value.replaceAll("'", "''")}'`),
  ),
  sql`, `,
);

/** Wall-clock budget one retention page spends looping batches. */
const RETENTION_PAGE_BUDGET_MS = 5_000;

export type RetentionBatchOutcome = {
  affected: number;
  more: boolean;
};

/** Retention drains one phase at a time, in this order. */
export type MachineryRetentionPhase =
  | "answers"
  | "answerRaw"
  | "aiUsage"
  | "runInputs"
  | "runProgress"
  | "runLiveProgress"
  | "runOperations"
  | "mailHandlingReceipts"
  | "emailClassificationObservations"
  | "shipmentSourceCaptures";

export type MachineryRetentionCursor = {
  phase: MachineryRetentionPhase;
};

type RetentionCounts = {
  answersPruned: number;
  answerRawCleared: number;
  aiUsageRolledUp: number;
  runInputsStripped: number;
  runProgressCompacted: number;
  runLiveProgressCleared: number;
  runOperationsCompacted: number;
  mailHandlingReceiptsPruned: number;
  classificationObservationsPruned: number;
  shipmentCapturesOffloaded: number;
};

const EMPTY_RETENTION_COUNTS: RetentionCounts = {
  answersPruned: 0,
  answerRawCleared: 0,
  aiUsageRolledUp: 0,
  runInputsStripped: 0,
  runProgressCompacted: 0,
  runLiveProgressCleared: 0,
  runOperationsCompacted: 0,
  mailHandlingReceiptsPruned: 0,
  classificationObservationsPruned: 0,
  shipmentCapturesOffloaded: 0,
};

export type MachineryRetentionPage = RetentionCounts & {
  /** Where the next page resumes; null once every phase has drained. */
  cursor: MachineryRetentionCursor | null;
  more: boolean;
};

/**
 * Prune retired Answer features (entity.embedding, legacy:*), and expired
 * agent turns and ephemeral semantic-query cache rows.
 */
export async function pruneRetiredAndEphemeralAnswers(
  db: Database,
  options: { now?: Date; batchSize?: number } = {},
): Promise<RetentionBatchOutcome> {
  const now = options.now ?? new Date();
  const batchSize = options.batchSize ?? 1_000;
  const cutoff = new Date(
    now.getTime() - EPHEMERAL_ANSWER_RETENTION_DAYS * DAY_MS,
  );
  const turnCutoff = new Date(
    now.getTime() - AGENT_TURN_ANSWER_RETENTION_DAYS * DAY_MS,
  );
  const { rows } = await getDb(db).execute<{ affected: number }>(sql`
    WITH doomed AS (
      SELECT a."inputHash"
      FROM "Answer" a
      WHERE a.feature = ANY(${textArrayParam(RETIRED_ANSWER_FEATURES)})
        OR a.feature LIKE ${"legacy:%"}
        OR (a.feature = ${"semantic-query"} AND a."createdAt" < ${cutoff})
        OR (a.feature = ${PURCHASE_AGENT_TURN_FEATURE} AND a."createdAt" < ${turnCutoff})
      LIMIT ${batchSize}
      FOR UPDATE OF a SKIP LOCKED
    ),
    removed AS (
      DELETE FROM "Answer" a
      USING doomed d
      WHERE a."inputHash" = d."inputHash"
      RETURNING a."inputHash"
    )
    SELECT count(*)::int AS affected FROM removed
  `);
  const affected = rows[0]?.affected ?? 0;
  return { affected, more: affected >= batchSize };
}

/**
 * Atomically roll one batch of AiUsage rows older than the raw retention window
 * into AiUsageDailyRollup and delete those raw rows.
 */
export async function rollupOldAiUsage(
  db: Database,
  options: { now?: Date; retentionDays?: number; batchSize?: number } = {},
): Promise<RetentionBatchOutcome> {
  const now = options.now ?? new Date();
  const retentionDays = options.retentionDays ?? AI_USAGE_RAW_RETENTION_DAYS;
  const batchSize = options.batchSize ?? 5_000;
  const cutoff = new Date(now.getTime() - retentionDays * DAY_MS);
  const day = aiUsageRawDay;
  const columns = sql`
    day, feature, provider, model, operation, "jobKind",
    "cacheStatus", "applicationCacheStatus", transport,
    "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens",
    "standardCost", "chargedCost", "standardUnpricedCount", "chargedUnpricedCount",
    savings, "comparedCalls", "callCount", "failedWithoutUsageCount",
    "billingReasons", "splitInput", "splitCacheWrite", "splitCacheRead",
    "splitOutput", "unsplitCost", "unsplitCount", "savedPlan",
    "savedSubscriberCredit", "savedCache", "savedDiscount", "durationMs"
  `;

  const { rows } = await getDb(db).execute<{ affected: number }>(sql`
    WITH picked AS (
      SELECT id
      FROM ${aiUsage}
      WHERE "createdAt" < ${cutoff}
      ORDER BY "createdAt", id
      LIMIT ${batchSize}
      FOR UPDATE SKIP LOCKED
    ),
    removed AS (
      DELETE FROM ${aiUsage} u
      USING picked p
      WHERE u.id = p.id
      RETURNING u.*
    ),
    aggregated AS (
      SELECT
        to_char(${day}, 'YYYY-MM-DD') AS day,
        ${u.feature},
        ${u.provider},
        ${u.model},
        ${u.operation},
        coalesce(${u.jobKind}, '') AS "jobKind",
        coalesce(${u.cacheStatus}, '') AS "cacheStatus",
        coalesce(${u.applicationCacheStatus}, '') AS "applicationCacheStatus",
        ${u.transport},
        ${aiUsageRawMetricsSql("rollup")}
      FROM removed u
      GROUP BY
        to_char(${day}, 'YYYY-MM-DD'),
        ${u.feature},
        ${u.provider},
        ${u.model},
        ${u.operation},
        coalesce(${u.jobKind}, ''),
        coalesce(${u.cacheStatus}, ''),
        coalesce(${u.applicationCacheStatus}, ''),
        ${u.transport}
    ),
    upserted AS (
      INSERT INTO "AiUsageDailyRollup" (${columns})
      SELECT ${columns} FROM aggregated
      ON CONFLICT (
        day, feature, provider, model, operation, "jobKind",
        "cacheStatus", "applicationCacheStatus", transport
      ) DO UPDATE SET
        "inputTokens" = "AiUsageDailyRollup"."inputTokens" + EXCLUDED."inputTokens",
        "outputTokens" = "AiUsageDailyRollup"."outputTokens" + EXCLUDED."outputTokens",
        "cacheReadTokens" = "AiUsageDailyRollup"."cacheReadTokens" + EXCLUDED."cacheReadTokens",
        "cacheWriteTokens" = "AiUsageDailyRollup"."cacheWriteTokens" + EXCLUDED."cacheWriteTokens",
        "standardCost" = "AiUsageDailyRollup"."standardCost" + EXCLUDED."standardCost",
        "chargedCost" = "AiUsageDailyRollup"."chargedCost" + EXCLUDED."chargedCost",
        "standardUnpricedCount" = "AiUsageDailyRollup"."standardUnpricedCount" + EXCLUDED."standardUnpricedCount",
        "chargedUnpricedCount" = "AiUsageDailyRollup"."chargedUnpricedCount" + EXCLUDED."chargedUnpricedCount",
        savings = "AiUsageDailyRollup".savings + EXCLUDED.savings,
        "comparedCalls" = "AiUsageDailyRollup"."comparedCalls" + EXCLUDED."comparedCalls",
        "callCount" = "AiUsageDailyRollup"."callCount" + EXCLUDED."callCount",
        "failedWithoutUsageCount" = "AiUsageDailyRollup"."failedWithoutUsageCount" + EXCLUDED."failedWithoutUsageCount",
        "billingReasons" = coalesce(
          (
            SELECT jsonb_agg(DISTINCT r ORDER BY r)
            FROM jsonb_array_elements_text(
              "AiUsageDailyRollup"."billingReasons" || EXCLUDED."billingReasons"
            ) AS r
          ),
          '[]'::jsonb
        ),
        "splitInput" = "AiUsageDailyRollup"."splitInput" + EXCLUDED."splitInput",
        "splitCacheWrite" = "AiUsageDailyRollup"."splitCacheWrite" + EXCLUDED."splitCacheWrite",
        "splitCacheRead" = "AiUsageDailyRollup"."splitCacheRead" + EXCLUDED."splitCacheRead",
        "splitOutput" = "AiUsageDailyRollup"."splitOutput" + EXCLUDED."splitOutput",
        "unsplitCost" = "AiUsageDailyRollup"."unsplitCost" + EXCLUDED."unsplitCost",
        "unsplitCount" = "AiUsageDailyRollup"."unsplitCount" + EXCLUDED."unsplitCount",
        "savedPlan" = "AiUsageDailyRollup"."savedPlan" + EXCLUDED."savedPlan",
        "savedSubscriberCredit" = "AiUsageDailyRollup"."savedSubscriberCredit" + EXCLUDED."savedSubscriberCredit",
        "savedCache" = "AiUsageDailyRollup"."savedCache" + EXCLUDED."savedCache",
        "savedDiscount" = "AiUsageDailyRollup"."savedDiscount" + EXCLUDED."savedDiscount",
        "durationMs" = "AiUsageDailyRollup"."durationMs" + EXCLUDED."durationMs"
    )
    SELECT count(*)::int AS affected FROM removed
  `);
  const affected = rows[0]?.affected ?? 0;
  return { affected, more: affected >= batchSize };
}

/**
 * Strip bulky JSONB input payloads from completed mail_discovery (>7d),
 * failed mail_discovery (>30d), and failed/cancelled ai_refresh (>30d) Runs
 * while retaining the lightweight Run rows and mail_import sources intact.
 */
export async function stripOldRunInputs(
  db: Database,
  options: { now?: Date; batchSize?: number } = {},
): Promise<RetentionBatchOutcome> {
  const now = options.now ?? new Date();
  const batchSize = options.batchSize ?? 1_000;
  const discoveryCutoff = new Date(
    now.getTime() - MAIL_DISCOVERY_INPUT_RETENTION_DAYS * DAY_MS,
  );
  const failedDiscoveryCutoff = new Date(
    now.getTime() - FAILED_MAIL_DISCOVERY_INPUT_RETENTION_DAYS * DAY_MS,
  );
  const failedRefreshCutoff = new Date(
    now.getTime() - FAILED_AI_REFRESH_INPUT_RETENTION_DAYS * DAY_MS,
  );
  const { rows } = await getDb(db).execute<{ affected: number }>(sql`
    WITH targets AS (
      SELECT r.id
      FROM "Run" r
      WHERE r.input IS NOT NULL
        AND (
          (
            r.purpose = ${runPurpose.enum.mail_discovery}
            AND (
              (
                r.status = ${runStatus.enum.completed}
                AND coalesce(r."endedAt", r."createdAt") < ${discoveryCutoff}
              )
              OR (
                r.status = ${runStatus.enum.failed}
                AND coalesce(r."endedAt", r."createdAt") < ${failedDiscoveryCutoff}
              )
            )
            AND NOT EXISTS (
              SELECT 1
              FROM "Run" succ
              WHERE succ."predecessorRunId" = r.id
                AND ${notDeleted("succ")}
                AND succ."retiredAt" IS NULL
                AND NOT (succ.status = ANY(${textArrayParam(ENDED_RUN_STATUSES)}))
            )
          )
          OR (
            r.purpose = ${runPurpose.enum.ai_refresh}
            AND r.status = ANY(${textArrayParam([runStatus.enum.failed, runStatus.enum.cancelled])})
            AND coalesce(r."endedAt", r."createdAt") < ${failedRefreshCutoff}
          )
        )
      LIMIT ${batchSize}
      FOR UPDATE OF r SKIP LOCKED
    ),
    stripped AS (
      UPDATE "Run" r
      SET input = NULL
      FROM targets t
      WHERE r.id = t.id
      RETURNING r.id
    )
    SELECT count(*)::int AS affected FROM stripped
  `);
  const affected = rows[0]?.affected ?? 0;
  return { affected, more: affected >= batchSize };
}

/**
 * Compact bulky `page` and transient coordination keys from ended
 * `mail_discovery` `Run.progress` rows older than the retention window while
 * keeping lightweight summary and provenance counters intact.
 */
export async function compactFinishedMailDiscoveryProgress(
  db: Database,
  options: { now?: Date; batchSize?: number } = {},
): Promise<RetentionBatchOutcome> {
  const now = options.now ?? new Date();
  const batchSize = options.batchSize ?? 1_000;
  const discoveryCutoff = new Date(
    now.getTime() - MAIL_DISCOVERY_PROGRESS_RETENTION_DAYS * DAY_MS,
  );
  const compactKeys = textArrayParam(MAIL_DISCOVERY_COMPACT_PROGRESS_KEYS);
  const { rows } = await getDb(db).execute<{ affected: number }>(sql`
    WITH targets AS (
      SELECT id
      FROM "Run"
      WHERE purpose = ${runPurpose.enum.mail_discovery}
        AND status = ANY(${textArrayParam(ENDED_RUN_STATUSES)})
        AND coalesce("endedAt", "createdAt") < ${discoveryCutoff}
        AND progress IS NOT NULL
        AND jsonb_typeof(progress) = 'object'
        AND progress ?| ${compactKeys}
      LIMIT ${batchSize}
      FOR UPDATE SKIP LOCKED
    ),
    compacted AS (
      UPDATE "Run" r
      SET progress = r.progress - ${compactKeys}
      FROM targets t
      WHERE r.id = t.id
      RETURNING r.id
    )
    SELECT count(*)::int AS affected FROM compacted
  `);
  const affected = rows[0]?.affected ?? 0;
  return { affected, more: affected >= batchSize };
}

/**
 * Clear transient live display telemetry (`progressHistory`, and `liveProgress`
 * when it does not carry a final `work` sample used by file-import readers) on
 * ended Runs older than the retention window while preserving replay identity
 * (`progressEventIds`) and summary `progress`.
 */
async function clearEndedRunLiveProgress(
  db: Database,
  options: { now?: Date; batchSize?: number } = {},
): Promise<RetentionBatchOutcome> {
  const now = options.now ?? new Date();
  const batchSize = options.batchSize ?? 1_000;
  const cutoff = new Date(
    now.getTime() - ENDED_RUN_LIVE_PROGRESS_RETENTION_DAYS * DAY_MS,
  );
  const { rows } = await getDb(db).execute<{ affected: number }>(sql`
    WITH targets AS (
      SELECT id
      FROM "Run"
      WHERE status = ANY(${textArrayParam(ENDED_RUN_STATUSES)})
        AND coalesce("endedAt", "createdAt") < ${cutoff}
        AND (
          "progressHistory" IS NOT NULL
          OR (
            "liveProgress" IS NOT NULL
            AND NOT ("liveProgress" ? 'work')
          )
        )
      LIMIT ${batchSize}
      FOR UPDATE SKIP LOCKED
    ),
    cleared AS (
      UPDATE "Run" r
      SET
        "progressHistory" = NULL,
        "liveProgress" = CASE
          WHEN r."liveProgress" IS NOT NULL AND r."liveProgress" ? 'work'
            THEN r."liveProgress"
          ELSE NULL
        END
      FROM targets t
      WHERE r.id = t.id
      RETURNING r.id
    )
    SELECT count(*)::int AS affected FROM cleared
  `);
  const affected = rows[0]?.affected ?? 0;
  return { affected, more: affected >= batchSize };
}

/**
 * Offload legacy `ShipmentSourceCapture.originalContent` email payloads to R2,
 * populate compact `extractedEvidence` + normalized `searchText`, and clear
 * `originalContent` from Postgres. Self-terminates once all rows are drained.
 */
async function offloadLegacyShipmentSourceCaptures(
  db: Database,
  options: { batchSize?: number; storage?: ObjectBlobStorage } = {},
): Promise<RetentionBatchOutcome> {
  const batchSize = options.batchSize ?? 50;
  const database = getDb(db);
  const candidates = await database
    .select({
      id: shipmentSourceCapture.id,
      checksum: shipmentSourceCapture.checksum,
      source: shipmentSourceCapture.source,
      originalContent: shipmentSourceCapture.originalContent,
      contentObjectKey: shipmentSourceCapture.contentObjectKey,
      extractedEvidence: shipmentSourceCapture.extractedEvidence,
    })
    .from(shipmentSourceCapture)
    .where(
      or(
        isNotNull(shipmentSourceCapture.originalContent),
        isNull(shipmentSourceCapture.searchText),
      ),
    )
    .orderBy(
      asc(shipmentSourceCapture.createdAt),
      asc(shipmentSourceCapture.id),
    )
    .limit(batchSize);

  let affected = 0;
  for (const row of candidates) {
    let contentObjectKey = row.contentObjectKey;
    let extractedEvidence = row.extractedEvidence;
    if (row.originalContent !== null) {
      const parsed = retainedMailContent.parse({
        snippet: row.originalContent.snippet ?? null,
        bodyText: row.originalContent.bodyText ?? null,
        bodyHtml: row.originalContent.bodyHtml ?? null,
        ...(row.originalContent.headers !== undefined && {
          headers: row.originalContent.headers,
        }),
        ...(row.originalContent.labelIds !== undefined && {
          labelIds: row.originalContent.labelIds,
        }),
      });
      if (!contentObjectKey) {
        contentObjectKey = await putShipmentCaptureContent(
          parsed,
          options.storage,
        );
      }
      if (!extractedEvidence) {
        extractedEvidence = extractEmailCaptureEvidence(parsed);
      }
    }
    const sourceFields = {
      content: "content" in row.source ? row.source.content : null,
      url: "url" in row.source ? row.source.url : null,
    };
    const searchText = buildCaptureSearchText(sourceFields, extractedEvidence);
    const updated = await database
      .update(shipmentSourceCapture)
      .set({
        contentObjectKey,
        extractedEvidence,
        searchText,
        originalContent: null,
      })
      .where(
        and(
          eq(shipmentSourceCapture.id, row.id),
          or(
            isNotNull(shipmentSourceCapture.originalContent),
            isNull(shipmentSourceCapture.searchText),
          ),
        ),
      )
      .returning({ id: shipmentSourceCapture.id });
    affected += updated.length;
  }
  return { affected, more: candidates.length >= batchSize };
}

/**
 * Clear `raw` from Answers older than a week whose feature has no `raw`
 * reader; image cost attribution keeps its features' payloads.
 */
async function clearUnreadAnswerRaw(
  db: Database,
  options: { now?: Date; batchSize?: number } = {},
): Promise<RetentionBatchOutcome> {
  const now = options.now ?? new Date();
  const batchSize = options.batchSize ?? 1_000;
  const cutoff = new Date(now.getTime() - ANSWER_RAW_RETENTION_DAYS * DAY_MS);
  const { rows } = await getDb(db).execute<{ affected: number }>(sql`
    WITH doomed AS (
      SELECT a."inputHash"
      FROM "Answer" a
      WHERE a.raw IS NOT NULL
        AND a.feature NOT IN (${rawRetainingAnswerFeaturesSql})
        AND a."createdAt" < ${cutoff}
      ORDER BY a."createdAt" ASC
      LIMIT ${batchSize}
      FOR UPDATE OF a SKIP LOCKED
    ),
    cleared AS (
      UPDATE "Answer" a
      SET raw = NULL
      FROM doomed d
      WHERE a."inputHash" = d."inputHash"
      RETURNING a."inputHash"
    )
    SELECT count(*)::int AS affected FROM cleared
  `);
  const affected = rows[0]?.affected ?? 0;
  return { affected, more: affected >= batchSize };
}

/**
 * The retained shape of an ended Run's Email claim: what the attempt,
 * membership and import-run readers match on (`kind`, `evidenceVersion`, the
 * Email's mailbox/message/checksum, the sender Vendor id) plus small scalars.
 * The Email read copy and the claim-time catalog context are dropped; only a
 * live claim's write-scope check (`pi-write-scope.ts`) reads those.
 */
const compactClaimResult = (result: ReturnType<typeof sql>) => sql`
  jsonb_strip_nulls(jsonb_build_object(
    'kind', ${result}->'kind',
    'evidenceVersion', ${result}->'evidenceVersion',
    'runId', ${result}->'runId',
    'remaining', ${result}->'remaining',
    'readError', ${result}->'readError',
    'email', CASE WHEN jsonb_typeof(${result}->'email') = 'object' THEN jsonb_build_object(
      'mailboxId', ${result}->'email'->'mailboxId',
      'messageId', ${result}->'email'->'messageId',
      'checksum', ${result}->'email'->'checksum') END,
    'known', CASE WHEN jsonb_typeof(${result}->'known'->'senderVendor') = 'object' THEN jsonb_build_object(
      'senderVendor', jsonb_build_object('id', ${result}->'known'->'senderVendor'->'id')) END
  ))`;

/**
 * Delete legacy `execution_authorization` RunOperations, then compact the
 * Email claims of Runs that ended over two weeks ago.
 */
async function compactEndedRunOperations(
  db: Database,
  options: { now?: Date; batchSize?: number } = {},
): Promise<RetentionBatchOutcome> {
  const now = options.now ?? new Date();
  const batchSize = options.batchSize ?? 500;
  const cutoff = new Date(now.getTime() - CLAIM_RESULT_RETENTION_DAYS * DAY_MS);
  const { rows: removed } = await getDb(db).execute<{ affected: number }>(sql`
    WITH doomed AS (
      SELECT o.id FROM "RunOperation" o
      WHERE o.kind = 'execution_authorization'
      LIMIT ${batchSize}
      FOR UPDATE OF o SKIP LOCKED
    ),
    removed AS (
      DELETE FROM "RunOperation" o USING doomed d WHERE o.id = d.id RETURNING o.id
    )
    SELECT count(*)::int AS affected FROM removed
  `);
  const deleted = removed[0]?.affected ?? 0;
  if (deleted >= batchSize) return { affected: deleted, more: true };
  const compact = compactClaimResult(sql`o.result`);
  const { rows } = await getDb(db).execute<{ affected: number }>(sql`
    WITH targets AS (
      SELECT o.id, ${compact} AS compacted
      FROM "RunOperation" o
      JOIN "Run" r ON r.id = o."runId"
      WHERE o.kind = 'claim_next_work'
        AND jsonb_typeof(o.result) = 'object'
        AND o.result->>'kind' = ${entitySchema.enum.email}
        AND r.status = ANY(${textArrayParam(ENDED_RUN_STATUSES)})
        AND coalesce(r."endedAt", r."createdAt") < ${cutoff}
        AND o.result IS DISTINCT FROM ${compact}
      LIMIT ${batchSize - deleted}
      FOR UPDATE OF o SKIP LOCKED
    ),
    compacted AS (
      UPDATE "RunOperation" o
      SET result = t.compacted
      FROM targets t
      WHERE o.id = t.id
      RETURNING o.id
    )
    SELECT count(*)::int AS affected FROM compacted
  `);
  const affected = deleted + (rows[0]?.affected ?? 0);
  return { affected, more: affected >= batchSize };
}

/**
 * Delete mail handling receipts of completed Runs after 14 days and
 * non-completed ended Runs (failed/cancelled/needs_review) after 30 days so
 * retryable Runs keep their dedup receipts through the retry window.
 */
async function pruneEndedMailHandlingReceipts(
  db: Database,
  options: { now?: Date; batchSize?: number } = {},
): Promise<RetentionBatchOutcome> {
  const now = options.now ?? new Date();
  const batchSize = options.batchSize ?? 1_000;
  const completedCutoff = new Date(
    now.getTime() - COMPLETED_MAIL_HANDLING_RECEIPT_RETENTION_DAYS * DAY_MS,
  );
  const endedCutoff = new Date(
    now.getTime() - ENDED_MAIL_HANDLING_RECEIPT_RETENTION_DAYS * DAY_MS,
  );
  const { rows } = await getDb(db).execute<{ affected: number }>(sql`
    WITH doomed AS (
      SELECT m.id
      FROM "MailHandlingReceipt" m
      JOIN "Run" r ON r.id = m."runId"
      WHERE (
          r.status = ${runStatus.enum.completed}
          AND coalesce(r."endedAt", r."createdAt") < ${completedCutoff}
        )
        OR (
          r.status = ANY(${textArrayParam(ENDED_RUN_STATUSES)})
          AND r.status <> ${runStatus.enum.completed}
          AND coalesce(r."endedAt", r."createdAt") < ${endedCutoff}
        )
      LIMIT ${batchSize}
      FOR UPDATE OF m SKIP LOCKED
    ),
    removed AS (
      DELETE FROM "MailHandlingReceipt" m USING doomed d WHERE m.id = d.id RETURNING m.id
    )
    SELECT count(*)::int AS affected FROM removed
  `);
  const affected = rows[0]?.affected ?? 0;
  return { affected, more: affected >= batchSize };
}

/**
 * Delete superseded classification observations older than 30 days. Kept:
 * each Email's latest observation, any observation of the Email's current
 * checksum (the review-conflict and reconcile reads), any observation of a
 * Run still in flight, and any a Decision (`subjectId`, `observationId`) or
 * retained handling receipt (`observationId`) names.
 */
/**
 * Delete superseded classification observations older than 14 days in bounded
 * `(createdAt, id)` keyset pages via `EmailClassificationObservation_createdAt_id_idx`.
 * Kept: each Email's latest observation, any observation of the Email's current
 * checksum (the review-conflict and reconcile reads), any observation of a
 * Run still in flight, and any a Decision (`subjectId`, `observationId`) or
 * retained handling receipt (`observationId`) names.
 *
 * A rolling cursor in `AppSettings` resumes across daily passes and wraps to
 * the beginning once it reaches `cutoff`, so a steady-state pass touches only
 * one bounded page while every eligible row is eventually pruned.
 */
async function pruneSupersededClassificationObservations(
  db: Database,
  options: { now?: Date; batchSize?: number } = {},
): Promise<RetentionBatchOutcome> {
  const now = options.now ?? new Date();
  const batchSize = options.batchSize ?? 1_000;
  const cutoff = new Date(
    now.getTime() - CLASSIFICATION_OBSERVATION_RETENTION_DAYS * DAY_MS,
  );
  const after = await readObservationPruneCursor(db);
  const { rows } = await getDb(db).execute<{
    affected: number;
    scanned: number;
    lastCreatedAt: string | null;
    lastId: string | null;
  }>(sql`
    WITH candidate_page AS MATERIALIZED (
      SELECT
        o.id,
        o."emailId",
        o.checksum,
        o."createdAt",
        o."runId",
        o."createdAt"::text AS "cursorCreatedAt"
      FROM "EmailClassificationObservation" o
      WHERE o."createdAt" < ${cutoff}
        ${after ? sql`AND (o."createdAt", o.id) > (${after.createdAt}::timestamp, ${after.id}::uuid)` : sql``}
      ORDER BY o."createdAt" ASC, o.id ASC
      LIMIT ${batchSize}
    ),
    stale AS (
      SELECT
        c.id,
        c."emailId",
        c."createdAt",
        c."runId",
        e."orderMailId"
      FROM candidate_page c
      JOIN "Email" e ON e.id = c."emailId"
      WHERE c.checksum IS DISTINCT FROM e.checksum
    ),
    doomed AS (
      SELECT o.id
      FROM stale s
      JOIN "EmailClassificationObservation" o ON o.id = s.id
      WHERE EXISTS (
          SELECT 1 FROM "EmailClassificationObservation" newer
          WHERE newer."emailId" = s."emailId"
            AND (newer."createdAt", newer.id) > (s."createdAt", s.id)
        )
        -- includes-deleted: a soft-deleted Run is no longer in flight.
        AND (s."runId" IS NULL OR EXISTS (
          SELECT 1 FROM "Run" r
          WHERE r.id = s."runId" AND r.status = ANY(${textArrayParam(ENDED_RUN_STATUSES)})
        ))
        AND NOT EXISTS (
          SELECT 1 FROM "Decision" d
          WHERE d.channel = ${"assignment"}
            AND d.subject IN (
              'email:' || s."emailId"::text,
              'mailOriginal:' || coalesce(s."orderMailId"::text, '')
            )
            AND jsonb_typeof(d.value) = 'object'
            AND (
              d.value->>'subjectId' = s.id::text
              OR d.value->>'observationId' = s.id::text
            )
        )
        AND NOT EXISTS (
          SELECT 1 FROM "Decision" d
          WHERE d.channel = ${"assignment"}
            AND d.field = 'reimport-purchase'
            AND d.kind = ${"set"}
            AND d.value->>'observationId' = s.id::text
        )
        AND NOT EXISTS (
          SELECT 1 FROM "MailHandlingReceipt" m
          WHERE m."runId" = s."runId"
            AND jsonb_typeof(m.receipt) = 'object'
            AND m.receipt->>'observationId' = s.id::text
        )
      FOR UPDATE OF o SKIP LOCKED
    ),
    removed AS (
      DELETE FROM "EmailClassificationObservation" o USING doomed d WHERE o.id = d.id RETURNING o.id
    )
    SELECT
      (SELECT count(*)::int FROM removed) AS affected,
      (SELECT count(*)::int FROM candidate_page) AS scanned,
      (SELECT "cursorCreatedAt" FROM candidate_page ORDER BY "createdAt" DESC, id DESC LIMIT 1) AS "lastCreatedAt",
      (SELECT id FROM candidate_page ORDER BY "createdAt" DESC, id DESC LIMIT 1) AS "lastId"
  `);
  const row = rows[0];
  const affected = row?.affected ?? 0;
  const scanned = row?.scanned ?? 0;
  const pageFull = scanned >= batchSize;
  const nextCursor =
    pageFull && row?.lastCreatedAt && row?.lastId
      ? { createdAt: row.lastCreatedAt, id: row.lastId }
      : null;
  await writeObservationPruneCursor(db, nextCursor);
  // Continue immediately while a page is actively pruning a backlog; stop after
  // one bounded page when nothing in the slice was prunable.
  return { affected, more: pageFull && affected > 0 };
}

/** Retention drains each phase before the next starts. */
const RETENTION_PHASES: readonly {
  phase: MachineryRetentionPhase;
  count: keyof RetentionCounts;
  batch: (db: Database, now: Date) => Promise<RetentionBatchOutcome>;
}[] = [
  {
    phase: "answers",
    count: "answersPruned",
    batch: (db, now) => pruneRetiredAndEphemeralAnswers(db, { now }),
  },
  {
    phase: "answerRaw",
    count: "answerRawCleared",
    batch: (db, now) => clearUnreadAnswerRaw(db, { now }),
  },
  {
    phase: "aiUsage",
    count: "aiUsageRolledUp",
    batch: (db, now) => rollupOldAiUsage(db, { now }),
  },
  {
    phase: "runInputs",
    count: "runInputsStripped",
    batch: (db, now) => stripOldRunInputs(db, { now }),
  },
  {
    phase: "runProgress",
    count: "runProgressCompacted",
    batch: (db, now) => compactFinishedMailDiscoveryProgress(db, { now }),
  },
  {
    phase: "runLiveProgress",
    count: "runLiveProgressCleared",
    batch: (db, now) => clearEndedRunLiveProgress(db, { now }),
  },
  {
    phase: "runOperations",
    count: "runOperationsCompacted",
    batch: (db, now) => compactEndedRunOperations(db, { now }),
  },
  {
    // Before observations: a pruned receipt releases the observation it names.
    phase: "mailHandlingReceipts",
    count: "mailHandlingReceiptsPruned",
    batch: (db, now) => pruneEndedMailHandlingReceipts(db, { now }),
  },
  {
    phase: "emailClassificationObservations",
    count: "classificationObservationsPruned",
    batch: (db, now) => pruneSupersededClassificationObservations(db, { now }),
  },
  {
    phase: "shipmentSourceCaptures",
    count: "shipmentCapturesOffloaded",
    batch: (db) => offloadLegacyShipmentSourceCaptures(db),
  },
];

/**
 * Run one bounded retention page across Answer, AiUsage, Run, RunOperation,
 * MailHandlingReceipt and EmailClassificationObservation:
 * batches of the cursor's phase loop until it drains (then the next phase
 * starts) or the wall-clock budget is spent. At least one batch always runs.
 * Without a cursor the page starts at the first phase.
 */
export async function runMachineryRetentionPage(
  db: Database,
  options: {
    now?: Date;
    cursor?: MachineryRetentionCursor | null;
    budgetMs?: number;
  } = {},
): Promise<MachineryRetentionPage> {
  const now = options.now ?? new Date();
  const deadline =
    performance.now() + (options.budgetMs ?? RETENTION_PAGE_BUDGET_MS);
  const counts: RetentionCounts = { ...EMPTY_RETENTION_COUNTS };
  let index = Math.max(
    0,
    RETENTION_PHASES.findIndex(
      (entry) => entry.phase === options.cursor?.phase,
    ),
  );
  do {
    const entry = RETENTION_PHASES[index]!;
    const outcome = await entry.batch(db, now);
    counts[entry.count] += outcome.affected;
    if (!outcome.more) {
      index += 1;
      if (index >= RETENTION_PHASES.length)
        return { ...counts, cursor: null, more: false };
    }
  } while (performance.now() < deadline);
  return {
    ...counts,
    cursor: { phase: RETENTION_PHASES[index]!.phase },
    more: true,
  };
}
