import { AI_USAGE_RAW_RETENTION_DAYS } from "@cubby/schemas/ai-cost";
import { imageProcessingJobState } from "@cubby/schemas/image-processing";
import {
  emailStatus,
  retainedMailContent,
  retainedMailClassificationWait,
} from "@cubby/schemas/mailbox-research";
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
import { aiUsage, shipmentSourceCapture } from "~/server/db/schema";
import { isHouseholdGateRefusal } from "~/server/errors/db-errors";
import type { ObjectBlobStorage } from "~/server/generic/blob-storage/repo/blob-storage";

const DAY_MS = 24 * 60 * 60 * 1000;
const utcTimestamp = (date: Date) => sql`${date.toISOString()}::timestamp`;

const EPHEMERAL_ANSWER_RETENTION_DAYS = 30;
/** Non-image Answers keep `raw` this long; nothing reads it after the call. */
const ANSWER_RAW_RETENTION_DAYS = 7;
/** Ended Runs' `claim_next_work`, `target_outcome` and transient operation results compact after this. */
const CLAIM_RESULT_RETENTION_DAYS = 14;
/** Completed Runs' mail handling receipts are pruned after this; failed/cancelled keep 30d for retry safety. */
const COMPLETED_MAIL_HANDLING_RECEIPT_RETENTION_DAYS = 14;
const ENDED_MAIL_HANDLING_RECEIPT_RETENTION_DAYS = 30;
/** Classification observations for superseded or ended/resolved mail are pruned/compacted after this. */
const CLASSIFICATION_OBSERVATION_RETENTION_DAYS = 14;
/** Non-receipt telemetry events on terminal ImageProcessingJobs are pruned after this. */
const IMAGE_PROCESSING_EVENT_RETENTION_DAYS = 30;
const MAIL_DISCOVERY_INPUT_RETENTION_DAYS = 7;
/** Documented 14-day checkpoint retention window for ended mail_discovery progress (ADR 0034). */
const MAIL_DISCOVERY_PROGRESS_RETENTION_DAYS = 14;
const FAILED_MAIL_DISCOVERY_INPUT_RETENTION_DAYS = 30;
const FAILED_AI_REFRESH_INPUT_RETENTION_DAYS = 30;
/** Transient display progress (`liveProgress`, `progressHistory`) on ended Runs. */
const ENDED_RUN_LIVE_PROGRESS_RETENTION_DAYS = 14;

/** Matches `CARRIER_FEED_REASON` in `mail-tracking-recovery.ts`. */
const CARRIER_FEED_REASON = "A carrier feed lists the household's packages.";

const NON_COMPLETED_ENDED_RUN_STATUSES = ENDED_RUN_STATUSES.filter(
  (status) => status !== runStatus.enum.completed,
);
const SETTLED_ENDED_RUN_STATUSES = ENDED_RUN_STATUSES.filter(
  (status) => status !== runStatus.enum.needs_review,
);
const TERMINAL_IMAGE_JOB_STATES = [
  imageProcessingJobState.enum.ready,
  imageProcessingJobState.enum.skipped,
  imageProcessingJobState.enum.failed,
] as const;

/**
 * Ended-Run operation kinds whose JSONB `result` is only read while a Run is
 * live (or never read after completion); clearing `result` to NULL preserves
 * row headers, state, operationId, timestamps, and FKs while reclaiming bloat.
 * Never includes `commit_purchase_import`, `browser.order_reading`,
 * `mail_extraction_attempt`, `repair_report`, `investigation_gmail_candidate`,
 * `public_product_research*`, `member_pi_*`, `member_session_evidence`, or
 * `__debug_event`.
 */
const CLEARABLE_ENDED_RUN_OPERATION_KINDS = [
  "prepare_purchase_import",
  "research_mail_scope",
  "research_mail_choice",
  "research_mail_page",
  "research_mail_continuation",
  "private_product_capture_navigation",
  "product_capture_evidence",
  "browser.order_claim",
  "browser.billing_reading",
  "browser.join",
  "run.browser",
  "offered_photo_page",
] as const;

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

/** A Run evicted mid-turn replays its stored model turn within minutes; keep 24h. */
const AGENT_TURN_ANSWER_RETENTION_DAYS = 1;

const RETIRED_ANSWER_FEATURES = ["entity.embedding"] as const;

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

export type ImageEventPruneCursor = {
  occurredAt: string;
  id: string;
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
  imageProcessingEventsPruned: number;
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
  imageProcessingEventsPruned: 0,
  shipmentCapturesOffloaded: 0,
};

export type MachineryRetentionPage = RetentionCounts & {
  /** Where the next page resumes; null once every phase has drained. */
  cursor: MachineryRetentionCursor | null;
  more: boolean;
  /** Per-phase errors captured when `continueOnError` is enabled. */
  failures: Array<{ phase: MachineryRetentionPhase; error: string }>;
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
        OR (a.feature = ${"semantic-query"} AND a."createdAt" < ${utcTimestamp(cutoff)})
        OR (a.feature = ${PURCHASE_AGENT_TURN_FEATURE} AND a."createdAt" < ${utcTimestamp(turnCutoff)})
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
      WHERE "createdAt" < ${utcTimestamp(cutoff)}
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
                AND coalesce(r."endedAt", r."createdAt") < ${utcTimestamp(discoveryCutoff)}
              )
              OR (
                r.status = ${runStatus.enum.failed}
                AND coalesce(r."endedAt", r."createdAt") < ${utcTimestamp(failedDiscoveryCutoff)}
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
            AND coalesce(r."endedAt", r."createdAt") < ${utcTimestamp(failedRefreshCutoff)}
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
        AND coalesce("endedAt", "createdAt") < ${utcTimestamp(discoveryCutoff)}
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
        AND coalesce("endedAt", "createdAt") < ${utcTimestamp(cutoff)}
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
        AND a."createdAt" < ${utcTimestamp(cutoff)}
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
 * The retained shape of an ended Run's claim: what the attempt,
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
    'pendingImages', ${result}->'pendingImages',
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
 * The retained shape of an ended Run's `target_outcome`: preserves `target`
 * header fields (replacing bulky `target.diff` with JSON `null` so
 * `runTargetOutcomeReceipt.safeParse` and generated columns stay valid) and
 * keeps `mailOutcome` byte-for-byte intact when present, while stripping any
 * extra transient top-level keys.
 */
const compactTargetOutcomeResult = (result: ReturnType<typeof sql>) => sql`
  CASE
    WHEN ${result} ? 'mailOutcome' AND jsonb_typeof(${result}->'mailOutcome') <> 'null' THEN
      jsonb_build_object(
        'target', jsonb_set(${result}->'target', '{diff}', 'null'::jsonb, true),
        'mailOutcome', ${result}->'mailOutcome'
      )
    ELSE
      jsonb_build_object(
        'target', jsonb_set(${result}->'target', '{diff}', 'null'::jsonb, true)
      )
  END`;

/**
 * Delete legacy `execution_authorization` RunOperations, then compact bulky
 * JSONB `result` payloads on ended Runs older than the retention window:
 * - `claim_next_work`: keep compact routing/matching headers, drop Email copy & catalog context
 * - `target_outcome`: strip `target.diff` & extra top-level blobs, keep `target` header & `mailOutcome`
 * - transient research/browser/prepare kinds: clear `result = NULL`, keep row headers & FKs.
 */
export async function compactEndedRunOperations(
  db: Database,
  options: { now?: Date; batchSize?: number } = {},
): Promise<RetentionBatchOutcome> {
  const now = options.now ?? new Date();
  const batchSize = options.batchSize ?? 500;
  const cutoff = new Date(now.getTime() - CLAIM_RESULT_RETENTION_DAYS * DAY_MS);
  const reviewCutoff = new Date(
    now.getTime() - ENDED_MAIL_HANDLING_RECEIPT_RETENTION_DAYS * DAY_MS,
  );
  const database = getDb(db);

  const { rows: removed } = await database.execute<{ affected: number }>(sql`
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
  let total = removed[0]?.affected ?? 0;
  if (total >= batchSize) return { affected: total, more: true };

  const compactClaim = compactClaimResult(sql`o.result`);
  const { rows: claimRows } = await database.execute<{ affected: number }>(sql`
    WITH targets AS (
      SELECT o.id, ${compactClaim} AS compacted
      FROM "RunOperation" o
      JOIN "Run" r ON r.id = o."runId"
      WHERE o.kind = 'claim_next_work'
        AND jsonb_typeof(o.result) = 'object'
        AND o.result ? ${"kind"}
        AND r.status = ANY(${textArrayParam(ENDED_RUN_STATUSES)})
        AND coalesce(r."endedAt", r."createdAt") < ${utcTimestamp(cutoff)}
        AND o.result IS DISTINCT FROM ${compactClaim}
      LIMIT ${batchSize - total}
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
  total += claimRows[0]?.affected ?? 0;
  if (total >= batchSize) return { affected: total, more: true };

  const compactOutcome = compactTargetOutcomeResult(sql`o.result`);
  const { rows: outcomeRows } = await database.execute<{
    affected: number;
  }>(sql`
    WITH targets AS (
      SELECT o.id, ${compactOutcome} AS compacted
      FROM "RunOperation" o
      JOIN "Run" r ON r.id = o."runId"
      WHERE o.kind = 'target_outcome'
        AND jsonb_typeof(o.result) = 'object'
        AND jsonb_typeof(o.result->'target') = 'object'
        AND r.status = ANY(${textArrayParam(ENDED_RUN_STATUSES)})
        AND coalesce(r."endedAt", r."createdAt") < ${utcTimestamp(cutoff)}
        AND o.result IS DISTINCT FROM ${compactOutcome}
      LIMIT ${batchSize - total}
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
  total += outcomeRows[0]?.affected ?? 0;
  if (total >= batchSize) return { affected: total, more: true };

  const { rows: clearedRows } = await database.execute<{
    affected: number;
  }>(sql`
    WITH targets AS (
      SELECT o.id
      FROM "RunOperation" o
      JOIN "Run" r ON r.id = o."runId"
      WHERE o.kind = ANY(${textArrayParam(CLEARABLE_ENDED_RUN_OPERATION_KINDS)})
        AND o.result IS NOT NULL
        AND (
          (
            r.status = ANY(${textArrayParam(SETTLED_ENDED_RUN_STATUSES)})
            AND coalesce(r."endedAt", r."createdAt") < ${utcTimestamp(cutoff)}
          )
          OR (
            r.status = ${runStatus.enum.needs_review}
            AND coalesce(r."endedAt", r."createdAt") < ${utcTimestamp(reviewCutoff)}
          )
        )
      LIMIT ${batchSize - total}
      FOR UPDATE OF o SKIP LOCKED
    ),
    cleared AS (
      UPDATE "RunOperation" o
      SET result = NULL
      FROM targets t
      WHERE o.id = t.id
      RETURNING o.id
    )
    SELECT count(*)::int AS affected FROM cleared
  `);
  total += clearedRows[0]?.affected ?? 0;
  return { affected: total, more: total >= batchSize };
}

/**
 * Delete mail handling receipts of completed Runs after 14 days and
 * non-completed ended or soft-deleted Runs after 30 days so retryable Runs
 * keep their dedup receipts through the retry window.
 */
export async function pruneEndedMailHandlingReceipts(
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
          AND coalesce(r."endedAt", r."createdAt") < ${utcTimestamp(completedCutoff)}
        )
        OR (
          (
            r.status = ANY(${textArrayParam(NON_COMPLETED_ENDED_RUN_STATUSES)})
            OR r."deletedAt" IS NOT NULL
          )
          AND coalesce(r."endedAt", r."deletedAt", r."createdAt") < ${utcTimestamp(endedCutoff)}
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
 * Prune classification observations older than 14 days for superseded history
 * (stale or same checksum) and ended/resolved mail, then strip bulky
 * `publication` JSONB from retained >14d observations on ended mail.
 *
 * Strictly preserved:
 * - all observations within 14 days
 * - observations of any Run still in flight
 * - latest/applied observations of active/open review mail (`pending`,
 *   `researching`, `unsettled`, `uncertain`, or unclassified)
 * - observations referenced by any assignment `Decision` (`subjectId`,
 *   `observationId`, `reimport-purchase`) or retained `MailHandlingReceipt`
 * - latest automated observation behind a member `resolution`
 *   (`emailReviewConflictSql`) and latest applied `unrelated` observation
 *   when `reconcile-email` compares against a holding Run or `target_outcome`
 * - carrier-feed release guards (`mail-tracking-recovery`) and active
 *   exception retry counters (`session-classification-read`).
 */
export async function pruneOldClassificationObservations(
  db: Database,
  options: { now?: Date; batchSize?: number } = {},
): Promise<RetentionBatchOutcome> {
  const now = options.now ?? new Date();
  const batchSize = options.batchSize ?? 1_000;
  const cutoff = new Date(
    now.getTime() - CLASSIFICATION_OBSERVATION_RETENTION_DAYS * DAY_MS,
  );
  const database = getDb(db);
  const { rows: removedRows } = await database.execute<{
    affected: number;
  }>(sql`
    WITH doomed AS (
      SELECT o.id
      FROM "EmailClassificationObservation" o
      JOIN "Email" e ON e.id = o."emailId"
      WHERE o."createdAt" < ${utcTimestamp(cutoff)}
        -- includes-deleted: a soft-deleted Run is no longer in flight.
        AND (o."runId" IS NULL OR EXISTS (
          SELECT 1 FROM "Run" r
          WHERE r.id = o."runId"
            AND (
              r.status = ANY(${textArrayParam(ENDED_RUN_STATUSES)})
              OR r."deletedAt" IS NOT NULL
            )
        ))
        AND (
          (
            EXISTS (
              SELECT 1 FROM "EmailClassificationObservation" newer
              WHERE newer."emailId" = o."emailId"
                AND (newer."createdAt", newer.id) > (o."createdAt", o.id)
            )
            AND (
              o.checksum IS DISTINCT FROM e.checksum
              OR o.application = ${"observed"}
              OR EXISTS (
                SELECT 1 FROM "EmailClassificationObservation" newer_applied
                WHERE newer_applied."emailId" = o."emailId"
                  AND newer_applied.application IN (${"applied"}, ${"unverified"})
                  AND newer_applied.checksum IS NOT DISTINCT FROM e.checksum
                  AND (newer_applied."createdAt", newer_applied.id) > (o."createdAt", o.id)
              )
            )
          )
          OR (
            (
              e."deletedAt" IS NOT NULL
              OR e.status IN (${emailStatus.enum.deleted}, ${emailStatus.enum.excluded})
              OR (
                e.status = ${emailStatus.enum.completed}
                AND e.classification IS NOT NULL
                AND e.classification <> ${"uncertain"}
              )
            )
            AND NOT (
              o.checksum IS NOT DISTINCT FROM e.checksum
              AND e."classificationStage" IS NOT DISTINCT FROM ${"resolution"}
              AND o.stage IS NOT NULL
              AND o.stage IN (${"rule"}, ${"decision_model"}, ${"model"})
              AND NOT EXISTS (
                SELECT 1 FROM "EmailClassificationObservation" newer_auto
                WHERE newer_auto."emailId" = o."emailId"
                  AND newer_auto.checksum IS NOT DISTINCT FROM e.checksum
                  AND newer_auto.stage IN (${"rule"}, ${"decision_model"}, ${"model"})
                  AND (newer_auto."createdAt", newer_auto.id) > (o."createdAt", o.id)
              )
            )
            AND NOT (
              o.checksum IS NOT DISTINCT FROM e.checksum
              AND o.application = ${"applied"}
              AND e.classification IS NOT DISTINCT FROM ${"unrelated"}
              AND (
                e."runId" IS NOT NULL
                OR EXISTS (
                  SELECT 1 FROM "RunOperation" ro
                  WHERE ro.kind = ${"target_outcome"}
                    AND ro."hasMailOutcome" = true
                    AND ro."targetEntityId" = e.id
                )
              )
              AND NOT EXISTS (
                SELECT 1 FROM "EmailClassificationObservation" newer_applied
                WHERE newer_applied."emailId" = o."emailId"
                  AND newer_applied.application = ${"applied"}
                  AND newer_applied.checksum IS NOT DISTINCT FROM e.checksum
                  AND (newer_applied."createdAt", newer_applied.id) > (o."createdAt", o.id)
              )
            )
          )
        )
        AND NOT (
          o.checksum IS NOT DISTINCT FROM e.checksum
          AND o.stage IS NOT DISTINCT FROM ${"rule"}
          AND o.reason IS NOT DISTINCT FROM ${CARRIER_FEED_REASON}
          AND e.classification IS DISTINCT FROM ${"related"}
          AND e."structuredSignals"->>'carrierFeed' IS NOT NULL
        )
        AND NOT (
          o.checksum IS NOT DISTINCT FROM e.checksum
          AND o.stage IS NOT DISTINCT FROM ${"model"}
          AND (
            starts_with(coalesce(e."classificationReason", ''), ${"Isolated classification exception: "})
            OR e."classificationReason" IS NOT DISTINCT FROM ${retainedMailClassificationWait.invalid_evidence}
          )
        )
        AND NOT EXISTS (
          SELECT 1 FROM "Decision" d
          WHERE d.channel = ${"assignment"}
            AND d.subject IN (
              'email:' || o."emailId"::text,
              'mailOriginal:' || coalesce(e."orderMailId"::text, '')
            )
            AND jsonb_typeof(d.value) = 'object'
            AND (
              d.value->>'subjectId' = o.id::text
              OR d.value->>'observationId' = o.id::text
            )
        )
        AND NOT EXISTS (
          SELECT 1 FROM "Decision" d
          WHERE d.channel = ${"assignment"}
            AND d.field = 'reimport-purchase'
            AND d.kind = ${"set"}
            AND d.value->>'observationId' = o.id::text
        )
        AND NOT EXISTS (
          SELECT 1 FROM "MailHandlingReceipt" m
          WHERE m."runId" = o."runId"
            AND jsonb_typeof(m.receipt) = 'object'
            AND m.receipt->>'observationId' = o.id::text
        )
      LIMIT ${batchSize}
      FOR UPDATE OF o SKIP LOCKED
    ),
    removed AS (
      DELETE FROM "EmailClassificationObservation" o USING doomed d WHERE o.id = d.id RETURNING o.id
    )
    SELECT count(*)::int AS affected FROM removed
  `);
  const deleted = removedRows[0]?.affected ?? 0;
  if (deleted >= batchSize) return { affected: deleted, more: true };

  // Strip unused bulky `publication` JSONB on retained >14d observations of ended mail.
  const { rows: compactedRows } = await database.execute<{
    affected: number;
  }>(sql`
    WITH targets AS (
      SELECT o.id
      FROM "EmailClassificationObservation" o
      JOIN "Email" e ON e.id = o."emailId"
      WHERE o."createdAt" < ${utcTimestamp(cutoff)}
        AND o.publication IS NOT NULL
        -- includes-deleted: a soft-deleted Run is no longer in flight.
        AND (o."runId" IS NULL OR EXISTS (
          SELECT 1 FROM "Run" r
          WHERE r.id = o."runId"
            AND (
              r.status = ANY(${textArrayParam(ENDED_RUN_STATUSES)})
              OR r."deletedAt" IS NOT NULL
            )
        ))
        AND (
          e."deletedAt" IS NOT NULL
          OR e.status IN (${emailStatus.enum.deleted}, ${emailStatus.enum.excluded}, ${emailStatus.enum.completed})
        )
      LIMIT ${batchSize - deleted}
      FOR UPDATE OF o SKIP LOCKED
    ),
    compacted AS (
      UPDATE "EmailClassificationObservation" o
      SET publication = NULL
      FROM targets t
      WHERE o.id = t.id
      RETURNING o.id
    )
    SELECT count(*)::int AS affected FROM compacted
  `);
  const affected = deleted + (compactedRows[0]?.affected ?? 0);
  return { affected, more: affected >= batchSize };
}

/**
 * Keyset-paged pruning of `ImageProcessingEvent` rows older than 30 days on
 * terminal jobs (`ready`, `skipped`, `failed`), walking `ImageProcessingEvent_prune_idx`.
 * Always preserves:
 * - all `image.answer` rows
 * - the newest `execution.receipt` row per `(jobId, attemptId)`
 * - all events within 30 days and all events on non-terminal jobs.
 */
export async function pruneOldImageProcessingEvents(
  db: Database,
  options: {
    now?: Date;
    batchSize?: number;
    after?: ImageEventPruneCursor | null;
  } = {},
): Promise<
  RetentionBatchOutcome & { nextAfter: ImageEventPruneCursor | null }
> {
  const now = options.now ?? new Date();
  const batchSize = options.batchSize ?? 1_000;
  const cutoff = new Date(
    now.getTime() - IMAGE_PROCESSING_EVENT_RETENTION_DAYS * DAY_MS,
  );
  const after = options.after ?? null;
  const database = getDb(db);
  const { rows: scanned } = await database.execute<ImageEventPruneCursor>(sql`
    SELECT e.id::text AS id,
      to_char(e."occurredAt", 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "occurredAt"
    FROM "ImageProcessingEvent" e
    WHERE e.event <> 'image.answer'
      AND e."occurredAt" < ${utcTimestamp(cutoff)}
      ${after ? sql`AND (e."occurredAt", e.id) > (${after.occurredAt}::timestamp, ${after.id}::uuid)` : sql``}
    ORDER BY e."occurredAt" ASC, e.id ASC
    LIMIT ${batchSize + 1}
  `);
  const more = scanned.length > batchSize;
  const page = more ? scanned.slice(0, batchSize) : scanned;
  const nextAfter = more ? (page.at(-1) ?? null) : null;
  if (page.length === 0) return { affected: 0, more: false, nextAfter: null };

  const ids = page.map((row) => row.id);
  const { rows: removedRows } = await database.execute<{
    affected: number;
  }>(sql`
    WITH doomed AS (
      SELECT e.id
      FROM "ImageProcessingEvent" e
      JOIN LATERAL (
        SELECT 1 FROM "ImageProcessingJob" j
        WHERE j.id = e."jobId"
          AND j.state = ANY(${textArrayParam(TERMINAL_IMAGE_JOB_STATES)})
        LIMIT 1
      ) terminal_job ON true
      WHERE e.id = ANY(${textArrayParam(ids)}::uuid[])
        AND e."occurredAt" < ${utcTimestamp(cutoff)}
        AND e.event <> 'image.answer'
        AND (
          e.event <> 'execution.receipt'
          OR EXISTS (
            SELECT 1 FROM "ImageProcessingEvent" newer
            WHERE newer."jobId" = e."jobId"
              AND newer.event = 'execution.receipt'
              AND newer.details->>'id' = e.details->>'id'
              AND (newer."occurredAt", newer.id) > (e."occurredAt", e.id)
          )
        )
      FOR UPDATE OF e SKIP LOCKED
    ),
    removed AS (
      DELETE FROM "ImageProcessingEvent" e USING doomed d WHERE e.id = d.id RETURNING e.id
    )
    SELECT count(*)::int AS affected FROM removed
  `);
  const affected = removedRows[0]?.affected ?? 0;
  return { affected, more, nextAfter };
}

/** Retention drains each phase before the next starts. */
const RETENTION_PHASES = [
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
    batch: (db, now) => pruneOldClassificationObservations(db, { now }),
  },
  {
    phase: "imageProcessingEvents",
    count: "imageProcessingEventsPruned",
    batch: (db, now, imageEventsAfter) =>
      pruneOldImageProcessingEvents(db, { now, after: imageEventsAfter }),
  },
  {
    phase: "shipmentSourceCaptures",
    count: "shipmentCapturesOffloaded",
    batch: (db) => offloadLegacyShipmentSourceCaptures(db),
  },
] as const satisfies readonly {
  phase: string;
  count: keyof RetentionCounts;
  batch: (
    db: Database,
    now: Date,
    imageEventsAfter: ImageEventPruneCursor | null,
  ) => Promise<
    RetentionBatchOutcome & { nextAfter?: ImageEventPruneCursor | null }
  >;
}[];

const imageEventPruneCursorSchema = z.object({
  occurredAt: z.string(),
  id: z.uuid(),
});

export const machineryRetentionCursor = z.object({
  phase: z.enum(RETENTION_PHASES.map(({ phase }) => phase)),
  imageEventsAfter: imageEventPruneCursorSchema.nullable().optional(),
});
type MachineryRetentionCursor = z.output<typeof machineryRetentionCursor>;
export type MachineryRetentionPhase = MachineryRetentionCursor["phase"];

/** Return the next retention phase after `phase`, or null if it was the last. */
export function nextMachineryRetentionPhase(
  phase: MachineryRetentionPhase | null | undefined,
): MachineryRetentionPhase | null {
  if (!phase) return RETENTION_PHASES[1]?.phase ?? null;
  const index = RETENTION_PHASES.findIndex((entry) => entry.phase === phase);
  if (index < 0) return RETENTION_PHASES[0]?.phase ?? null;
  return RETENTION_PHASES[index + 1]?.phase ?? null;
}

/**
 * Run one bounded retention page across Answer, AiUsage, Run, RunOperation,
 * MailHandlingReceipt, EmailClassificationObservation, ImageProcessingEvent
 * and ShipmentSourceCapture: batches of the cursor's phase loop until it
 * drains (then the next phase starts) or the wall-clock budget is spent. At
 * least one batch always runs. Without a cursor the page starts at the first
 * phase. When `continueOnError` is true, a non-gate failure in one phase is
 * recorded and skipped so later phases never starve.
 */
export async function runMachineryRetentionPage(
  db: Database,
  options: {
    now?: Date;
    cursor?: MachineryRetentionCursor | null;
    budgetMs?: number;
    continueOnError?: boolean;
  } = {},
): Promise<MachineryRetentionPage> {
  const now = options.now ?? new Date();
  const deadline =
    performance.now() + (options.budgetMs ?? RETENTION_PAGE_BUDGET_MS);
  const counts: RetentionCounts = { ...EMPTY_RETENTION_COUNTS };
  const failures: Array<{ phase: MachineryRetentionPhase; error: string }> = [];
  let index = Math.max(
    0,
    RETENTION_PHASES.findIndex(
      (entry) => entry.phase === options.cursor?.phase,
    ),
  );
  let imageEventsAfter: ImageEventPruneCursor | null =
    options.cursor?.phase === "imageProcessingEvents"
      ? (options.cursor.imageEventsAfter ?? null)
      : null;
  do {
    const entry = RETENTION_PHASES[index]!;
    let outcome: RetentionBatchOutcome & {
      nextAfter?: ImageEventPruneCursor | null;
    };
    try {
      outcome = await entry.batch(db, now, imageEventsAfter);
    } catch (error) {
      if (isHouseholdGateRefusal(error) || !options.continueOnError)
        throw error;
      failures.push({
        phase: entry.phase,
        error: error instanceof Error ? error.message : String(error),
      });
      imageEventsAfter = null;
      index += 1;
      if (index >= RETENTION_PHASES.length)
        return { ...counts, cursor: null, more: false, failures };
      continue;
    }
    counts[entry.count] += outcome.affected;
    if (entry.phase === "imageProcessingEvents") {
      imageEventsAfter = outcome.nextAfter ?? null;
    }
    if (!outcome.more) {
      imageEventsAfter = null;
      index += 1;
      if (index >= RETENTION_PHASES.length)
        return { ...counts, cursor: null, more: false, failures };
    }
  } while (performance.now() < deadline);
  const nextPhase = RETENTION_PHASES[index]!.phase;
  return {
    ...counts,
    cursor: {
      phase: nextPhase,
      ...(nextPhase === "imageProcessingEvents" && imageEventsAfter
        ? { imageEventsAfter }
        : {}),
    },
    more: true,
    failures,
  };
}
