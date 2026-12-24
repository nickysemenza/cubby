import { entitySchema } from "@cubby/schemas/entity";
import { answerProducer } from "@cubby/schemas/field-provenance";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import {
  emailStatus,
  mailboxClassification,
  mailboxClassificationStage,
  mailboxDiscoveryProgress,
  retainedMailContent,
} from "@cubby/schemas/mailbox-research";
import {
  generateShortcode,
  SHORTCODE_PREFIX,
} from "@cubby/schemas/values/shortcode";
import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import {
  listAiUsageFilterOptions,
  summarizeAiUsage,
} from "~/server/ai/repo/ai-usage";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import {
  aiUsage,
  aiUsageDailyRollup,
  answer,
  decision,
  email,
  emailClassificationObservation,
  ledgerParty,
  mailHandlingReceipt,
  orderMail,
  run,
  shipmentSourceCapture,
} from "~/server/db/schema";
import {
  decodeGzipJson,
  productionBlobStorage,
} from "~/server/generic/blob-storage/repo/blob-storage";
import { insertEntityFixtures } from "~/server/testing/repo.fixtures";

import {
  compactFinishedMailDiscoveryProgress,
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

  it("prunes retired and expired semantic-query Answers while keeping live cache rows", async () => {
    const db = getDb(ctx.db);
    await db.insert(answer).values([
      {
        inputHash: "syn-ans-turn",
        feature: "purchase.agent-turn",
        producer: "model",
        model: "synthetic",
        promptVersion: "1",
        output: { ok: true },
        createdAt: daysAgo(8),
      },
      {
        inputHash: "syn-ans-turn-live",
        feature: "purchase.agent-turn",
        producer: "model",
        model: "synthetic",
        promptVersion: "1",
        output: { ok: true },
        createdAt: daysAgo(2),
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
    ]);

    const outcome = await pruneRetiredAndEphemeralAnswers(ctx.db, { now });
    expect(outcome).toEqual({ affected: 3, more: false });

    const remaining = (
      await db.select({ inputHash: answer.inputHash }).from(answer)
    ).map((r) => r.inputHash);
    expect(remaining.sort()).toEqual([
      "syn-ans-live",
      "syn-ans-semantic-fresh",
      "syn-ans-turn-live",
    ]);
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
    const [oldOne, oldTwo] = await db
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

    expect(oldTwo).toBeDefined();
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

  it("clears unread Answer.raw and prunes superseded EmailClassificationObservations through indexes with exact eligibility", async () => {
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

    // 2. Seed 6,000 Emails + 6,000 non-prunable EmailClassificationObservations
    // (~800B per row, matching production's ~1.2 KB heap density) so heap scans
    // are realistically more expensive than index probes on a bounded page.
    const emailPrefix = SHORTCODE_PREFIX.email;
    await db.execute(sql`
      WITH seeded AS (
        SELECT
          gen_random_uuid() AS id,
          ${emailPrefix} || lpad(g::text, 7, '0') AS shortcode,
          md5('syn-chk-' || g::text) || md5('syn-chk2-' || g::text) AS checksum,
          g
        FROM generate_series(1, 6000) AS g
      ),
      identities AS (
        INSERT INTO "Entity" (id, kind, shortcode)
        SELECT id, ${entitySchema.enum.email}, shortcode FROM seeded
      ),
      inserted_emails AS (
        INSERT INTO "Email" (
          id, shortcode, "ledgerPartyId", provider, "mailboxId", "messageId",
          "threadId", sender, subject, checksum, status, "createdAt"
        )
        SELECT
          id,
          shortcode,
          ${party.id}::uuid,
          ${"gmail"},
          'syn-mailbox',
          'syn-bulk-msg-' || g::text,
          'syn-bulk-thr-' || g::text,
          'Sender <sender-' || (g % 200)::text || '@example.test>',
          repeat(md5('subj-' || g::text), 25),
          checksum,
          ${emailStatus.enum.completed},
          ${daysAgo(40)}::timestamp
        FROM seeded
        RETURNING id, checksum
      )
      INSERT INTO "EmailClassificationObservation" (
        "emailId", checksum, classification, stage, application, reason, "createdAt"
      )
      SELECT
        id,
        checksum,
        ${mailboxClassification.enum.unrelated},
        ${mailboxClassificationStage.enum.model},
        ${"applied"},
        repeat(md5('reason-' || id::text), 25),
        ${daysAgo(30)}::timestamp
      FROM inserted_emails
    `);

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
    await db.execute(sql`VACUUM ANALYZE "Email"`);
    await db.execute(sql`VACUUM ANALYZE "EmailClassificationObservation"`);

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

    // Verify EXPLAIN for bounded superseded ECO page uses EmailClassificationObservation_createdAt_id_idx
    // and Email_pkey (no Seq Scan on Email or EmailClassificationObservation).
    // Use a 50-row page on the 6,008-row seeded table (~0.8% selectivity,
    // comparable to production's 1,000 / 229,000 = 0.44% page ratio).
    const ecoExplained = await db.execute<{ "QUERY PLAN": unknown }>(sql`
      EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      WITH candidate_page AS MATERIALIZED (
        SELECT
          o.id,
          o."emailId",
          o.checksum,
          o."createdAt",
          o."runId",
          o."createdAt"::text AS "cursorCreatedAt"
        FROM "EmailClassificationObservation" o
        WHERE o."createdAt" < ${daysAgo(14)}::timestamp
        ORDER BY o."createdAt" ASC, o.id ASC
        LIMIT 50
      ),
      stale AS (
        SELECT c.id, c."emailId", c."createdAt", c."runId", e."orderMailId"
        FROM candidate_page c
        JOIN "Email" e ON e.id = c."emailId"
        WHERE c.checksum IS DISTINCT FROM e.checksum
      )
      SELECT o.id
      FROM stale s
      JOIN "EmailClassificationObservation" o ON o.id = s.id
      WHERE EXISTS (
        SELECT 1 FROM "EmailClassificationObservation" newer
        WHERE newer."emailId" = s."emailId"
          AND (newer."createdAt", newer.id) > (s."createdAt", s.id)
      )
    `);
    const ecoPlanNodes = collectNodes(ecoExplained.rows);
    expect(
      ecoPlanNodes.some(
        (n) =>
          n["Node Type"] === "Seq Scan" &&
          (n["Relation Name"] === "Email" ||
            n["Relation Name"] === "EmailClassificationObservation"),
      ),
    ).toBe(false);
    expect(
      ecoPlanNodes.some(
        (n) =>
          n["Index Name"] === "EmailClassificationObservation_createdAt_id_idx",
      ),
    ).toBe(true);
    expect(ecoPlanNodes.some((n) => n["Index Name"] === "Email_pkey")).toBe(
      true,
    );

    // Run retention starting at answerRaw: Answer.raw clears immediately, while
    // emailClassificationObservations scans bounded 1,000-row pages across passes
    // until reaching the 3,000+ mark and eventually pruning the exact 2 eligible rows.
    const firstPass = await runMachineryRetentionPage(ctx.db, {
      now,
      cursor: { phase: "answerRaw" },
      budgetMs: 30_000,
    });
    expect(firstPass.answerRawCleared).toBe(1);
    expect(firstPass.classificationObservationsPruned).toBe(0);

    let totalPruned = firstPass.classificationObservationsPruned;
    for (let pass = 0; pass < 7; pass += 1) {
      const next = await runMachineryRetentionPage(ctx.db, {
        now,
        cursor: { phase: "emailClassificationObservations" },
        budgetMs: 30_000,
      });
      totalPruned += next.classificationObservationsPruned;
    }
    expect(totalPruned).toBe(2);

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
    for (const keptId of [
      keptLatestPrunableId,
      keptSingleId,
      keptSameChkId,
      keptFreshId,
      keptActiveRunId,
      keptDecisionSubjectId,
      keptReimportId,
      keptReceiptId,
    ]) {
      expect(remainingIds.has(keptId!)).toBe(true);
    }
  });
});
