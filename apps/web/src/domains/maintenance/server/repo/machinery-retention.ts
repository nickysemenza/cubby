import type { R2Bucket } from "@cloudflare/workers-types";
import { AI_USAGE_RAW_RETENTION_DAYS } from "@cubby/schemas/ai-cost";
import { auditEntitySchema, auditLogActionSchema } from "@cubby/schemas/audit";
import { decisionChannel, decisionKind } from "@cubby/schemas/field-provenance";
import { imageProcessingJobState } from "@cubby/schemas/image-processing";
import {
  emailStatus,
  mailboxClassification,
  mailboxClassificationStage,
  retainedMailContent,
  retainedMailClassificationWait,
} from "@cubby/schemas/mailbox-research";
import { runPurpose, runStatus } from "@cubby/schemas/run-fields";
import { ENDED_RUN_STATUSES } from "@cubby/schemas/run-work-progress";
import { and, asc, eq, isNull, isNotNull, or, sql } from "drizzle-orm";
import { z } from "zod";

import { emailReviewConflictSql } from "~/domains/email/server/repo/email-sql";
import { withEmailEvidenceWrite } from "~/domains/purchase-import/server/repo/email-evidence-write-scope";
import {
  lockMailboxMessagesInCanonicalOrder,
  mailboxChecksumUpsertSql,
} from "~/domains/purchase-import/server/repo/gmail/mailbox-message";
import { PURCHASE_AGENT_TURN_FEATURE } from "~/domains/run/server/repo/run-work-retirement";
import {
  buildCaptureSearchText,
  extractEmailCaptureEvidence,
  putShipmentCaptureContent,
} from "~/domains/shipment/server/repo/capture-content-storage";
import { senderAddress as extractSenderAddress } from "~/lib/vendor/domains";
import { RAW_RETAINING_ANSWER_FEATURES } from "~/server/ai/policy/answer-raw";
import {
  aiUsageRaw as u,
  aiUsageRawDay,
  aiUsageRawMetricsSql,
} from "~/server/ai/repo/ai-usage-aggregation";
import type { Database, DrizzleTransaction } from "~/server/db";
import { advisoryXactLocks } from "~/server/db/advisory-lock";
import { textArrayParam } from "~/server/db/helpers/array-param";
import {
  boundTransaction,
  getDb,
  isTransaction,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { withInvocationDbReleased } from "~/server/db/request-scope";
import {
  aiUsage,
  mailboxMessage,
  shipmentSourceCapture,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { tombstoneEntityIdentities } from "~/server/entity-kernel/repo/entity-identity-writer";
import { isHouseholdGateRefusal } from "~/server/errors/db-errors";
import {
  AUDIT_LOG_ARCHIVE_POINTER_KEY,
  AUDIT_LOG_OFFLOADABLE_SOURCE_TX_FIELDS,
  auditLogAttemptBlobKey,
  makeAuditLogArchivedField,
  parseAuditLogBlobPointer,
  uploadAndVerifyAuditLogBlob,
} from "~/server/generic/audit-log/repo/audit-log-blob-archive";
import {
  deleteArchiveKeys,
  resolveArchiveBucket,
} from "~/server/generic/blob-storage/repo/archive-offload";
import type { ObjectBlobStorage } from "~/server/generic/blob-storage/repo/blob-storage";
import { withoutDerivedCapture } from "~/server/generic/derived/repo/write-capture";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const utcTimestamp = (date: Date) => sql`${date.toISOString()}::timestamp`;

const EPHEMERAL_ANSWER_RETENTION_DAYS = 30;
/** Non-image Answers keep `raw` this long; nothing reads it after the call. */
const ANSWER_RAW_RETENTION_DAYS = 7;
/** Ended Runs' `claim_next_work`, `target_outcome` and transient operation results compact after this. */
const CLAIM_RESULT_RETENTION_DAYS = 14;
/** Completed Runs' mail handling receipts are pruned after this; failed/cancelled keep 30d for retry safety. */
const COMPLETED_MAIL_HANDLING_RECEIPT_RETENTION_DAYS = 14;
const ENDED_MAIL_HANDLING_RECEIPT_RETENTION_DAYS = 30;
/** Superseded or soft-deleted/excluded mail classification observations are pruned after this. */
const CLASSIFICATION_OBSERVATION_RETENTION_DAYS = 14;
/** Settled unreferenced unrelated `Email` rows compact into `MailboxMessage` after this. */
const UNRELATED_EMAIL_COMPACTION_RETENTION_DAYS = 30;
/** Non-receipt telemetry events and receipt diagnostics on terminal ImageProcessingJobs compact after this. */
const IMAGE_PROCESSING_EVENT_RETENTION_DAYS = 30;
/** Historical `sourceTransactionRecord` AuditLog blob fields offload to R2 after this. */
const AUDIT_LOG_BLOB_OFFLOAD_RETENTION_DAYS = 30;
const MAIL_DISCOVERY_INPUT_RETENTION_DAYS = 7;
/** Documented 14-day checkpoint retention window for ended mail_discovery progress (ADR 0034). */
const MAIL_DISCOVERY_PROGRESS_RETENTION_DAYS = 14;
const FAILED_MAIL_DISCOVERY_INPUT_RETENTION_DAYS = 30;
const FAILED_AI_REFRESH_INPUT_RETENTION_DAYS = 30;
/** Transient display progress (`liveProgress`, `progressHistory`) on ended Runs. */
const ENDED_RUN_LIVE_PROGRESS_RETENTION_DAYS = 14;

/** Matches `CARRIER_FEED_REASON` in `mail-tracking-recovery.ts`. */
const CARRIER_FEED_REASON = "A carrier feed lists the household's packages.";

/** Matches `automatedStagesSql` in `email-sql.ts`. */
const AUTOMATED_CLASSIFICATION_STAGES = [
  mailboxClassificationStage.enum.rule,
  mailboxClassificationStage.enum.decision,
  mailboxClassificationStage.enum.model,
] as const;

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
const COMPACTABLE_UNRELATED_EMAIL_STATUSES = [
  emailStatus.enum.completed,
  emailStatus.enum.deleted,
  emailStatus.enum.excluded,
] as const;

/**
 * Ended-Run operation kinds whose JSONB `result` is only read while a Run is
 * live (or never read after completion); clearing `result` to NULL preserves
 * row headers, state, operationId, timestamps, and FKs while reclaiming bloat.
 * Never includes `prepare_purchase_import`, `commit_purchase_import`,
 * `browser.order_reading`, `mail_extraction_attempt`, `repair_report`,
 * `investigation_gmail_candidate`, `public_product_research*`, `member_pi_*`,
 * `member_session_evidence`, or `__debug_event`.
 */
const CLEARABLE_ENDED_RUN_OPERATION_KINDS = [
  "research_mail_scope",
  "research_mail_choice",
  "research_mail_page",
  "research_mail_continuation",
  "research_mail_read",
  "research_web_search",
  "research_web_read",
  "browser_command",
  "research_next",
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

/**
 * Active/paused Runs keep mid-turn replay receipts for 24h so an overnight
 * quiet-hours deferral (ADR 0030) never misses cache on resume; ended
 * (including `needs_review`, since retries always mint a new generation or
 * successor Run) and soft-deleted Runs prune immediately. Legacy rows without
 * `runId` keep 12h (>8h quiet hours).
 */
const AGENT_TURN_ANSWER_RETENTION_HOURS = 24;
const AGENT_TURN_LEGACY_ANSWER_RETENTION_HOURS = 12;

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
  unrelatedEmailsCompacted: number;
  imageProcessingEventsPruned: number;
  imageProcessingReceiptDiagnosticsCompacted: number;
  shipmentCapturesOffloaded: number;
  auditLogBlobsOffloaded: number;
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
  unrelatedEmailsCompacted: 0,
  imageProcessingEventsPruned: 0,
  imageProcessingReceiptDiagnosticsCompacted: 0,
  shipmentCapturesOffloaded: 0,
  auditLogBlobsOffloaded: 0,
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
    now.getTime() - AGENT_TURN_ANSWER_RETENTION_HOURS * HOUR_MS,
  );
  const legacyTurnCutoff = new Date(
    now.getTime() - AGENT_TURN_LEGACY_ANSWER_RETENTION_HOURS * HOUR_MS,
  );
  const { rows } = await getDb(db).execute<{ affected: number }>(sql`
    WITH doomed AS (
      SELECT a."inputHash"
      FROM "Answer" a
      WHERE a.feature = ANY(${textArrayParam(RETIRED_ANSWER_FEATURES)})
        OR a.feature LIKE ${"legacy:%"}
        OR (a.feature = ${"semantic-query"} AND a."createdAt" < ${utcTimestamp(cutoff)})
        OR (
          a.feature = ${PURCHASE_AGENT_TURN_FEATURE}
          AND (
            a."createdAt" < ${utcTimestamp(turnCutoff)}
            OR (
              a."runId" IS NULL
              AND a."createdAt" < ${utcTimestamp(legacyTurnCutoff)}
            )
            OR (
              a."runId" IS NOT NULL
              -- includes-deleted: a soft-deleted Run will never replay a stored turn.
              AND EXISTS (
                SELECT 1 FROM "Run" r
                WHERE r.id = a."runId"
                  AND (
                    r.status = ANY(${textArrayParam(ENDED_RUN_STATUSES)})
                    OR r."deletedAt" IS NOT NULL
                  )
              )
            )
          )
        )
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
 * - transient research/browser kinds: clear `result = NULL`, keep row headers & FKs.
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
 * Prune classification observations older than 14 days for superseded
 * non-latest history or soft-deleted/excluded mail while preserving immutable
 * prediction history and `publication` capture evidence on active/reviewable
 * mail (ADR 0011).
 *
 * Strictly preserved across every deletion branch:
 * - all observations within 14 days
 * - observations of any Run still in flight
 * - the latest `applied` observation per email and at current `Email.checksum`
 *   (protects effective classification and `reconcile-email` against falling
 *   back to an older `Decision`-referenced row; `unverified` never supersedes
 *   `applied`)
 * - the latest automated (`rule`, `decision`, `model`) observation per email
 *   and at current `Email.checksum` (needed by `emailReviewConflictSql`, even
 *   after a newer `resolution` or `unverified` row)
 * - unreviewed/latest observations and `publication` payloads on active and
 *   completed emails (`email-decisions.ts`, `observations.ts` insert dedup)
 * - observations referenced by any assignment `Decision` (`subjectId`,
 *   `observationId`, `reimport-purchase`) or retained `MailHandlingReceipt`
 * - carrier-feed release guards (`mail-tracking-recovery`) and active
 *   exception retry counters (`session-classification-read`).
 */
function prunableClassificationObservationWhereSql(cutoff: Date) {
  return sql`
    o."createdAt" < ${utcTimestamp(cutoff)}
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
              AND newer_applied.application = ${"applied"}
              AND newer_applied.checksum IS NOT DISTINCT FROM e.checksum
              AND (newer_applied."createdAt", newer_applied.id) > (o."createdAt", o.id)
          )
        )
      )
      OR e."deletedAt" IS NOT NULL
      OR e.status IN (${emailStatus.enum.deleted}, ${emailStatus.enum.excluded})
    )
    -- Preserve compaction-disqualifying history on unrelated Emails (ADR 0011)
    -- so observation pruning before unrelated compaction never strips prior
    -- related/uncertain, resolution, unverified, conflicted, or applied/published
    -- unknown-stage observations that keep the Email out of MailboxMessage compaction.
    AND NOT (
      e.classification IS NOT DISTINCT FROM ${mailboxClassification.enum.unrelated}
      AND (
        o.classification IS DISTINCT FROM ${mailboxClassification.enum.unrelated}
        OR o.stage IS NOT DISTINCT FROM ${mailboxClassificationStage.enum.resolution}
        OR o.application IS NOT DISTINCT FROM ${"unverified"}
        OR (
          o.stage IS NULL
          AND (
            o.application IS NOT DISTINCT FROM ${"applied"}
            OR coalesce(o.publication, '{}'::jsonb) <> '{}'::jsonb
          )
        )
        OR o.conflict IS NOT NULL
      )
    )
    AND NOT (
      o.application = ${"applied"}
      AND (
        NOT EXISTS (
          SELECT 1 FROM "EmailClassificationObservation" newer_applied
          WHERE newer_applied."emailId" = o."emailId"
            AND newer_applied.application = ${"applied"}
            AND (newer_applied."createdAt", newer_applied.id) > (o."createdAt", o.id)
        )
        OR (
          o.checksum IS NOT DISTINCT FROM e.checksum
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
      o.stage IS NOT NULL
      AND o.stage = ANY(${textArrayParam(AUTOMATED_CLASSIFICATION_STAGES)})
      AND (
        NOT EXISTS (
          SELECT 1 FROM "EmailClassificationObservation" newer_auto
          WHERE newer_auto."emailId" = o."emailId"
            AND newer_auto.stage = ANY(${textArrayParam(AUTOMATED_CLASSIFICATION_STAGES)})
            AND (newer_auto."createdAt", newer_auto.id) > (o."createdAt", o.id)
        )
        OR (
          o.checksum IS NOT DISTINCT FROM e.checksum
          AND NOT EXISTS (
            SELECT 1 FROM "EmailClassificationObservation" newer_auto
            WHERE newer_auto."emailId" = o."emailId"
              AND newer_auto.checksum IS NOT DISTINCT FROM e.checksum
              AND newer_auto.stage = ANY(${textArrayParam(AUTOMATED_CLASSIFICATION_STAGES)})
              AND (newer_auto."createdAt", newer_auto.id) > (o."createdAt", o.id)
          )
        )
      )
    )
    AND NOT (
      o.checksum IS NOT DISTINCT FROM e.checksum
      AND o.stage IS NOT DISTINCT FROM ${mailboxClassificationStage.enum.rule}
      AND o.reason IS NOT DISTINCT FROM ${CARRIER_FEED_REASON}
      AND e.classification IS DISTINCT FROM ${"related"}
      AND e."structuredSignals"->>'carrierFeed' IS NOT NULL
    )
    AND NOT (
      o.checksum IS NOT DISTINCT FROM e.checksum
      AND o.stage IS NOT DISTINCT FROM ${mailboxClassificationStage.enum.model}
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
      WHERE d.channel = ${sqlEnumConstant(decisionChannel, decisionChannel.enum.assignment)}
        AND d.field = 'reimport-purchase'
        AND d.kind = ${sqlEnumConstant(decisionKind, decisionKind.enum.set)}
        AND d.value->>'observationId' = o.id::text
    )
    AND NOT EXISTS (
      SELECT 1 FROM "MailHandlingReceipt" m
      WHERE m."runId" = o."runId"
        AND jsonb_typeof(m.receipt) = 'object'
        AND m.receipt->>'observationId' = o.id::text
    )
  `;
}

export async function pruneOldClassificationObservations(
  db: Database,
  options: { now?: Date; batchSize?: number } = {},
): Promise<RetentionBatchOutcome> {
  const now = options.now ?? new Date();
  const batchSize = options.batchSize ?? 1_000;
  const cutoff = new Date(
    now.getTime() - CLASSIFICATION_OBSERVATION_RETENTION_DAYS * DAY_MS,
  );

  // Unlocked candidate scan avoids taking the mail write lane when nothing is eligible.
  const { rows: candidates } = await getDb(db).execute<{ id: string }>(sql`
    SELECT o.id::text AS id
    FROM "EmailClassificationObservation" o
    JOIN "Email" e ON e.id = o."emailId"
    WHERE ${prunableClassificationObservationWhereSql(cutoff)}
    LIMIT ${batchSize}
  `);
  if (candidates.length === 0) return { affected: 0, more: false };

  const candidateIds = candidates.map((row) => row.id);
  const executePrune = async (tx: DrizzleTransaction) => {
    const { rows: removedRows } = await tx.execute<{ affected: number }>(sql`
      WITH doomed AS (
        SELECT o.id
        FROM "EmailClassificationObservation" o
        JOIN "Email" e ON e.id = o."emailId"
        WHERE o.id = ANY(${uuidArrayParam(candidateIds)})
          AND ${prunableClassificationObservationWhereSql(cutoff)}
        FOR UPDATE OF o SKIP LOCKED
      ),
      removed AS (
        DELETE FROM "EmailClassificationObservation" o USING doomed d WHERE o.id = d.id RETURNING o.id
      )
      SELECT count(*)::int AS affected FROM removed
    `);
    return removedRows[0]?.affected ?? 0;
  };

  // Serialize deletion on the mail write lane with `reviewEmailEvidence` and
  // re-verify Decision/observation eligibility after acquiring the boundary.
  const affected =
    boundTransaction(db) || isTransaction(db)
      ? await withTransaction(db, executePrune)
      : await withEmailEvidenceWrite(
          db,
          (txDb) => {
            const tx = boundTransaction(txDb);
            if (!tx)
              throw new Error("Email evidence scope has no open transaction");
            return executePrune(tx);
          },
          "background",
        );
  return {
    affected,
    more: affected > 0 && candidates.length >= batchSize,
  };
}

type CompactableEmailCandidate = {
  id: string;
  ledgerPartyId: string;
  provider: string;
  mailboxId: string;
  messageId: string;
};

type CompactableEmailRow = CompactableEmailCandidate & {
  threadId: string | null;
  receivedAt: Date | null;
  sender: string | null;
  subject: string | null;
  classification: typeof mailboxClassification.enum.unrelated;
  classificationVersion: string | null;
  checksum: string;
  createdAt: Date;
};

/**
 * Shared eligibility predicate for `compactOldUnrelatedEmails`, evaluated both
 * during the unlocked candidate scan and re-verified AFTER acquiring the
 * canonical mail locks (`withEmailEvidenceWrite` -> `email-reconcile` ->
 * `MailboxMessage` -> `Email`).
 *
 * Unlike `pruneOldClassificationObservations`—which keeps latest `applied`,
 * latest automated, and `publication`-bearing observations on live `Email`
 * rows—`compactOldUnrelatedEmails` retires the entire settled >30d `unrelated`
 * `Email` row into canonical `MailboxMessage` (preserving `(ledgerPartyId,
 * provider, mailboxId, messageId, threadId, internalDate, senderAddress,
 * subject, classification, classificationVersion, checksum)`). Routine >14d
 * automated `unrelated` observations (`rule`/`decision`/`model`, including
 * `applied` and `publication` capture metadata) therefore retire alongside the
 * compacted `Email` rather than blocking compaction forever.
 *
 * Strictly protects:
 * - any `Email` younger than 30 days or in non-settled / `resolution` / non-unrelated state
 * - any `Email` in an active classification-exception or invalid-evidence wait
 * - any `Email` with `OrderMail`, links, receipts, failures, attachments,
 *   shipment evidence, exceptions, decisions, open questions, or order/tracking keys
 * - any `Email` targeted by an active/non-terminal `Run` (`runId` or `Run.input->'emails'`)
 * - any `Email` that has ANY protected `EmailClassificationObservation`
 *   (within 14d, `unverified`, `resolution` or unknown/null stage, conflicted,
 *   non-`unrelated` classification, active-Run, carrier-feed release guard,
 *   active exception / invalid-evidence wait, or referenced by a
 *   `reimport-purchase` `Decision` or `MailHandlingReceipt`) or a review
 *   conflict (`emailReviewConflictSql`).
 */
function compactableUnrelatedEmailWhereSql(
  cutoff: Date,
  observationCutoff: Date,
) {
  return sql`
    "Email".classification = ${mailboxClassification.enum.unrelated}
    AND "Email".status = ANY(${textArrayParam(COMPACTABLE_UNRELATED_EMAIL_STATUSES)})
    AND "Email"."classificationStage" IS DISTINCT FROM ${mailboxClassificationStage.enum.resolution}
    AND NOT (
      starts_with(coalesce("Email"."classificationReason", ''), ${"Isolated classification exception: "})
      OR "Email"."classificationReason" IS NOT DISTINCT FROM ${retainedMailClassificationWait.invalid_evidence}
    )
    AND "Email"."orderMailId" IS NULL
    AND coalesce("Email"."receivedAt", "Email"."createdAt") < ${utcTimestamp(cutoff)}
    AND "Email"."updatedAt" < ${utcTimestamp(cutoff)}
    AND (
      "Email"."orderKeys" IS NULL
      OR jsonb_typeof("Email"."orderKeys") <> 'array'
      OR jsonb_array_length("Email"."orderKeys") = 0
    )
    AND (
      "Email"."trackingKeys" IS NULL
      OR jsonb_typeof("Email"."trackingKeys") <> 'array'
      OR jsonb_array_length("Email"."trackingKeys") = 0
    )
    -- includes-deleted: soft-deleted Runs are no longer active and soft-deleted attachments/links still block compaction for provenance safety.
    AND (
      "Email"."runId" IS NULL
      OR EXISTS (
        -- includes-deleted: a soft-deleted Run is no longer in flight.
        SELECT 1 FROM "Run" r
        WHERE r.id = "Email"."runId"
          AND (
            r.status = ANY(${textArrayParam(ENDED_RUN_STATUSES)})
            OR r."deletedAt" IS NOT NULL
          )
      )
    )
    -- Protect any Email targeted by an active/non-terminal Run (e.g. mail_reclassify).
    AND NOT EXISTS (
      SELECT 1 FROM "Run" r
      WHERE ${notDeleted("r")}
        AND r.status <> ALL(${textArrayParam(ENDED_RUN_STATUSES)})
        AND jsonb_typeof(r.input) = 'object'
        AND jsonb_typeof(r.input->'emails') = 'array'
        AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(r.input->'emails') AS item
          WHERE (
            jsonb_typeof(item) = 'object'
            AND (
              item->>'emailId' = "Email".id::text
              OR item->>'emailId' = "Email".shortcode
              OR item->>'id' = "Email".id::text
              OR item->>'id' = "Email".shortcode
              OR item->>'shortcode' = "Email".shortcode
            )
          )
          OR (
            jsonb_typeof(item) = 'string'
            AND item #>> '{}' IN ("Email".id::text, "Email".shortcode)
          )
        )
    )
    AND NOT EXISTS (
      SELECT 1 FROM "EmailPurchaseLink" l
      WHERE l."emailId" = "Email".id
    )
    AND NOT EXISTS (
      SELECT 1 FROM "SourceOrderObservation" s
      WHERE s."emailId" = "Email".id
    )
    AND NOT EXISTS (
      SELECT 1 FROM "MailHandlingReceipt" m
      WHERE m."emailId" = "Email".id
    )
    AND NOT EXISTS (
      SELECT 1 FROM "EmailRetrievalFailure" f
      WHERE f."emailId" = "Email".id
    )
    AND NOT EXISTS (
      SELECT 1 FROM "ShipmentSourceCapture" ssc
      WHERE ssc."emailId" = "Email".id
    )
    AND NOT EXISTS (
      SELECT 1 FROM "ShipmentTrackingLink" stl
      WHERE stl."emailId" = "Email".id
    )
    AND NOT EXISTS (
      SELECT 1 FROM "DataException" de
      WHERE de."entityId" = "Email".id
        AND de."entityKind" = ${"email"}
    )
    -- includes-deleted: preserve Emails that ever held an attachment.
    AND NOT EXISTS (
      SELECT 1 FROM "EntityAttachment" ea
      WHERE ea."entityId" = "Email".id
        AND ea."entityKind" = ${"email"}
    )
    -- includes-deleted: preserve Emails that ever held an entity link (split for indexed anti-joins).
    AND NOT EXISTS (
      SELECT 1 FROM "EntityLink" el
      WHERE el."fromEntityId" = "Email".id
    )
    -- includes-deleted: preserve Emails that ever held an entity link (split for indexed anti-joins).
    AND NOT EXISTS (
      SELECT 1 FROM "EntityLink" el
      WHERE el."toEntityId" = "Email".id
    )
    AND NOT EXISTS (
      SELECT 1 FROM "RunOperation" ro
      WHERE ro."targetEntityId" = "Email".id
    )
    AND NOT EXISTS (
      SELECT 1 FROM "NeedsYouQuestion" q
      WHERE q."primaryEntityId" = "Email".id
        AND q."primaryEntity" = ${"email"}
        AND q.status = ${"open"}
    )
    -- Split Decision checks into four indexed anti-joins (Decision_slot_idx,
    -- Decision_other_idx, Decision_value_emailId_idx) to avoid full-table scans.
    AND NOT EXISTS (
      SELECT 1 FROM "Decision" d
      WHERE d.subject = 'email:' || "Email".id::text
    )
    AND NOT EXISTS (
      SELECT 1 FROM "Decision" d
      WHERE d.other = 'email:' || "Email".id::text
    )
    AND NOT EXISTS (
      SELECT 1 FROM "Decision" d
      WHERE d.other = "Email".id::text
    )
    AND NOT EXISTS (
      SELECT 1 FROM "Decision" d
      WHERE (d.value ->> 'emailId') IS NOT NULL
        AND (d.value ->> 'emailId') = "Email".id::text
    )
    -- includes-deleted: a soft-deleted Run is no longer in flight.
    AND NOT EXISTS (
      SELECT 1 FROM "EmailCandidateObservation" co
      WHERE co."emailId" = "Email".id
        AND co."runId" IS NOT NULL
        -- includes-deleted: a soft-deleted Run is no longer in flight.
        AND NOT EXISTS (
          SELECT 1 FROM "Run" r
          WHERE r.id = co."runId"
            AND (
              r.status = ANY(${textArrayParam(ENDED_RUN_STATUSES)})
              OR r."deletedAt" IS NOT NULL
            )
        )
    )
    -- Retire routine >14d automated unrelated observations with the compacted Email,
    -- while strictly blocking compaction if any observation is recent (<14d),
    -- unverified, non-automated (including resolution or unknown/null stage),
    -- conflicted, non-unrelated, active-Run, carrier-feed release guarded,
    -- exception/invalid-evidence guarded, or referenced by a reimport-purchase
    -- Decision or MailHandlingReceipt.
    -- includes-deleted: checks both live and soft-deleted Runs for observation safety.
    AND NOT EXISTS (
      SELECT 1 FROM "EmailClassificationObservation" o
      WHERE o."emailId" = "Email".id
        AND (
          o."createdAt" >= ${utcTimestamp(observationCutoff)}
          OR o.application = ${"unverified"}
          OR o.stage IS NULL
          OR o.stage <> ALL(${textArrayParam(AUTOMATED_CLASSIFICATION_STAGES)})
          OR o.conflict IS NOT NULL
          OR o.classification IS DISTINCT FROM ${mailboxClassification.enum.unrelated}
          OR (
            o."runId" IS NOT NULL
            -- includes-deleted: a soft-deleted Run is no longer in flight.
            AND NOT EXISTS (
              SELECT 1 FROM "Run" r
              WHERE r.id = o."runId"
                AND (
                  r.status = ANY(${textArrayParam(ENDED_RUN_STATUSES)})
                  OR r."deletedAt" IS NOT NULL
                )
            )
          )
          OR (
            o.checksum IS NOT DISTINCT FROM "Email".checksum
            AND o.stage IS NOT DISTINCT FROM ${mailboxClassificationStage.enum.rule}
            AND o.reason IS NOT DISTINCT FROM ${CARRIER_FEED_REASON}
            AND "Email"."structuredSignals"->>'carrierFeed' IS NOT NULL
          )
          OR (
            o.checksum IS NOT DISTINCT FROM "Email".checksum
            AND o.stage IS NOT DISTINCT FROM ${mailboxClassificationStage.enum.model}
            AND (
              starts_with(coalesce("Email"."classificationReason", ''), ${"Isolated classification exception: "})
              OR "Email"."classificationReason" IS NOT DISTINCT FROM ${retainedMailClassificationWait.invalid_evidence}
            )
          )
          OR EXISTS (
            SELECT 1 FROM "Decision" d
            WHERE d.channel = ${sqlEnumConstant(decisionChannel, decisionChannel.enum.assignment)}
              AND d.field = 'reimport-purchase'
              AND d.kind = ${sqlEnumConstant(decisionKind, decisionKind.enum.set)}
              AND d.value->>'observationId' = o.id::text
          )
          OR EXISTS (
            SELECT 1 FROM "MailHandlingReceipt" m
            WHERE m."runId" = o."runId"
              AND jsonb_typeof(m.receipt) = 'object'
              AND m.receipt->>'observationId' = o.id::text
          )
        )
    )
    AND NOT (${emailReviewConflictSql()})
  `;
}

/**
 * Safely compact settled unrelated `Email` rows older than 30 days into
 * compact canonical `MailboxMessage` rows (`emailId = NULL`, `compactedAt = now()`).
 *
 * Uses the canonical lock order shared with `promoteMailboxMessageToEmail` and
 * `reconcileEmail`:
 * 1. `withEmailEvidenceWrite` (`"mail"` lane)
 * 2. `advisoryXactLocks("email-reconcile", candidateIds)` in sorted `id` order
 * 3. `"MailboxMessage"` rows locked FIRST in canonical key order
 * 4. `"Email"` rows locked SECOND in `id` order, re-verifying all eligibility predicates
 *
 * Tombstones `"Entity"` via `tombstoneEntityIdentities` so `EntityKindCountDelta`
 * stays exact, and deletes `"Email"` before `"QualitySnapshot"` to fence against
 * concurrent quality catch-up.
 */
export async function compactOldUnrelatedEmails(
  db: Database,
  options: { now?: Date; batchSize?: number } = {},
): Promise<RetentionBatchOutcome> {
  const now = options.now ?? new Date();
  const batchSize = options.batchSize ?? 500;
  const cutoff = new Date(
    now.getTime() - UNRELATED_EMAIL_COMPACTION_RETENTION_DAYS * DAY_MS,
  );
  const observationCutoff = new Date(
    now.getTime() - CLASSIFICATION_OBSERVATION_RETENTION_DAYS * DAY_MS,
  );

  // Unlocked candidate scan avoids taking the mail write lane when nothing is eligible.
  const { rows: candidates } = await getDb(
    db,
  ).execute<CompactableEmailCandidate>(
    sql`
      SELECT
        "Email".id::text AS id,
        "Email"."ledgerPartyId"::text AS "ledgerPartyId",
        "Email".provider,
        "Email"."mailboxId",
        "Email"."messageId"
      FROM "Email"
      WHERE ${compactableUnrelatedEmailWhereSql(cutoff, observationCutoff)}
      ORDER BY coalesce("Email"."receivedAt", "Email"."createdAt") ASC, "Email".id ASC
      LIMIT ${batchSize}
    `,
  );
  if (candidates.length === 0) return { affected: 0, more: false };

  const executeCompaction = async (tx: DrizzleTransaction) => {
    const candidateIds = candidates.map((row) => row.id);

    // Level 1: email-reconcile advisory locks in sorted id order.
    await advisoryXactLocks(tx, "email-reconcile", candidateIds);

    // Level 2: lock existing MailboxMessage rows FIRST in canonical key order.
    await lockMailboxMessagesInCanonicalOrder(tx, candidates);

    // Level 3: lock candidate Email rows SECOND in deterministic id order,
    // THEN run a fresh post-lock eligibility query so READ COMMITTED sees all
    // concurrent Run, Decision, EmailPurchaseLink, and observation commits.
    const { rows: lockedRows } = await tx.execute<{ id: string }>(sql`
      SELECT "Email".id::text AS id
      FROM "Email"
      WHERE "Email".id = ANY(${uuidArrayParam(candidateIds)})
      ORDER BY "Email".id ASC
      FOR UPDATE OF "Email"
    `);
    const lockedIds = lockedRows.map((row) => row.id);
    if (lockedIds.length === 0) return 0;

    const { rows: targets } = await tx.execute<CompactableEmailRow>(sql`
      SELECT
        "Email".id::text AS id,
        "Email"."ledgerPartyId"::text AS "ledgerPartyId",
        "Email".provider,
        "Email"."mailboxId",
        "Email"."messageId",
        "Email"."threadId",
        "Email"."receivedAt",
        "Email".sender,
        "Email".subject,
        "Email".classification,
        "Email"."classificationVersion",
        "Email".checksum,
        "Email"."createdAt"
      FROM "Email"
      WHERE "Email".id = ANY(${uuidArrayParam(lockedIds)})
        AND ${compactableUnrelatedEmailWhereSql(cutoff, observationCutoff)}
      ORDER BY "Email".id ASC
    `);
    if (targets.length === 0) return 0;

    // 1. Backfill / upsert canonical MailboxMessage identities in canonical key
    //    order before removing Email rows, preserving canonical checksums and
    //    discoveryRunId/providerRemovedAt metadata.
    const orderedTargets = [...targets].sort(
      (a, b) =>
        a.ledgerPartyId.localeCompare(b.ledgerPartyId) ||
        a.provider.localeCompare(b.provider) ||
        a.mailboxId.localeCompare(b.mailboxId) ||
        a.messageId.localeCompare(b.messageId),
    );
    await tx
      .insert(mailboxMessage)
      .values(
        orderedTargets.map((row) => ({
          ledgerPartyId:
            row.ledgerPartyId as typeof mailboxMessage.$inferInsert.ledgerPartyId,
          provider: row.provider,
          mailboxId: row.mailboxId,
          messageId: row.messageId,
          threadId: row.threadId,
          internalDate: row.receivedAt ? new Date(row.receivedAt) : null,
          senderAddress:
            extractSenderAddress(row.sender) ?? (row.sender?.trim() || null),
          subject: row.subject?.trim() || null,
          classification: row.classification,
          classificationVersion: row.classificationVersion,
          checksum: row.checksum,
          emailId: null,
          firstSeenAt: new Date(row.createdAt),
          lastSeenAt: now,
          compactedAt: now,
        })),
      )
      .onConflictDoUpdate({
        target: [
          mailboxMessage.ledgerPartyId,
          mailboxMessage.provider,
          mailboxMessage.mailboxId,
          mailboxMessage.messageId,
        ],
        set: {
          threadId: sql`COALESCE(EXCLUDED."threadId", "MailboxMessage"."threadId")`,
          internalDate: sql`COALESCE(EXCLUDED."internalDate", "MailboxMessage"."internalDate")`,
          senderAddress: sql`COALESCE(EXCLUDED."senderAddress", "MailboxMessage"."senderAddress")`,
          subject: sql`COALESCE(EXCLUDED."subject", "MailboxMessage"."subject")`,
          classification: sql`COALESCE(EXCLUDED.classification, "MailboxMessage".classification)`,
          classificationVersion: sql`COALESCE(EXCLUDED."classificationVersion", "MailboxMessage"."classificationVersion")`,
          checksum: mailboxChecksumUpsertSql,
          emailId: null,
          firstSeenAt: sql`LEAST("MailboxMessage"."firstSeenAt", EXCLUDED."firstSeenAt")`,
          lastSeenAt: now,
          compactedAt: now,
        },
      });

    const targetIds = targets.map((row) => row.id);

    // 2. Remove unprotected observations, Email row, and dependent projections
    //    without triggering spurious derived-capture churn, then tombstone
    //    Entity via `tombstoneEntityIdentities` so EntityKindCountDelta stays exact.
    //    Deleting "Email" BEFORE "QualitySnapshot" pairs with `FOR KEY SHARE` on
    //    "Email" in `catchUpQualityPage` so concurrent quality catch-up can never
    //    republish a snapshot for a newly compacted Email.
    await withoutDerivedCapture(tx, async () => {
      await tx.execute(sql`
        DELETE FROM "EmailCandidateObservation"
        WHERE "emailId" = ANY(${uuidArrayParam(targetIds)})
      `);
      await tx.execute(sql`
        DELETE FROM "EmailClassificationObservation"
        WHERE "emailId" = ANY(${uuidArrayParam(targetIds)})
      `);
      await tx.execute(sql`
        DELETE FROM "EmailTrackingRef"
        WHERE "emailId" = ANY(${uuidArrayParam(targetIds)})
      `);
      await tx.execute(sql`
        DELETE FROM "Email"
        WHERE id = ANY(${uuidArrayParam(targetIds)})
      `);
      await tx.execute(sql`
        DELETE FROM "QualitySnapshot"
        WHERE kind = ${"email"} AND "entityId" = ANY(${uuidArrayParam(targetIds)})
      `);
      await tx.execute(sql`
        DELETE FROM "SearchDocument"
        WHERE "entityKind" = ${"email"} AND "entityId" = ANY(${uuidArrayParam(targetIds)})
      `);
      await tombstoneEntityIdentities(tx, targetIds, now, {
        pruneSnapshots: false,
      });
    });

    return targets.length;
  };

  // Level 0: acquire the mail write lane unless already inside a transaction.
  const compacted =
    boundTransaction(db) || isTransaction(db)
      ? await withTransaction(db, executeCompaction)
      : await withEmailEvidenceWrite(
          db,
          (txDb) => {
            const tx = boundTransaction(txDb);
            if (!tx)
              throw new Error("Email evidence scope has no open transaction");
            return executeCompaction(tx);
          },
          "background",
        );

  return {
    affected: compacted,
    more: compacted > 0 && candidates.length >= batchSize,
  };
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

/**
 * Strip bulky `details->'diagnostics'` payloads from retained `execution.receipt`
 * rows older than 30 days on terminal jobs (`ready`, `skipped`, `failed`),
 * preserving receipt identity, `result`, `error`, `executor`, `inputKey`,
 * timestamps, and `image.answer` rows.
 */
export async function compactOldImageProcessingReceiptDiagnostics(
  db: Database,
  options: { now?: Date; batchSize?: number } = {},
): Promise<RetentionBatchOutcome> {
  const now = options.now ?? new Date();
  const batchSize = options.batchSize ?? 1_000;
  const cutoff = new Date(
    now.getTime() - IMAGE_PROCESSING_EVENT_RETENTION_DAYS * DAY_MS,
  );
  const { rows } = await getDb(db).execute<{ affected: number }>(sql`
    WITH targets AS (
      SELECT e.id
      FROM "ImageProcessingEvent" e
      JOIN "ImageProcessingJob" j ON j.id = e."jobId"
      WHERE e.event = 'execution.receipt'
        AND e.event <> 'image.answer'
        AND e."occurredAt" < ${utcTimestamp(cutoff)}
        AND jsonb_typeof(e.details) = 'object'
        AND e.details ? 'diagnostics'
        AND j.state = ANY(${textArrayParam(TERMINAL_IMAGE_JOB_STATES)})
      LIMIT ${batchSize}
      FOR UPDATE OF e SKIP LOCKED
    ),
    stripped AS (
      UPDATE "ImageProcessingEvent" e
      SET details = e.details - 'diagnostics'
      FROM targets t
      WHERE e.id = t.id
      RETURNING e.id
    )
    SELECT count(*)::int AS affected FROM stripped
  `);
  const affected = rows[0]?.affected ?? 0;
  return { affected, more: affected >= batchSize };
}

const AUDIT_LOG_OFFLOAD_CONCURRENCY = 16;

/**
 * Offload bulky `aliases` and `identityProof` diffs on `>30d`
 * `sourceTransactionRecord` `update` `AuditLog` rows to Private R2
 * (`cubby-archive`), replacing only those top-level keys with `{ __r2Archive }`
 * pointers after read-back verification so `audit-log-read` hydrates them
 * transparently and `jsonb_object_keys(changes)` retains their field names.
 *
 * Uploads all candidate fields for a batch inside one `withInvocationDbReleased`
 * window with bounded R2 concurrency, then commits the batch in a single
 * conditional `UPDATE ... FROM (VALUES ...)` statement.
 */
export async function offloadOldAuditLogBlobs(
  db: Database,
  options: {
    now?: Date;
    batchSize?: number;
    concurrency?: number;
    bucket?: R2Bucket | null;
  } = {},
): Promise<RetentionBatchOutcome> {
  const bucket = resolveArchiveBucket(options.bucket);
  if (!bucket) return { affected: 0, more: false };

  const now = options.now ?? new Date();
  const batchSize = options.batchSize ?? 50;
  if (
    options.concurrency !== undefined &&
    (!Number.isFinite(options.concurrency) || options.concurrency < 1)
  ) {
    throw new RangeError(
      "offloadOldAuditLogBlobs concurrency must be a finite number >= 1",
    );
  }
  const concurrency = Math.trunc(
    options.concurrency ?? AUDIT_LOG_OFFLOAD_CONCURRENCY,
  );
  const cutoff = new Date(
    now.getTime() - AUDIT_LOG_BLOB_OFFLOAD_RETENTION_DAYS * DAY_MS,
  );

  const { rows: candidates } = await getDb(db).execute<{
    id: string;
    entityId: string;
    changes: Record<string, unknown>;
  }>(sql`
    SELECT
      a.id::text AS id,
      a."entityId"::text AS "entityId",
      a.changes
    FROM "AuditLog" a
    WHERE a."entityKind" = ${auditEntitySchema.enum.sourceTransactionRecord}
      AND a.action = ${auditLogActionSchema.enum.update}
      AND a."createdAt" < ${utcTimestamp(cutoff)}
      AND jsonb_typeof(a.changes) = 'object'
      AND (
        (
          a.changes ? 'aliases'
          AND (
            jsonb_typeof(a.changes->'aliases') <> 'object'
            OR NOT (a.changes->'aliases' ? ${AUDIT_LOG_ARCHIVE_POINTER_KEY})
          )
        )
        OR (
          a.changes ? 'identityProof'
          AND (
            jsonb_typeof(a.changes->'identityProof') <> 'object'
            OR NOT (a.changes->'identityProof' ? ${AUDIT_LOG_ARCHIVE_POINTER_KEY})
          )
        )
      )
    ORDER BY a."createdAt" ASC, a.id ASC
    LIMIT ${batchSize}
  `);

  type OffloadField = (typeof AUDIT_LOG_OFFLOADABLE_SOURCE_TX_FIELDS)[number];
  type UploadTask = {
    rowId: string;
    field: OffloadField;
    key: string;
    value: unknown;
    originalJson: string;
  };
  type UploadedField = {
    field: OffloadField;
    key: string;
    pointerJson: string;
    originalJson: string;
  };

  const tasks: UploadTask[] = [];
  const rowOrder: string[] = [];
  for (const row of candidates) {
    if (!row.changes || typeof row.changes !== "object") continue;
    const fieldsToOffload = AUDIT_LOG_OFFLOADABLE_SOURCE_TX_FIELDS.filter(
      (field) =>
        Object.hasOwn(row.changes, field) &&
        parseAuditLogBlobPointer(row.changes[field]) === null,
    );
    if (fieldsToOffload.length === 0) continue;
    rowOrder.push(row.id);
    for (const field of fieldsToOffload) {
      tasks.push({
        rowId: row.id,
        field,
        key: auditLogAttemptBlobKey(
          row.entityId,
          row.id,
          field,
          crypto.randomUUID(),
        ),
        value: row.changes[field],
        originalJson: JSON.stringify(row.changes[field]),
      });
    }
  }

  if (tasks.length === 0) {
    return { affected: 0, more: candidates.length >= batchSize };
  }

  const uploadedByRow = new Map<string, UploadedField[]>();
  const uploadedKeys: string[] = [];

  await withInvocationDbReleased(async () => {
    let cursor = 0;
    let firstError: unknown = null;
    let hasError = false;
    const workerCount = Math.min(concurrency, tasks.length);

    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        for (;;) {
          if (hasError) return;
          const index = cursor++;
          const task = tasks[index];
          if (!task) return;
          try {
            const { pointer } = await uploadAndVerifyAuditLogBlob(
              bucket,
              task.key,
              task.value,
              { releaseDb: false },
            );
            uploadedKeys.push(task.key);
            let list = uploadedByRow.get(task.rowId);
            if (!list) {
              list = [];
              uploadedByRow.set(task.rowId, list);
            }
            list.push({
              field: task.field,
              key: task.key,
              pointerJson: JSON.stringify(makeAuditLogArchivedField(pointer)),
              originalJson: task.originalJson,
            });
          } catch (error) {
            if (!hasError) {
              hasError = true;
              firstError = error;
            }
            return;
          }
        }
      }),
    );

    if (hasError) {
      await deleteArchiveKeys(bucket, uploadedKeys, { releaseDb: false });
      throw firstError;
    }
  });

  const batchPayload = rowOrder.flatMap((rowId) => {
    const fields = uploadedByRow.get(rowId) ?? [];
    const aliases = fields.find((f) => f.field === "aliases");
    const identityProof = fields.find((f) => f.field === "identityProof");
    if (!aliases && !identityProof) return [];
    return [
      {
        id: rowId,
        aliases_orig_json: aliases ? aliases.originalJson : null,
        aliases_ptr_json: aliases ? aliases.pointerJson : null,
        idproof_orig_json: identityProof ? identityProof.originalJson : null,
        idproof_ptr_json: identityProof ? identityProof.pointerJson : null,
      },
    ];
  });
  if (batchPayload.length === 0) {
    return { affected: 0, more: candidates.length >= batchSize };
  }

  // Re-resolve `getDb(db)` afresh after `withInvocationDbReleased` closed the
  // pre-upload pool. Never delete uploaded attempt keys if the UPDATE throws:
  // a dropped connection after Postgres commits leaves those exact keys
  // referenced by the committed rows. Only drop keys for rows confirmed absent
  // from `RETURNING`.
  const { rows: updated } = await getDb(db).execute<{ id: string }>(sql`
    UPDATE "AuditLog" a
    SET changes = (
      CASE
        WHEN v.aliases_ptr_json IS NOT NULL AND v.idproof_ptr_json IS NOT NULL THEN
          jsonb_set(
            jsonb_set(a.changes, ARRAY['aliases'], v.aliases_ptr_json::jsonb, false),
            ARRAY['identityProof'],
            v.idproof_ptr_json::jsonb,
            false
          )
        WHEN v.aliases_ptr_json IS NOT NULL THEN
          jsonb_set(a.changes, ARRAY['aliases'], v.aliases_ptr_json::jsonb, false)
        ELSE
          jsonb_set(a.changes, ARRAY['identityProof'], v.idproof_ptr_json::jsonb, false)
      END
    )
    FROM jsonb_to_recordset(${JSON.stringify(batchPayload)}::jsonb) AS v(
      id uuid,
      aliases_orig_json text,
      aliases_ptr_json text,
      idproof_orig_json text,
      idproof_ptr_json text
    )
    WHERE a.id = v.id
      AND jsonb_typeof(a.changes) = 'object'
      AND (v.aliases_ptr_json IS NOT NULL OR v.idproof_ptr_json IS NOT NULL)
      AND (
        v.aliases_ptr_json IS NULL
        OR (
          a.changes ? 'aliases'
          AND a.changes->'aliases' = v.aliases_orig_json::jsonb
          AND (
            jsonb_typeof(a.changes->'aliases') <> 'object'
            OR NOT (a.changes->'aliases' ? ${AUDIT_LOG_ARCHIVE_POINTER_KEY})
          )
        )
      )
      AND (
        v.idproof_ptr_json IS NULL
        OR (
          a.changes ? 'identityProof'
          AND a.changes->'identityProof' = v.idproof_orig_json::jsonb
          AND (
            jsonb_typeof(a.changes->'identityProof') <> 'object'
            OR NOT (a.changes->'identityProof' ? ${AUDIT_LOG_ARCHIVE_POINTER_KEY})
          )
        )
      )
    RETURNING a.id::text AS id
  `);

  const updatedIds = new Set(updated.map((r) => r.id));
  const losingKeys: string[] = [];
  for (const rowId of rowOrder) {
    if (updatedIds.has(rowId)) continue;
    for (const item of uploadedByRow.get(rowId) ?? []) {
      losingKeys.push(item.key);
    }
  }
  if (losingKeys.length > 0) {
    await deleteArchiveKeys(bucket, losingKeys);
  }

  return { affected: updated.length, more: candidates.length >= batchSize };
}

type RetentionBatchOptions = {
  archiveBucket?: R2Bucket | null;
};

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
    // After observations/receipts: pruned receipts and observations release
    // settled unrelated >30d Email rows for canonical MailboxMessage compaction.
    phase: "unrelatedEmails",
    count: "unrelatedEmailsCompacted",
    batch: (db, now) => compactOldUnrelatedEmails(db, { now }),
  },
  {
    phase: "imageProcessingEvents",
    count: "imageProcessingEventsPruned",
    batch: (db, now, imageEventsAfter) =>
      pruneOldImageProcessingEvents(db, { now, after: imageEventsAfter }),
  },
  {
    // After event pruning: strip diagnostics from retained >30d terminal receipts.
    phase: "imageProcessingReceiptDiagnostics",
    count: "imageProcessingReceiptDiagnosticsCompacted",
    batch: (db, now) =>
      compactOldImageProcessingReceiptDiagnostics(db, { now }),
  },
  {
    phase: "shipmentSourceCaptures",
    count: "shipmentCapturesOffloaded",
    batch: (db) => offloadLegacyShipmentSourceCaptures(db),
  },
  {
    phase: "auditLogBlobs",
    count: "auditLogBlobsOffloaded",
    batch: (db, now, _imageEventsAfter, options) =>
      offloadOldAuditLogBlobs(db, { now, bucket: options.archiveBucket }),
  },
] as const satisfies readonly {
  phase: string;
  count: keyof RetentionCounts;
  batch: (
    db: Database,
    now: Date,
    imageEventsAfter: ImageEventPruneCursor | null,
    options: RetentionBatchOptions,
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
    archiveBucket?: R2Bucket | null;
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
  const batchOptions: RetentionBatchOptions = {
    archiveBucket: options.archiveBucket,
  };
  do {
    const entry = RETENTION_PHASES[index]!;
    let outcome: RetentionBatchOutcome & {
      nextAfter?: ImageEventPruneCursor | null;
    };
    try {
      outcome = await entry.batch(db, now, imageEventsAfter, batchOptions);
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
