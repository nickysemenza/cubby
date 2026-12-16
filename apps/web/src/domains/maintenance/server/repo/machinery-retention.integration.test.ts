import { mailboxDiscoveryProgress } from "@cubby/schemas/mailbox-research";
import { retainedMailContent } from "@cubby/schemas/mailbox-research";
import { generateShortcode } from "@cubby/shared";
import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  compactFinishedMailDiscoveryProgress,
  pruneRetiredAndEphemeralAnswers,
  rollupOldAiUsage,
  runMachineryRetentionPage,
  stripOldRunInputs,
} from "~/domains/maintenance/server/repo/machinery-retention";
import {
  listAiUsageFilterOptions,
  summarizeAiUsage,
} from "~/server/ai/repo/ai-usage";
import { getDb } from "~/server/db/helpers/core";
import {
  aiUsage,
  aiUsageDailyRollup,
  answer,
  email,
  emailClassificationObservation,
  ledgerParty,
  run,
  shipmentSourceCapture,
} from "~/server/db/schema";
import {
  decodeGzipJson,
  productionBlobStorage,
} from "~/server/generic/blob-storage/repo/blob-storage";
import { insertEntityFixtures } from "~/server/testing/repo.fixtures";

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
});
