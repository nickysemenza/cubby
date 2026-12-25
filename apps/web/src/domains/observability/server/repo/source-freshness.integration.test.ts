import {
  recordSourceTransactionRecordsInput,
  type SourceTransactionRecordInput,
  type TransactionImportInput,
} from "@cubby/schemas/source-transaction-record";
import { testUserId } from "@cubby/schemas/testing";
import { recordUtilityInput } from "@cubby/schemas/utility";
import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { answerNeedsYouQuestion } from "~/domains/needs-you/server/repo/answer-needs-you";
import { readNeedsYouQuestions } from "~/domains/needs-you/server/repo/read-needs-you";
import { observabilityHandlers } from "~/domains/observability/server/operations/observability.server";
import { startMailDiscovery } from "~/domains/purchase-import/server/operations/gmail/discovery";
import { memberImportWorld } from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { checkpointMailboxCoverage } from "~/domains/purchase-import/server/repo/gmail/persistence";
import {
  GmailApiError,
  type GmailProvider,
} from "~/domains/purchase-import/server/repo/gmail/types";
import {
  setHistoricalMailImport,
  setMailImport,
} from "~/domains/purchase-import/server/repo/mail-import-settings";
import { recordSourceTransactionRecords } from "~/domains/transaction-import/server/repo/source-intake";
import { recordUtility } from "~/domains/utility/server/repo/utility";
import {
  householdDateTime,
  householdLocalDate,
  shiftPlainDate,
} from "~/lib/household-date";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { account, user } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import {
  externalSource,
  healthConnection,
  mailboxCursor,
  needsYouQuestion,
  observabilitySnapshot,
  run,
  runOperation,
  sourceOrderObservation,
  transactionImport,
  utilityBill,
  utilityDay,
} from "~/server/db/schema";
import { WorkDeferredError } from "~/server/errors/work-errors";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { createTestRequestContext } from "~/server/testing/request-context";

import {
  computeSourceStatus,
  readHouseholdSourceFacts,
  reconcileOverdueSourceReminders,
} from "./source-freshness";
import { readSourcesOverview } from "./sources";

const NO_CONNECTIONS = {
  shopConnected: false,
  parcelConnected: false,
  googleCalendarConnected: false,
  googleCalendarLastSuccessAt: null,
} as const;

const monarchRow = (
  id: string,
  statementDate: string,
): SourceTransactionRecordInput => ({
  accountDescriptor: "Synthetic checking",
  statementDate,
  providerAmount: -19.5,
  merchant: "Synthetic market",
  rawDescription: "SYNTHETIC MARKET",
  sourceCategory: "Groceries",
  providerStatus: "posted",
  providerNotes: null,
  providerTransactionId: id,
  providerAccountId: "synthetic-monarch-acct",
  providerData: { id, account_id: "synthetic-monarch-acct" },
});

const monarchCoverage = (from: string, to: string) => ({
  account: "synthetic-monarch-acct",
  from,
  to,
  visibility: "all" as const,
});

const monarchBatch = (
  fingerprint: string,
  rows: SourceTransactionRecordInput[],
  overrides: Partial<TransactionImportInput> & { complete?: boolean } = {},
) => {
  const { complete, ...importOverrides } = overrides;
  return recordSourceTransactionRecordsInput.parse({
    import: {
      source: "monarch",
      label: `Synthetic ${fingerprint}`,
      fingerprint,
      dateKind: "transaction",
      rowCountDeclared: rows.length,
      notes: null,
      ...importOverrides,
    },
    rows: rows.map((entry, index) => ({ rowPosition: index + 1, ...entry })),
    ...(complete ? { complete } : {}),
  });
};

describe("source freshness and overdue reminders", () => {
  const ctx = withTestDb();

  it("enforces Monarch rules (incomplete chunk, old backfill, completed empty window, rhythm bounds)", async () => {
    const today = householdLocalDate(new Date());
    const windowStart = shiftPlainDate(today, -14);
    const readMonarch = async () =>
      (await readHouseholdSourceFacts(ctx.db, NO_CONNECTIONS)).find(
        (s) => s.key === "monarch",
      )!;

    expect(computeSourceStatus(await readMonarch()).state).toBe("never");

    const chunkAt = new Date(Date.now() - 3 * 60_000).toISOString();
    await recordSourceTransactionRecords(
      ctx.db,
      monarchBatch(
        "monarch-incomplete-chunk",
        [monarchRow("m-incomplete-1", today)],
        {
          observedAt: chunkAt,
          rowCountDeclared: 2,
          coverage: monarchCoverage(windowStart, today),
          complete: false,
        },
      ),
      ctx.actor,
    );
    const afterChunk = await readMonarch();
    expect(afterChunk).toMatchObject({
      lastReportedAt: chunkAt,
      lastSuccessfulCheckAt: null,
      lastNewEvidenceAt: chunkAt,
    });
    expect(computeSourceStatus(afterChunk).state).toBe("never");

    const backfillAt = new Date(Date.now() - 2 * 60_000).toISOString();
    await recordSourceTransactionRecords(
      ctx.db,
      monarchBatch(
        "monarch-old-backfill",
        [monarchRow("m-old-1", shiftPlainDate(today, -45))],
        {
          observedAt: backfillAt,
          coverage: monarchCoverage(
            shiftPlainDate(today, -60),
            shiftPlainDate(today, -45),
          ),
          complete: true,
        },
      ),
      ctx.actor,
    );
    expect((await readMonarch()).lastSuccessfulCheckAt).toBeNull();

    const emptyAt = new Date(Date.now() - 60_000).toISOString();
    await recordSourceTransactionRecords(
      ctx.db,
      monarchBatch("monarch-empty-current", [], {
        observedAt: emptyAt,
        coverage: monarchCoverage(windowStart, today),
        complete: true,
      }),
      ctx.actor,
    );
    const afterEmpty = await readMonarch();
    expect(afterEmpty).toMatchObject({
      lastReportedAt: emptyAt,
      lastSuccessfulCheckAt: emptyAt,
      lastNewEvidenceAt: backfillAt,
    });

    const syncDay = householdLocalDate(new Date(emptyAt));
    expect(
      computeSourceStatus(
        afterEmpty,
        householdDateTime(shiftPlainDate(syncDay, 6), 12 * 60),
      ).state,
    ).toBe("ok");
    expect(
      computeSourceStatus(
        afterEmpty,
        householdDateTime(shiftPlainDate(syncDay, 7), 12 * 60),
      ).state,
    ).toBe("due");
    expect(
      computeSourceStatus(
        afterEmpty,
        householdDateTime(shiftPlainDate(syncDay, 8), 12 * 60),
      ).state,
    ).toBe("overdue");
  });

  it("computes utility source freshness from UtilityDay and UtilityBill with 30-day rhythm and never-synced state", async () => {
    const conn = getDb(ctx.db);
    const readByKey = async (
      key: "home_assistant" | "water_portal" | "utility_bills",
    ) =>
      (await readHouseholdSourceFacts(ctx.db, NO_CONNECTIONS)).find(
        (s) => s.key === key,
      )!;

    for (const key of [
      "home_assistant",
      "water_portal",
      "utility_bills",
    ] as const) {
      const empty = await readByKey(key);
      expect(empty).toEqual({
        key,
        lastReportedAt: null,
        lastSuccessfulCheckAt: null,
        lastNewEvidenceAt: null,
        connected: null,
      });
      expect(computeSourceStatus(empty).state).toBe("never");
    }

    await recordUtility(
      ctx.db,
      recordUtilityInput.parse({
        days: [
          { stream: "electricity", date: "2026-11-10", value: 18.5 },
          { stream: "electricity_peak", date: "2026-11-10", value: 4.2 },
          { stream: "gas", date: "2026-11-12", value: 2.1 },
        ],
      }),
    );
    const haSyncedAt = new Date("2026-11-15T18:30:00.000Z");
    await conn
      .update(utilityDay)
      .set({ createdAt: haSyncedAt, updatedAt: haSyncedAt })
      .where(eq(utilityDay.date, "2026-11-10"));
    await conn
      .update(utilityDay)
      .set({ createdAt: haSyncedAt, updatedAt: haSyncedAt })
      .where(eq(utilityDay.date, "2026-11-12"));

    const haFacts = await readByKey("home_assistant");
    expect(haFacts).toEqual({
      key: "home_assistant",
      lastReportedAt: haSyncedAt.toISOString(),
      lastSuccessfulCheckAt: haSyncedAt.toISOString(),
      lastNewEvidenceAt: householdDateTime("2026-11-12").toISOString(),
      connected: null,
    });
    expect(computeSourceStatus(await readByKey("water_portal")).state).toBe(
      "never",
    );
    expect(computeSourceStatus(await readByKey("utility_bills")).state).toBe(
      "never",
    );

    // Updating an earlier day advances last synced while keeping newest data date.
    const haRevisedAt = new Date("2026-11-20T19:00:00.000Z");
    await conn
      .update(utilityDay)
      .set({ updatedAt: haRevisedAt })
      .where(
        and(
          eq(utilityDay.stream, "electricity"),
          eq(utilityDay.date, "2026-11-10"),
        ),
      );
    expect(await readByKey("home_assistant")).toMatchObject({
      lastReportedAt: haRevisedAt.toISOString(),
      lastSuccessfulCheckAt: haRevisedAt.toISOString(),
      lastNewEvidenceAt: householdDateTime("2026-11-12").toISOString(),
    });

    await recordUtility(
      ctx.db,
      recordUtilityInput.parse({
        days: [{ stream: "water", date: "2026-11-14", value: 120 }],
      }),
    );
    const waterSyncedAt = new Date("2026-11-16T20:00:00.000Z");
    await conn
      .update(utilityDay)
      .set({ createdAt: waterSyncedAt, updatedAt: waterSyncedAt })
      .where(eq(utilityDay.stream, "water"));
    const waterFacts = await readByKey("water_portal");
    expect(waterFacts).toEqual({
      key: "water_portal",
      lastReportedAt: waterSyncedAt.toISOString(),
      lastSuccessfulCheckAt: waterSyncedAt.toISOString(),
      lastNewEvidenceAt: householdDateTime("2026-11-14").toISOString(),
      connected: null,
    });

    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const accountRow = await insertFieldsFixture(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: party.id,
    });
    await recordUtility(
      ctx.db,
      recordUtilityInput.parse({
        bills: [
          {
            vendorAccountId: accountRow.shortcode,
            statementDate: "2026-11-18",
            dueDate: "2026-12-08",
            amount: 42,
            purchaseId: null,
            lines: [
              {
                service: "electricity",
                periodStart: "2026-10-19",
                periodEnd: "2026-11-17",
                quantity: 100,
                amount: 42,
              },
            ],
          },
        ],
      }),
    );
    const billSyncedAt = new Date("2026-11-19T21:15:00.000Z");
    await conn
      .update(utilityBill)
      .set({ createdAt: billSyncedAt, updatedAt: billSyncedAt });
    const billFacts = await readByKey("utility_bills");
    expect(billFacts).toEqual({
      key: "utility_bills",
      lastReportedAt: billSyncedAt.toISOString(),
      lastSuccessfulCheckAt: billSyncedAt.toISOString(),
      lastNewEvidenceAt: householdDateTime("2026-11-18").toISOString(),
      connected: null,
    });

    // Monthly (30-day) rhythm boundary: +29 ok, +30 due, +31 overdue.
    const waterSyncDay = householdLocalDate(waterSyncedAt);
    expect(
      computeSourceStatus(
        waterFacts,
        householdDateTime(shiftPlainDate(waterSyncDay, 29), 12 * 60),
      ).state,
    ).toBe("ok");
    expect(
      computeSourceStatus(
        waterFacts,
        householdDateTime(shiftPlainDate(waterSyncDay, 30), 12 * 60),
      ).state,
    ).toBe("due");
    expect(
      computeSourceStatus(
        waterFacts,
        householdDateTime(shiftPlainDate(waterSyncDay, 31), 12 * 60),
      ).state,
    ).toBe("overdue");
  });

  it("advances Gmail lastPolledAt on empty polls, never on rate limits or query-roster merges", async () => {
    const { party } = await memberImportWorld(ctx.db, ctx.actor);
    const mailboxId = "synthetic-gmail-mailbox";
    const conn = getDb(ctx.db);
    await conn.insert(account).values({
      id: "synthetic-google-acct",
      accountId: mailboxId,
      providerId: "google",
      userId: ctx.actor.userId,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await setMailImport(ctx.db, { mailboxId, enabled: true });

    const baseCoverage = {
      version: 1 as const,
      baselineHistoryId: "100",
      broad: { pageToken: null, completed: false },
      scoped: [],
      history: { historyId: "100", pageToken: null, targetHistoryId: null },
    };
    await checkpointMailboxCoverage(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      from: null,
      to: baseCoverage,
    });
    const priorPoll = new Date("2026-10-01T12:00:00.000Z");
    await conn
      .update(mailboxCursor)
      .set({ lastPolledAt: priorPoll })
      .where(eq(mailboxCursor.mailboxId, mailboxId));

    const readGmail = async () =>
      (await readHouseholdSourceFacts(ctx.db, NO_CONNECTIONS)).find(
        (s) => s.key === "gmail",
      )!;
    const makeProvider = (
      listHistory: GmailProvider["listHistory"],
    ): GmailProvider => ({
      getProfile: async () => ({ historyId: "100" }),
      listMessages: async () => ({ messages: [] }),
      getMessage: async () => {
        throw new Error("unexpected getMessage");
      },
      listHistory,
      getAttachment: async () => ({}),
    });

    await startMailDiscovery(ctx.db, {
      skipZeroWorkNewMail: true,
      providerForUser: async () =>
        makeProvider(async () => {
          throw new WorkDeferredError(
            "rate limited",
            new Date(Date.now() + 60_000),
            "rate_limit",
          );
        }),
    });
    await startMailDiscovery(ctx.db, {
      skipZeroWorkNewMail: true,
      providerForUser: async () =>
        makeProvider(async () => {
          throw new GmailApiError({ status: 429, message: "rate limited" });
        }),
    });
    expect((await readGmail()).lastSuccessfulCheckAt).toBe(
      priorPoll.toISOString(),
    );

    // Query-roster merge in discovery (without contacting Gmail) must not advance lastPolledAt.
    await setHistoricalMailImport(ctx.db, true);
    await startMailDiscovery(ctx.db, { skipZeroWorkNewMail: true });
    const [afterMerge] = await conn
      .select({ coverage: mailboxCursor.coverage })
      .from(mailboxCursor)
      .where(eq(mailboxCursor.mailboxId, mailboxId));
    expect(
      (afterMerge!.coverage as { scoped?: unknown[] }).scoped?.length,
    ).toBeGreaterThan(0);
    expect((await readGmail()).lastSuccessfulCheckAt).toBe(
      priorPoll.toISOString(),
    );

    // Direct non-polled checkpoint preserves lastPolledAt; real empty poll advances it.
    await setHistoricalMailImport(ctx.db, false);
    await checkpointMailboxCoverage(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      from: afterMerge!.coverage,
      to: baseCoverage,
      polled: false,
    });
    expect((await readGmail()).lastSuccessfulCheckAt).toBe(
      priorPoll.toISOString(),
    );

    await conn
      .update(run)
      .set({ status: "completed", endedAt: new Date() })
      .where(eq(run.purpose, "mail_discovery"));
    await startMailDiscovery(ctx.db, {
      skipZeroWorkNewMail: true,
      providerForUser: async () =>
        makeProvider(async () => ({ historyId: "100" })),
    });
    expect(
      Date.parse((await readGmail()).lastSuccessfulCheckAt!),
    ).toBeGreaterThan(priorPoll.getTime());
  });

  it("counts only route-proven order exports and completed eBay export operations", async () => {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const conn = getDb(ctx.db);
    const readOrderExport = async () =>
      (await readHouseholdSourceFacts(ctx.db, NO_CONNECTIONS)).find(
        (s) => s.key === "order_export",
      )!;

    await conn.insert(sourceOrderObservation).values({
      orderKey: "order:SYNTH-UNROUTED",
      ledgerPartyId: party.id,
      sourceKind: "vendor_export",
      sourceExternalKey: "amazon-order-history:SYNTH-UNROUTED",
      vendorId: vendor.id,
      checksum: "b".repeat(64),
      extraction: { status: "unreadable", detail: "synthetic" },
      productBindings: [],
      contentFingerprint: "fp-unrouted",
      route: null,
      createdAt: new Date("2026-12-23T10:00:00.000Z"),
    });
    expect(await readOrderExport()).toMatchObject({
      lastReportedAt: null,
      lastNewEvidenceAt: null,
    });

    // Rebinding an old export's rows writes them again; only a commit is news.
    await conn.insert(sourceOrderObservation).values({
      orderKey: "order:SYNTH-100",
      ledgerPartyId: party.id,
      sourceKind: "vendor_export",
      sourceExternalKey: "amazon-order-history:SYNTH-100",
      vendorId: vendor.id,
      checksum: "a".repeat(64),
      extraction: { status: "unreadable", detail: "synthetic" },
      productBindings: [],
      contentFingerprint: "fp-amazon-1",
      route: "order_export",
      createdAt: new Date("2026-12-23T10:00:00.000Z"),
    });
    const fileRun = (clientKey: string) =>
      insertFieldsFixture(ctx.db, "run", {
        purpose: "file_import",
        trigger: "manual",
        status: "completed",
        actorUserId: ctx.actor.userId,
        actorName: "Synthetic Member",
        actorEmail: "synthetic@example.test",
        ledgerPartyId: party.id,
        actorLedgerPartyShortcode: party.shortcode,
        clientKey,
        channel: "web",
      });
    const routedAt = new Date("2026-12-18T10:00:00.000Z");
    await conn.insert(runOperation).values({
      runId: (await fileRun("synthetic-amazon-export")).id,
      operationId: "commit:order-export:synth-1",
      kind: "commit_purchase_import",
      inputFingerprint: "fp-export-1",
      state: "completed",
      completedAt: routedAt,
    });
    expect(await readOrderExport()).toMatchObject({
      lastReportedAt: routedAt.toISOString(),
      lastNewEvidenceAt: routedAt.toISOString(),
    });

    const ebayAt = new Date("2026-12-22T15:00:00.000Z");
    const ebayRun = await fileRun(
      `order-export:ebay:${ctx.actor.userId}:${party.id}`,
    );
    await conn.insert(runOperation).values({
      runId: ebayRun.id,
      operationId: "ebay:synth-1",
      kind: "ebay_settlement_evidence",
      inputFingerprint: "fp-ebay-1",
      state: "completed",
      completedAt: ebayAt,
    });
    expect(await readOrderExport()).toMatchObject({
      lastReportedAt: ebayAt.toISOString(),
      lastSuccessfulCheckAt: null,
      lastNewEvidenceAt: ebayAt.toISOString(),
    });
  });

  it("shows Health only to its owner and keeps it out of the other member and shared snapshot", async () => {
    const conn = getDb(ctx.db);
    const ownerParty = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Owner",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const otherUserId = testUserId("other-household-member");
    await conn.insert(user).values({
      id: otherUserId,
      name: "Synthetic Other",
      email: "other@example.test",
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Other",
      kind: "member",
      userId: otherUserId,
    });

    const ownerDevice = await insertFieldsFixture(ctx.db, "device", {
      name: "Synthetic Phone",
      platform: "ios",
      ledgerPartyId: ownerParty.id,
    });
    const ownerInstall = await insertFieldsFixture(ctx.db, "deviceInstall", {
      deviceId: ownerDevice.id,
      installationId: crypto.randomUUID(),
      appVersion: "1.0.0",
    });
    const healthReportedAt = new Date("2026-12-23T18:00:00.000Z");
    await conn.insert(healthConnection).values({
      memberId: ownerParty.id,
      installId: ownerInstall.id,
      userId: ctx.actor.userId,
      generation: crypto.randomUUID(),
      types: ["HKQuantityTypeIdentifierStepCount"],
      reportedAt: healthReportedAt,
    });

    const snapshotPayload = await readSourcesOverview(ctx.db, {
      shopGate: async () => ({
        provider: "shop",
        connected: false,
        status: "open",
        retryAt: null,
        streak: 0,
        upstream429Count: 0,
        localDeferralCount: 0,
        lastErrorDetail: null,
        updatedAt: null,
      }),
      parcelAccount: async () => null,
    });
    await conn.insert(observabilitySnapshot).values({
      key: "sources",
      version: 1,
      payload: snapshotPayload,
      computedAt: new Date(),
      dirty: false,
    });

    const requestFor = (uid: typeof ctx.actor.userId) => ({
      principal: systemPrincipal(
        requireActor(
          createTestRequestContext(ctx.db, { auth: { userId: uid } }),
        ),
      ),
      headers: new Headers(),
      signal: new AbortController().signal,
    });

    const ownerRes = await observabilityHandlers.operations.sourcesOverview({
      data: undefined,
      request: requestFor(ctx.actor.userId),
    });
    if (!ownerRes.ok) throw new Error("expected ok");
    expect(
      ownerRes.data.sourceStatuses.find((s) => s.key === "health"),
    ).toEqual({
      key: "health",
      connected: true,
      lastReportedAt: healthReportedAt.toISOString(),
      lastSuccessfulCheckAt: null,
      lastNewEvidenceAt: null,
      state: "ok",
    });

    const otherRes = await observabilityHandlers.operations.sourcesOverview({
      data: undefined,
      request: requestFor(otherUserId),
    });
    if (!otherRes.ok) throw new Error("expected ok");
    expect(
      otherRes.data.sourceStatuses.find((s) => s.key === "health"),
    ).toBeUndefined();

    const [storedSnap] = await conn
      .select({ payload: observabilitySnapshot.payload })
      .from(observabilitySnapshot)
      .where(eq(observabilitySnapshot.key, "sources"));
    expect(JSON.stringify(storedSnap?.payload)).not.toContain('"health"');
  });

  it("reconciles reminder across repeats, deleted syncs, member skips, DST periods, and races", async () => {
    const conn = getDb(ctx.db);
    await conn
      .insert(externalSource)
      .values({ slug: "monarch", label: "Monarch" })
      .onConflictDoNothing();

    const clusterKey = "source-overdue:monarch";
    const readRows = () =>
      conn
        .select()
        .from(needsYouQuestion)
        .where(eq(needsYouQuestion.clusterKey, clusterKey));
    const seedImport = (fingerprint: string, day: string) =>
      insertFieldsFixture(ctx.db, "transactionImport", {
        source: "monarch",
        label: `Synthetic ${fingerprint}`,
        fingerprint,
        dateKind: "transaction",
        rowCountDeclared: 0,
        observedAt: householdDateTime(day, 10 * 60),
        completedAt: householdDateTime(day, 10 * 60),
        coverage: monarchCoverage(shiftPlainDate(day, -14), day),
      });

    // Spring-forward DST: 2026-03-01 -> due 2026-03-08 -> overdue 2026-03-09.
    const oldImport = await seedImport("monarch-dst-1", "2026-03-01");
    await reconcileOverdueSourceReminders(
      ctx.db,
      householdDateTime("2026-03-08", 12 * 60),
    );
    expect(await readRows()).toHaveLength(0);

    await reconcileOverdueSourceReminders(
      ctx.db,
      householdDateTime("2026-03-09", 9 * 60),
    );
    await reconcileOverdueSourceReminders(
      ctx.db,
      householdDateTime("2026-03-11", 9 * 60),
    );
    const opened = await readRows();
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({
      dedupeKey: "source-overdue:monarch:2026-03-01:2026-03-09",
      kind: "triage_decision",
      urgency: "missing_fact",
      status: "open",
      memberPartyId: null,
      primaryEntity: "transactionImport",
      primaryEntityId: oldImport.id,
      primaryShortcode: oldImport.shortcode,
      metadata: null,
      actions: [
        {
          id: "dismiss",
          kind: "dismiss",
          label: "Skip this time",
          payload: {},
        },
      ],
    });
    expect(await readNeedsYouQuestions(ctx.db)).toMatchObject({
      alertCount: 0,
      missingFactCount: 1,
    });

    // Sync closes by deleting open row; deleting that sync lets maintenance reopen the same period.
    const tempImport = await seedImport("monarch-temp-1", "2026-03-11");
    await reconcileOverdueSourceReminders(
      ctx.db,
      householdDateTime("2026-03-12", 9 * 60),
    );
    expect(await readRows()).toHaveLength(0);
    await conn
      .update(transactionImport)
      .set({ deletedAt: new Date() })
      .where(eq(transactionImport.id, tempImport.id));
    await reconcileOverdueSourceReminders(
      ctx.db,
      householdDateTime("2026-03-12", 10 * 60),
    );
    const reopened = await readRows();
    expect(reopened).toMatchObject([
      {
        dedupeKey: "source-overdue:monarch:2026-03-01:2026-03-09",
        status: "open",
      },
    ]);

    // Member skip stays skipped through the period even if a later sync is added and deleted.
    await answerNeedsYouQuestion(ctx.db, ctx.actor, {
      questionId: reopened[0]!.id,
      actionId: "dismiss",
    });
    const skippedTemp = await seedImport("monarch-temp-2", "2026-03-11");
    await reconcileOverdueSourceReminders(
      ctx.db,
      householdDateTime("2026-03-13", 9 * 60),
    );
    await conn
      .update(transactionImport)
      .set({ deletedAt: new Date() })
      .where(eq(transactionImport.id, skippedTemp.id));
    await reconcileOverdueSourceReminders(
      ctx.db,
      householdDateTime("2026-03-15", 9 * 60),
    );
    expect((await readRows()).filter((r) => r.status === "open")).toHaveLength(
      0,
    );

    // Next period opens; skipping ahead deletes superseded open period while keeping member dismissal.
    await reconcileOverdueSourceReminders(
      ctx.db,
      householdDateTime("2026-03-16", 9 * 60),
    );
    await reconcileOverdueSourceReminders(
      ctx.db,
      householdDateTime("2026-03-25", 9 * 60),
    );
    const afterJump = await readRows();
    expect(afterJump.filter((r) => r.status === "open")).toMatchObject([
      { dedupeKey: "source-overdue:monarch:2026-03-01:2026-03-23" },
    ]);
    expect(afterJump.filter((r) => r.status === "dismissed")).toMatchObject([
      { dedupeKey: "source-overdue:monarch:2026-03-01:2026-03-09" },
    ]);

    // Live sync completion closes immediately and racing maintenance leaves no stale open question.
    const today = householdLocalDate(new Date());
    await recordSourceTransactionRecords(
      ctx.db,
      monarchBatch("monarch-live-close", [], {
        observedAt: new Date().toISOString(),
        coverage: monarchCoverage(shiftPlainDate(today, -14), today),
        complete: true,
      }),
      ctx.actor,
    );
    expect((await readRows()).filter((r) => r.status === "open")).toHaveLength(
      0,
    );

    for (let attempt = 0; attempt < 3; attempt++) {
      const aged = shiftPlainDate(today, -10 - attempt);
      await conn
        .update(transactionImport)
        .set({
          observedAt: householdDateTime(aged, 10 * 60),
          completedAt: householdDateTime(aged, 10 * 60),
          coverage: monarchCoverage(shiftPlainDate(aged, -14), aged),
        })
        .where(eq(transactionImport.source, "monarch"));

      await Promise.all([
        reconcileOverdueSourceReminders(ctx.db),
        recordSourceTransactionRecords(
          ctx.db,
          monarchBatch(`monarch-race-${attempt}`, [], {
            observedAt: new Date().toISOString(),
            coverage: monarchCoverage(shiftPlainDate(today, -14), today),
            complete: true,
          }),
          ctx.actor,
        ),
      ]);
      expect(
        (await readRows()).filter((r) => r.status === "open"),
      ).toHaveLength(0);
    }
  });
});
