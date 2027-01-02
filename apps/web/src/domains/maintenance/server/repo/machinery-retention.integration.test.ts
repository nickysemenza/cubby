import { auditLogListOut } from "@cubby/schemas/audit";
import { answerProducer } from "@cubby/schemas/field-provenance";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import {
  mailboxDiscoveryProgress,
  retainedMailClassificationWait,
  retainedMailContent,
} from "@cubby/schemas/mailbox-research";
import { preparePurchaseImportOut } from "@cubby/schemas/purchase-import";
import { runTargetOutcomeReceipt } from "@cubby/schemas/run-fields";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { generateShortcode } from "@cubby/schemas/values/shortcode";
import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { emailReviewConflictSql } from "~/domains/email/server/repo/email-sql";
import { reconcileEmail } from "~/domains/email/server/repo/reconcile-email";
import {
  imageExecutionReceiptsForJobs,
  receipt as imageExecutionReceiptSchema,
} from "~/domains/image-processing/server/repo/execution-receipts";
import { withEmailEvidenceWrite } from "~/domains/purchase-import/server/repo/email-evidence-write-scope";
import {
  promoteMailboxMessageToEmail,
  readExistingGmailMessageIds,
} from "~/domains/purchase-import/server/repo/gmail/persistence";
import type { GmailProvider } from "~/domains/purchase-import/server/repo/gmail/types";
import { reviewEmailEvidence } from "~/domains/purchase-import/server/repo/mail-decision-review";
import { ingestGmailMessages } from "~/domains/purchase-import/server/service/gmail/ingest";
import { executeAtomicOperation } from "~/domains/run/server/repo/operation";
import { kernelCtx } from "~/domains/run/server/service/suggestion-sweep.fixtures";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import {
  listAiUsageFilterOptions,
  summarizeAiUsage,
} from "~/server/ai/repo/ai-usage";
import * as dbCore from "~/server/db/helpers/core";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import * as requestScope from "~/server/db/request-scope";
import {
  aiUsage,
  aiUsageDailyRollup,
  answer,
  auditLog,
  dataExceptionRecord,
  decision,
  email,
  emailClassificationObservation,
  emailPurchaseLink,
  entityAttachment,
  externalSource,
  image,
  imageProcessingEvent,
  imageProcessingJob,
  ledgerParty,
  mailboxMessage,
  mailHandlingReceipt,
  orderMail,
  purchase,
  qualitySnapshot,
  run,
  runOperation,
  shipmentSourceCapture,
  vendor,
} from "~/server/db/schema";
import { entityKindLiveCountsSql } from "~/server/entity-kernel/repo/entity-identity-writer";
import {
  AUDIT_LOG_ARCHIVE_POINTER_KEY,
  AUDIT_LOG_BLOB_ARCHIVE_PREFIX,
  parseAuditLogBlobPointer,
} from "~/server/generic/audit-log/repo/audit-log-blob-archive";
import { getAuditLog } from "~/server/generic/audit-log/repo/audit-log-read";
import {
  decodeGzipJson,
  productionBlobStorage,
} from "~/server/generic/blob-storage/repo/blob-storage";
import { createMemoryR2Bucket } from "~/server/generic/blob-storage/repo/memory-r2-bucket";
import { insertEntityFixtures } from "~/server/testing/repo.fixtures";

import {
  compactEndedRunOperations,
  compactFinishedMailDiscoveryProgress,
  compactOldImageProcessingReceiptDiagnostics,
  compactOldUnrelatedEmails,
  offloadOldAuditLogBlobs,
  pruneEndedMailHandlingReceipts,
  pruneOldClassificationObservations,
  pruneOldImageProcessingEvents,
  pruneRetiredAndEphemeralAnswers,
  rollupOldAiUsage,
  runMachineryRetentionPage,
  stripOldRunInputs,
} from "./machinery-retention";

const DAY_MS = 24 * 60 * 60 * 1000;

describe("machinery retention", () => {
  const ctx = withTestDb();
  const now = new Date("2026-12-05T12:00:00.000Z");
  const daysAgo = (days: number) => new Date(now.getTime() - days * DAY_MS);
  const makeParty = async () => {
    const shortcode = generateShortcode("ledgerParty");
    const [party] = await insertEntityFixtures(
      ctx.db,
      ledgerParty,
      "ledgerParty",
      [
        {
          shortcode,
          name: "Synthetic member",
          kind: "member",
        },
      ],
    );
    return { id: party!.id, shortcode };
  };

  it("prunes retired, expired semantic-query, expired/settled purchase.agent-turn Answers while keeping active Runs through quiet-hours recovery and preserving AuditLog provenance", async () => {
    const db = getDb(ctx.db);
    const hoursAgo = (hours: number) =>
      new Date(now.getTime() - hours * 60 * 60 * 1000);
    const party = await makeParty();
    const provenanceInputHash = "syn-ans-field-provenance";
    const [
      completedRun,
      failedRun,
      cancelledRun,
      deletedRun,
      needsReviewRun,
      runningRun,
    ] = await insertEntityFixtures(ctx.db, run, "run", [
      {
        shortcode: generateShortcode("run"),
        purpose: "mail_import",
        trigger: "manual",
        status: "completed",
        ledgerPartyId: party.id,
        actorUserId: ctx.actor.userId,
        actorName: "Synthetic Member",
        actorEmail: "syn@example.test",
        actorLedgerPartyShortcode: party.shortcode,
        coordinatorModel: coordinatorModelFor("mail_import"),
        startedAt: hoursAgo(1),
        endedAt: hoursAgo(0.5),
        createdAt: hoursAgo(1),
      },
      {
        shortcode: generateShortcode("run"),
        purpose: "mail_import",
        trigger: "manual",
        status: "failed",
        ledgerPartyId: party.id,
        actorUserId: ctx.actor.userId,
        actorName: "Synthetic Member",
        actorEmail: "syn@example.test",
        actorLedgerPartyShortcode: party.shortcode,
        coordinatorModel: coordinatorModelFor("mail_import"),
        startedAt: hoursAgo(1),
        endedAt: hoursAgo(0.5),
        createdAt: hoursAgo(1),
      },
      {
        shortcode: generateShortcode("run"),
        purpose: "mail_import",
        trigger: "manual",
        status: "cancelled",
        ledgerPartyId: party.id,
        actorUserId: ctx.actor.userId,
        actorName: "Synthetic Member",
        actorEmail: "syn@example.test",
        actorLedgerPartyShortcode: party.shortcode,
        coordinatorModel: coordinatorModelFor("mail_import"),
        startedAt: hoursAgo(1),
        endedAt: hoursAgo(0.5),
        createdAt: hoursAgo(1),
      },
      {
        shortcode: generateShortcode("run"),
        purpose: "mail_import",
        trigger: "manual",
        status: "running",
        ledgerPartyId: party.id,
        actorUserId: ctx.actor.userId,
        actorName: "Synthetic Member",
        actorEmail: "syn@example.test",
        actorLedgerPartyShortcode: party.shortcode,
        coordinatorModel: coordinatorModelFor("mail_import"),
        startedAt: hoursAgo(1),
        deletedAt: hoursAgo(0.5),
        createdAt: hoursAgo(1),
      },
      {
        shortcode: generateShortcode("run"),
        purpose: "mail_import",
        trigger: "manual",
        status: "needs_review",
        ledgerPartyId: party.id,
        actorUserId: ctx.actor.userId,
        actorName: "Synthetic Member",
        actorEmail: "syn@example.test",
        actorLedgerPartyShortcode: party.shortcode,
        coordinatorModel: coordinatorModelFor("mail_import"),
        startedAt: hoursAgo(1),
        endedAt: hoursAgo(0.5),
        createdAt: hoursAgo(1),
      },
      {
        shortcode: generateShortcode("run"),
        purpose: "mail_import",
        trigger: "manual",
        status: "running",
        ledgerPartyId: party.id,
        actorUserId: ctx.actor.userId,
        actorName: "Synthetic Member",
        actorEmail: "syn@example.test",
        actorLedgerPartyShortcode: party.shortcode,
        coordinatorModel: coordinatorModelFor("mail_import"),
        startedAt: hoursAgo(1),
        createdAt: hoursAgo(1),
      },
    ]);
    await db.insert(answer).values([
      {
        inputHash: "syn-ans-turn-legacy-old",
        feature: "purchase.agent-turn",
        producer: "model",
        model: "synthetic",
        promptVersion: "1",
        output: { ok: true },
        createdAt: hoursAgo(13),
      },
      {
        inputHash: "syn-ans-turn-legacy-quiet-hours",
        feature: "purchase.agent-turn",
        producer: "model",
        model: "synthetic",
        promptVersion: "1",
        output: { ok: true },
        createdAt: hoursAgo(10),
      },
      {
        inputHash: "syn-ans-turn-running-quiet-hours",
        feature: "purchase.agent-turn",
        producer: "model",
        model: "synthetic",
        promptVersion: "1",
        runId: runningRun!.id,
        output: { ok: true },
        createdAt: hoursAgo(10),
      },
      {
        inputHash: "syn-ans-turn-running-expired",
        feature: "purchase.agent-turn",
        producer: "model",
        model: "synthetic",
        promptVersion: "1",
        runId: runningRun!.id,
        output: { ok: true },
        createdAt: hoursAgo(25),
      },
      {
        inputHash: "syn-ans-turn-live-needs-review",
        feature: "purchase.agent-turn",
        producer: "model",
        model: "synthetic",
        promptVersion: "1",
        runId: needsReviewRun!.id,
        output: { ok: true },
        createdAt: hoursAgo(10),
      },
      {
        inputHash: "syn-ans-turn-settled-completed",
        feature: "purchase.agent-turn",
        producer: "model",
        model: "synthetic",
        promptVersion: "1",
        runId: completedRun!.id,
        output: { ok: true },
        createdAt: hoursAgo(1),
      },
      {
        inputHash: "syn-ans-turn-settled-failed",
        feature: "purchase.agent-turn",
        producer: "model",
        model: "synthetic",
        promptVersion: "1",
        runId: failedRun!.id,
        output: { ok: true },
        createdAt: hoursAgo(1),
      },
      {
        inputHash: "syn-ans-turn-settled-cancelled",
        feature: "purchase.agent-turn",
        producer: "model",
        model: "synthetic",
        promptVersion: "1",
        runId: cancelledRun!.id,
        output: { ok: true },
        createdAt: hoursAgo(1),
      },
      {
        inputHash: "syn-ans-turn-settled-deleted",
        feature: "purchase.agent-turn",
        producer: "model",
        model: "synthetic",
        promptVersion: "1",
        runId: deletedRun!.id,
        output: { ok: true },
        createdAt: hoursAgo(1),
      },
      {
        inputHash: "syn-ans-legacy",
        feature: "legacy:field-suggestion",
        producer: "model",
        model: "synthetic",
        promptVersion: "1",
        output: { ok: true },
        createdAt: daysAgo(2),
      },
      {
        inputHash: "syn-ans-semantic-old",
        feature: "semantic-query",
        producer: "model",
        model: "synthetic",
        promptVersion: "1",
        output: { ok: true },
        createdAt: daysAgo(45),
      },
      {
        inputHash: "syn-ans-semantic-fresh",
        feature: "semantic-query",
        producer: "model",
        model: "synthetic",
        promptVersion: "1",
        output: { ok: true },
        createdAt: daysAgo(5),
      },
      {
        inputHash: "syn-ans-live",
        feature: "mailbox-triage",
        producer: "model",
        model: "synthetic",
        promptVersion: "1",
        output: { ok: true },
        createdAt: daysAgo(60),
      },
      {
        inputHash: provenanceInputHash,
        feature: "field-suggestion",
        producer: "model",
        model: "synthetic",
        promptVersion: "1",
        recordKey: `ledgerParty:${party.id}`,
        field: "name",
        output: {
          proposal: {
            value: "Synthetic Member",
            label: "Synthetic Member",
            confidence: 0.95,
            runnerUp: null,
          },
        },
        createdAt: daysAgo(90),
      },
      {
        inputHash: "syn-ans-image-cost",
        feature: "image.process",
        producer: "model",
        model: "synthetic",
        promptVersion: "1",
        costMicros: 1_200,
        raw: JSON.stringify({ standardCostMicros: 4_500 }),
        output: { ok: true },
        createdAt: daysAgo(90),
      },
    ]);
    const [auditRow] = await db
      .insert(auditLog)
      .values({
        entityKind: "ledgerParty",
        entityId: party.id,
        action: "update",
        userId: ctx.actor.userId,
        changes: { name: { from: null, to: "Synthetic Member" } },
        provenance: {
          scope: { kind: "fields", key: `ledgerParty:${party.id}` },
          version: 1,
          inputs: [{ kind: "answer", inputHash: provenanceInputHash }],
        },
      })
      .returning({ id: auditLog.id });

    const outcome = await pruneRetiredAndEphemeralAnswers(ctx.db, { now });
    expect(outcome).toEqual({ affected: 9, more: false });

    // Run a full retention page too and confirm AuditLog -> Answer join and image standardCostMicros survive.
    const page = await runMachineryRetentionPage(ctx.db, { now });
    expect(page.more).toBe(false);

    const remaining = (
      await db.select({ inputHash: answer.inputHash }).from(answer)
    ).map((r) => r.inputHash);
    expect(remaining.sort()).toEqual([
      provenanceInputHash,
      "syn-ans-image-cost",
      "syn-ans-live",
      "syn-ans-semantic-fresh",
      "syn-ans-turn-legacy-quiet-hours",
      "syn-ans-turn-running-quiet-hours",
    ]);

    const joined = await db.execute<{
      auditId: string;
      inputHash: string;
    }>(sql`
      SELECT l.id::text AS "auditId", a."inputHash"
      FROM "AuditLog" l
      CROSS JOIN LATERAL jsonb_array_elements(l.provenance->'inputs') used
      JOIN "Answer" a ON a."inputHash" = used->>'inputHash'
      WHERE l.id = ${auditRow!.id}::uuid
    `);
    expect(joined.rows).toEqual([
      { auditId: auditRow!.id, inputHash: provenanceInputHash },
    ]);

    const imageAnswer = (
      await db.execute<{
        costMicros: string;
        raw: string | null;
      }>(sql`
      SELECT "costMicros"::text AS "costMicros", raw
      FROM "Answer" WHERE "inputHash" = 'syn-ans-image-cost'
    `)
    ).rows[0];
    expect(Number(imageAnswer?.costMicros)).toBe(1_200);
    expect(JSON.parse(imageAnswer!.raw!)).toEqual({
      standardCostMicros: 4_500,
    });
  });

  it("rolls up old AiUsage losslessly into AiUsageDailyRollup and clears observation FK", async () => {
    const db = getDb(ctx.db);
    const party = await makeParty();
    const [mail] = await insertEntityFixtures(ctx.db, email, "email", [
      {
        shortcode: generateShortcode("email"),
        ledgerPartyId: party.id,
        provider: "gmail",
        mailboxId: "syn-mailbox",
        messageId: "syn-msg-1",
        sender: "shop@example.test",
        subject: "Synthetic receipt",
        checksum: "a".repeat(64),
        status: "completed",
      },
    ]);

    const oldDate = new Date(Date.now() - 45 * DAY_MS);
    const freshDate = new Date(Date.now() - 2 * DAY_MS);
    const [oldOne] = await db
      .insert(aiUsage)
      .values([
        {
          feature: "field-suggestion",
          provider: "openai",
          model: "gpt-synthetic",
          operation: "generate",
          inputTokens: 1000,
          outputTokens: 200,
          standardCost: 0.05,
          chargedCost: 0.02,
          costEvidence: {
            billingReason: "plan",
            standard: {
              source: "estimate",
              pricingSnapshot: {
                provider: "openai",
                model: "gpt-synthetic",
                capturedAt: "2026-10-01T00:00:00Z",
                rates: {
                  input: 20,
                  output: 150,
                  cache_read: 2,
                  cache_write: 25,
                },
              },
            },
            charged: null,
          },
          durationMs: 400,
          transport: "gateway",
          createdAt: oldDate,
        },
        {
          feature: "field-suggestion",
          provider: "openai",
          model: "gpt-synthetic",
          operation: "generate",
          inputTokens: 500,
          outputTokens: 100,
          standardCost: 0.025,
          chargedCost: 0.01,
          costEvidence: {
            billingReason: "cache",
            standard: {
              source: "estimate",
              pricingSnapshot: {
                provider: "openai",
                model: "gpt-synthetic",
                capturedAt: "2026-10-01T00:00:00Z",
                rates: {
                  input: 20,
                  output: 150,
                  cache_read: 2,
                  cache_write: 25,
                },
              },
            },
            charged: null,
          },
          durationMs: 250,
          transport: "gateway",
          createdAt: oldDate,
        },
        {
          feature: "mailbox-triage",
          provider: "openai",
          model: "gpt-synthetic-fresh",
          operation: "generate",
          inputTokens: 300,
          outputTokens: 50,
          standardCost: 0.01,
          chargedCost: 0.01,
          durationMs: 120,
          transport: "gateway",
          createdAt: freshDate,
        },
      ])
      .returning({ id: aiUsage.id });

    await db.insert(emailClassificationObservation).values({
      emailId: mail!.id,
      classification: "related",
      stage: "model",
      usageId: oldOne!.id,
    });

    const beforeSummary = await summarizeAiUsage(ctx.db, 90);

    // Roll up 1 row per batch to prove repeated ON CONFLICT merges match live sums.
    const first = await rollupOldAiUsage(ctx.db, {
      retentionDays: 30,
      batchSize: 1,
    });
    expect(first).toEqual({ affected: 1, more: true });
    const second = await rollupOldAiUsage(ctx.db, {
      retentionDays: 30,
      batchSize: 1,
    });
    expect(second).toEqual({ affected: 1, more: true });
    const third = await rollupOldAiUsage(ctx.db, {
      retentionDays: 30,
      batchSize: 1,
    });
    expect(third).toEqual({ affected: 0, more: false });

    const afterSummary = await summarizeAiUsage(ctx.db, 90);
    expect(afterSummary).toEqual(beforeSummary);

    const remainingRaw = await db.select({ id: aiUsage.id }).from(aiUsage);
    expect(remainingRaw).toHaveLength(1);
    const rolledRows = await db.select().from(aiUsageDailyRollup);
    expect(rolledRows).toHaveLength(1);
    expect(rolledRows[0]?.callCount).toBe(2);

    const [obs] = await db
      .select({ usageId: emailClassificationObservation.usageId })
      .from(emailClassificationObservation);
    expect(obs?.usageId).toBeNull();

    const options = await listAiUsageFilterOptions(ctx.db);
    expect(options.feature).toEqual(["field-suggestion", "mailbox-triage"]);
    expect(options.model).toEqual(["gpt-synthetic", "gpt-synthetic-fresh"]);
  });

  it("preserves usage metrics and live job grouping across partial retention batches", async () => {
    const db = getDb(ctx.db);
    const endDay = "2026-12-05";
    const day = "2026-10-15";
    const key = {
      feature: "field-suggestion",
      provider: "openai",
      model: "gpt-synthetic",
      operation: "generate",
      transport: "gateway" as const,
    };
    const [untouched] = await db
      .insert(aiUsageDailyRollup)
      .values([
        {
          ...key,
          day: "2026-10-01",
          jobKind: "describe_image",
          cacheStatus: "hit",
          applicationCacheStatus: "none",
          inputTokens: 400,
          standardCost: 1.5,
          chargedCost: 0.5,
          savings: 1,
          comparedCalls: 2,
          callCount: 2,
          billingReasons: ["discount"],
        },
        {
          ...key,
          day,
          inputTokens: 100_000,
          outputTokens: 50_000,
          cacheReadTokens: 20_000,
          cacheWriteTokens: 10_000,
          standardCost: 1,
          chargedCost: 0.5,
          standardUnpricedCount: 1,
          savings: 0.5,
          comparedCalls: 1,
          callCount: 2,
          failedWithoutUsageCount: 1,
          billingReasons: ["plan"],
          splitInput: 0.25,
          splitCacheWrite: 0.125,
          splitCacheRead: 0.0625,
          splitOutput: 0.5,
          unsplitCost: 0.0625,
          savedPlan: 0.5,
          durationMs: 100,
        },
      ])
      .returning();

    const estimate = { source: "estimate" } as const;
    const rated = {
      ...estimate,
      pricingSnapshot: {
        provider: key.provider,
        model: key.model,
        capturedAt: "2026-10-15T00:00:00Z",
        rates: { input: 2, output: 8, cache_read: 0.5, cache_write: 4 },
      },
    };
    const calls: Partial<typeof aiUsage.$inferInsert>[] = [
      {
        inputTokens: 1_000_000,
        outputTokens: 500_000,
        cacheReadTokens: 500_000,
        cacheWriteTokens: 250_000,
        standardCost: 7.25,
        chargedCost: 0,
        costEvidence: {
          billingReason: "plan",
          standard: rated,
          charged: estimate,
        },
        durationMs: 400,
      },
      {
        standardCost: 4,
        chargedCost: 0,
        costEvidence: {
          billingReason: "cache",
          standard: rated,
          charged: estimate,
          avoidedUsage: {
            inputTokens: 500_000,
            outputTokens: 250_000,
            cacheReadTokens: 1_000_000,
            cacheWriteTokens: 125_000,
          },
        },
        durationMs: 20,
      },
      {
        inputTokens: 100,
        outputTokens: 50,
        standardCost: 1.5,
        chargedCost: 0.25,
        costEvidence: {
          billingReason: "subscriber_credit",
          standard: estimate,
          charged: estimate,
        },
        durationMs: 120,
      },
      {
        inputTokens: 200,
        outputTokens: 100,
        standardCost: 1,
        chargedCost: 0.75,
        costEvidence: {
          billingReason: "discount",
          standard: estimate,
          charged: estimate,
        },
        durationMs: 80,
      },
      {
        inputTokens: 50,
        outputTokens: 25,
        standardCost: 0.5,
        costEvidence: {
          billingReason: "unknown",
          standard: estimate,
          charged: null,
        },
        durationMs: 60,
      },
      {
        inputTokens: 40,
        outputTokens: 20,
        chargedCost: 0.25,
        costEvidence: {
          billingReason: "standard",
          standard: null,
          charged: estimate,
        },
        durationMs: 45,
      },
      { status: "failed", durationMs: 30 },
      { status: "failed", inputTokens: 10, durationMs: 25 },
      {
        jobKind: "describe_image",
        cacheStatus: "hit",
        applicationCacheStatus: "miss",
        inputTokens: 500,
        outputTokens: 250,
        standardCost: 0.25,
        chargedCost: 0.125,
        durationMs: 90,
      },
      {
        jobKind: "describe_image",
        jobId: "fresh",
        cacheStatus: "miss",
        applicationCacheStatus: "hit",
        inputTokens: 300,
        outputTokens: 50,
        standardCost: 0.5,
        chargedCost: 0.5,
        durationMs: 120,
        createdAt: new Date("2026-12-03T19:00:00.000Z"),
      },
    ];
    await db.insert(aiUsage).values(
      calls.map((call, index) => ({
        ...call,
        ...key,
        durationMs: call.durationMs ?? 0,
        jobId: call.jobId ?? `old-${index}`,
        createdAt: call.createdAt ?? new Date(`${day}T19:00:00.000Z`),
      })),
    );
    const summarize = () => summarizeAiUsage(ctx.db, 90, "by_feature", endDay);
    const before = await summarize();
    expect(
      before.find((row) => row.day === day && row.jobKind === null),
    ).toMatchObject({
      jobId: null,
      cacheStatus: null,
      applicationCacheStatus: null,
      inputTokens: 1_100_400,
      outputTokens: 550_195,
      cacheReadTokens: 520_000,
      cacheWriteTokens: 260_000,
      standardCost: 15.25,
      chargedCost: 1.75,
      standardUnpricedCount: 3,
      chargedUnpricedCount: 2,
      savings: 13.25,
      comparedCalls: 5,
      count: 10,
      failedWithoutUsageCount: 2,
      billingReasons: [
        "standard",
        "plan",
        "subscriber_credit",
        "cache",
        "discount",
        "unknown",
      ],
      standardCostSplit: {
        input: 3.25,
        cacheWrite: 1.625,
        cacheRead: 0.8125,
        output: 6.5,
        unsplitCost: 3.0625,
        unsplitCount: 5,
      },
      savingsByReason: {
        plan: 7.75,
        subscriberCredit: 1.25,
        cache: 4,
        discount: 0.25,
      },
      durationMs: 880,
    });
    expect(
      before.find((row) => row.day === day && row.jobKind === "describe_image"),
    ).toMatchObject({
      count: 1,
      cacheStatus: "hit",
      applicationCacheStatus: "miss",
    });
    expect(await summarizeAiUsage(ctx.db, 90, "by_job", endDay)).toHaveLength(
      10,
    );

    for (const affected of [2, 2, 2, 2, 1]) {
      expect(await rollupOldAiUsage(ctx.db, { now, batchSize: 2 })).toEqual({
        affected,
        more: affected === 2,
      });
    }

    expect(await summarize()).toEqual(before);
    expect(await summarizeAiUsage(ctx.db, 90, "by_job", endDay)).toMatchObject([
      {
        jobId: "fresh",
        cacheStatus: "miss",
        applicationCacheStatus: "hit",
        count: 1,
      },
    ]);
    const rollups = await db.select().from(aiUsageDailyRollup);
    expect(rollups).toHaveLength(3);
    expect(rollups.find((row) => row.day === "2026-10-01")).toEqual(untouched);
    expect(
      rollups.find((row) => row.day === day && row.jobKind === ""),
    ).toMatchObject({
      cacheStatus: "",
      applicationCacheStatus: "",
      callCount: 10,
    });
  });

  it("adds each row once when concurrent retention batches share a rollup key", async () => {
    const db = getDb(ctx.db);
    const reasons = ["plan", "cache", "discount", "subscriber_credit"] as const;
    await db.insert(aiUsage).values(
      reasons.map((billingReason, index) => ({
        feature: "concurrent-rollup",
        provider: "openai",
        model: "gpt-synthetic",
        operation: "generate",
        transport: "gateway" as const,
        inputTokens: 10 * (index + 1),
        standardCost: 0.5,
        chargedCost: 0.25,
        costEvidence: { billingReason, standard: null, charged: null },
        durationMs: 100,
        createdAt: new Date("2026-10-16T19:00:00.000Z"),
      })),
    );

    const roll = () => rollupOldAiUsage(ctx.db, { now, batchSize: 2 });
    const batches = await Promise.all([roll(), roll()]);
    expect(batches.map(({ affected }) => affected)).toEqual([2, 2]);
    expect(await db.select({ id: aiUsage.id }).from(aiUsage)).toHaveLength(0);
    expect(await db.select().from(aiUsageDailyRollup)).toMatchObject([
      {
        inputTokens: 100,
        standardCost: 2,
        chargedCost: 1,
        savings: 1,
        comparedCalls: 4,
        callCount: 4,
        durationMs: 400,
        billingReasons: [...reasons].sort(),
        savedPlan: 0.25,
        savedSubscriberCredit: 0.25,
        savedCache: 0.25,
        savedDiscount: 0.25,
      },
    ]);
  });

  it("strips input from completed mail_discovery and failed ai_refresh Runs while keeping failed mail_discovery, mail_import, and active successors", async () => {
    const db = getDb(ctx.db);
    const party = await makeParty();
    const syntheticChecksum = "a".repeat(64);
    const freshDiscoveryInput = {
      kind: "mail_research" as const,
      sources: [
        {
          orderMailId: "00000000-0000-4000-8000-000000000002",
          checksum: syntheticChecksum,
        },
      ],
    };
    const oldImportInput = {
      kind: "mail_research" as const,
      sources: [
        {
          orderMailId: "00000000-0000-4000-8000-000000000004",
          checksum: syntheticChecksum,
        },
      ],
    };
    const failedDiscoveryInput = {
      kind: "mail_research" as const,
      sources: [
        {
          orderMailId: "00000000-0000-4000-8000-000000000005",
          checksum: syntheticChecksum,
        },
      ],
    };
    const completedWithSuccessorInput = {
      kind: "mail_research" as const,
      sources: [
        {
          orderMailId: "00000000-0000-4000-8000-000000000006",
          checksum: syntheticChecksum,
        },
      ],
    };
    const [
      oldDiscovery,
      oldFailedDiscovery,
      expiredFailedDiscovery,
      oldCompletedWithActiveSuccessor,
      freshDiscovery,
      oldFailedRefresh,
      oldImport,
    ] = await insertEntityFixtures(ctx.db, run, "run", [
      {
        shortcode: generateShortcode("run"),
        ledgerPartyId: party.id,
        actorLedgerPartyShortcode: party.shortcode,
        actorName: "Synthetic",
        actorUserId: ctx.actor.userId,
        actorEmail: "synthetic@example.test",
        purpose: "mail_discovery",
        status: "completed",
        trigger: "scheduled",
        input: {
          kind: "mail_research",
          sources: [
            {
              orderMailId: "00000000-0000-4000-8000-000000000001",
              checksum: syntheticChecksum,
            },
          ],
        },
        endedAt: daysAgo(20),
      },
      {
        shortcode: generateShortcode("run"),
        ledgerPartyId: party.id,
        actorLedgerPartyShortcode: party.shortcode,
        actorName: "Synthetic",
        actorUserId: ctx.actor.userId,
        actorEmail: "synthetic@example.test",
        purpose: "mail_discovery",
        status: "failed",
        trigger: "scheduled",
        input: failedDiscoveryInput,
        endedAt: daysAgo(20),
      },
      {
        shortcode: generateShortcode("run"),
        ledgerPartyId: party.id,
        actorLedgerPartyShortcode: party.shortcode,
        actorName: "Synthetic",
        actorUserId: ctx.actor.userId,
        actorEmail: "synthetic@example.test",
        purpose: "mail_discovery",
        status: "failed",
        trigger: "scheduled",
        input: failedDiscoveryInput,
        endedAt: daysAgo(35),
      },
      {
        shortcode: generateShortcode("run"),
        ledgerPartyId: party.id,
        actorLedgerPartyShortcode: party.shortcode,
        actorName: "Synthetic",
        actorUserId: ctx.actor.userId,
        actorEmail: "synthetic@example.test",
        purpose: "mail_discovery",
        status: "completed",
        trigger: "scheduled",
        input: completedWithSuccessorInput,
        endedAt: daysAgo(20),
      },
      {
        shortcode: generateShortcode("run"),
        ledgerPartyId: party.id,
        actorLedgerPartyShortcode: party.shortcode,
        actorName: "Synthetic",
        actorUserId: ctx.actor.userId,
        actorEmail: "synthetic@example.test",
        purpose: "mail_discovery",
        status: "completed",
        trigger: "scheduled",
        input: freshDiscoveryInput,
        endedAt: daysAgo(3),
      },
      {
        shortcode: generateShortcode("run"),
        ledgerPartyId: party.id,
        actorLedgerPartyShortcode: party.shortcode,
        actorName: "Synthetic",
        actorUserId: ctx.actor.userId,
        actorEmail: "synthetic@example.test",
        purpose: "ai_refresh",
        status: "failed",
        trigger: "manual",
        input: {
          kind: "mail_research",
          sources: [
            {
              orderMailId: "00000000-0000-4000-8000-000000000003",
              checksum: syntheticChecksum,
            },
          ],
        },
        endedAt: daysAgo(40),
      },
      {
        shortcode: generateShortcode("run"),
        ledgerPartyId: party.id,
        actorLedgerPartyShortcode: party.shortcode,
        actorName: "Synthetic",
        actorUserId: ctx.actor.userId,
        actorEmail: "synthetic@example.test",
        purpose: "mail_import",
        coordinatorModel: coordinatorModelFor("mail_import"),
        status: "completed",
        trigger: "manual",
        input: oldImportInput,
        endedAt: daysAgo(60),
      },
    ]);

    await insertEntityFixtures(ctx.db, run, "run", [
      {
        shortcode: generateShortcode("run"),
        ledgerPartyId: party.id,
        actorLedgerPartyShortcode: party.shortcode,
        actorName: "Synthetic",
        actorUserId: ctx.actor.userId,
        actorEmail: "synthetic@example.test",
        purpose: "mail_discovery",
        status: "running",
        trigger: "manual",
        predecessorRunId: oldCompletedWithActiveSuccessor!.id,
        input: null,
      },
    ]);

    const outcome = await stripOldRunInputs(ctx.db, { now });
    expect(outcome).toEqual({ affected: 3, more: false });

    const inputs = new Map(
      (
        await db.execute<{ id: string; input: unknown }>(
          sql`SELECT id, input FROM "Run"`,
        )
      ).rows.map((r) => [r.id, r.input]),
    );
    expect(inputs.get(oldDiscovery!.id)).toBeNull();
    expect(inputs.get(oldFailedDiscovery!.id)).toEqual(failedDiscoveryInput);
    expect(inputs.get(expiredFailedDiscovery!.id)).toBeNull();
    expect(inputs.get(oldCompletedWithActiveSuccessor!.id)).toEqual(
      completedWithSuccessorInput,
    );
    expect(inputs.get(oldFailedRefresh!.id)).toBeNull();
    expect(inputs.get(freshDiscovery!.id)).toEqual(freshDiscoveryInput);
    expect(inputs.get(oldImport!.id)).toEqual(oldImportInput);

    const page = await runMachineryRetentionPage(ctx.db, { now });
    expect(page.more).toBe(false);
    expect(page.runProgressCompacted).toBe(0);
  });

  it("compacts bulky page and transient keys from ended mail_discovery progress idempotently while keeping failed Run input for in-place retry", async () => {
    const db = getDb(ctx.db);
    const party = await makeParty();
    const syntheticChecksum = "b".repeat(64);
    const retryableFailedInput = {
      kind: "mail_research" as const,
      sources: [
        {
          orderMailId: "00000000-0000-4000-8000-000000000007",
          checksum: syntheticChecksum,
        },
      ],
    };
    const syntheticCoverage = {
      version: 1 as const,
      baselineHistoryId: "100",
      broad: { pageToken: null, completed: false },
      scoped: [],
      history: {
        historyId: "100",
        pageToken: null,
        targetHistoryId: null,
      },
    };
    const bulkyProgress = {
      attempt: 2,
      phase: "failed" as const,
      discoveryScope: { kind: "mailbox" as const, mode: "broad" as const },
      admissionClass: "automatic" as const,
      pagesDone: 7,
      saved: 12,
      deleted: 1,
      excluded: 3,
      unrelated: 18,
      events: 9,
      droppedEvents: 2,
      page: {
        messageIds: ["msg-1", "msg-2"],
        events: [],
        startCoverage: syntheticCoverage,
        nextCoverage: syntheticCoverage,
        retainedOrderMailIds: [],
      },
      admissionRecovery: { reason: "capacity" as const, checks: 2 },
      databaseRetry: { failures: 1, until: "2026-11-10T00:00:00.000Z" },
      slotYield: "quiet_hours" as const,
      historyPause: { kind: "funding" as const, dispatchError: "paused" },
      admissionRequestedAt: "2026-11-10T00:00:00.000Z",
      fundingWaitUntil: "2026-11-11T00:00:00.000Z",
      fundingReleasedAt: "2026-11-12T00:00:00.000Z",
      memberRequestedAt: "2026-11-10T01:00:00.000Z",
    };

    const [oldFailed, oldCompleted, freshCompleted, runningOld] =
      await insertEntityFixtures(ctx.db, run, "run", [
        {
          shortcode: generateShortcode("run"),
          ledgerPartyId: party.id,
          actorLedgerPartyShortcode: party.shortcode,
          actorName: "Synthetic",
          actorUserId: ctx.actor.userId,
          actorEmail: "synthetic@example.test",
          purpose: "mail_discovery",
          status: "failed",
          trigger: "scheduled",
          input: retryableFailedInput,
          progress: bulkyProgress,
          endedAt: daysAgo(20),
        },
        {
          shortcode: generateShortcode("run"),
          ledgerPartyId: party.id,
          actorLedgerPartyShortcode: party.shortcode,
          actorName: "Synthetic",
          actorUserId: ctx.actor.userId,
          actorEmail: "synthetic@example.test",
          purpose: "mail_discovery",
          status: "completed",
          trigger: "scheduled",
          input: null,
          progress: { ...bulkyProgress, phase: "completed" as const },
          endedAt: daysAgo(25),
        },
        {
          shortcode: generateShortcode("run"),
          ledgerPartyId: party.id,
          actorLedgerPartyShortcode: party.shortcode,
          actorName: "Synthetic",
          actorUserId: ctx.actor.userId,
          actorEmail: "synthetic@example.test",
          purpose: "mail_discovery",
          status: "completed",
          trigger: "scheduled",
          input: null,
          progress: { ...bulkyProgress, phase: "completed" as const },
          endedAt: daysAgo(5),
        },
        {
          shortcode: generateShortcode("run"),
          ledgerPartyId: party.id,
          actorLedgerPartyShortcode: party.shortcode,
          actorName: "Synthetic",
          actorUserId: ctx.actor.userId,
          actorEmail: "synthetic@example.test",
          purpose: "mail_discovery",
          status: "running",
          trigger: "scheduled",
          input: null,
          progress: { ...bulkyProgress, phase: "fetching" as const },
          createdAt: daysAgo(30),
        },
      ]);

    const page = await runMachineryRetentionPage(ctx.db, { now });
    expect(page.runInputsStripped).toBe(0);
    expect(page.runProgressCompacted).toBe(2);
    expect(page.more).toBe(false);

    const rowsById = new Map(
      (
        await db.execute<{
          id: string;
          input: unknown;
          progress: Record<string, unknown>;
        }>(sql`SELECT id, input, progress FROM "Run"`)
      ).rows.map((r) => [r.id, r]),
    );

    const compactedFailed = rowsById.get(oldFailed!.id);
    expect(compactedFailed?.input).toEqual(retryableFailedInput);
    expect(compactedFailed?.progress).toEqual({
      attempt: 2,
      phase: "failed",
      discoveryScope: { kind: "mailbox", mode: "broad" },
      admissionClass: "automatic",
      pagesDone: 7,
      saved: 12,
      deleted: 1,
      excluded: 3,
      unrelated: 18,
      events: 9,
      droppedEvents: 2,
    });
    expect(
      mailboxDiscoveryProgress.safeParse(compactedFailed?.progress).success,
    ).toBe(true);

    const compactedCompleted = rowsById.get(oldCompleted!.id)?.progress;
    expect(compactedCompleted).not.toHaveProperty("page");
    expect(compactedCompleted).not.toHaveProperty("fundingWaitUntil");
    expect(mailboxDiscoveryProgress.safeParse(compactedCompleted).success).toBe(
      true,
    );

    // Recent ended run and active running run retain their page blob.
    expect(rowsById.get(freshCompleted!.id)?.progress).toHaveProperty("page");
    expect(rowsById.get(runningOld!.id)?.progress).toHaveProperty("page");

    // Strictly idempotent on second call.
    const second = await compactFinishedMailDiscoveryProgress(ctx.db, { now });
    expect(second).toEqual({ affected: 0, more: false });
  });

  it("clears ended Run liveProgress/progressHistory (>14d) and offloads legacy ShipmentSourceCapture HTML to R2", async () => {
    const db = getDb(ctx.db);
    const party = await makeParty();
    const livePayload = {
      generation: "syn-gen-1",
      sequence: 1,
      eventId: "evt-1",
      phase: "running",
      currentItem: null,
      awaitingApproval: false,
      detail: "Synthetic progress",
      createdAt: "2026-11-10T00:00:00.000Z",
    };
    const historyPayload = [livePayload];
    const liveWithWork = {
      ...livePayload,
      work: {
        current: {
          phase: "extract",
          label: "Extracting recipes",
          unit: "recipe",
          processed: 4,
          total: 4,
          failures: 0,
          sampledAt: "2026-11-10T00:00:00.000Z",
          ratePerSecond: null,
          finished: true,
        },
        completed: [],
      },
    };
    const [oldEndedRun, oldRunWithWork, freshEndedRun] =
      await insertEntityFixtures(ctx.db, run, "run", [
        {
          shortcode: generateShortcode("run"),
          ledgerPartyId: party.id,
          actorLedgerPartyShortcode: party.shortcode,
          actorName: "Synthetic",
          actorUserId: ctx.actor.userId,
          actorEmail: "synthetic@example.test",
          purpose: "mail_import",
          coordinatorModel: coordinatorModelFor("mail_import"),
          status: "completed",
          trigger: "manual",
          liveProgress: livePayload,
          progressHistory: historyPayload,
          progressEventIds: ["evt-1"],
          endedAt: daysAgo(20),
        },
        {
          shortcode: generateShortcode("run"),
          ledgerPartyId: party.id,
          actorLedgerPartyShortcode: party.shortcode,
          actorName: "Synthetic",
          actorUserId: ctx.actor.userId,
          actorEmail: "synthetic@example.test",
          purpose: "file_import",
          status: "completed",
          trigger: "manual",
          liveProgress: liveWithWork,
          progressHistory: historyPayload,
          progressEventIds: ["evt-work"],
          endedAt: daysAgo(20),
        },
        {
          shortcode: generateShortcode("run"),
          ledgerPartyId: party.id,
          actorLedgerPartyShortcode: party.shortcode,
          actorName: "Synthetic",
          actorUserId: ctx.actor.userId,
          actorEmail: "synthetic@example.test",
          purpose: "mail_import",
          coordinatorModel: coordinatorModelFor("mail_import"),
          status: "completed",
          trigger: "manual",
          liveProgress: livePayload,
          progressHistory: historyPayload,
          progressEventIds: ["evt-2"],
          endedAt: daysAgo(3),
        },
      ]);

    const legacyChecksum = "c".repeat(64);
    const [legacyCapture] = await db
      .insert(shipmentSourceCapture)
      .values({
        sourceKey: "email:synthetic-legacy-1",
        checksum: legacyChecksum,
        source: {
          kind: "email",
          emailId: generateShortcode("email"),
          checksum: legacyChecksum,
        },
        originalContent: {
          snippet: "Shipped",
          bodyText: "Synthetic shipment notice",
          bodyHtml:
            '<html><body><a href="https://promo.example.test/click?token=PROMOTRACK123456">Shop sale</a><a href="https://www.ups.com/track?tracknum=1Z%39%39%39AA10123456784">Track package</a></body></html>',
        },
        actorUserId: ctx.actor.userId,
      })
      .returning({ id: shipmentSourceCapture.id });

    const page = await runMachineryRetentionPage(ctx.db, { now });
    expect(page.more).toBe(false);
    expect(page.runLiveProgressCleared).toBe(2);
    expect(page.shipmentCapturesOffloaded).toBe(1);

    const runRows = new Map(
      (
        await db.execute<{
          id: string;
          liveProgress: unknown;
          progressHistory: unknown;
          progressEventIds: unknown;
        }>(
          sql`SELECT id, "liveProgress", "progressHistory", "progressEventIds" FROM "Run"`,
        )
      ).rows.map((r) => [r.id, r]),
    );
    expect(runRows.get(oldEndedRun!.id)?.liveProgress).toBeNull();
    expect(runRows.get(oldEndedRun!.id)?.progressHistory).toBeNull();
    expect(runRows.get(oldEndedRun!.id)?.progressEventIds).toEqual(["evt-1"]);
    // File-import runs preserve final `liveProgress.work` counts while still clearing `progressHistory`.
    expect(runRows.get(oldRunWithWork!.id)?.liveProgress).toEqual(liveWithWork);
    expect(runRows.get(oldRunWithWork!.id)?.progressHistory).toBeNull();
    expect(runRows.get(freshEndedRun!.id)?.liveProgress).toEqual(livePayload);

    const [offloaded] = await db
      .select()
      .from(shipmentSourceCapture)
      .where(sql`${shipmentSourceCapture.id} = ${legacyCapture!.id}::uuid`);
    expect(offloaded?.originalContent).toBeNull();
    expect(offloaded?.contentObjectKey).toMatch(
      /^shipment-source-capture\/[a-f0-9]{64}\.json\.gz$/u,
    );
    expect(offloaded?.searchText).toContain("1Z999AA10123456784");
    expect(offloaded?.searchText).not.toContain("PROMOTRACK123456");
    expect(offloaded?.extractedEvidence?.links).toHaveLength(1);
    expect(offloaded?.extractedEvidence?.links[0]?.href).toContain(
      "ups.com/track",
    );

    const blob = await productionBlobStorage.get(offloaded!.contentObjectKey!);
    const decoded = await decodeGzipJson(retainedMailContent, blob);
    expect(decoded.bodyHtml).toContain("ups.com/track");

    // Second pass is strictly idempotent.
    const second = await runMachineryRetentionPage(ctx.db, { now });
    expect(second.runLiveProgressCleared).toBe(0);
    expect(second.shipmentCapturesOffloaded).toBe(0);
  });

  it("clears unread Answer.raw and prunes superseded EmailClassificationObservations on every day with exact eligibility", async () => {
    const db = getDb(ctx.db);
    const party = await makeParty();

    const planNodeSchema = z.object({
      "Node Type": z.string(),
      "Relation Name": z.string().optional(),
      "Index Name": z.string().optional(),
      Plans: z.array(z.unknown()).optional(),
    });
    const collectNodes = (raw: unknown) => {
      const nodes: Array<z.infer<typeof planNodeSchema>> = [];
      const visit = (value: unknown) => {
        const node = planNodeSchema.parse(value);
        nodes.push(node);
        node.Plans?.forEach(visit);
      };
      const top = z
        .array(
          z.object({ "QUERY PLAN": z.array(z.object({ Plan: z.unknown() })) }),
        )
        .parse(raw);
      visit(top[0]!["QUERY PLAN"][0]!.Plan);
      return nodes;
    };

    // 1. Seed 4,000 Answer rows (retained image features with bulky raw + non-image with null raw)
    // plus targeted old/fresh clearable rows so Answer heap >> partial index.
    await db.execute(sql`
      INSERT INTO "Answer" (
        "inputHash", feature, producer, "promptVersion", output, raw, "createdAt"
      )
      SELECT
        'syn-ans-bulk-' || g::text,
        CASE WHEN g % 3 = 0 THEN ${"image.process"} ELSE ${"mailbox-triage"} END,
        ${answerProducer.enum.model},
        '1',
        jsonb_build_object('pad', repeat('a', 256)),
        CASE WHEN g % 3 = 0 THEN repeat('r', 512) ELSE NULL END,
        ${daysAgo(30)}::timestamp
      FROM generate_series(1, 4000) AS g
    `);
    await db.insert(answer).values([
      {
        inputHash: "syn-raw-clear-old",
        feature: "mailbox-triage",
        producer: "model",
        promptVersion: "1",
        output: { ok: true },
        raw: "old unread payload",
        createdAt: daysAgo(10),
      },
      {
        inputHash: "syn-raw-keep-fresh",
        feature: "mailbox-triage",
        producer: "model",
        promptVersion: "1",
        output: { ok: true },
        raw: "fresh unread payload",
        createdAt: daysAgo(2),
      },
      {
        inputHash: "syn-raw-keep-image",
        feature: "image.cloud",
        producer: "model",
        promptVersion: "1",
        output: { ok: true },
        raw: "retained image payload",
        createdAt: daysAgo(20),
      },
    ]);

    const [endedRun, recentEndedRun, activeRun] = await insertEntityFixtures(
      ctx.db,
      run,
      "run",
      [
        {
          shortcode: generateShortcode("run"),
          ledgerPartyId: party.id,
          actorLedgerPartyShortcode: party.shortcode,
          actorName: "Synthetic",
          actorUserId: ctx.actor.userId,
          actorEmail: "synthetic@example.test",
          purpose: "mail_discovery",
          status: "completed",
          trigger: "scheduled",
          endedAt: daysAgo(20),
        },
        {
          shortcode: generateShortcode("run"),
          ledgerPartyId: party.id,
          actorLedgerPartyShortcode: party.shortcode,
          actorName: "Synthetic",
          actorUserId: ctx.actor.userId,
          actorEmail: "synthetic@example.test",
          purpose: "mail_discovery",
          status: "completed",
          trigger: "scheduled",
          endedAt: daysAgo(5),
        },
        {
          shortcode: generateShortcode("run"),
          ledgerPartyId: party.id,
          actorLedgerPartyShortcode: party.shortcode,
          actorName: "Synthetic",
          actorUserId: ctx.actor.userId,
          actorEmail: "synthetic@example.test",
          purpose: "mail_discovery",
          status: "running",
          trigger: "scheduled",
        },
      ],
    );

    const currentChecksum = "1".repeat(64);
    const staleChecksum = "2".repeat(64);
    const [retainedMail] = await db
      .insert(orderMail)
      .values({
        ledgerPartyId: party.id,
        rawChecksum: currentChecksum,
      })
      .returning({ id: orderMail.id });

    const [
      prunableMail,
      singleObsMail,
      sameChecksumMail,
      freshObsMail,
      activeRunMail,
      decisionSubjectMail,
      reimportDecisionMail,
      receiptMail,
    ] = await insertEntityFixtures(ctx.db, email, "email", [
      {
        shortcode: generateShortcode("email"),
        ledgerPartyId: party.id,
        provider: "gmail",
        mailboxId: "syn-mailbox",
        messageId: "syn-eco-prunable",
        checksum: currentChecksum,
        status: "completed",
      },
      {
        shortcode: generateShortcode("email"),
        ledgerPartyId: party.id,
        provider: "gmail",
        mailboxId: "syn-mailbox",
        messageId: "syn-eco-single",
        checksum: currentChecksum,
        status: "completed",
      },
      {
        shortcode: generateShortcode("email"),
        ledgerPartyId: party.id,
        provider: "gmail",
        mailboxId: "syn-mailbox",
        messageId: "syn-eco-same-chk",
        checksum: currentChecksum,
        status: "completed",
      },
      {
        shortcode: generateShortcode("email"),
        ledgerPartyId: party.id,
        provider: "gmail",
        mailboxId: "syn-mailbox",
        messageId: "syn-eco-fresh",
        checksum: currentChecksum,
        status: "completed",
      },
      {
        shortcode: generateShortcode("email"),
        ledgerPartyId: party.id,
        provider: "gmail",
        mailboxId: "syn-mailbox",
        messageId: "syn-eco-active-run",
        checksum: currentChecksum,
        status: "completed",
      },
      {
        shortcode: generateShortcode("email"),
        ledgerPartyId: party.id,
        provider: "gmail",
        mailboxId: "syn-mailbox",
        messageId: "syn-eco-decision",
        orderMailId: retainedMail!.id,
        checksum: currentChecksum,
        status: "completed",
      },
      {
        shortcode: generateShortcode("email"),
        ledgerPartyId: party.id,
        provider: "gmail",
        mailboxId: "syn-mailbox",
        messageId: "syn-eco-reimport",
        checksum: currentChecksum,
        status: "completed",
      },
      {
        shortcode: generateShortcode("email"),
        ledgerPartyId: party.id,
        provider: "gmail",
        mailboxId: "syn-mailbox",
        messageId: "syn-eco-receipt",
        checksum: currentChecksum,
        status: "completed",
      },
    ]);

    const insertedObs = await db
      .insert(emailClassificationObservation)
      .values([
        // Prunable: old, stale checksum, has newer, ended Run, unreferenced.
        {
          emailId: prunableMail!.id,
          runId: endedRun!.id,
          checksum: staleChecksum,
          classification: "unrelated",
          stage: "model",
          createdAt: daysAgo(25),
        },
        // Prunable: old, null checksum, has newer, null runId.
        {
          emailId: prunableMail!.id,
          runId: null,
          checksum: null,
          classification: "unrelated",
          stage: "rule",
          createdAt: daysAgo(22),
        },
        // Kept: latest observation for prunableMail.
        {
          emailId: prunableMail!.id,
          runId: endedRun!.id,
          checksum: currentChecksum,
          classification: "related",
          stage: "model",
          createdAt: daysAgo(20),
        },
        // Kept: only observation for singleObsMail despite stale checksum.
        {
          emailId: singleObsMail!.id,
          checksum: staleChecksum,
          classification: "unrelated",
          stage: "model",
          createdAt: daysAgo(25),
        },
        // Kept: checksum matches Email.checksum even though a newer obs exists.
        {
          emailId: sameChecksumMail!.id,
          checksum: currentChecksum,
          classification: "unrelated",
          stage: "rule",
          createdAt: daysAgo(25),
        },
        {
          emailId: sameChecksumMail!.id,
          checksum: currentChecksum,
          classification: "related",
          stage: "model",
          createdAt: daysAgo(20),
        },
        // Kept: younger than 14-day window.
        {
          emailId: freshObsMail!.id,
          checksum: staleChecksum,
          classification: "unrelated",
          stage: "model",
          createdAt: daysAgo(5),
        },
        {
          emailId: freshObsMail!.id,
          checksum: currentChecksum,
          classification: "related",
          stage: "model",
          createdAt: daysAgo(2),
        },
        // Kept: Run is still running.
        {
          emailId: activeRunMail!.id,
          runId: activeRun!.id,
          checksum: staleChecksum,
          classification: "unrelated",
          stage: "model",
          createdAt: daysAgo(25),
        },
        {
          emailId: activeRunMail!.id,
          runId: endedRun!.id,
          checksum: currentChecksum,
          classification: "related",
          stage: "model",
          createdAt: daysAgo(20),
        },
        // Kept: referenced by assignment Decision on email:<id>.
        {
          emailId: decisionSubjectMail!.id,
          checksum: staleChecksum,
          classification: "unrelated",
          stage: "model",
          createdAt: daysAgo(25),
        },
        {
          emailId: decisionSubjectMail!.id,
          checksum: currentChecksum,
          classification: "related",
          stage: "model",
          createdAt: daysAgo(20),
        },
        // Kept: referenced by reimport-purchase Decision.
        {
          emailId: reimportDecisionMail!.id,
          checksum: staleChecksum,
          classification: "unrelated",
          stage: "model",
          createdAt: daysAgo(25),
        },
        {
          emailId: reimportDecisionMail!.id,
          checksum: currentChecksum,
          classification: "related",
          stage: "model",
          createdAt: daysAgo(20),
        },
        // Kept: referenced by a retained MailHandlingReceipt on a recently ended Run.
        {
          emailId: receiptMail!.id,
          runId: recentEndedRun!.id,
          checksum: staleChecksum,
          classification: "unrelated",
          stage: "model",
          createdAt: daysAgo(25),
        },
        {
          emailId: receiptMail!.id,
          runId: recentEndedRun!.id,
          checksum: currentChecksum,
          classification: "related",
          stage: "model",
          createdAt: daysAgo(20),
        },
      ])
      .returning({ id: emailClassificationObservation.id });

    const [
      prunableEndedId,
      prunableNullId,
      keptLatestPrunableId,
      keptSingleId,
      keptSameChkId,
      ,
      keptFreshId,
      ,
      keptActiveRunId,
      ,
      keptDecisionSubjectId,
      ,
      keptReimportId,
      ,
      keptReceiptId,
    ] = insertedObs.map((r) => r.id);

    await db.insert(decision).values([
      {
        channel: "assignment",
        subject: `email:${decisionSubjectMail!.id}`,
        slot: "review:syn-1",
        field: "review:syn-1",
        kind: "set",
        value: { subjectId: keptDecisionSubjectId! },
        actorKind: "member",
      },
      {
        channel: "assignment",
        subject: `purchase:${crypto.randomUUID()}`,
        slot: "reimport-purchase",
        field: "reimport-purchase",
        kind: "set",
        value: { observationId: keptReimportId! },
        actorKind: "member",
      },
    ]);
    await db.insert(mailHandlingReceipt).values({
      runId: recentEndedRun!.id,
      emailId: receiptMail!.id,
      key: "syn-receipt-key-1",
      receipt: { observationId: keptReceiptId! },
    });

    await db.execute(sql`VACUUM ANALYZE "Answer"`);

    // Verify EXPLAIN for Answer raw-clear uses Answer_clearable_raw_createdAt_idx under generic plan.
    const answerCutoffIso = daysAgo(7).toISOString();
    const answerPlanNodes = await withTransaction(ctx.db, async (tx) => {
      await tx.execute(sql`SET LOCAL plan_cache_mode = force_generic_plan`);
      await tx.execute(sql`
        PREPARE answer_raw_probe (timestamp) AS
        SELECT a."inputHash"
        FROM "Answer" a
        WHERE a.raw IS NOT NULL
          AND a.feature NOT IN ('image.cloud', 'image.device', 'image.process', 'image.process.lift')
          AND a."createdAt" < $1
        ORDER BY a."createdAt" ASC
        LIMIT 1000
      `);
      const explained = await tx.execute<{ "QUERY PLAN": unknown }>(
        sql.raw(
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE answer_raw_probe('${answerCutoffIso}'::timestamp)`,
        ),
      );
      await tx.execute(sql`DEALLOCATE answer_raw_probe`);
      return collectNodes(explained.rows);
    });
    expect(
      answerPlanNodes.some(
        (n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "Answer",
      ),
    ).toBe(false);
    expect(
      answerPlanNodes.some(
        (n) => n["Index Name"] === "Answer_clearable_raw_createdAt_idx",
      ),
    ).toBe(true);

    // Observations drain on every day (not Sunday-only); `now` is a Saturday.
    // Expected deletions on Saturday:
    // - prunableEndedId, prunableNullId (stale checksum superseded)
    // - keptSameChkId (superseded same-checksum 'observed' row on sameChecksumMail)
    const saturday = await runMachineryRetentionPage(ctx.db, {
      now,
      cursor: { phase: "answerRaw" },
      budgetMs: 30_000,
    });
    expect(saturday.answerRawCleared).toBe(1);
    expect(saturday.classificationObservationsPruned).toBe(3);

    // Second pass is strictly idempotent.
    const second = await runMachineryRetentionPage(ctx.db, {
      now,
      cursor: { phase: "emailClassificationObservations" },
      budgetMs: 30_000,
    });
    expect(second.classificationObservationsPruned).toBe(0);

    const answerRawRows = new Map(
      (
        await db.execute<{ inputHash: string; raw: string | null }>(
          sql`SELECT "inputHash", raw FROM "Answer" WHERE "inputHash" IN ('syn-raw-clear-old', 'syn-raw-keep-fresh', 'syn-raw-keep-image')`,
        )
      ).rows.map((r) => [r.inputHash, r.raw]),
    );
    expect(answerRawRows.get("syn-raw-clear-old")).toBeNull();
    expect(answerRawRows.get("syn-raw-keep-fresh")).toBe(
      "fresh unread payload",
    );
    expect(answerRawRows.get("syn-raw-keep-image")).toBe(
      "retained image payload",
    );

    const remainingIds = new Set(
      (
        await db.execute<{ id: string }>(
          sql`SELECT id FROM "EmailClassificationObservation" WHERE id = ANY(ARRAY[${sql.join(
            insertedObs.map((r) => sql`${r.id}::uuid`),
            sql`, `,
          )}])`,
        )
      ).rows.map((r) => r.id),
    );
    expect(remainingIds.has(prunableEndedId!)).toBe(false);
    expect(remainingIds.has(prunableNullId!)).toBe(false);
    expect(remainingIds.has(keptSameChkId!)).toBe(false);
    for (const keptId of [
      keptLatestPrunableId,
      keptSingleId,
      keptFreshId,
      keptActiveRunId,
      keptDecisionSubjectId,
      keptReimportId,
      keptReceiptId,
    ]) {
      expect(remainingIds.has(keptId!)).toBe(true);
    }
  });

  it("preserves latest applied/automated observations, reviewable completed-mail evidence, and publication payloads across every pruning branch", async () => {
    const db = getDb(ctx.db);
    const party = await makeParty();
    const currentChecksum = "3".repeat(64);
    const staleChecksum = "9".repeat(64);
    const syntheticPublication = {
      originalCapture: {
        version: "gmail-original-v1" as const,
        status: "complete" as const,
        binding: {
          provider: "gmail" as const,
          ledgerPartyId: party.id,
          mailboxId: "syn-mailbox",
          messageId: "syn-msg-pub",
          threadId: null,
          internalDate: null,
        },
        parts: [
          {
            path: "0",
            metadataDigest: "4".repeat(64),
            bodyDigest: "5".repeat(64),
            bodyBytes: 128,
          },
        ],
        contentDigest: "6".repeat(64),
      },
    };

    const [endedRun] = await insertEntityFixtures(ctx.db, run, "run", [
      {
        shortcode: generateShortcode("run"),
        ledgerPartyId: party.id,
        actorLedgerPartyShortcode: party.shortcode,
        actorName: "Synthetic",
        actorUserId: ctx.actor.userId,
        actorEmail: "synthetic@example.test",
        purpose: "mail_discovery",
        status: "completed",
        trigger: "scheduled",
        endedAt: daysAgo(25),
      },
    ]);

    const [
      settledUnrelatedMail,
      excludedMail,
      pendingMail,
      uncertainMail,
      memberResolvedModelMail,
      memberResolvedDecisionMail,
      newerUnverifiedSameChkMail,
      newerUnverifiedStaleChkMail,
      olderDecisionNewerAppliedMail,
      heldUnrelatedMail,
      carrierFeedMail,
      retryExceptionMail,
      decisionRetainedPubMail,
    ] = await insertEntityFixtures(ctx.db, email, "email", [
      {
        shortcode: generateShortcode("email"),
        ledgerPartyId: party.id,
        provider: "gmail",
        mailboxId: "syn-mailbox",
        messageId: "syn-eco-settled-unrelated",
        checksum: currentChecksum,
        status: "completed",
        classification: "unrelated",
        classificationStage: "model",
      },
      {
        shortcode: generateShortcode("email"),
        ledgerPartyId: party.id,
        provider: "gmail",
        mailboxId: "syn-mailbox",
        messageId: "syn-eco-excluded",
        checksum: currentChecksum,
        status: "excluded",
        classification: "unrelated",
        classificationStage: "rule",
      },
      {
        shortcode: generateShortcode("email"),
        ledgerPartyId: party.id,
        provider: "gmail",
        mailboxId: "syn-mailbox",
        messageId: "syn-eco-pending",
        checksum: currentChecksum,
        status: "pending",
        classification: "related",
        classificationStage: "model",
      },
      {
        shortcode: generateShortcode("email"),
        ledgerPartyId: party.id,
        provider: "gmail",
        mailboxId: "syn-mailbox",
        messageId: "syn-eco-uncertain",
        checksum: currentChecksum,
        status: "completed",
        classification: "uncertain",
        classificationStage: "model",
      },
      {
        shortcode: generateShortcode("email"),
        ledgerPartyId: party.id,
        provider: "gmail",
        mailboxId: "syn-mailbox",
        messageId: "syn-eco-member-resolved-model",
        checksum: currentChecksum,
        status: "completed",
        classification: "related",
        classificationStage: "resolution",
      },
      {
        shortcode: generateShortcode("email"),
        ledgerPartyId: party.id,
        provider: "gmail",
        mailboxId: "syn-mailbox",
        messageId: "syn-eco-member-resolved-decision",
        checksum: currentChecksum,
        status: "completed",
        classification: "related",
        classificationStage: "resolution",
      },
      {
        shortcode: generateShortcode("email"),
        ledgerPartyId: party.id,
        provider: "gmail",
        mailboxId: "syn-mailbox",
        messageId: "syn-eco-unverified-same-chk",
        checksum: currentChecksum,
        status: "completed",
        classification: "related",
        classificationStage: "model",
      },
      {
        shortcode: generateShortcode("email"),
        ledgerPartyId: party.id,
        provider: "gmail",
        mailboxId: "syn-mailbox",
        messageId: "syn-eco-unverified-stale-chk",
        checksum: currentChecksum,
        status: "completed",
        classification: "related",
        classificationStage: "model",
      },
      {
        shortcode: generateShortcode("email"),
        ledgerPartyId: party.id,
        provider: "gmail",
        mailboxId: "syn-mailbox",
        messageId: "syn-eco-decision-older-applied",
        checksum: currentChecksum,
        status: "completed",
        classification: "related",
        classificationStage: "model",
      },
      {
        shortcode: generateShortcode("email"),
        ledgerPartyId: party.id,
        provider: "gmail",
        mailboxId: "syn-mailbox",
        messageId: "syn-eco-held-unrelated",
        checksum: currentChecksum,
        status: "completed",
        classification: "unrelated",
        classificationStage: "model",
        runId: endedRun!.id,
      },
      {
        shortcode: generateShortcode("email"),
        ledgerPartyId: party.id,
        provider: "gmail",
        mailboxId: "syn-mailbox",
        messageId: "syn-eco-carrier-feed",
        checksum: currentChecksum,
        status: "completed",
        classification: "unrelated",
        classificationStage: "rule",
        structuredSignals: {
          version: 1,
          carrierFeed: "usps_informed_delivery",
          letterOnly: false,
          parcels: [],
          orders: [],
          trackingLinks: [],
        },
      },
      {
        shortcode: generateShortcode("email"),
        ledgerPartyId: party.id,
        provider: "gmail",
        mailboxId: "syn-mailbox",
        messageId: "syn-eco-retry-exception",
        checksum: currentChecksum,
        status: "completed",
        classification: "unrelated",
        classificationStage: "model",
        classificationReason: retainedMailClassificationWait.invalid_evidence,
      },
      {
        shortcode: generateShortcode("email"),
        ledgerPartyId: party.id,
        provider: "gmail",
        mailboxId: "syn-mailbox",
        messageId: "syn-eco-decision-pub",
        checksum: currentChecksum,
        status: "completed",
        classification: "related",
        classificationStage: "model",
      },
    ]);

    const inserted = await db
      .insert(emailClassificationObservation)
      .values([
        // Kept (including publication): unreviewed applied observation on completed email (ADR 0011 / email-decisions.ts).
        {
          emailId: settledUnrelatedMail!.id,
          runId: endedRun!.id,
          checksum: currentChecksum,
          classification: "unrelated",
          stage: "model",
          application: "applied",
          publication: syntheticPublication,
          createdAt: daysAgo(25),
        },
        // Pruned: non-latest superseded observation on excluded email.
        {
          emailId: excludedMail!.id,
          runId: endedRun!.id,
          checksum: currentChecksum,
          classification: "unrelated",
          stage: "rule",
          application: "observed",
          createdAt: daysAgo(26),
        },
        // Kept uniformly: latest applied & automated observation even on excluded email.
        {
          emailId: excludedMail!.id,
          runId: endedRun!.id,
          checksum: currentChecksum,
          classification: "unrelated",
          stage: "rule",
          application: "applied",
          createdAt: daysAgo(25),
        },
        // Pruned: non-automated observed row on excluded email (soft-deleted/excluded branch).
        {
          emailId: excludedMail!.id,
          runId: endedRun!.id,
          checksum: currentChecksum,
          classification: "unrelated",
          stage: null,
          application: "observed",
          createdAt: daysAgo(24),
        },
        // Pruned: superseded same-checksum applied observation on active pending email.
        {
          emailId: pendingMail!.id,
          runId: endedRun!.id,
          checksum: currentChecksum,
          classification: "unrelated",
          stage: "rule",
          application: "applied",
          createdAt: daysAgo(25),
        },
        // Kept (including publication): latest applied observation on active pending email.
        {
          emailId: pendingMail!.id,
          runId: endedRun!.id,
          checksum: currentChecksum,
          classification: "related",
          stage: "model",
          application: "applied",
          publication: syntheticPublication,
          createdAt: daysAgo(20),
        },
        // Kept: uncertain classification stays open for review.
        {
          emailId: uncertainMail!.id,
          runId: endedRun!.id,
          checksum: currentChecksum,
          classification: "uncertain",
          stage: "model",
          application: "applied",
          createdAt: daysAgo(20),
        },
        // Pruned: older automated prediction behind a newer automated prediction and resolution.
        {
          emailId: memberResolvedModelMail!.id,
          runId: endedRun!.id,
          checksum: currentChecksum,
          classification: "unrelated",
          stage: "rule",
          application: "applied",
          createdAt: daysAgo(25),
        },
        // Kept (including publication): latest automated (model) prediction behind a newer applied resolution (emailReviewConflictSql).
        {
          emailId: memberResolvedModelMail!.id,
          runId: endedRun!.id,
          checksum: currentChecksum,
          classification: "unrelated",
          stage: "model",
          application: "applied",
          publication: syntheticPublication,
          createdAt: daysAgo(20),
        },
        // Kept: newer applied resolution row on memberResolvedModelMail.
        {
          emailId: memberResolvedModelMail!.id,
          runId: endedRun!.id,
          checksum: currentChecksum,
          classification: "related",
          stage: "resolution",
          application: "applied",
          createdAt: daysAgo(18),
        },
        // Kept: latest automated (decision) prediction behind a newer applied resolution (emailReviewConflictSql).
        {
          emailId: memberResolvedDecisionMail!.id,
          runId: endedRun!.id,
          checksum: currentChecksum,
          classification: "unrelated",
          stage: "decision",
          application: "applied",
          createdAt: daysAgo(20),
        },
        // Kept: newer applied resolution row on memberResolvedDecisionMail.
        {
          emailId: memberResolvedDecisionMail!.id,
          runId: endedRun!.id,
          checksum: currentChecksum,
          classification: "related",
          stage: "resolution",
          application: "applied",
          createdAt: daysAgo(18),
        },
        // Kept: latest applied observation is NEVER superseded by a newer unverified row (same checksum).
        {
          emailId: newerUnverifiedSameChkMail!.id,
          runId: endedRun!.id,
          checksum: currentChecksum,
          classification: "related",
          stage: "model",
          application: "applied",
          createdAt: daysAgo(22),
        },
        // Kept: latest overall (unverified) row on active email.
        {
          emailId: newerUnverifiedSameChkMail!.id,
          runId: endedRun!.id,
          checksum: currentChecksum,
          classification: "unrelated",
          stage: "model",
          application: "unverified",
          createdAt: daysAgo(20),
        },
        // Kept: latest applied observation is NEVER deleted even with stale checksum when only a newer unverified row exists.
        {
          emailId: newerUnverifiedStaleChkMail!.id,
          runId: endedRun!.id,
          checksum: staleChecksum,
          classification: "related",
          stage: "model",
          application: "applied",
          createdAt: daysAgo(22),
        },
        // Kept: newer unverified row on active email.
        {
          emailId: newerUnverifiedStaleChkMail!.id,
          runId: endedRun!.id,
          checksum: currentChecksum,
          classification: "unrelated",
          stage: "model",
          application: "unverified",
          createdAt: daysAgo(20),
        },
        // Kept: older applied prediction referenced by Decision.
        {
          emailId: olderDecisionNewerAppliedMail!.id,
          runId: endedRun!.id,
          checksum: currentChecksum,
          classification: "unrelated",
          stage: "rule",
          application: "applied",
          createdAt: daysAgo(25),
        },
        // Kept: latest applied prediction must survive so reconcileEmail does not fall back to the older Decision-referenced row.
        {
          emailId: olderDecisionNewerAppliedMail!.id,
          runId: endedRun!.id,
          checksum: currentChecksum,
          classification: "related",
          stage: "model",
          application: "applied",
          createdAt: daysAgo(20),
        },
        // Kept: latest applied unrelated observation on email with holding runId (reconcile-email).
        {
          emailId: heldUnrelatedMail!.id,
          runId: endedRun!.id,
          checksum: currentChecksum,
          classification: "unrelated",
          stage: "model",
          application: "applied",
          createdAt: daysAgo(20),
        },
        // Kept: carrier-feed release guard even when superseded by a newer observation (mail-tracking-recovery).
        {
          emailId: carrierFeedMail!.id,
          runId: endedRun!.id,
          checksum: currentChecksum,
          classification: "unrelated",
          stage: "rule",
          reason: "A carrier feed lists the household's packages.",
          application: "applied",
          createdAt: daysAgo(22),
        },
        {
          emailId: carrierFeedMail!.id,
          runId: endedRun!.id,
          checksum: currentChecksum,
          classification: "unrelated",
          stage: "model",
          application: "applied",
          createdAt: daysAgo(20),
        },
        // Kept: exception retry counter even when superseded (session-classification-read).
        {
          emailId: retryExceptionMail!.id,
          runId: endedRun!.id,
          checksum: currentChecksum,
          classification: "unrelated",
          stage: "model",
          application: "applied",
          createdAt: daysAgo(22),
        },
        {
          emailId: retryExceptionMail!.id,
          runId: endedRun!.id,
          checksum: currentChecksum,
          classification: "unrelated",
          stage: "model",
          application: "applied",
          createdAt: daysAgo(20),
        },
        // Kept (including publication): referenced by assignment Decision on completed email.
        {
          emailId: decisionRetainedPubMail!.id,
          runId: endedRun!.id,
          checksum: currentChecksum,
          classification: "related",
          stage: "model",
          application: "applied",
          publication: syntheticPublication,
          createdAt: daysAgo(20),
        },
      ])
      .returning({ id: emailClassificationObservation.id });

    const [
      settledUnrelatedId,
      excludedOlderObservedId,
      excludedLatestAppliedId,
      excludedNullStageObservedId,
      pendingSupersededId,
      pendingLatestId,
      uncertainId,
      resolvedOlderAutoId,
      resolvedLatestModelAutoId,
      resolvedModelResolutionId,
      resolvedLatestDecisionAutoId,
      resolvedDecisionResolutionId,
      unverifiedSameChkAppliedId,
      unverifiedSameChkLatestId,
      unverifiedStaleChkAppliedId,
      unverifiedStaleChkLatestId,
      olderDecisionAppliedId,
      newerAppliedOverDecisionId,
      heldUnrelatedId,
      carrierFeedGuardId,
      carrierFeedLatestId,
      retryExceptionOlderId,
      retryExceptionLatestId,
      decisionRetainedPubId,
    ] = inserted.map((row) => row.id);

    await db.insert(decision).values([
      {
        channel: "assignment",
        subject: `email:${decisionRetainedPubMail!.id}`,
        slot: "review:syn-pub",
        field: "review:syn-pub",
        kind: "set",
        value: { subjectId: decisionRetainedPubId! },
        actorKind: "member",
      },
      {
        channel: "assignment",
        subject: `email:${olderDecisionNewerAppliedMail!.id}`,
        slot: "review:syn-older-applied",
        field: "review:syn-older-applied",
        kind: "set",
        value: { subjectId: olderDecisionAppliedId! },
        actorKind: "member",
      },
    ]);

    const outcome = await pruneOldClassificationObservations(ctx.db, { now });
    // 4 deleted (excludedOlderObservedId, excludedNullStageObservedId, pendingSupersededId, resolvedOlderAutoId);
    // zero publication payloads stripped.
    expect(outcome).toEqual({ affected: 4, more: false });

    const rows = new Map(
      (
        await db.execute<{ id: string; publication: unknown }>(
          sql`SELECT id, publication FROM "EmailClassificationObservation"`,
        )
      ).rows.map((row) => [row.id, row.publication]),
    );
    for (const prunedId of [
      excludedOlderObservedId,
      excludedNullStageObservedId,
      pendingSupersededId,
      resolvedOlderAutoId,
    ]) {
      expect(rows.has(prunedId!)).toBe(false);
    }
    for (const keptId of [
      settledUnrelatedId,
      excludedLatestAppliedId,
      pendingLatestId,
      uncertainId,
      resolvedLatestModelAutoId,
      resolvedModelResolutionId,
      resolvedLatestDecisionAutoId,
      resolvedDecisionResolutionId,
      unverifiedSameChkAppliedId,
      unverifiedSameChkLatestId,
      unverifiedStaleChkAppliedId,
      unverifiedStaleChkLatestId,
      olderDecisionAppliedId,
      newerAppliedOverDecisionId,
      heldUnrelatedId,
      carrierFeedGuardId,
      carrierFeedLatestId,
      retryExceptionOlderId,
      retryExceptionLatestId,
      decisionRetainedPubId,
    ]) {
      expect(rows.has(keptId!)).toBe(true);
    }

    // Publication payloads remain 100% intact across active, completed, and resolved emails.
    expect(rows.get(settledUnrelatedId!)).toEqual(syntheticPublication);
    expect(rows.get(pendingLatestId!)).toEqual(syntheticPublication);
    expect(rows.get(resolvedLatestModelAutoId!)).toEqual(syntheticPublication);
    expect(rows.get(decisionRetainedPubId!)).toEqual(syntheticPublication);

    // emailReviewConflictSql still detects conflicts for both model and decision stages behind resolutions.
    const conflicts = new Map(
      (
        await db.execute<{ id: string; conflict: boolean }>(sql`
          SELECT "Email".id::text AS id, ${emailReviewConflictSql()} AS conflict
          FROM "Email"
          WHERE "Email".id IN (
            ${memberResolvedModelMail!.id}::uuid,
            ${memberResolvedDecisionMail!.id}::uuid
          )
        `)
      ).rows.map((row) => [row.id, row.conflict]),
    );
    expect(conflicts.get(memberResolvedModelMail!.id)).toBe(true);
    expect(conflicts.get(memberResolvedDecisionMail!.id)).toBe(true);

    // reconcileEmail keeps the newer applied classification ("related") instead of regressing to the older Decision-referenced row ("unrelated").
    await reconcileEmail(ctx.db, olderDecisionNewerAppliedMail!.id);
    const [reconciledEmail] = (
      await db.execute<{ classification: string | null }>(sql`
        SELECT classification FROM "Email"
        WHERE id = ${olderDecisionNewerAppliedMail!.id}::uuid
      `)
    ).rows;
    expect(reconciledEmail?.classification).toBe("related");

    // Strictly idempotent on second pass.
    expect(await pruneOldClassificationObservations(ctx.db, { now })).toEqual({
      affected: 0,
      more: false,
    });
  });

  it("compacts ended RunOperation payloads across claim_next_work, target_outcome, and transient kinds while preserving protected kinds and FKs", async () => {
    const db = getDb(ctx.db);
    const party = await makeParty();
    const targetEmailId = crypto.randomUUID();
    const mailOutcomeId = crypto.randomUUID();

    const [
      oldCompletedRun,
      oldNeedsReviewRun,
      veryOldNeedsReviewRun,
      freshCompletedRun,
      activeRun,
    ] = await insertEntityFixtures(ctx.db, run, "run", [
      {
        shortcode: generateShortcode("run"),
        ledgerPartyId: party.id,
        actorLedgerPartyShortcode: party.shortcode,
        actorName: "Synthetic",
        actorUserId: ctx.actor.userId,
        actorEmail: "synthetic@example.test",
        purpose: "mail_import",
        coordinatorModel: coordinatorModelFor("mail_import"),
        status: "completed",
        trigger: "manual",
        endedAt: daysAgo(20),
      },
      {
        shortcode: generateShortcode("run"),
        ledgerPartyId: party.id,
        actorLedgerPartyShortcode: party.shortcode,
        actorName: "Synthetic",
        actorUserId: ctx.actor.userId,
        actorEmail: "synthetic@example.test",
        purpose: "mail_import",
        coordinatorModel: coordinatorModelFor("mail_import"),
        status: "needs_review",
        trigger: "manual",
        endedAt: daysAgo(20),
      },
      {
        shortcode: generateShortcode("run"),
        ledgerPartyId: party.id,
        actorLedgerPartyShortcode: party.shortcode,
        actorName: "Synthetic",
        actorUserId: ctx.actor.userId,
        actorEmail: "synthetic@example.test",
        purpose: "mail_import",
        coordinatorModel: coordinatorModelFor("mail_import"),
        status: "needs_review",
        trigger: "manual",
        endedAt: daysAgo(35),
      },
      {
        shortcode: generateShortcode("run"),
        ledgerPartyId: party.id,
        actorLedgerPartyShortcode: party.shortcode,
        actorName: "Synthetic",
        actorUserId: ctx.actor.userId,
        actorEmail: "synthetic@example.test",
        purpose: "mail_import",
        coordinatorModel: coordinatorModelFor("mail_import"),
        status: "completed",
        trigger: "manual",
        endedAt: daysAgo(3),
      },
      {
        shortcode: generateShortcode("run"),
        ledgerPartyId: party.id,
        actorLedgerPartyShortcode: party.shortcode,
        actorName: "Synthetic",
        actorUserId: ctx.actor.userId,
        actorEmail: "synthetic@example.test",
        purpose: "mail_import",
        coordinatorModel: coordinatorModelFor("mail_import"),
        status: "running",
        trigger: "manual",
        createdAt: daysAgo(30),
      },
    ]);

    const mailOutcomePayload = {
      id: mailOutcomeId,
      judgment: { kind: "unrelated", reason: "newsletter" },
      producer: {
        kind: "agent",
        model: null,
        revision: null,
        runId: oldCompletedRun!.id,
        evaluationId: null,
      },
      checksum: "7".repeat(64),
      fingerprint: "8".repeat(64),
      createdAt: daysAgo(20).toISOString(),
    };
    const commitReceipt = {
      runId: oldCompletedRun!.shortcode,
      operationId: "commit-1",
      items: [{ outcome: "created", purchaseId: "PUR-SYN1" }],
      auditIds: [crypto.randomUUID()],
      undoDigest: "9".repeat(64),
    };
    const preparePayload = [{ syntheticOrder: 1 }];
    const prepareFingerprint = await sha256Hex(JSON.stringify(preparePayload));
    const prepareResult = preparePurchaseImportOut.parse({
      runId: oldCompletedRun!.shortcode,
      operationId: "prepare-1",
      status: "running",
      orders: [],
    });
    const prepareReviewOldResult = preparePurchaseImportOut.parse({
      runId: veryOldNeedsReviewRun!.shortcode,
      operationId: "prepare-review-old",
      status: "running",
      orders: [],
    });
    const orderReadingPayload = { order: { lines: [{ title: "Synthetic" }] } };

    const insertedOps = await db
      .insert(runOperation)
      .values([
        // Deleted: legacy execution_authorization.
        {
          runId: oldCompletedRun!.id,
          operationId: "legacy-auth",
          kind: "execution_authorization",
          inputFingerprint: "fp-1",
          state: "completed",
          result: { legacy: true },
        },
        // Compacted: email claim_next_work drops bulky body/catalog while keeping routing keys.
        {
          runId: oldCompletedRun!.id,
          operationId: "claim-email",
          kind: "claim_next_work",
          inputFingerprint: "fp-2",
          state: "completed",
          result: {
            kind: "email",
            evidenceVersion: "v1",
            runId: oldCompletedRun!.shortcode,
            remaining: 0,
            email: {
              mailboxId: "mb-1",
              messageId: "msg-1",
              checksum: "a".repeat(64),
              bodyText: "Huge synthetic email body",
            },
            known: {
              senderVendor: { id: "vnd-1", name: "Synthetic Store" },
              catalogProducts: [{ id: "prd-1", title: "Huge catalog copy" }],
            },
          },
        },
        // Compacted: target_outcome strips bulky target.diff and extra keys, preserves target + mailOutcome.
        {
          runId: oldCompletedRun!.id,
          operationId: "target-outcome-1",
          kind: "target_outcome",
          inputFingerprint: "fp-3",
          state: "completed",
          result: {
            target: {
              entityKind: "email",
              entityId: targetEmailId,
              workKey: "wk-1",
              state: "completed",
              outcome: "verified",
              warning: null,
              diff: { bulkySnapshot: "x".repeat(512) },
              completedAt: daysAgo(20).toISOString(),
              targetFingerprint: "7".repeat(64),
            },
            mailOutcome: mailOutcomePayload,
            transientSnapshot: { rawHtml: "<html>bulky</html>" },
          },
        },
        // Protected: prepare_purchase_import is NEVER nulled so replay stays valid (import-orders.ts / operation.ts).
        {
          runId: oldCompletedRun!.id,
          operationId: "prepare-1",
          kind: "prepare_purchase_import",
          inputFingerprint: prepareFingerprint,
          state: "completed",
          result: prepareResult,
        },
        // Cleared to NULL: research_mail_page and product_capture_evidence on >14d completed Run.
        {
          runId: oldCompletedRun!.id,
          operationId: "research-page-1",
          kind: "research_mail_page",
          inputFingerprint: "fp-5",
          state: "completed",
          result: { messages: ["a", "b"] },
        },
        {
          runId: oldCompletedRun!.id,
          operationId: "capture-evidence-1",
          kind: "product_capture_evidence",
          inputFingerprint: "fp-6",
          state: "completed",
          result: { facts: [{ field: "brand", quote: "Synthetic" }] },
        },
        // Protected: commit_purchase_import (undo-import.ts) & browser.order_reading (printedCounts).
        {
          runId: oldCompletedRun!.id,
          operationId: "commit-1",
          kind: "commit_purchase_import",
          inputFingerprint: "fp-7",
          state: "completed",
          result: commitReceipt,
        },
        {
          runId: oldCompletedRun!.id,
          operationId: "order-reading-1",
          kind: "browser.order_reading",
          inputFingerprint: "fp-8",
          state: "completed",
          result: orderReadingPayload,
        },
        // Kept: needs_review Run within 30d keeps clearable research_mail_page.
        {
          runId: oldNeedsReviewRun!.id,
          operationId: "research-review-recent",
          kind: "research_mail_page",
          inputFingerprint: "fp-9",
          state: "completed",
          result: { messages: ["keep-for-review"] },
        },
        // Cleared: needs_review Run >30d clears clearable research_mail_page.
        {
          runId: veryOldNeedsReviewRun!.id,
          operationId: "research-review-old",
          kind: "research_mail_page",
          inputFingerprint: "fp-10",
          state: "completed",
          result: { messages: ["old-review"] },
        },
        // Protected: needs_review Run >30d still preserves prepare_purchase_import.
        {
          runId: veryOldNeedsReviewRun!.id,
          operationId: "prepare-review-old",
          kind: "prepare_purchase_import",
          inputFingerprint: prepareFingerprint,
          state: "completed",
          result: prepareReviewOldResult,
        },
        // Kept: fresh completed Run (<14d) and active Run keep everything.
        {
          runId: freshCompletedRun!.id,
          operationId: "research-fresh",
          kind: "research_mail_page",
          inputFingerprint: "fp-11",
          state: "completed",
          result: { messages: ["fresh"] },
        },
        {
          runId: activeRun!.id,
          operationId: "research-active",
          kind: "research_mail_page",
          inputFingerprint: "fp-12",
          state: "completed",
          result: { messages: ["active"] },
        },
      ])
      .returning({
        id: runOperation.id,
        operationId: runOperation.operationId,
      });

    const idByOp = new Map(insertedOps.map((r) => [r.operationId, r.id]));
    const outcome = await compactEndedRunOperations(ctx.db, { now });
    // 1 deleted + 1 claim + 1 target_outcome + 3 cleared = 6.
    expect(outcome).toEqual({ affected: 6, more: false });

    const rows = new Map(
      (
        await db.execute<{
          id: string;
          result: unknown;
          targetEntityId: string | null;
          targetEntityKind: string | null;
          hasMailOutcome: boolean;
        }>(sql`
          SELECT id, result, "targetEntityId"::text AS "targetEntityId",
            "targetEntityKind", "hasMailOutcome"
          FROM "RunOperation"
        `)
      ).rows.map((row) => [row.id, row]),
    );
    expect(rows.has(idByOp.get("legacy-auth")!)).toBe(false);
    expect(rows.get(idByOp.get("claim-email")!)?.result).toEqual({
      kind: "email",
      evidenceVersion: "v1",
      runId: oldCompletedRun!.shortcode,
      remaining: 0,
      email: {
        mailboxId: "mb-1",
        messageId: "msg-1",
        checksum: "a".repeat(64),
      },
      known: { senderVendor: { id: "vnd-1" } },
    });

    const compactedTarget = rows.get(idByOp.get("target-outcome-1")!);
    expect(
      runTargetOutcomeReceipt.safeParse(compactedTarget?.result).success,
    ).toBe(true);
    expect(compactedTarget?.result).toEqual({
      target: {
        entityKind: "email",
        entityId: targetEmailId,
        workKey: "wk-1",
        state: "completed",
        outcome: "verified",
        warning: null,
        diff: null,
        completedAt: daysAgo(20).toISOString(),
        targetFingerprint: "7".repeat(64),
      },
      mailOutcome: mailOutcomePayload,
    });
    expect(compactedTarget?.targetEntityId).toBe(targetEmailId);
    expect(compactedTarget?.targetEntityKind).toBe("email");
    expect(compactedTarget?.hasMailOutcome).toBe(true);

    expect(rows.get(idByOp.get("research-page-1")!)?.result).toBeNull();
    expect(rows.get(idByOp.get("capture-evidence-1")!)?.result).toBeNull();
    expect(rows.get(idByOp.get("research-review-old")!)?.result).toBeNull();

    // Protected and active/recent payloads remain intact.
    expect(rows.get(idByOp.get("prepare-1")!)?.result).toEqual(prepareResult);
    expect(rows.get(idByOp.get("prepare-review-old")!)?.result).toEqual(
      prepareReviewOldResult,
    );
    expect(rows.get(idByOp.get("commit-1")!)?.result).toEqual(commitReceipt);
    expect(rows.get(idByOp.get("order-reading-1")!)?.result).toEqual(
      orderReadingPayload,
    );
    expect(rows.get(idByOp.get("research-review-recent")!)?.result).toEqual({
      messages: ["keep-for-review"],
    });
    expect(rows.get(idByOp.get("research-fresh")!)?.result).toEqual({
      messages: ["fresh"],
    });
    expect(rows.get(idByOp.get("research-active")!)?.result).toEqual({
      messages: ["active"],
    });

    // Replay prepare_purchase_import through executeAtomicOperation to prove schema validation still passes.
    const replayedCompleted = await executeAtomicOperation(
      ctx.db,
      {
        runId: oldCompletedRun!.id,
        operationId: "prepare-1",
        kind: "prepare_purchase_import",
        payload: preparePayload,
        subject: "Preparation",
      },
      async (ledger) => ledger.replay(getDb(ctx.db), preparePurchaseImportOut),
    );
    expect(replayedCompleted).toEqual(prepareResult);

    const replayedReview = await executeAtomicOperation(
      ctx.db,
      {
        runId: veryOldNeedsReviewRun!.id,
        operationId: "prepare-review-old",
        kind: "prepare_purchase_import",
        payload: preparePayload,
        subject: "Preparation",
      },
      async (ledger) => ledger.replay(getDb(ctx.db), preparePurchaseImportOut),
    );
    expect(replayedReview).toEqual(prepareReviewOldResult);

    // Strictly idempotent.
    expect(await compactEndedRunOperations(ctx.db, { now })).toEqual({
      affected: 0,
      more: false,
    });
  });

  it("prunes ended MailHandlingReceipts before observations so released observations drain in the same pass", async () => {
    const db = getDb(ctx.db);
    const party = await makeParty();
    const checksum = "d".repeat(64);
    const [
      oldCompleted,
      recentCompleted,
      oldFailed,
      recentFailed,
      softDeletedRun,
      activeRun,
    ] = await insertEntityFixtures(ctx.db, run, "run", [
      {
        shortcode: generateShortcode("run"),
        ledgerPartyId: party.id,
        actorLedgerPartyShortcode: party.shortcode,
        actorName: "Synthetic",
        actorUserId: ctx.actor.userId,
        actorEmail: "synthetic@example.test",
        purpose: "mail_reclassify",
        status: "completed",
        trigger: "manual",
        endedAt: daysAgo(20),
      },
      {
        shortcode: generateShortcode("run"),
        ledgerPartyId: party.id,
        actorLedgerPartyShortcode: party.shortcode,
        actorName: "Synthetic",
        actorUserId: ctx.actor.userId,
        actorEmail: "synthetic@example.test",
        purpose: "mail_reclassify",
        status: "completed",
        trigger: "manual",
        endedAt: daysAgo(5),
      },
      {
        shortcode: generateShortcode("run"),
        ledgerPartyId: party.id,
        actorLedgerPartyShortcode: party.shortcode,
        actorName: "Synthetic",
        actorUserId: ctx.actor.userId,
        actorEmail: "synthetic@example.test",
        purpose: "mail_reclassify",
        status: "failed",
        trigger: "manual",
        endedAt: daysAgo(35),
      },
      {
        shortcode: generateShortcode("run"),
        ledgerPartyId: party.id,
        actorLedgerPartyShortcode: party.shortcode,
        actorName: "Synthetic",
        actorUserId: ctx.actor.userId,
        actorEmail: "synthetic@example.test",
        purpose: "mail_reclassify",
        status: "failed",
        trigger: "manual",
        endedAt: daysAgo(20),
      },
      {
        shortcode: generateShortcode("run"),
        ledgerPartyId: party.id,
        actorLedgerPartyShortcode: party.shortcode,
        actorName: "Synthetic",
        actorUserId: ctx.actor.userId,
        actorEmail: "synthetic@example.test",
        purpose: "mail_reclassify",
        status: "running",
        trigger: "manual",
        deletedAt: daysAgo(35),
        createdAt: daysAgo(40),
      },
      {
        shortcode: generateShortcode("run"),
        ledgerPartyId: party.id,
        actorLedgerPartyShortcode: party.shortcode,
        actorName: "Synthetic",
        actorUserId: ctx.actor.userId,
        actorEmail: "synthetic@example.test",
        purpose: "mail_reclassify",
        status: "running",
        trigger: "manual",
        createdAt: daysAgo(40),
      },
    ]);

    const [mail] = await insertEntityFixtures(ctx.db, email, "email", [
      {
        shortcode: generateShortcode("email"),
        ledgerPartyId: party.id,
        provider: "gmail",
        mailboxId: "syn-mailbox",
        messageId: "syn-mhr-1",
        checksum,
        status: "completed",
        classification: "unrelated",
        classificationStage: "model",
      },
    ]);

    const [releasedObs, latestKeptObs] = await db
      .insert(emailClassificationObservation)
      .values([
        // Superseded older observation initially protected by MailHandlingReceipt.
        {
          emailId: mail!.id,
          runId: oldCompleted!.id,
          checksum,
          classification: "unrelated",
          stage: "rule",
          application: "applied",
          createdAt: daysAgo(22),
        },
        // Newer latest applied automated observation that survives after the older one drains.
        {
          emailId: mail!.id,
          runId: oldCompleted!.id,
          checksum,
          classification: "unrelated",
          stage: "model",
          application: "applied",
          createdAt: daysAgo(20),
        },
      ])
      .returning({ id: emailClassificationObservation.id });

    await db.insert(mailHandlingReceipt).values([
      {
        runId: oldCompleted!.id,
        emailId: mail!.id,
        key: "syn-mhr-old-completed",
        receipt: { observationId: releasedObs!.id },
      },
      {
        runId: recentCompleted!.id,
        emailId: mail!.id,
        key: "syn-mhr-recent-completed",
        receipt: { ok: true },
      },
      {
        runId: oldFailed!.id,
        emailId: mail!.id,
        key: "syn-mhr-old-failed",
        receipt: { ok: true },
      },
      {
        runId: recentFailed!.id,
        emailId: mail!.id,
        key: "syn-mhr-recent-failed",
        receipt: { ok: true },
      },
      {
        runId: softDeletedRun!.id,
        emailId: mail!.id,
        key: "syn-mhr-soft-deleted",
        receipt: { ok: true },
      },
      {
        runId: activeRun!.id,
        emailId: mail!.id,
        key: "syn-mhr-active",
        receipt: { ok: true },
      },
    ]);

    const page = await runMachineryRetentionPage(ctx.db, {
      now,
      cursor: { phase: "mailHandlingReceipts" },
      budgetMs: 30_000,
    });
    expect(page.mailHandlingReceiptsPruned).toBe(3);
    expect(page.classificationObservationsPruned).toBe(1);
    expect(page.more).toBe(false);

    const remainingKeys = (
      await db
        .select({ key: mailHandlingReceipt.key })
        .from(mailHandlingReceipt)
    )
      .map((r) => r.key)
      .sort();
    expect(remainingKeys).toEqual([
      "syn-mhr-active",
      "syn-mhr-recent-completed",
      "syn-mhr-recent-failed",
    ]);
    const remainingObs = await db
      .select({ id: emailClassificationObservation.id })
      .from(emailClassificationObservation);
    expect(remainingObs).toEqual([{ id: latestKeptObs!.id }]);
    expect(await pruneEndedMailHandlingReceipts(ctx.db, { now })).toEqual({
      affected: 0,
      more: false,
    });
  });

  it("prunes >30d ImageProcessingEvent telemetry across keyset pages while preserving latest execution.receipt, image.answer, recent events, and active jobs", async () => {
    const db = getDb(ctx.db);
    const [img] = await insertEntityFixtures(ctx.db, image, "image", [
      {
        shortcode: generateShortcode("image"),
        key: `tests/retention/${crypto.randomUUID()}.jpg`,
        filename: "synthetic.jpg",
        contentType: "image/jpeg",
        size: 128,
        status: "UPLOADED",
      },
    ]);
    const [terminalJob, activeJob] = await insertEntityFixtures(
      ctx.db,
      imageProcessingJob,
      "imageJob",
      [
        {
          shortcode: generateShortcode("imageJob"),
          imageId: img!.id,
          kind: "describe_image",
          state: "ready",
          processorRevision: 1,
          sourceContentHash: "e".repeat(64),
          lane: "cloud",
        },
        {
          shortcode: generateShortcode("imageJob"),
          imageId: img!.id,
          kind: "identify_image",
          state: "pending",
          processorRevision: 1,
          sourceContentHash: "f".repeat(64),
          lane: "cloud",
        },
      ],
    );

    const attemptA = crypto.randomUUID();
    const attemptB = crypto.randomUUID();
    await db
      .insert(imageProcessingEvent)
      .values([
        // Kept: latest (only) execution.receipt for attemptB sits FIRST in index order,
        // proving the keyset cursor advances past kept receipts without stalling.
        {
          jobId: terminalJob!.id,
          eventKey: `${attemptB}:receipt:1`,
          event: "execution.receipt",
          details: { id: attemptB, state: "ready" },
          occurredAt: daysAgo(60),
        },
        // Pruned: older superseded execution.receipt for attemptA.
        {
          jobId: terminalJob!.id,
          eventKey: `${attemptA}:receipt:1`,
          event: "execution.receipt",
          details: { id: attemptA, state: "running" },
          occurredAt: daysAgo(50),
        },
        // Kept: latest execution.receipt for attemptA.
        {
          jobId: terminalJob!.id,
          eventKey: `${attemptA}:receipt:2`,
          event: "execution.receipt",
          details: { id: attemptA, state: "ready" },
          occurredAt: daysAgo(49),
        },
        // Pruned: old telemetry events on terminal job.
        {
          jobId: terminalJob!.id,
          eventKey: `${attemptA}:assigned`,
          event: "execution.assigned",
          details: { lane: "cloud" },
          occurredAt: daysAgo(45),
        },
        {
          jobId: terminalJob!.id,
          eventKey: `${attemptA}:deferred`,
          event: "dispatch.deferred",
          details: { reason: "rate_limit" },
          occurredAt: daysAgo(40),
        },
        // Kept: image.answer is never deleted regardless of age.
        {
          jobId: terminalJob!.id,
          eventKey: `${attemptA}:answer`,
          event: "image.answer",
          details: { summary: "retained answer" },
          occurredAt: daysAgo(90),
        },
        // Kept: event within 30-day window.
        {
          jobId: terminalJob!.id,
          eventKey: `${attemptA}:recent`,
          event: "execution.assigned",
          details: { recent: true },
          occurredAt: daysAgo(10),
        },
        // Kept: event older than 30d on non-terminal (running) job.
        {
          jobId: activeJob!.id,
          eventKey: "active:assigned",
          event: "execution.assigned",
          details: { active: true },
          occurredAt: daysAgo(45),
        },
      ])
      .returning({
        id: imageProcessingEvent.id,
        eventKey: imageProcessingEvent.eventKey,
      });

    // Walk in tiny batchSize=2 pages to prove keyset paging drains past kept receipts.
    let after: { occurredAt: string; id: string } | null = null;
    let totalPruned = 0;
    let pages = 0;
    for (;;) {
      const batch = await pruneOldImageProcessingEvents(ctx.db, {
        now,
        batchSize: 2,
        after,
      });
      totalPruned += batch.affected;
      pages += 1;
      if (!batch.more) break;
      after = batch.nextAfter;
    }
    expect(totalPruned).toBe(3);
    expect(pages).toBeGreaterThanOrEqual(2);

    const remainingKeys = (
      await db
        .select({ eventKey: imageProcessingEvent.eventKey })
        .from(imageProcessingEvent)
    )
      .map((r) => r.eventKey)
      .sort();
    expect(remainingKeys).toEqual(
      [
        `${attemptB}:receipt:1`,
        `${attemptA}:receipt:2`,
        `${attemptA}:answer`,
        `${attemptA}:recent`,
        "active:assigned",
      ].sort(),
    );
    // Also verify draining via runMachineryRetentionPage is strictly idempotent.
    const page = await runMachineryRetentionPage(ctx.db, {
      now,
      cursor: { phase: "imageProcessingEvents" },
      budgetMs: 30_000,
    });
    expect(page.imageProcessingEventsPruned).toBe(0);
    expect(page.more).toBe(false);
    expect(page.failures).toEqual([]);
  });

  it("pages cleanly through all retention phases when wall-clock budget expires mid-run", async () => {
    const db = getDb(ctx.db);
    await db.insert(answer).values({
      inputHash: "syn-paged-turn",
      feature: "purchase.agent-turn",
      producer: "model",
      model: "synthetic",
      promptVersion: "1",
      output: { ok: true },
      createdAt: daysAgo(2),
    });

    const visitedPhases: string[] = [];
    let cursor: NonNullable<
      Parameters<typeof runMachineryRetentionPage>[1]
    >["cursor"] = null;
    let totalAnswersPruned = 0;
    for (let i = 0; i < 20; i++) {
      const page = await runMachineryRetentionPage(ctx.db, {
        now,
        cursor,
        budgetMs: 0,
      });
      totalAnswersPruned += page.answersPruned;
      if (page.cursor) visitedPhases.push(page.cursor.phase);
      if (!page.more) {
        cursor = page.cursor;
        break;
      }
      cursor = page.cursor;
    }
    expect(totalAnswersPruned).toBe(1);
    expect(cursor).toBeNull();
    expect(visitedPhases).toContain("mailHandlingReceipts");
    expect(visitedPhases).toContain("emailClassificationObservations");
    expect(visitedPhases).toContain("unrelatedEmails");
    expect(visitedPhases).toContain("imageProcessingEvents");
    expect(visitedPhases).toContain("shipmentSourceCaptures");
  });

  it("safely compacts >30d unreferenced unrelated Emails into MailboxMessage while protecting referenced, conflicted, uncertain, related, and <30d rows", async () => {
    const db = getDb(ctx.db);
    const party = await makeParty();
    const mailboxId = "syn-compact-mailbox";
    const oldAt = daysAgo(45);
    const recentAt = daysAgo(10);

    const [endedRun] = await insertEntityFixtures(ctx.db, run, "run", [
      {
        shortcode: generateShortcode("run"),
        purpose: "mail_discovery",
        trigger: "manual",
        status: "completed",
        ledgerPartyId: party.id,
        actorUserId: ctx.actor.userId,
        actorName: "Synthetic Member",
        actorEmail: "syn@example.test",
        actorLedgerPartyShortcode: party.shortcode,
        startedAt: oldAt,
        endedAt: oldAt,
        createdAt: oldAt,
      },
    ]);
    const [activeRun] = await insertEntityFixtures(ctx.db, run, "run", [
      {
        shortcode: generateShortcode("run"),
        purpose: "mail_import",
        trigger: "manual",
        status: "running",
        ledgerPartyId: party.id,
        actorUserId: ctx.actor.userId,
        actorName: "Synthetic Member",
        actorEmail: "syn@example.test",
        actorLedgerPartyShortcode: party.shortcode,
        coordinatorModel: coordinatorModelFor("mail_import"),
        startedAt: oldAt,
        createdAt: oldAt,
      },
    ]);
    const [synVendor] = await insertEntityFixtures(ctx.db, vendor, "vendor", [
      {
        shortcode: generateShortcode("vendor"),
        name: "Synthetic Compaction Vendor",
      },
    ]);
    const [synPurchase] = await insertEntityFixtures(
      ctx.db,
      purchase,
      "purchase",
      [
        {
          shortcode: generateShortcode("purchase"),
          vendorId: synVendor!.id,
          date: "2026-10-01",
          statedTotal: 1_000n,
        },
      ],
    );
    const [synImage] = await insertEntityFixtures(ctx.db, image, "image", [
      {
        shortcode: generateShortcode("image"),
        key: "synthetic/email-attachment.jpg",
        filename: "syn.jpg",
        size: 123,
        contentType: "image/jpeg",
        status: "UPLOADED",
      },
    ]);
    const [synOrderMail] = await db
      .insert(orderMail)
      .values({
        ledgerPartyId: party.id,
        rawChecksum: "f".repeat(64),
        hasRetainedText: false,
        hasRetainedBody: false,
      })
      .returning({ id: orderMail.id });

    const makeEmail = async (
      messageId: string,
      overrides: Partial<typeof email.$inferInsert> = {},
    ) => {
      const [row] = await insertEntityFixtures(ctx.db, email, "email", [
        {
          shortcode: generateShortcode("email"),
          ledgerPartyId: party.id,
          provider: "gmail",
          mailboxId,
          messageId,
          threadId: `thread-${messageId}`,
          sender: `Sender <${messageId}@news.example>`,
          subject: `Subject for ${messageId}`,
          receivedAt: oldAt,
          checksum: await sha256Hex(messageId),
          classification: "unrelated",
          classificationStage: "rule",
          classificationVersion: "v1",
          status: "completed",
          createdAt: oldAt,
          updatedAt: oldAt,
          ...overrides,
        },
      ]);
      return row!;
    };

    // Eligible rows: >30d unrelated + completed/excluded with zero references
    const eligibleCompleted = await makeEmail("compact-eligible-completed", {
      runId: endedRun!.id,
    });
    const eligibleExcluded = await makeEmail("compact-eligible-excluded", {
      status: "excluded",
    });

    // Attach dependent QualitySnapshot, SearchDocument, and an unprotected old
    // `observed` observation (stage: null, no publication evidence) to
    // eligibleCompleted so we prove they are cleaned up cleanly in the same txn.
    await db.insert(qualitySnapshot).values({
      entityId: eligibleCompleted.id,
      kind: "email",
      rulesVersion: 6,
      checks: {},
      computedAt: oldAt,
    });
    await db.execute(sql`
      INSERT INTO "SearchDocument" ("entityId", "entityKind", title, body, "normalizedText", "sourceHash", "updatedAt")
      VALUES (
        ${eligibleCompleted.id}::uuid,
        ${"email"},
        ${eligibleCompleted.subject ?? "syn"},
        ${"Synthetic unrelated newsletter"},
        ${"synthetic unrelated newsletter"},
        ${"syn-source-hash"},
        ${oldAt.toISOString()}::timestamp
      )
    `);
    await db.insert(emailClassificationObservation).values({
      emailId: eligibleCompleted.id,
      runId: endedRun!.id,
      checksum: eligibleCompleted.checksum,
      classification: "unrelated",
      stage: "rule",
      classificationVersion: "v1",
      application: "observed",
      createdAt: oldAt,
    });

    // Unknown historical stage (stage: null) MUST remain protected from compaction.
    const withNullStageObs = await makeEmail("keep-null-stage-obs");
    const [nullStageObs] = await db
      .insert(emailClassificationObservation)
      .values({
        emailId: withNullStageObs.id,
        runId: endedRun!.id,
        checksum: withNullStageObs.checksum,
        classification: "unrelated",
        stage: null,
        classificationVersion: "v1",
        application: "applied",
        createdAt: oldAt,
      })
      .returning({ id: emailClassificationObservation.id });

    // Routine >14d automated `unrelated` observations (`applied`, `rule`/`decision`/`model`,
    // and `publication` capture metadata) retire alongside their compacted Email into
    // canonical `MailboxMessage` rather than blocking compaction forever.
    const eligibleWithAppliedObs = await makeEmail(
      "compact-eligible-applied-obs",
    );
    const [retiredAppliedObs] = await db
      .insert(emailClassificationObservation)
      .values({
        emailId: eligibleWithAppliedObs.id,
        runId: endedRun!.id,
        checksum: eligibleWithAppliedObs.checksum,
        classification: "unrelated",
        stage: "model",
        classificationVersion: "v1",
        application: "applied",
        createdAt: oldAt,
      })
      .returning({ id: emailClassificationObservation.id });
    const eligibleWithAutomatedObs = await makeEmail(
      "compact-eligible-automated-obs",
    );
    const [retiredAutomatedObs] = await db
      .insert(emailClassificationObservation)
      .values({
        emailId: eligibleWithAutomatedObs.id,
        runId: endedRun!.id,
        checksum: eligibleWithAutomatedObs.checksum,
        classification: "unrelated",
        stage: "rule",
        classificationVersion: "v1",
        application: "applied",
        createdAt: oldAt,
      })
      .returning({ id: emailClassificationObservation.id });
    const eligibleWithPublicationObs = await makeEmail(
      "compact-eligible-publication-obs",
    );
    const [retiredPublicationObs] = await db
      .insert(emailClassificationObservation)
      .values({
        emailId: eligibleWithPublicationObs.id,
        runId: endedRun!.id,
        checksum: eligibleWithPublicationObs.checksum,
        classification: "unrelated",
        stage: "decision",
        classificationVersion: "v1",
        application: "applied",
        publication: {
          logicalInputCapture: {
            version: "gmail-logical-inputs-v1",
            inputs: [],
          },
        } as never,
        createdAt: oldAt,
      })
      .returning({ id: emailClassificationObservation.id });

    // Protected observation guards: recent (<14d), resolution, prior non-unrelated
    // (`related` or `uncertain`), carrier-feed release guard, classification exception /
    // invalid-evidence wait, `Decision.value->>'emailId'`, and `reimport-purchase`
    // Decision MUST all block compaction and remain untouched.
    const withRecentObs = await makeEmail("keep-recent-obs");
    const [recentObs] = await db
      .insert(emailClassificationObservation)
      .values({
        emailId: withRecentObs.id,
        runId: endedRun!.id,
        checksum: withRecentObs.checksum,
        classification: "unrelated",
        stage: "model",
        classificationVersion: "v1",
        application: "applied",
        createdAt: recentAt,
      })
      .returning({ id: emailClassificationObservation.id });
    const withResolutionObs = await makeEmail("keep-resolution-obs");
    const [resolutionObs] = await db
      .insert(emailClassificationObservation)
      .values({
        emailId: withResolutionObs.id,
        runId: endedRun!.id,
        checksum: withResolutionObs.checksum,
        classification: "unrelated",
        stage: "resolution",
        classificationVersion: "v1",
        application: "applied",
        createdAt: oldAt,
      })
      .returning({ id: emailClassificationObservation.id });
    const withPriorRelatedObs = await makeEmail("keep-prior-related-obs");
    const [priorRelatedObs] = await db
      .insert(emailClassificationObservation)
      .values({
        emailId: withPriorRelatedObs.id,
        runId: endedRun!.id,
        checksum: withPriorRelatedObs.checksum,
        classification: "related",
        stage: "model",
        classificationVersion: "v1",
        application: "observed",
        createdAt: oldAt,
      })
      .returning({ id: emailClassificationObservation.id });
    const withPriorUncertainObs = await makeEmail("keep-prior-uncertain-obs");
    const [priorUncertainObs] = await db
      .insert(emailClassificationObservation)
      .values({
        emailId: withPriorUncertainObs.id,
        runId: endedRun!.id,
        checksum: withPriorUncertainObs.checksum,
        classification: "uncertain",
        stage: "model",
        classificationVersion: "v1",
        application: "observed",
        createdAt: oldAt,
      })
      .returning({ id: emailClassificationObservation.id });
    const withCarrierFeedObs = await makeEmail("keep-carrier-feed-obs", {
      structuredSignals: {
        version: 1,
        carrierFeed: "usps_informed_delivery",
        letterOnly: false,
        parcels: [],
        orders: [],
        trackingLinks: [],
      },
    });
    const [carrierFeedObs] = await db
      .insert(emailClassificationObservation)
      .values({
        emailId: withCarrierFeedObs.id,
        runId: endedRun!.id,
        checksum: withCarrierFeedObs.checksum,
        classification: "unrelated",
        stage: "rule",
        reason: "A carrier feed lists the household's packages.",
        classificationVersion: "v1",
        application: "applied",
        createdAt: oldAt,
      })
      .returning({ id: emailClassificationObservation.id });
    const withExceptionWait = await makeEmail("keep-exception-wait", {
      classificationStage: "model",
      classificationReason:
        "Isolated classification exception: synthetic parse failure",
    });
    const [exceptionWaitObs] = await db
      .insert(emailClassificationObservation)
      .values({
        emailId: withExceptionWait.id,
        runId: endedRun!.id,
        checksum: withExceptionWait.checksum,
        classification: "unrelated",
        stage: "model",
        classificationVersion: "v1",
        application: "applied",
        createdAt: oldAt,
      })
      .returning({ id: emailClassificationObservation.id });
    const withInvalidEvidenceWait = await makeEmail(
      "keep-invalid-evidence-wait",
      {
        classificationStage: "model",
        classificationReason: retainedMailClassificationWait.invalid_evidence,
      },
    );
    const [invalidEvidenceObs] = await db
      .insert(emailClassificationObservation)
      .values({
        emailId: withInvalidEvidenceWait.id,
        runId: endedRun!.id,
        checksum: withInvalidEvidenceWait.checksum,
        classification: "unrelated",
        stage: "model",
        classificationVersion: "v1",
        application: "applied",
        createdAt: oldAt,
      })
      .returning({ id: emailClassificationObservation.id });
    const withValueEmailIdDecision = await makeEmail(
      "keep-value-emailid-decision",
    );
    await db.insert(decision).values({
      channel: "assignment",
      kind: "set",
      subject: `purchase:${synPurchase!.id}`,
      slot: "evidence-email",
      field: "evidence-email",
      value: { emailId: withValueEmailIdDecision.id },
      actorKind: "member",
      actorId: ctx.actor.userId,
    });
    const withReimportObsDecision = await makeEmail(
      "keep-reimport-obs-decision",
    );
    const [reimportObs] = await db
      .insert(emailClassificationObservation)
      .values({
        emailId: withReimportObsDecision.id,
        runId: endedRun!.id,
        checksum: withReimportObsDecision.checksum,
        classification: "unrelated",
        stage: "model",
        classificationVersion: "v1",
        application: "applied",
        createdAt: oldAt,
      })
      .returning({ id: emailClassificationObservation.id });
    await db.insert(decision).values({
      channel: "assignment",
      kind: "set",
      subject: `purchase:${synPurchase!.id}`,
      slot: "reimport-purchase",
      field: "reimport-purchase",
      value: { observationId: reimportObs!.id },
      actorKind: "member",
      actorId: ctx.actor.userId,
    });

    // Protected active reclassification target: Run.input->'emails'
    // on a non-terminal Run MUST block compaction.
    const withActiveReclassifyTarget = await makeEmail(
      "keep-active-reclassify-target",
    );
    await insertEntityFixtures(ctx.db, run, "run", [
      {
        shortcode: generateShortcode("run"),
        purpose: "mail_reclassify",
        trigger: "manual",
        status: "running",
        ledgerPartyId: party.id,
        actorUserId: ctx.actor.userId,
        actorName: "Synthetic Member",
        actorEmail: "syn@example.test",
        actorLedgerPartyShortcode: party.shortcode,
        input: {
          kind: "mail_reclassify",
          mode: "relevance",
          mailboxId,
          emails: [
            {
              emailId: withActiveReclassifyTarget.id,
              checksum: withActiveReclassifyTarget.checksum,
            },
          ],
        },
        startedAt: recentAt,
        createdAt: recentAt,
      },
    ]);

    // Protected rows (NONE of these may be compacted):
    const tooRecent = await makeEmail("keep-recent", {
      receivedAt: recentAt,
      createdAt: recentAt,
      updatedAt: recentAt,
    });
    const relatedRow = await makeEmail("keep-related", {
      classification: "related",
    });
    const uncertainRow = await makeEmail("keep-uncertain", {
      classification: "uncertain",
    });
    const pendingRow = await makeEmail("keep-pending", {
      status: "pending",
    });
    const withPurchaseLink = await makeEmail("keep-purchase-link");
    await db.insert(emailPurchaseLink).values({
      emailId: withPurchaseLink.id,
      purchaseId: synPurchase!.id,
      kind: "linked",
    });
    const withDecision = await makeEmail("keep-decision");
    await db.insert(decision).values({
      channel: "assignment",
      kind: "set",
      subject: `email:${withDecision.id}`,
      slot: "classification",
      field: "classification",
      value: "unrelated",
      actorKind: "member",
      actorId: ctx.actor.userId,
    });
    const withException = await makeEmail("keep-data-exception");
    await db.insert(dataExceptionRecord).values({
      entityKind: "email",
      entityId: withException.id,
      check: "email_relevance_undecided",
      reason: "not_applicable",
      note: "Synthetic waiver",
    });
    const withRunOperation = await makeEmail("keep-run-operation");
    await db.insert(runOperation).values({
      runId: endedRun!.id,
      kind: "target_outcome",
      operationId: `op-${withRunOperation.id}`,
      inputFingerprint: `fp-${withRunOperation.id}`,
      state: "completed",
      result: {
        target: {
          entity: "email",
          entityId: withRunOperation.id,
          state: "completed",
          outcome: "unrelated",
          completedAt: oldAt.toISOString(),
        },
      },
    });
    const withReceipt = await makeEmail("keep-receipt");
    await db.insert(mailHandlingReceipt).values({
      runId: endedRun!.id,
      emailId: withReceipt.id,
      key: `syn-receipt-${withReceipt.id}`,
      receipt: { kind: "classified" },
    });
    const withAttachment = await makeEmail("keep-attachment");
    await db.insert(entityAttachment).values({
      entityKind: "email",
      entityId: withAttachment.id,
      imageId: synImage!.id,
    });
    const withShipmentCapture = await makeEmail("keep-shipment-capture");
    await db.insert(shipmentSourceCapture).values({
      sourceKey: `syn-capture-${withShipmentCapture.id}`,
      emailId: withShipmentCapture.id,
      checksum: withShipmentCapture.checksum,
      actorUserId: ctx.actor.userId,
      source: {
        kind: "email",
        emailId: parseShortcodeFor("email", withShipmentCapture.shortcode),
        checksum: withShipmentCapture.checksum,
      },
    });
    const withOrderMail = await makeEmail("keep-order-mail", {
      orderMailId: synOrderMail!.id,
    });
    const withActiveRun = await makeEmail("keep-active-run", {
      runId: activeRun!.id,
    });
    const withUnverifiedDecision = await makeEmail("keep-unverified");
    await db.insert(emailClassificationObservation).values({
      emailId: withUnverifiedDecision.id,
      runId: endedRun!.id,
      checksum: withUnverifiedDecision.checksum,
      classification: "unrelated",
      stage: "model",
      classificationVersion: "v1",
      application: "unverified",
      createdAt: oldAt,
    });
    const withConflict = await makeEmail("keep-conflict");
    await db.insert(emailClassificationObservation).values({
      emailId: withConflict.id,
      runId: endedRun!.id,
      checksum: withConflict.checksum,
      classification: "unrelated",
      stage: "model",
      classificationVersion: "v1",
      application: "applied",
      conflict: {
        kind: "member_disagreement",
        memberClassification: "related",
      } as never,
      createdAt: oldAt,
    });

    const readLiveEmailEntityCount = async () => {
      const { rows } = await db.execute<{ kind: string; n: number }>(
        entityKindLiveCountsSql,
      );
      return rows.find((row) => row.kind === "email")?.n ?? 0;
    };
    const liveCountBefore = await readLiveEmailEntityCount();
    const totalEmailsBefore = (await db.select({ id: email.id }).from(email))
      .length;
    expect(liveCountBefore).toBe(totalEmailsBefore);

    const outcome = await compactOldUnrelatedEmails(ctx.db, { now });
    expect(outcome).toEqual({ affected: 5, more: false });

    // Eligible emails are gone from Email, QualitySnapshot, SearchDocument, and routine unrelated observations,
    // tombstoned in Entity via tombstoneEntityIdentities (keeping EntityKindCount + Delta exact),
    // and backfilled into MailboxMessage with emailId = NULL & compactedAt set.
    const remainingIds = new Set(
      (await db.select({ id: email.id }).from(email)).map((r) => r.id),
    );
    expect(await readLiveEmailEntityCount()).toBe(liveCountBefore - 5);
    expect(await readLiveEmailEntityCount()).toBe(remainingIds.size);
    for (const compacted of [
      eligibleCompleted,
      eligibleExcluded,
      eligibleWithAppliedObs,
      eligibleWithAutomatedObs,
      eligibleWithPublicationObs,
    ]) {
      expect(
        remainingIds.has(compacted.id),
        `Expected ${compacted.messageId} compacted`,
      ).toBe(false);
    }
    for (const kept of [
      tooRecent,
      relatedRow,
      uncertainRow,
      pendingRow,
      withPurchaseLink,
      withDecision,
      withException,
      withRunOperation,
      withReceipt,
      withAttachment,
      withShipmentCapture,
      withOrderMail,
      withActiveRun,
      withUnverifiedDecision,
      withConflict,
      withNullStageObs,
      withRecentObs,
      withResolutionObs,
      withPriorRelatedObs,
      withPriorUncertainObs,
      withCarrierFeedObs,
      withExceptionWait,
      withInvalidEvidenceWait,
      withValueEmailIdDecision,
      withReimportObsDecision,
      withActiveReclassifyTarget,
    ]) {
      expect(remainingIds.has(kept.id), `Expected ${kept.messageId} kept`).toBe(
        true,
      );
    }

    // Routine observations on compacted emails were cleaned up, while protected
    // observations on kept emails MUST still exist untouched.
    const remainingObsIds = new Set(
      (
        await db
          .select({ id: emailClassificationObservation.id })
          .from(emailClassificationObservation)
      ).map((r) => r.id),
    );
    for (const retiredId of [
      retiredAppliedObs!.id,
      retiredAutomatedObs!.id,
      retiredPublicationObs!.id,
    ]) {
      expect(remainingObsIds.has(retiredId)).toBe(false);
    }
    for (const keptObsId of [
      nullStageObs!.id,
      recentObs!.id,
      resolutionObs!.id,
      priorRelatedObs!.id,
      priorUncertainObs!.id,
      carrierFeedObs!.id,
      exceptionWaitObs!.id,
      invalidEvidenceObs!.id,
      reimportObs!.id,
    ]) {
      expect(remainingObsIds.has(keptObsId)).toBe(true);
    }

    const { rows: compactedSnapshots } = await db.execute<{ cnt: number }>(sql`
      SELECT count(*)::int AS cnt FROM "QualitySnapshot"
      WHERE "entityId" = ${eligibleCompleted.id}::uuid
    `);
    const { rows: compactedSearch } = await db.execute<{ cnt: number }>(sql`
      SELECT count(*)::int AS cnt FROM "SearchDocument"
      WHERE "entityId" = ${eligibleCompleted.id}::uuid
    `);
    const { rows: compactedEntity } = await db.execute<{
      deletedAt: Date | null;
    }>(sql`
      SELECT "deletedAt" FROM "Entity"
      WHERE id = ${eligibleCompleted.id}::uuid
    `);
    expect(compactedSnapshots[0]?.cnt).toBe(0);
    expect(compactedSearch[0]?.cnt).toBe(0);
    expect(compactedEntity[0]?.deletedAt).not.toBeNull();

    const mmRows = await db.select().from(mailboxMessage);
    const byMsg = new Map(mmRows.map((row) => [row.messageId, row]));
    expect(byMsg.get("compact-eligible-completed")).toMatchObject({
      ledgerPartyId: party.id,
      provider: "gmail",
      mailboxId,
      messageId: "compact-eligible-completed",
      threadId: "thread-compact-eligible-completed",
      senderAddress: "compact-eligible-completed@news.example",
      subject: "Subject for compact-eligible-completed",
      classification: "unrelated",
      classificationVersion: "v1",
      checksum: eligibleCompleted.checksum,
      emailId: null,
      compactedAt: now,
    });
    expect(byMsg.get("compact-eligible-excluded")?.emailId).toBeNull();
    expect(byMsg.get("compact-eligible-excluded")?.compactedAt).toEqual(now);
    for (const msgId of [
      "compact-eligible-applied-obs",
      "compact-eligible-automated-obs",
      "compact-eligible-publication-obs",
    ]) {
      expect(byMsg.get(msgId)).toMatchObject({
        messageId: msgId,
        classification: "unrelated",
        emailId: null,
        compactedAt: now,
      });
    }

    // 1. Gmail history sync skips compacted unrelated messages via MailboxMessage without re-fetching.
    const seen = await readExistingGmailMessageIds(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageIds: [
        "compact-eligible-completed",
        "compact-eligible-excluded",
        "brand-new-msg",
      ],
    });
    expect([...seen].sort()).toEqual([
      "compact-eligible-completed",
      "compact-eligible-excluded",
    ]);

    const fetchedIds: string[] = [];
    const provider: GmailProvider = {
      getProfile: async () => ({ historyId: "200" }),
      listMessages: async () => ({}),
      listHistory: async () => ({}),
      getAttachment: async () => ({ data: "" }),
      getMessage: async (id) => {
        fetchedIds.push(id);
        return {
          id,
          internalDate: "1788220800000",
          payload: {
            mimeType: "text/plain",
            headers: [
              { name: "From", value: "orders@brandnew.example" },
              { name: "Subject", value: "Synthetic order" },
            ],
            body: {
              data: Buffer.from("Synthetic order").toString("base64url"),
            },
          },
        };
      },
    };
    await ingestGmailMessages(ctx.db, provider, {
      ledgerPartyId: party.id,
      mailboxId,
      historyAcquisition: true,
      messageIds: ["compact-eligible-completed", "brand-new-msg"],
    });
    expect(fetchedIds).toEqual(["brand-new-msg"]);

    // 2. Promoting / reclassifying a compacted MailboxMessage creates & links an Email transactionally
    //    without losing recorded header/checksum provenance.
    const promoted = await promoteMailboxMessageToEmail(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "compact-eligible-completed",
      classification: "related",
      classificationStage: "resolution",
      classificationReason: "Member reclassified compacted message as order",
      status: "pending",
    });
    expect(promoted.created).toBe(true);
    expect(promoted.email).toMatchObject({
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "compact-eligible-completed",
      threadId: "thread-compact-eligible-completed",
      sender: "compact-eligible-completed@news.example",
      subject: "Subject for compact-eligible-completed",
      checksum: eligibleCompleted.checksum,
      classification: "related",
      classificationStage: "resolution",
      status: "pending",
    });
    expect(promoted.mailboxMessage).toMatchObject({
      messageId: "compact-eligible-completed",
      emailId: promoted.email.id,
      compactedAt: null,
      classification: "related",
    });
  });

  it("preserves prior related, uncertain, null-stage, and resolution observations across full retention pages before unrelated compaction", async () => {
    const db = getDb(ctx.db);
    const party = await makeParty();
    const mailboxId = "syn-full-page-mailbox";
    const oldAt = daysAgo(45);
    const olderAt = daysAgo(50);

    const [endedRun] = await insertEntityFixtures(ctx.db, run, "run", [
      {
        shortcode: generateShortcode("run"),
        purpose: "mail_discovery",
        trigger: "manual",
        status: "completed",
        ledgerPartyId: party.id,
        actorUserId: ctx.actor.userId,
        actorName: "Synthetic Member",
        actorEmail: "syn@example.test",
        actorLedgerPartyShortcode: party.shortcode,
        startedAt: olderAt,
        endedAt: oldAt,
        createdAt: olderAt,
      },
    ]);

    const makeUnrelatedMail = async (messageId: string) => {
      const [row] = await insertEntityFixtures(ctx.db, email, "email", [
        {
          shortcode: generateShortcode("email"),
          ledgerPartyId: party.id,
          provider: "gmail",
          mailboxId,
          messageId,
          threadId: `thread-${messageId}`,
          sender: `Sender <${messageId}@news.example>`,
          subject: `Subject for ${messageId}`,
          receivedAt: olderAt,
          checksum: await sha256Hex(messageId),
          classification: "unrelated",
          classificationStage: "model",
          classificationVersion: "v2",
          status: "completed",
          createdAt: olderAt,
          updatedAt: oldAt,
        },
      ]);
      return row!;
    };

    const withSupersededRelated = await makeUnrelatedMail(
      "full-page-superseded-related",
    );
    const withSupersededUncertain = await makeUnrelatedMail(
      "full-page-superseded-uncertain",
    );
    const withSupersededNullStage = await makeUnrelatedMail(
      "full-page-superseded-null-stage",
    );
    const withSupersededResolution = await makeUnrelatedMail(
      "full-page-superseded-resolution",
    );
    const eligibleClean = await makeUnrelatedMail("full-page-eligible-clean");

    const insertedObs = await db
      .insert(emailClassificationObservation)
      .values([
        // Superseded related prediction behind newer automated unrelated applied prediction.
        {
          emailId: withSupersededRelated.id,
          runId: endedRun!.id,
          checksum: withSupersededRelated.checksum,
          classification: "related",
          stage: "rule",
          classificationVersion: "v1",
          application: "applied",
          createdAt: olderAt,
        },
        {
          emailId: withSupersededRelated.id,
          runId: endedRun!.id,
          checksum: withSupersededRelated.checksum,
          classification: "unrelated",
          stage: "model",
          classificationVersion: "v2",
          application: "applied",
          createdAt: oldAt,
        },
        // Superseded uncertain prediction behind newer automated unrelated applied prediction.
        {
          emailId: withSupersededUncertain.id,
          runId: endedRun!.id,
          checksum: withSupersededUncertain.checksum,
          classification: "uncertain",
          stage: "decision",
          classificationVersion: "v1",
          application: "applied",
          createdAt: olderAt,
        },
        {
          emailId: withSupersededUncertain.id,
          runId: endedRun!.id,
          checksum: withSupersededUncertain.checksum,
          classification: "unrelated",
          stage: "model",
          classificationVersion: "v2",
          application: "applied",
          createdAt: oldAt,
        },
        // Superseded unknown/null-stage applied prediction behind newer automated unrelated applied prediction.
        {
          emailId: withSupersededNullStage.id,
          runId: endedRun!.id,
          checksum: withSupersededNullStage.checksum,
          classification: "unrelated",
          stage: null,
          classificationVersion: "v1",
          application: "applied",
          createdAt: olderAt,
        },
        {
          emailId: withSupersededNullStage.id,
          runId: endedRun!.id,
          checksum: withSupersededNullStage.checksum,
          classification: "unrelated",
          stage: "model",
          classificationVersion: "v2",
          application: "applied",
          createdAt: oldAt,
        },
        // Superseded resolution behind newer automated unrelated applied prediction.
        {
          emailId: withSupersededResolution.id,
          runId: endedRun!.id,
          checksum: withSupersededResolution.checksum,
          classification: "unrelated",
          stage: "resolution",
          classificationVersion: "v1",
          application: "applied",
          createdAt: olderAt,
        },
        {
          emailId: withSupersededResolution.id,
          runId: endedRun!.id,
          checksum: withSupersededResolution.checksum,
          classification: "unrelated",
          stage: "model",
          classificationVersion: "v2",
          application: "applied",
          createdAt: oldAt,
        },
        // Clean automated unrelated email with two automated unrelated observations -> older prunes, email compacts.
        {
          emailId: eligibleClean.id,
          runId: endedRun!.id,
          checksum: eligibleClean.checksum,
          classification: "unrelated",
          stage: "rule",
          classificationVersion: "v1",
          application: "applied",
          createdAt: olderAt,
        },
        {
          emailId: eligibleClean.id,
          runId: endedRun!.id,
          checksum: eligibleClean.checksum,
          classification: "unrelated",
          stage: "model",
          classificationVersion: "v2",
          application: "applied",
          createdAt: oldAt,
        },
      ])
      .returning({ id: emailClassificationObservation.id });

    const page = await runMachineryRetentionPage(ctx.db, {
      now,
      cursor: { phase: "emailClassificationObservations" },
      budgetMs: 30_000,
    });
    expect(page.failures).toEqual([]);
    expect(page.more).toBe(false);
    expect(page.unrelatedEmailsCompacted).toBe(1);

    const remainingEmailIds = new Set(
      (await db.select({ id: email.id }).from(email)).map((r) => r.id),
    );
    expect(remainingEmailIds.has(eligibleClean.id)).toBe(false);
    for (const kept of [
      withSupersededRelated,
      withSupersededUncertain,
      withSupersededNullStage,
      withSupersededResolution,
    ]) {
      expect(
        remainingEmailIds.has(kept.id),
        `Expected ${kept.messageId} kept`,
      ).toBe(true);
    }

    const remainingObsIds = new Set(
      (
        await db
          .select({ id: emailClassificationObservation.id })
          .from(emailClassificationObservation)
      ).map((r) => r.id),
    );
    // Disqualifying observations at indices 0, 2, 4, 6 MUST survive observation pruning.
    for (const idx of [0, 2, 4, 6]) {
      expect(remainingObsIds.has(insertedObs[idx]!.id)).toBe(true);
    }
  });

  it("rejects history review inside the mail write boundary if unrelated compaction or observation pruning commits after initial handle lookup", async () => {
    const db = getDb(ctx.db);
    const party = await makeParty();
    await db
      .update(ledgerParty)
      .set({ userId: ctx.actor.userId })
      .where(sql`${ledgerParty.id} = ${party.id}::uuid`);
    const oldAt = daysAgo(45);
    const olderAt = daysAgo(50);

    const waitForBlockedAdvisoryLock = async (holderPid: number) => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const { rows } = await db.execute<{ waiting: boolean }>(sql`
          SELECT EXISTS (
            SELECT 1 FROM pg_locks
            WHERE locktype = 'advisory'
              AND NOT granted
              AND ${holderPid}::int = ANY(pg_blocking_pids(pid))
          ) AS waiting
        `);
        if (rows[0]?.waiting) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(
        "Timed out waiting for concurrent review to block on the mail advisory lock",
      );
    };

    // Case 1: concurrent unrelated compaction commits before review enters the mail lane.
    const compactChecksum = await sha256Hex("compact-race-email");
    const [compactMail] = await insertEntityFixtures(ctx.db, email, "email", [
      {
        shortcode: generateShortcode("email"),
        ledgerPartyId: party.id,
        provider: "gmail",
        mailboxId: "syn-race-mailbox",
        messageId: "compact-race-msg",
        threadId: "thread-compact-race-msg",
        sender: "News <news@race.example>",
        subject: "Race test newsletter",
        receivedAt: oldAt,
        checksum: compactChecksum,
        classification: "unrelated",
        classificationStage: "model",
        classificationVersion: "v1",
        status: "completed",
        createdAt: oldAt,
        updatedAt: oldAt,
      },
    ]);
    const [compactObs] = await db
      .insert(emailClassificationObservation)
      .values({
        emailId: compactMail!.id,
        checksum: compactChecksum,
        classification: "unrelated",
        stage: "model",
        classificationVersion: "v1",
        application: "applied",
        createdAt: oldAt,
      })
      .returning({ id: emailClassificationObservation.id });

    let signalCompactGate!: (pid: number) => void;
    const compactGateAcquired = new Promise<number>((resolve) => {
      signalCompactGate = resolve;
    });
    let allowCompactCommit!: () => void;
    const compactCanCommit = new Promise<void>((resolve) => {
      allowCompactCommit = resolve;
    });

    const compactPromise = withEmailEvidenceWrite(ctx.db, async (txDb) => {
      const { rows } = await getDb(txDb).execute<{ pid: number }>(
        sql`SELECT pg_backend_pid()::int AS pid`,
      );
      signalCompactGate(rows[0]!.pid);
      await compactCanCommit;
      return compactOldUnrelatedEmails(txDb, { now });
    });

    const compactHolderPid = await compactGateAcquired;

    let compactReviewSettledEarly = false;
    const compactReviewPromise = reviewEmailEvidence(ctx.db, kernelCtx(ctx), {
      kind: "email_relevance",
      id: compactObs!.id,
      checksum: compactChecksum,
      operationId: crypto.randomUUID(),
      verdict: "wrong",
      intent: "history",
    })
      .then(() => ({ ok: true as const }))
      .catch((error: unknown) => ({ error }));
    void compactReviewPromise.finally(() => {
      compactReviewSettledEarly = true;
    });

    await waitForBlockedAdvisoryLock(compactHolderPid);
    expect(compactReviewSettledEarly).toBe(false);

    allowCompactCommit();
    expect(await compactPromise).toEqual({ affected: 1, more: false });

    const compactReviewOutcome = await compactReviewPromise;
    expect(
      "error" in compactReviewOutcome ? String(compactReviewOutcome.error) : "",
    ).toContain("Email evidence not found");

    // Case 2: concurrent observation pruning commits before review enters the mail lane.
    const pruneChecksum = await sha256Hex("prune-race-email");
    const [pruneMail] = await insertEntityFixtures(ctx.db, email, "email", [
      {
        shortcode: generateShortcode("email"),
        ledgerPartyId: party.id,
        provider: "gmail",
        mailboxId: "syn-race-mailbox",
        messageId: "prune-race-msg",
        threadId: "thread-prune-race-msg",
        sender: "Orders <orders@race.example>",
        subject: "Race test order",
        receivedAt: olderAt,
        checksum: pruneChecksum,
        classification: "related",
        classificationStage: "model",
        classificationVersion: "v2",
        status: "pending",
        createdAt: olderAt,
        updatedAt: oldAt,
      },
    ]);
    const [supersededObs] = await db
      .insert(emailClassificationObservation)
      .values([
        {
          emailId: pruneMail!.id,
          checksum: pruneChecksum,
          classification: "unrelated",
          stage: "rule",
          classificationVersion: "v1",
          application: "applied",
          createdAt: olderAt,
        },
        {
          emailId: pruneMail!.id,
          checksum: pruneChecksum,
          classification: "related",
          stage: "model",
          classificationVersion: "v2",
          application: "applied",
          createdAt: oldAt,
        },
      ])
      .returning({ id: emailClassificationObservation.id });

    let signalPruneGate!: (pid: number) => void;
    const pruneGateAcquired = new Promise<number>((resolve) => {
      signalPruneGate = resolve;
    });
    let allowPruneCommit!: () => void;
    const pruneCanCommit = new Promise<void>((resolve) => {
      allowPruneCommit = resolve;
    });

    const prunePromise = withEmailEvidenceWrite(ctx.db, async (txDb) => {
      const { rows } = await getDb(txDb).execute<{ pid: number }>(
        sql`SELECT pg_backend_pid()::int AS pid`,
      );
      signalPruneGate(rows[0]!.pid);
      await pruneCanCommit;
      return pruneOldClassificationObservations(txDb, { now });
    });

    const pruneHolderPid = await pruneGateAcquired;

    let pruneReviewSettledEarly = false;
    const pruneReviewPromise = reviewEmailEvidence(ctx.db, kernelCtx(ctx), {
      kind: "email_relevance",
      id: supersededObs!.id,
      checksum: pruneChecksum,
      operationId: crypto.randomUUID(),
      verdict: "wrong",
      intent: "history",
    })
      .then(() => ({ ok: true as const }))
      .catch((error: unknown) => ({ error }));
    void pruneReviewPromise.finally(() => {
      pruneReviewSettledEarly = true;
    });

    await waitForBlockedAdvisoryLock(pruneHolderPid);
    expect(pruneReviewSettledEarly).toBe(false);

    allowPruneCommit();
    expect(await prunePromise).toEqual({ affected: 1, more: false });

    const pruneReviewOutcome = await pruneReviewPromise;
    expect(
      "error" in pruneReviewOutcome ? String(pruneReviewOutcome.error) : "",
    ).toContain("Email evidence not found");

    const reviewDecisions = await db.select({ id: decision.id }).from(decision);
    expect(reviewDecisions).toEqual([]);
  });

  it("strips diagnostics on >30d terminal ImageProcessingEvent execution.receipt rows while preserving receipt fields, recent/active receipts, and image.answer", async () => {
    const db = getDb(ctx.db);
    const [img, pendingImg] = await insertEntityFixtures(
      ctx.db,
      image,
      "image",
      [
        {
          shortcode: generateShortcode("image"),
          key: `tests/retention/${crypto.randomUUID()}.jpg`,
          filename: "synthetic-diag.jpg",
          contentType: "image/jpeg",
          size: 256,
          status: "UPLOADED",
        },
        {
          shortcode: generateShortcode("image"),
          key: `tests/retention/${crypto.randomUUID()}.jpg`,
          filename: "synthetic-diag-pending.jpg",
          contentType: "image/jpeg",
          size: 256,
          status: "UPLOADED",
        },
      ],
    );
    const [readyJob, skippedJob, failedJob, pendingJob] =
      await insertEntityFixtures(ctx.db, imageProcessingJob, "imageJob", [
        {
          shortcode: generateShortcode("imageJob"),
          imageId: img!.id,
          kind: "describe_image",
          state: "ready",
          processorRevision: 1,
          sourceContentHash: "1".repeat(64),
          lane: "cloud",
        },
        {
          shortcode: generateShortcode("imageJob"),
          imageId: img!.id,
          kind: "subject_lift",
          state: "skipped",
          processorRevision: 1,
          sourceContentHash: "2".repeat(64),
          lane: "device",
        },
        {
          shortcode: generateShortcode("imageJob"),
          imageId: img!.id,
          kind: "identify_image",
          state: "failed",
          processorRevision: 1,
          sourceContentHash: "3".repeat(64),
          lane: "cloud",
        },
        {
          shortcode: generateShortcode("imageJob"),
          imageId: pendingImg!.id,
          kind: "describe_image",
          state: "pending",
          processorRevision: 1,
          sourceContentHash: "4".repeat(64),
          lane: "cloud",
        },
      ]);

    const makeReceiptDetails = (
      jobId: string,
      attemptId: string,
      overrides: Record<string, unknown> = {},
    ) => ({
      id: attemptId,
      jobId,
      number: 2,
      submissionId: crypto.randomUUID(),
      inputKey: `tests/inputs/${attemptId}.jpg`,
      state: "ready",
      executor: {
        kind: "cloud" as const,
        name: "AI Gateway",
        platform: "cloud" as const,
        deviceId: null,
        osVersion: null,
        appVersion: null,
      },
      assignedUserId: ctx.actor.userId,
      assignedConnectionId: "conn-syn-1",
      diagnostics: {
        userPrompt: "x".repeat(2_048),
        systemPrompts: ["synthetic prompt"],
        normalizationRevision: 1,
      },
      result: { summary: "Synthetic item description" },
      error: null,
      startedAt: daysAgo(45).toISOString(),
      completedAt: daysAgo(45).toISOString(),
      ...overrides,
    });

    const readyAttemptId = crypto.randomUUID();
    const skippedAttemptId = crypto.randomUUID();
    const failedAttemptId = crypto.randomUUID();
    const recentAttemptId = crypto.randomUUID();
    const pendingAttemptId = crypto.randomUUID();

    const readyDetails = makeReceiptDetails(readyJob!.id, readyAttemptId);
    const skippedDetails = makeReceiptDetails(
      skippedJob!.id,
      skippedAttemptId,
      {
        state: "skipped",
        result: { status: "skipped", reason: "no_subject" },
      },
    );
    const failedDetails = makeReceiptDetails(failedJob!.id, failedAttemptId, {
      state: "failed",
      result: null,
      error: "Synthetic upstream timeout",
    });
    const recentDetails = makeReceiptDetails(readyJob!.id, recentAttemptId, {
      startedAt: daysAgo(5).toISOString(),
      completedAt: daysAgo(5).toISOString(),
    });
    const pendingDetails = makeReceiptDetails(
      pendingJob!.id,
      pendingAttemptId,
      {
        state: "running",
        completedAt: null,
      },
    );

    await db.insert(imageProcessingEvent).values([
      // Stripped: >30d terminal receipts (ready, skipped, failed).
      {
        jobId: readyJob!.id,
        eventKey: `${readyAttemptId}:receipt:1`,
        event: "execution.receipt",
        details: readyDetails,
        occurredAt: daysAgo(45),
      },
      {
        jobId: skippedJob!.id,
        eventKey: `${skippedAttemptId}:receipt:1`,
        event: "execution.receipt",
        details: skippedDetails,
        occurredAt: daysAgo(40),
      },
      {
        jobId: failedJob!.id,
        eventKey: `${failedAttemptId}:receipt:1`,
        event: "execution.receipt",
        details: failedDetails,
        occurredAt: daysAgo(35),
      },
      // Kept: <30d terminal receipt.
      {
        jobId: readyJob!.id,
        eventKey: `${recentAttemptId}:receipt:1`,
        event: "execution.receipt",
        details: recentDetails,
        occurredAt: daysAgo(5),
      },
      // Kept: >30d non-terminal (pending) job receipt.
      {
        jobId: pendingJob!.id,
        eventKey: `${pendingAttemptId}:receipt:1`,
        event: "execution.receipt",
        details: pendingDetails,
        occurredAt: daysAgo(45),
      },
      // Kept: image.answer row is never modified even if details contains diagnostics.
      {
        jobId: readyJob!.id,
        eventKey: `${readyAttemptId}:answer`,
        event: "image.answer",
        details: { summary: "kept", diagnostics: { keep: true } },
        occurredAt: daysAgo(60),
      },
    ]);

    const first = await compactOldImageProcessingReceiptDiagnostics(ctx.db, {
      now,
      batchSize: 2,
    });
    expect(first).toEqual({ affected: 2, more: true });
    const second = await compactOldImageProcessingReceiptDiagnostics(ctx.db, {
      now,
      batchSize: 2,
    });
    expect(second).toEqual({ affected: 1, more: false });

    // Strictly idempotent.
    expect(
      await compactOldImageProcessingReceiptDiagnostics(ctx.db, { now }),
    ).toEqual({ affected: 0, more: false });

    const byKey = new Map(
      (
        await db
          .select({
            eventKey: imageProcessingEvent.eventKey,
            details: imageProcessingEvent.details,
          })
          .from(imageProcessingEvent)
      ).map((row) => [row.eventKey, row.details as Record<string, unknown>]),
    );

    // Stripped receipts keep every non-diagnostics field and still satisfy receipt schema.
    const { diagnostics: _readyDiag, ...expectedReady } = readyDetails;
    expect(byKey.get(`${readyAttemptId}:receipt:1`)).toEqual(expectedReady);
    expect(
      imageExecutionReceiptSchema.safeParse(
        byKey.get(`${readyAttemptId}:receipt:1`),
      ).success,
    ).toBe(true);

    const { diagnostics: _skippedDiag, ...expectedSkipped } = skippedDetails;
    expect(byKey.get(`${skippedAttemptId}:receipt:1`)).toEqual(expectedSkipped);

    const { diagnostics: _failedDiag, ...expectedFailed } = failedDetails;
    expect(byKey.get(`${failedAttemptId}:receipt:1`)).toEqual(expectedFailed);

    // Projection reader continues to work cleanly with NULL diagnostics.
    const projected = imageExecutionReceiptsForJobs([
      readyJob!.id,
      failedJob!.id,
    ]);
    const projectedRows = await db.select().from(projected);
    const projectedReady = projectedRows.find((r) => r.id === readyAttemptId);
    expect(projectedReady?.diagnostics).toBeNull();
    expect(projectedReady?.result).toEqual(readyDetails.result);
    expect(projectedReady?.inputKey).toBe(readyDetails.inputKey);
    expect(projectedReady?.executor).toEqual(readyDetails.executor);
    const projectedFailed = projectedRows.find((r) => r.id === failedAttemptId);
    expect(projectedFailed?.diagnostics).toBeNull();
    expect(projectedFailed?.error).toBe("Synthetic upstream timeout");

    // Recent receipt, non-terminal receipt, and image.answer keep diagnostics intact.
    expect(byKey.get(`${recentAttemptId}:receipt:1`)).toEqual(recentDetails);
    expect(byKey.get(`${pendingAttemptId}:receipt:1`)).toEqual(pendingDetails);
    expect(byKey.get(`${readyAttemptId}:answer`)).toEqual({
      summary: "kept",
      diagnostics: { keep: true },
    });

    // Running through full retention page drains idempotently with zero failures.
    const page = await runMachineryRetentionPage(ctx.db, {
      now,
      cursor: { phase: "imageProcessingReceiptDiagnostics" },
      budgetMs: 30_000,
    });
    expect(page.imageProcessingReceiptDiagnosticsCompacted).toBe(0);
    expect(page.more).toBe(false);
    expect(page.failures).toEqual([]);
  });

  it("clears legacy ended RunOperation research and browser kinds past window while preserving active and recent Runs", async () => {
    const db = getDb(ctx.db);
    const party = await makeParty();
    const [
      oldCompletedRun,
      recentNeedsReviewRun,
      oldNeedsReviewRun,
      activeRun,
    ] = await insertEntityFixtures(ctx.db, run, "run", [
      {
        shortcode: generateShortcode("run"),
        purpose: "mail_import",
        trigger: "manual",
        status: "completed",
        ledgerPartyId: party.id,
        actorUserId: ctx.actor.userId,
        actorName: "Synthetic Member",
        actorEmail: "syn@example.test",
        actorLedgerPartyShortcode: party.shortcode,
        coordinatorModel: coordinatorModelFor("mail_import"),
        startedAt: daysAgo(20),
        endedAt: daysAgo(20),
        createdAt: daysAgo(20),
      },
      {
        shortcode: generateShortcode("run"),
        purpose: "mail_import",
        trigger: "manual",
        status: "needs_review",
        ledgerPartyId: party.id,
        actorUserId: ctx.actor.userId,
        actorName: "Synthetic Member",
        actorEmail: "syn@example.test",
        actorLedgerPartyShortcode: party.shortcode,
        coordinatorModel: coordinatorModelFor("mail_import"),
        startedAt: daysAgo(20),
        endedAt: daysAgo(20),
        createdAt: daysAgo(20),
      },
      {
        shortcode: generateShortcode("run"),
        purpose: "mail_import",
        trigger: "manual",
        status: "needs_review",
        ledgerPartyId: party.id,
        actorUserId: ctx.actor.userId,
        actorName: "Synthetic Member",
        actorEmail: "syn@example.test",
        actorLedgerPartyShortcode: party.shortcode,
        coordinatorModel: coordinatorModelFor("mail_import"),
        startedAt: daysAgo(35),
        endedAt: daysAgo(35),
        createdAt: daysAgo(35),
      },
      {
        shortcode: generateShortcode("run"),
        purpose: "mail_import",
        trigger: "manual",
        status: "running",
        ledgerPartyId: party.id,
        actorUserId: ctx.actor.userId,
        actorName: "Synthetic Member",
        actorEmail: "syn@example.test",
        actorLedgerPartyShortcode: party.shortcode,
        coordinatorModel: coordinatorModelFor("mail_import"),
        startedAt: daysAgo(40),
        createdAt: daysAgo(40),
      },
    ]);

    const legacyKinds = [
      "research_mail_read",
      "research_web_search",
      "research_web_read",
      "browser_command",
      "research_next",
    ] as const;

    await db
      .insert(runOperation)
      .values([
        ...legacyKinds.map((kind) => ({
          runId: oldCompletedRun!.id,
          operationId: `completed-${kind}`,
          kind,
          inputFingerprint: `fp-completed-${kind}`,
          state: "completed",
          result: { kind, payload: "synthetic-ended" },
        })),
        ...legacyKinds.map((kind) => ({
          runId: oldNeedsReviewRun!.id,
          operationId: `old-review-${kind}`,
          kind,
          inputFingerprint: `fp-old-review-${kind}`,
          state: "completed",
          result: { kind, payload: "synthetic-old-review" },
        })),
        ...legacyKinds.map((kind) => ({
          runId: recentNeedsReviewRun!.id,
          operationId: `recent-review-${kind}`,
          kind,
          inputFingerprint: `fp-recent-review-${kind}`,
          state: "completed",
          result: { kind, payload: "synthetic-recent-review" },
        })),
        ...legacyKinds.map((kind) => ({
          runId: activeRun!.id,
          operationId: `active-${kind}`,
          kind,
          inputFingerprint: `fp-active-${kind}`,
          state: "completed",
          result: { kind, payload: "synthetic-active" },
        })),
      ])
      .returning({
        operationId: runOperation.operationId,
      });
    const outcome = await compactEndedRunOperations(ctx.db, { now });
    expect(outcome).toEqual({ affected: legacyKinds.length * 2, more: false });

    const byOp = new Map(
      (
        await db
          .select({
            operationId: runOperation.operationId,
            result: runOperation.result,
          })
          .from(runOperation)
      ).map((r) => [r.operationId, r.result]),
    );

    for (const kind of legacyKinds) {
      expect(byOp.get(`completed-${kind}`)).toBeNull();
      expect(byOp.get(`old-review-${kind}`)).toBeNull();
      expect(byOp.get(`recent-review-${kind}`)).toEqual({
        kind,
        payload: "synthetic-recent-review",
      });
      expect(byOp.get(`active-${kind}`)).toEqual({
        kind,
        payload: "synthetic-active",
      });
    }

    expect(await compactEndedRunOperations(ctx.db, { now })).toEqual({
      affected: 0,
      more: false,
    });
  });

  it("offloads >30d sourceTransactionRecord AuditLog aliases/identityProof blobs to Private R2 with transparent read-back and safe fallback", async () => {
    const db = getDb(ctx.db);
    const mem = createMemoryR2Bucket();
    const party = await makeParty();

    await db
      .insert(externalSource)
      .values({ slug: "synthetic-audit-blob", label: "Synthetic Audit Blob" })
      .onConflictDoNothing();
    const batch = await insertWithShortcode(ctx.db, "transactionImport", {
      source: "synthetic-audit-blob",
      label: "Synthetic blob import",
      fingerprint: "synthetic-blob-import",
    });
    const recordId = parseEntityId(
      "sourceTransactionRecord",
      crypto.randomUUID(),
    );
    const sourceRecord = await insertWithShortcode(
      ctx.db,
      "sourceTransactionRecord",
      {
        id: recordId,
        eventId: recordId,
        identityKind: "reviewed",
        identityScope: "synthetic-audit-blob",
        source: "synthetic-audit-blob",
        batchId: batch.id,
        accountDescriptor: "Synthetic card",
        statementDate: "2026-01-10",
        amount: 2500n,
        providerAmount: 2500n,
        rawDescription: "Synthetic merchant line",
        factFingerprint: "synthetic-audit-blob-fact",
      },
    );

    const originalAliasesDiff = {
      from: ["syn-alias-1", "syn-alias-2"],
      to: ["syn-alias-1", "syn-alias-2", "syn-alias-3"],
    };
    const originalIdentityProofDiff = {
      from: null,
      to: {
        strategy: "synthetic-consolidation",
        matchedKeys: ["key-a", "key-b"],
      },
    };
    const originalStatusDiff = { from: "observed", to: "reconciled" };

    const [oldUpdateRow, oldCreateRow, recentUpdateRow, otherEntityRow] =
      await db
        .insert(auditLog)
        .values([
          // Offloaded: >30d sourceTransactionRecord update with aliases, identityProof, and sibling key.
          {
            entityKind: "sourceTransactionRecord",
            entityId: sourceRecord.id,
            action: "update",
            userId: ctx.actor.userId,
            changes: {
              aliases: originalAliasesDiff,
              identityProof: originalIdentityProofDiff,
              status: originalStatusDiff,
            },
            createdAt: daysAgo(45),
          },
          // Preserved: create action is not targeted.
          {
            entityKind: "sourceTransactionRecord",
            entityId: sourceRecord.id,
            action: "create",
            userId: ctx.actor.userId,
            changes: {
              aliases: originalAliasesDiff,
            },
            createdAt: daysAgo(45),
          },
          // Preserved: <30d update row stays inline in Postgres.
          {
            entityKind: "sourceTransactionRecord",
            entityId: sourceRecord.id,
            action: "update",
            userId: ctx.actor.userId,
            changes: {
              aliases: originalAliasesDiff,
            },
            createdAt: daysAgo(10),
          },
          // Preserved: non-sourceTransactionRecord entity is never offloaded.
          {
            entityKind: "ledgerParty",
            entityId: party.id,
            action: "update",
            userId: ctx.actor.userId,
            changes: {
              aliases: originalAliasesDiff,
              name: { from: "Before", to: "After" },
            },
            createdAt: daysAgo(45),
          },
        ])
        .returning({ id: auditLog.id });

    // Missing R2 bucket must no-op safely without modifying Postgres.
    expect(
      await offloadOldAuditLogBlobs(ctx.db, { now, bucket: null }),
    ).toEqual({ affected: 0, more: false });

    const beforeOffloadRow = (
      await db.execute<{ changes: Record<string, unknown> }>(sql`
        SELECT changes FROM "AuditLog" WHERE id = ${oldUpdateRow!.id}::uuid
      `)
    ).rows[0]!;
    expect(beforeOffloadRow.changes.aliases).toEqual(originalAliasesDiff);

    // Offload through runMachineryRetentionPage with memory R2 bucket.
    const page = await runMachineryRetentionPage(ctx.db, {
      now,
      cursor: { phase: "auditLogBlobs" },
      archiveBucket: mem.bucket,
      budgetMs: 30_000,
    });
    expect(page.auditLogBlobsOffloaded).toBe(1);
    expect(page.more).toBe(false);
    expect(page.failures).toEqual([]);

    // Verify stored Postgres pointers, preserved sibling keys, and preserved top-level keys.
    const storedAfter = (
      await db.execute<{
        changes: Record<string, unknown>;
        keys: string[];
      }>(sql`
        SELECT
          changes,
          (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(changes) k) AS keys
        FROM "AuditLog"
        WHERE id = ${oldUpdateRow!.id}::uuid
      `)
    ).rows[0]!;
    expect(storedAfter.keys).toEqual(["aliases", "identityProof", "status"]);
    expect(storedAfter.changes.status).toEqual(originalStatusDiff);

    const aliasesPointer = parseAuditLogBlobPointer(
      storedAfter.changes.aliases,
    );
    const proofPointer = parseAuditLogBlobPointer(
      storedAfter.changes.identityProof,
    );
    expect(aliasesPointer).not.toBeNull();
    expect(proofPointer).not.toBeNull();
    // Per-attempt keys end in `/<attemptId>.json.gz` under the row + field prefix.
    const attemptKeyPattern = (field: string) =>
      new RegExp(
        `^${AUDIT_LOG_BLOB_ARCHIVE_PREFIX}/${sourceRecord.id}/${oldUpdateRow!.id}/${field}/[0-9a-f-]{36}\\.json\\.gz$`,
      );
    expect(aliasesPointer!.key).toMatch(attemptKeyPattern("aliases"));
    expect(proofPointer!.key).toMatch(attemptKeyPattern("identityProof"));
    expect(mem.keys()).toEqual([aliasesPointer!.key, proofPointer!.key].sort());
    expect(mem.store.get(aliasesPointer!.key)?.httpMetadata).toEqual({
      contentType: "application/json",
      contentEncoding: "gzip",
    });

    // Untouched rows remain inline.
    for (const keptId of [
      oldCreateRow!.id,
      recentUpdateRow!.id,
      otherEntityRow!.id,
    ]) {
      const kept = (
        await db.execute<{ changes: Record<string, unknown> }>(sql`
          SELECT changes FROM "AuditLog" WHERE id = ${keptId}::uuid
        `)
      ).rows[0]!;
      expect(kept.changes.aliases).toEqual(originalAliasesDiff);
      expect(parseAuditLogBlobPointer(kept.changes.aliases)).toBeNull();
    }

    // Strictly idempotent on second run.
    expect(
      await offloadOldAuditLogBlobs(ctx.db, { now, bucket: mem.bucket }),
    ).toEqual({ affected: 0, more: false });

    // Transparent read-back via getAuditLog restores exact original diffs.
    const hydrated = await getAuditLog(
      ctx.db,
      {
        entityKind: "sourceTransactionRecord",
        entityId: sourceRecord.id,
        action: "update",
        limit: 10,
      },
      { archiveBucket: mem.bucket },
    );
    expect(auditLogListOut.safeParse(hydrated).success).toBe(true);
    const hydratedOld = hydrated.entries.find(
      (entry) => entry.changes?.status !== undefined,
    );
    expect(hydratedOld?.changes).toEqual({
      aliases: originalAliasesDiff,
      identityProof: originalIdentityProofDiff,
      status: originalStatusDiff,
    });

    // Missing R2 bucket on read-back returns clean schema-valid fallback without crashing.
    const fallbackNoBucket = await getAuditLog(
      ctx.db,
      {
        entityKind: "sourceTransactionRecord",
        entityId: sourceRecord.id,
        action: "update",
        limit: 10,
      },
      { archiveBucket: null },
    );
    expect(auditLogListOut.safeParse(fallbackNoBucket).success).toBe(true);
    const fallbackOld = fallbackNoBucket.entries.find(
      (entry) => entry.changes?.status !== undefined,
    );
    expect(fallbackOld?.changes).toEqual({
      aliases: {
        to: {
          archived: true,
          unavailable: true,
          key: aliasesPointer!.key,
          bytes: aliasesPointer!.bytes,
        },
      },
      identityProof: {
        to: {
          archived: true,
          unavailable: true,
          key: proofPointer!.key,
          bytes: proofPointer!.bytes,
        },
      },
      status: originalStatusDiff,
    });

    // Corrupted / SHA-256-mismatched R2 object falls back cleanly while intact sibling still hydrates.
    const corrupted = mem.store.get(aliasesPointer!.key)!;
    corrupted.bytes = new Uint8Array(
      new TextEncoder().encode(JSON.stringify({ tampered: true })).buffer,
    );
    const partialFallback = await getAuditLog(
      ctx.db,
      {
        entityKind: "sourceTransactionRecord",
        entityId: sourceRecord.id,
        action: "update",
        limit: 10,
      },
      { archiveBucket: mem.bucket },
    );
    expect(auditLogListOut.safeParse(partialFallback).success).toBe(true);
    const partialOld = partialFallback.entries.find(
      (entry) => entry.changes?.status !== undefined,
    );
    expect(partialOld?.changes).toEqual({
      aliases: {
        to: {
          archived: true,
          unavailable: true,
          key: aliasesPointer!.key,
          bytes: aliasesPointer!.bytes,
        },
      },
      identityProof: originalIdentityProofDiff,
      status: originalStatusDiff,
    });

    // Verify stored JSONB actually uses the expected pointer key name and prefix.
    expect(
      aliasesPointer!.key.startsWith(`${AUDIT_LOG_BLOB_ARCHIVE_PREFIX}/`),
    ).toBe(true);
    expect(
      Object.hasOwn(
        storedAfter.changes.aliases as object,
        AUDIT_LOG_ARCHIVE_POINTER_KEY,
      ),
    ).toBe(true);
  });

  it("re-resolves getDb(db) for every query so a background pool rotated across R2 I/O never gets reused", async () => {
    const db = getDb(ctx.db);
    const mem = createMemoryR2Bucket();

    await db
      .insert(externalSource)
      .values({
        slug: "synthetic-audit-reresolve",
        label: "Synthetic Audit Re-resolve",
      })
      .onConflictDoNothing();
    const batch = await insertWithShortcode(ctx.db, "transactionImport", {
      source: "synthetic-audit-reresolve",
      label: "Synthetic reresolve import",
      fingerprint: "synthetic-reresolve-import",
    });

    const makeOldUpdateRow = async (
      tag: string,
    ): Promise<{ id: string; entityId: string }> => {
      const recId = parseEntityId(
        "sourceTransactionRecord",
        crypto.randomUUID(),
      );
      const rec = await insertWithShortcode(ctx.db, "sourceTransactionRecord", {
        id: recId,
        eventId: recId,
        identityKind: "reviewed",
        identityScope: "synthetic-audit-reresolve",
        source: "synthetic-audit-reresolve",
        batchId: batch.id,
        accountDescriptor: `Reresolve card ${tag}`,
        statementDate: "2026-01-10",
        amount: 2500n,
        providerAmount: 2500n,
        rawDescription: `Reresolve ${tag}`,
        factFingerprint: `synthetic-reresolve-${tag}-fact`,
      });
      const [auditRow] = await db
        .insert(auditLog)
        .values([
          {
            entityKind: "sourceTransactionRecord",
            entityId: rec.id,
            action: "update",
            userId: ctx.actor.userId,
            changes: {
              aliases: { from: [`a-${tag}`], to: [`a-${tag}`, `b-${tag}`] },
              identityProof: {
                from: null,
                to: { strategy: `reresolve-${tag}` },
              },
            },
            createdAt: daysAgo(45),
          },
        ])
        .returning({ id: auditLog.id });
      return { id: auditRow!.id, entityId: rec.id };
    };

    const rowA = await makeOldUpdateRow("A");
    const rowB = await makeOldUpdateRow("B");

    const getDbSpy = vi.spyOn(dbCore, "getDb");
    const releaseSpy = vi.spyOn(requestScope, "withInvocationDbReleased");
    try {
      const result = await offloadOldAuditLogBlobs(ctx.db, {
        now,
        bucket: mem.bucket,
      });
      expect(result).toEqual({ affected: 2, more: false });
      // 1 candidate SELECT + 1 batched UPDATE resolved afresh after
      // `withInvocationDbReleased` = 2 `getDb` calls (never cached across R2),
      // and all batch R2 uploads share 1 single `withInvocationDbReleased`.
      expect(getDbSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(releaseSpy).toHaveBeenCalledTimes(1);
      const releaseOrder = releaseSpy.mock.invocationCallOrder[0]!;
      expect(
        getDbSpy.mock.invocationCallOrder.some((order) => order < releaseOrder),
      ).toBe(true);
      expect(
        getDbSpy.mock.invocationCallOrder.some((order) => order > releaseOrder),
      ).toBe(true);
    } finally {
      getDbSpy.mockRestore();
      releaseSpy.mockRestore();
    }

    // Both rows ended up with pointers, so the offload actually ran.
    for (const r of [rowA, rowB]) {
      const stored = (
        await db.execute<{ changes: Record<string, unknown> }>(sql`
          SELECT changes FROM "AuditLog" WHERE id = ${r.id}::uuid
        `)
      ).rows[0]!;
      expect(parseAuditLogBlobPointer(stored.changes.aliases)).not.toBeNull();
      expect(
        parseAuditLogBlobPointer(stored.changes.identityProof),
      ).not.toBeNull();
    }
  });

  it("Worker A cleans up only its own attempt keys when field 2 upload fails, leaving Worker B's committed R2 objects intact", async () => {
    const db = getDb(ctx.db);
    const mem = createMemoryR2Bucket();

    await db
      .insert(externalSource)
      .values({
        slug: "synthetic-audit-race",
        label: "Synthetic Audit Race",
      })
      .onConflictDoNothing();
    const batch = await insertWithShortcode(ctx.db, "transactionImport", {
      source: "synthetic-audit-race",
      label: "Synthetic race import",
      fingerprint: "synthetic-race-import",
    });

    const makeOldUpdateRow = async (
      tag: string,
    ): Promise<{ id: string; entityId: string }> => {
      const recId = parseEntityId(
        "sourceTransactionRecord",
        crypto.randomUUID(),
      );
      const rec = await insertWithShortcode(ctx.db, "sourceTransactionRecord", {
        id: recId,
        eventId: recId,
        identityKind: "reviewed",
        identityScope: "synthetic-audit-race",
        source: "synthetic-audit-race",
        batchId: batch.id,
        accountDescriptor: `Race card ${tag}`,
        statementDate: "2026-01-10",
        amount: 2500n,
        providerAmount: 2500n,
        rawDescription: `Race ${tag}`,
        factFingerprint: `synthetic-race-${tag}-fact`,
      });
      const [auditRow] = await db
        .insert(auditLog)
        .values([
          {
            entityKind: "sourceTransactionRecord",
            entityId: rec.id,
            action: "update",
            userId: ctx.actor.userId,
            changes: {
              aliases: { from: [`r-${tag}`], to: [`r-${tag}`, `s-${tag}`] },
              identityProof: {
                from: null,
                to: { strategy: `race-${tag}` },
              },
            },
            createdAt: daysAgo(45),
          },
        ])
        .returning({ id: auditLog.id });
      return { id: auditRow!.id, entityId: rec.id };
    };

    // Case 1: True competing-writes race on the SAME AuditLog row.
    // Both Worker A and Worker B select row X before either commits: we pause
    // Worker A right after its first R2 put while Worker B selects, uploads,
    // and commits row X. Worker A then finishes uploading, executes its
    // conditional UPDATE (0 rows returned), and drops ONLY Worker A's own
    // unique attempt keys — leaving Worker B's committed pointers intact and
    // hydrating cleanly.
    const rowX = await makeOldUpdateRow("X");
    const originalPut = mem.bucket.put.bind(mem.bucket);
    const workerAKeys: string[] = [];
    const workerBKeys: string[] = [];
    const workerBResults: Array<
      Awaited<ReturnType<typeof offloadOldAuditLogBlobs>>
    > = [];
    let enteredWorkerB = false;
    let inWorkerB = false;

    const racePutSpy = vi
      .spyOn(mem.bucket, "put")
      .mockImplementation(
        async (
          key: Parameters<typeof mem.bucket.put>[0],
          value: Parameters<typeof mem.bucket.put>[1],
          options?: Parameters<typeof mem.bucket.put>[2],
        ) => {
          const result = await originalPut(key, value, options);
          if (key.includes(`/${rowX.id}/`)) {
            if (inWorkerB) {
              workerBKeys.push(key);
            } else {
              workerAKeys.push(key);
              if (!enteredWorkerB && workerAKeys.length === 1) {
                // Interleave Worker B on the exact same row before Worker A
                // updates Postgres.
                enteredWorkerB = true;
                inWorkerB = true;
                try {
                  workerBResults.push(
                    await offloadOldAuditLogBlobs(ctx.db, {
                      now,
                      bucket: mem.bucket,
                    }),
                  );
                } finally {
                  inWorkerB = false;
                }
              }
            }
          }
          return result;
        },
      );

    let workerAResult: Awaited<ReturnType<typeof offloadOldAuditLogBlobs>>;
    try {
      workerAResult = await offloadOldAuditLogBlobs(ctx.db, {
        now,
        bucket: mem.bucket,
        concurrency: 1,
      });
    } finally {
      racePutSpy.mockRestore();
    }

    expect(workerBResults).toHaveLength(1);
    expect(workerBResults[0]?.affected).toBe(1);
    expect(workerBKeys).toHaveLength(2);
    // Worker A's conditional UPDATE matched 0 rows because Worker B won.
    expect(workerAResult.affected).toBe(0);
    expect(workerAKeys).toHaveLength(2);
    // Every Worker A attempt key was cleaned up; every Worker B key survives.
    for (const aKey of workerAKeys) {
      expect(mem.store.has(aKey)).toBe(false);
    }
    for (const bKey of workerBKeys) {
      expect(mem.store.has(bKey)).toBe(true);
    }
    // Exactly Worker B's 2 committed objects survive in R2 and hydrate cleanly.
    expect(mem.store.size).toBe(2);
    const hydratedRowX = await getAuditLog(
      ctx.db,
      {
        entityKind: "sourceTransactionRecord",
        entityId: rowX.entityId,
        limit: 10,
      },
      { archiveBucket: mem.bucket },
    );
    expect(hydratedRowX.entries).toHaveLength(1);
    expect(hydratedRowX.entries[0]?.changes).toEqual({
      aliases: { from: ["r-X"], to: ["r-X", "s-X"] },
      identityProof: { from: null, to: { strategy: "race-X" } },
    });

    // Case 2: Uncertain-commit UPDATE failure (e.g. lost connection after
    // Postgres committed the UPDATE) MUST preserve uploaded attempt objects so
    // committed pointers never lose their R2 backing blobs.
    const rowZ = await makeOldUpdateRow("Z");
    const keysBeforeZ = new Set(mem.store.keys());
    const realDb = getDb(ctx.db);
    const origExecute = realDb.execute.bind(realDb);
    const executeSpy = vi
      .spyOn(realDb, "execute")
      .mockImplementation(async (query) => {
        const res = await origExecute(query);
        const rows = "rows" in res ? res.rows : [];
        // Simulate connection drop AFTER Postgres committed the UPDATE
        // (the UPDATE returns `{ id }` only, whereas the SELECT includes `changes`).
        if (
          rows.length === 1 &&
          !("changes" in (rows[0] as Record<string, unknown>)) &&
          (rows[0] as { id?: string }).id === rowZ.id
        ) {
          throw new Error("simulated connection reset after commit");
        }
        return res;
      });
    try {
      await expect(
        offloadOldAuditLogBlobs(ctx.db, { now, bucket: mem.bucket }),
      ).rejects.toThrow(/simulated connection reset after commit/);
    } finally {
      executeSpy.mockRestore();
    }
    const keysForZ = [...mem.store.keys()].filter((k) => !keysBeforeZ.has(k));
    expect(keysForZ).toHaveLength(2);
    const hydratedRowZ = await getAuditLog(
      ctx.db,
      {
        entityKind: "sourceTransactionRecord",
        entityId: rowZ.entityId,
        limit: 10,
      },
      { archiveBucket: mem.bucket },
    );
    expect(hydratedRowZ.entries).toHaveLength(1);
    expect(hydratedRowZ.entries[0]?.changes).toEqual({
      aliases: { from: ["r-Z"], to: ["r-Z", "s-Z"] },
      identityProof: { from: null, to: { strategy: "race-Z" } },
    });

    // Case 3: Upload error on field 2 (before UPDATE is ever sent) drops
    // Worker A's field-1 attempt key and leaves row Y inline.
    const rowY = await makeOldUpdateRow("Y");
    let putCount = 0;
    const workerYAttemptKeys: string[] = [];
    const putSpy = vi
      .spyOn(mem.bucket, "put")
      .mockImplementation(
        async (
          key: Parameters<typeof mem.bucket.put>[0],
          value: Parameters<typeof mem.bucket.put>[1],
          options?: Parameters<typeof mem.bucket.put>[2],
        ) => {
          putCount++;
          if (key.includes(`/${rowY.id}/`)) {
            workerYAttemptKeys.push(key);
            if (putCount === 2) {
              throw new Error("simulated R2 outage on field 2");
            }
          }
          return originalPut(key, value, options);
        },
      );

    try {
      await expect(
        offloadOldAuditLogBlobs(ctx.db, {
          now,
          bucket: mem.bucket,
          concurrency: 1,
        }),
      ).rejects.toThrow(/simulated R2 outage on field 2/);
    } finally {
      putSpy.mockRestore();
    }

    expect(workerYAttemptKeys).toHaveLength(2);
    expect(mem.store.has(workerYAttemptKeys[0]!)).toBe(false);
    // Row Y is still inline (no partial pointer committed).
    const rowYAfter = (
      await db.execute<{ changes: Record<string, unknown> }>(sql`
        SELECT changes FROM "AuditLog" WHERE id = ${rowY.id}::uuid
      `)
    ).rows[0]!;
    expect(parseAuditLogBlobPointer(rowYAfter.changes.aliases)).toBeNull();
    expect(
      parseAuditLogBlobPointer(rowYAfter.changes.identityProof),
    ).toBeNull();

    // Case 4: Invalid non-finite / <1 concurrency rejects immediately and
    // leaves row Y's AuditLog.changes completely untouched (never NULLed).
    for (const invalidConcurrency of [
      Number.NaN,
      0,
      -2,
      Number.POSITIVE_INFINITY,
    ]) {
      await expect(
        offloadOldAuditLogBlobs(ctx.db, {
          now,
          bucket: mem.bucket,
          concurrency: invalidConcurrency,
        }),
      ).rejects.toThrow(RangeError);
    }
    const rowYAfterInvalid = (
      await db.execute<{ changes: Record<string, unknown> }>(sql`
        SELECT changes FROM "AuditLog" WHERE id = ${rowY.id}::uuid
      `)
    ).rows[0]!;
    expect(rowYAfterInvalid.changes).toEqual(rowYAfter.changes);
  });

  it("preserves partial counts and advances cursor to the contending phase on household gate refusal", async () => {
    const now = new Date("2026-07-01T00:00:00Z");
    const oldCreatedAt = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000);
    const rawDb = getDb(ctx.db);
    await rawDb.insert(answer).values({
      inputHash: "synthetic-gate-refusal-hash",
      feature: "semantic-query",
      producer: "model",
      promptVersion: "1",
      model: "synthetic-model",
      output: { ok: true },
      createdAt: oldCreatedAt,
    });

    // Allow the first phase (answers) to run and drain, then simulate a household
    // gate refusal on the next phase (aiUsage).
    let calls = 0;
    const origExecute = rawDb.execute.bind(rawDb);
    const origTransaction = rawDb.transaction.bind(rawDb);
    const gateError = () => {
      const error = new Error("Synthetic household gate busy");
      error.name = "QueuedHouseholdGateBusyError";
      return error;
    };
    rawDb.execute = (async (...args: Parameters<typeof rawDb.execute>) => {
      calls += 1;
      // Phase 0 (answers) executes 1 batch (affected=1, more=false), then
      // phase 1 (aiUsage) runs next and triggers the busy gate.
      if (calls >= 2) throw gateError();
      return origExecute(...args);
    }) as typeof rawDb.execute;
    rawDb.transaction = (async (
      ...args: Parameters<typeof rawDb.transaction>
    ) => {
      if (calls >= 1) throw gateError();
      return origTransaction(...args);
    }) as typeof rawDb.transaction;

    try {
      const partial = await runMachineryRetentionPage(ctx.db, {
        now,
        continueOnError: true,
        budgetMs: 30_000,
      });
      expect(partial.answersPruned).toBe(1);
      expect(partial.more).toBe(true);
      expect(partial.cursor).toEqual({ phase: "answerRaw" });

      // Calling again directly at the contending phase with zero progress rethrows.
      await expect(
        runMachineryRetentionPage(ctx.db, {
          now,
          cursor: partial.cursor,
          continueOnError: true,
          budgetMs: 30_000,
        }),
      ).rejects.toThrow(/Synthetic household gate busy/);
    } finally {
      rawDb.execute = origExecute;
      rawDb.transaction = origTransaction;
    }
  });
});
