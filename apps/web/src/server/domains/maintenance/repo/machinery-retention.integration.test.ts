import { kernelStage } from "@cubby/schemas/kernel/stage";
import { mailboxDiscoveryProgress } from "@cubby/schemas/mailbox-research";
import { generateShortcode } from "@cubby/shared";
import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vitest";

import {
  listAiUsageFilterOptions,
  summarizeAiUsage,
} from "~/server/ai/repo/ai-usage";
import { getDb } from "~/server/db/helpers/core";
import {
  aiUsage,
  aiUsageDailyRollup,
  answer,
  ask,
  askScope,
  email,
  emailClassificationObservation,
  ledgerParty,
  run,
} from "~/server/db/schema";
import { requestIdentityOf } from "~/server/kernel/envelope";
import { insertEntityFixtures } from "~/server/testing/repo.fixtures";

import {
  backfillAnswerRequestIdentity,
  compactFinishedMailDiscoveryProgress,
  pruneRetiredAndEphemeralAnswers,
  pruneRetiredAndSettledAsks,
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

  it("prunes retired and settled non-image Asks while keeping live or revision-bearing Asks", async () => {
    const db = getDb(ctx.db);
    const party = await makeParty();
    const [activeRun, endedRun] = await insertEntityFixtures(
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
          purpose: "mail_import",
          status: "running",
          trigger: "manual",
          input: null,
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
          input: null,
        },
      ],
    );

    const inserted = await db
      .insert(ask)
      .values([
        {
          feature: "purchase.agent-turn",
          producer: "model",
          promptVersion: "1",
          inputHash: "syn-ask-retired-ended",
          input: { turn: 1 },
          state: "queued",
          createdAt: daysAgo(1),
        },
        {
          feature: "purchase.agent-turn",
          producer: "model",
          promptVersion: "1",
          inputHash: "syn-ask-retired-active",
          input: { turn: 2 },
          state: "queued",
          createdAt: daysAgo(1),
        },
        {
          feature: "entity.embedding",
          producer: "model",
          promptVersion: "1",
          inputHash: "syn-ask-embedding",
          input: { text: "old" },
          state: "answered",
          createdAt: daysAgo(2),
        },
        {
          feature: "mailbox-triage",
          producer: "model",
          promptVersion: "1",
          inputHash: "syn-ask-settled-old",
          input: { body: "old" },
          state: "answered",
          createdAt: daysAgo(20),
        },
        {
          feature: "mailbox-triage",
          producer: "model",
          promptVersion: "1",
          inputHash: "syn-ask-settled-rev",
          input: { outputRevision: 1 },
          state: "answered",
          createdAt: daysAgo(20),
        },
        {
          feature: "mailbox-triage",
          producer: "model",
          promptVersion: "1",
          inputHash: "syn-ask-recent",
          input: { body: "new" },
          state: "answered",
          createdAt: daysAgo(3),
        },
        {
          feature: "image.cloud",
          producer: "model",
          promptVersion: "1",
          inputHash: "syn-ask-image",
          input: { receiptId: "syn-1" },
          state: "answered",
          createdAt: daysAgo(30),
        },
      ])
      .returning({ id: ask.id, inputHash: ask.inputHash });

    const byHash = new Map(inserted.map((row) => [row.inputHash, row.id]));
    await db.insert(askScope).values([
      {
        askId: byHash.get("syn-ask-retired-ended")!,
        scopeKind: "purchaseEvent",
        scopeKey: "syn-ended",
        runId: endedRun!.id,
      },
      {
        askId: byHash.get("syn-ask-retired-active")!,
        scopeKind: "purchaseEvent",
        scopeKey: "syn-active",
        runId: activeRun!.id,
      },
    ]);

    const outcome = await pruneRetiredAndSettledAsks(ctx.db, { now });
    expect(outcome).toMatchObject({ affected: 4, more: false });

    const remaining = (
      await db.select({ inputHash: ask.inputHash }).from(ask)
    ).map((r) => r.inputHash);
    expect(remaining.sort()).toEqual([
      "syn-ask-image",
      "syn-ask-recent",
      "syn-ask-retired-active",
    ]);
  });

  it("prunes answered Asks once their Answer carries the request, never while a gap or waiter needs them", async () => {
    const db = getDb(ctx.db);
    const envelope = (field: string) => ({
      feature: "mailbox-triage",
      input: { entity: "product", field },
      outputRevision: "rev-1",
    });
    const fields = [
      "settled",
      "legacy",
      "open-gap-link",
      "open-gap-input",
      "unconsumed",
    ];
    // Field provenance and record history read the Ask until its Answer carries them.
    const [fieldAsk] = await db
      .insert(ask)
      .values({
        feature: "field-suggestion",
        producer: "model",
        promptVersion: "1",
        inputHash: "syn-answered-field",
        input: { ...envelope("brand"), feature: "field-suggestion" },
        state: "answered",
        createdAt: daysAgo(20),
      })
      .returning({ id: ask.id });
    await db.insert(answer).values({
      inputHash: "syn-answered-field",
      feature: "field-suggestion",
      producer: "model",
      promptVersion: "1",
      output: { proposal: null, outcome: "none" },
      askId: fieldAsk!.id,
      requestIdentity: "identity-field",
      outputRevision: "rev-1",
    });
    await db.insert(askScope).values({
      askId: fieldAsk!.id,
      scopeKind: "record",
      scopeKey: "product:synthetic-record",
    });
    const inserted = await db
      .insert(ask)
      .values(
        fields.map((field) => ({
          feature: "mailbox-triage",
          producer: "model" as const,
          promptVersion: "1",
          inputHash: `syn-answered-${field}`,
          input: envelope(field),
          state: "answered" as const,
          answeredAt: daysAgo(19),
          createdAt: daysAgo(20),
        })),
      )
      .returning({ id: ask.id, inputHash: ask.inputHash });
    const idOf = new Map(inserted.map((row) => [row.inputHash, row.id]));
    await db.insert(answer).values(
      fields.map((field) => ({
        inputHash: `syn-answered-${field}`,
        feature: "mailbox-triage",
        producer: "model" as const,
        promptVersion: "1",
        output: { ok: true },
        askId: idOf.get(`syn-answered-${field}`)!,
        ...(field === "legacy"
          ? {}
          : {
              requestIdentity: `identity-${field}`,
              outputRevision: "rev-1",
              field,
            }),
        createdAt: daysAgo(19),
      })),
    );
    const gap = { kind: "decision", input: "Synthetic choice", actions: [] };
    await db.execute(sql`
      INSERT INTO "ScopeState" ("scopeKind", "scopeKey", version, rules, stage, gaps, inputs, "reconciledAt")
      VALUES
        ('fields', 'product:settled', 1, 'synthetic', ${kernelStage.enum.done}, '[]'::jsonb, '[]'::jsonb, ${daysAgo(1)}),
        ('fields', 'product:open-link', 1, 'synthetic', ${kernelStage.enum.needs_you}, ${JSON.stringify([gap])}::jsonb, '[]'::jsonb, ${daysAgo(1)}),
        ('fields', 'product:open-input', 1, 'synthetic', ${kernelStage.enum.needs_you}, ${JSON.stringify([gap])}::jsonb,
          ${JSON.stringify([{ kind: "answer", inputHash: "syn-answered-open-gap-input" }])}::jsonb, ${daysAgo(1)}),
        ('fields', 'product:unconsumed', 1, 'synthetic', ${kernelStage.enum.done}, '[]'::jsonb, '[]'::jsonb, ${daysAgo(25)})
    `);
    await db.insert(askScope).values([
      {
        askId: idOf.get("syn-answered-settled")!,
        scopeKind: "fields",
        scopeKey: "product:settled",
      },
      {
        askId: idOf.get("syn-answered-open-gap-link")!,
        scopeKind: "fields",
        scopeKey: "product:open-link",
      },
      {
        askId: idOf.get("syn-answered-unconsumed")!,
        scopeKind: "fields",
        scopeKey: "product:unconsumed",
      },
    ]);

    expect(await pruneRetiredAndSettledAsks(ctx.db, { now })).toMatchObject({
      affected: 1,
      more: false,
    });
    const remaining = (
      await db.select({ inputHash: ask.inputHash }).from(ask)
    ).map((r) => r.inputHash);
    expect(remaining.sort()).toEqual([
      "syn-answered-field",
      "syn-answered-legacy",
      "syn-answered-open-gap-input",
      "syn-answered-open-gap-link",
      "syn-answered-unconsumed",
    ]);

    // The backfill copies each Ask's request onto its Answer; then they go.
    expect(await backfillAnswerRequestIdentity(ctx.db)).toMatchObject({
      affected: 2,
      more: false,
    });
    const [legacy] = await db
      .select({
        requestIdentity: answer.requestIdentity,
        outputRevision: answer.outputRevision,
        field: answer.field,
      })
      .from(answer)
      .where(sql`${answer.inputHash} = 'syn-answered-legacy'`);
    expect(legacy).toEqual({
      requestIdentity: requestIdentityOf(envelope("legacy")),
      outputRevision: "rev-1",
      field: "legacy",
    });
    const [field] = await db
      .select({ field: answer.field, recordKey: answer.recordKey })
      .from(answer)
      .where(sql`${answer.inputHash} = 'syn-answered-field'`);
    expect(field).toEqual({
      field: "brand",
      recordKey: "product:synthetic-record",
    });
    expect(await backfillAnswerRequestIdentity(ctx.db)).toMatchObject({
      affected: 0,
      more: false,
    });
    expect(await pruneRetiredAndSettledAsks(ctx.db, { now })).toMatchObject({
      affected: 2,
      more: false,
    });
  });

  it("walks Answers once by keyset and resumes retention phases from the cursor", async () => {
    const db = getDb(ctx.db);
    const keys = [0, 1, 2, 3, 4].map((n) => `syn-keyset-${n}`);
    const inserted = await db
      .insert(ask)
      .values(
        keys.map((inputHash, n) => ({
          feature: "mailbox-triage",
          producer: "model" as const,
          promptVersion: "1",
          inputHash,
          // Odd rows declare no field: their Answer keeps `field` null.
          input: {
            feature: "mailbox-triage",
            input: n % 2 ? { entity: "product" } : { field: `f${n}` },
            outputRevision: "rev-1",
          },
          state: "answered" as const,
          answeredAt: daysAgo(1),
          createdAt: daysAgo(1),
        })),
      )
      .returning({ id: ask.id, inputHash: ask.inputHash });
    await db.insert(answer).values(
      inserted.map((row) => ({
        inputHash: row.inputHash,
        feature: "mailbox-triage",
        producer: "model" as const,
        promptVersion: "1",
        output: { ok: true },
        askId: row.id,
      })),
    );

    const seen: (string | null)[] = [];
    let after: string | null = null;
    let affected = 0;
    for (;;) {
      const batch = await backfillAnswerRequestIdentity(ctx.db, {
        after,
        windowSize: 2,
      });
      affected += batch.affected;
      seen.push(batch.after);
      after = batch.after;
      if (!batch.more) break;
    }
    expect(affected).toBe(5);
    expect(seen).toEqual(["syn-keyset-1", "syn-keyset-3", "syn-keyset-4"]);
    const filled = await db
      .select({ inputHash: answer.inputHash, field: answer.field })
      .from(answer)
      .where(sql`${answer.requestIdentity} IS NOT NULL`);
    expect(filled.map((row) => row.field).sort()).toEqual([
      "f0",
      "f2",
      "f4",
      null,
      null,
    ]);

    // Past the cursor nothing is re-inspected, even a row that reads pending.
    await db.execute(
      sql`UPDATE "Answer" SET "requestIdentity" = NULL WHERE "inputHash" = 'syn-keyset-0'`,
    );
    expect(
      await backfillAnswerRequestIdentity(ctx.db, { after, windowSize: 2 }),
    ).toEqual({ affected: 0, more: false, after: "syn-keyset-4" });

    // A zero budget runs one batch and hands back where to resume.
    const first = await runMachineryRetentionPage(ctx.db, {
      now,
      budgetMs: 0,
    });
    expect(first).toMatchObject({
      answerIdentitiesBackfilled: 1,
      cursor: { phase: "asks", after: null },
      more: true,
    });
    const rest = await runMachineryRetentionPage(ctx.db, {
      now,
      cursor: first.cursor,
    });
    expect(rest).toMatchObject({
      answerIdentitiesBackfilled: 0,
      cursor: null,
      more: false,
    });
  });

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
});
