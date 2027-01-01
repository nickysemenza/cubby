import { BACKGROUND_ACCOUNT_LIMIT_MAX } from "@cubby/schemas/background-overview";
import { buildActorContext } from "@cubby/schemas/context";
import { dataChecksByEntity } from "@cubby/schemas/data-quality";
import { emailLinkState } from "@cubby/schemas/email-fields";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import { mailboxClassification } from "@cubby/schemas/mailbox-research";
import { CAPTURE_PRODUCT_KIND } from "@cubby/schemas/product-capture-research";
import {
  MAIL_IMPORT_SKILL_REVISION,
  runCause,
  runPurpose,
  runStatus,
  runTrigger,
} from "@cubby/schemas/run-fields";
import { testUserId } from "@cubby/schemas/testing";
import { WORK_GOAL_LABEL } from "@cubby/schemas/values/work-goals";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq, getTableColumns, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { observabilityHandlers } from "~/domains/observability/server/operations/observability.server";
import {
  commitPurchaseImport,
  preparePurchaseImport,
} from "~/domains/purchase-import/server/operations/import-orders";
import { settleMail } from "~/domains/purchase-import/server/operations/mail-tool";
import { retainedMailFixture } from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { recordEmailClassificationObservation } from "~/domains/purchase-import/server/repo/gmail/observations";
import { reviewEmailEvidence } from "~/domains/purchase-import/server/repo/mail-decision-review";
import * as mailImportRunModule from "~/domains/purchase-import/server/repo/mail-import-run";
import {
  buildMailImportBucketSendersSql,
  loadMailImportBucketContext,
} from "~/domains/purchase-import/server/repo/mail-import-run";
import {
  setHistoricalMailImport,
  setMailImport,
} from "~/domains/purchase-import/server/repo/mail-import-settings";
import { startImportRunFixture } from "~/domains/purchase-import/server/service/import-run.fixtures";
import { machineryHandlers } from "~/domains/work/server/operations/machinery.server";
import { workQueueHandlers } from "~/domains/work/server/operations/work-queue.server";
import * as readCronGateModule from "~/domains/work/server/repo/read-cron-gate";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { runWithExecutionCtx, withCfEnv } from "~/server/cf-env";
import { account, user } from "~/server/db/auth.schema";
import { browserAgentCommand } from "~/server/db/browser-companion-schema";
import { getDb } from "~/server/db/helpers/core";
import { observabilitySnapshot } from "~/server/db/observability-schema";
import { needsYouQuestion } from "~/server/db/retained-tables";
import {
  auditLog,
  deviceAlertDelivery,
  email as emailTable,
  financialTransaction,
  financialTransactionAllocation,
  goalProgressDay,
  mailboxCursor,
  orderMail,
  purchase as purchaseTable,
  qualitySnapshot,
  run as runTable,
  runOperation,
  shopSyncWindowReceipt,
  vendorAccount as vendorAccountTable,
} from "~/server/db/schema";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { COORDINATOR_SLOT_POOL } from "~/server/machinery/cron-gate/client";
import { DatabaseFreshnessFake } from "~/server/testing/database-freshness";
import {
  createProductIdentityFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";
import { executeBackgroundJobV4 } from "~/server/workflows/background-tasks/dispatch-v4";

import { readBackgroundOverview } from "./background-overview";
import {
  ACTIVE_PARCELS_SNAPSHOT_KEY,
  buildItemizationAccountsSql,
  buildOverviewRunRowsSql,
  buildProductAccountsSql,
  buildUnlinkedMailAccountsSql,
  ITEMIZATION_ACCOUNTS_SNAPSHOT_KEY,
  MAIL_ACCOUNTS_SNAPSHOT_KEY,
  PAYMENT_MATCH_SNAPSHOT_KEY,
  productAccountsSnapshotKey,
  readMailboxSearches,
} from "./background-overview-inputs";
import {
  recordDailyGoalProgress,
  upsertDailyGoalProgress,
} from "./goal-progress-day";
import { readHouseholdPulse } from "./household-pulse";
import { readImportOrderEmailFraction } from "./import-order-email-progress";
import * as purchasesModule from "./purchases";
import { buildPaymentMatchSummarySql } from "./purchases";
import { readQualityOverview } from "./quality";
import { readSourcesOverview } from "./sources";
import {
  buildVendorAccountRunsSql,
  readVendorAccountOverview,
} from "./vendor-account-overview";

const DAYTIME_NOW = new Date("2026-12-04T19:25:00Z"); // 11:25 PT (daytime, non-zero minute for clock-hour check)

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function seedMember(
  db: ReturnType<typeof withTestDb>["db"],
  tag: string,
  name: string,
  mailboxId: string,
  options?: { enableMailImport?: boolean; connectGoogleAccount?: boolean },
) {
  const uid = testUserId(tag);
  const q = getDb(db);
  await q
    .insert(user)
    .values({
      id: uid,
      name,
      email: `${tag}@example.test`,
      emailVerified: true,
    })
    .onConflictDoNothing();
  if (options?.connectGoogleAccount !== false) {
    await q
      .insert(account)
      .values({
        id: `acc-${tag}`,
        accountId: mailboxId,
        providerId: "google",
        userId: uid,
        scope: "https://www.googleapis.com/auth/gmail.readonly",
      })
      .onConflictDoNothing();
  }
  if (options?.enableMailImport !== false) {
    await setMailImport(db, { mailboxId, enabled: true });
  }
  const party = await insertFieldsFixture(db, "ledgerParty", {
    name,
    kind: "member",
    userId: uid,
  });
  return {
    userId: uid,
    partyId: party.id,
    partyShortcode: party.shortcode,
    actor: buildActorContext(uid, "web"),
    delegatedActor: buildActorContext(uid, "mcp", {
      agentId: "pi:synthetic-model",
    }),
  };
}

type PlanNode = {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  "Parent Relationship"?: string;
  "Subplan Name"?: string;
  "Actual Rows"?: number;
  "Actual Loops"?: number;
  Plans?: PlanNode[];
};

function collectPlanNodes(root: PlanNode): PlanNode[] {
  const out: PlanNode[] = [root];
  for (const child of root.Plans ?? []) {
    out.push(...collectPlanNodes(child));
  }
  return out;
}

describe("background overview and vendor account overview", () => {
  const ctx = withTestDb();

  it("reads Work from a cold daytime cache without persisting, scheduling, or inspecting Calendar", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(DAYTIME_NOW);
    const q = getDb(ctx.db);
    const mailboxId = "read-only-mailbox";
    const member = await seedMember(
      ctx.db,
      "work-read-only",
      "Synthetic Member",
      mailboxId,
    );
    const other = await seedMember(
      ctx.db,
      "work-read-only-other",
      "Synthetic Other Member",
      "other-read-only-mailbox",
      { connectGoogleAccount: false, enableMailImport: false },
    );
    const seedRun = (owner: typeof member) =>
      insertFieldsFixture(ctx.db, "run", {
        purpose: "purchase_repair",
        trigger: "scheduled",
        status: "running",
        actorUserId: owner.userId,
        actorName: "Synthetic Run Owner",
        actorEmail: "run-owner@example.test",
        actorLedgerPartyShortcode: owner.partyShortcode,
        actorLedgerPartyName: "Synthetic Run Owner",
        actorLedgerPartyKind: "member",
        coordinatorModel: coordinatorModelFor("purchase_repair"),
        ledgerPartyId: owner.partyId,
      });
    const firstRun = await seedRun(member);
    const secondRun = await seedRun(member);
    await seedRun(other);
    const [cursor] = await q
      .insert(mailboxCursor)
      .values({
        ledgerPartyId: member.partyId,
        provider: "gmail",
        mailboxId,
        lastPolledAt: DAYTIME_NOW,
      })
      .returning();
    const owner = new DatabaseFreshnessFake();
    const readSnapshot = vi.spyOn(owner, "readObservabilitySnapshot");
    const writeSnapshot = vi.spyOn(owner, "writeObservabilitySnapshot");
    const waitUntil = vi.fn<(task: Promise<unknown>) => void>();
    const inspectCalendar = vi.fn(async () => null);
    const enqueue = vi.fn();
    const env = fromPartial<Env>({
      DB_FRESHNESS: owner.namespace,
      CALENDAR_FEED: { getByName: () => ({ inspect: inspectCalendar }) },
      BACKGROUND_QUEUE: { send: enqueue },
      EXTERNAL_ACCOUNT: {
        getByName: () => ({
          gateState: async () => ({
            connected: false,
            retryAt: null,
            upstream429Count: 0,
            localDeferralCount: 0,
          }),
          getAccountState: async () => ({
            provider: "parcel",
            connected: false,
          }),
          providerGateState: async () => null,
        }),
      },
    });
    vi.spyOn(readCronGateModule, "readCronGate").mockResolvedValue({
      nowMs: DAYTIME_NOW.getTime(),
      quietHoursUntilMs: null,
      gates: [],
      jobs: [],
      activeSlots: {},
      sweeps: [],
    });
    const headers = new Headers({ origin: "https://cubby.example.test" });
    const request = {
      principal: systemPrincipal(
        requireActor(
          createTestRequestContext(ctx.db, {
            auth: { userId: member.userId },
            headers,
          }),
        ),
      ),
      headers,
      signal: new AbortController().signal,
    };
    const run = <T>(read: () => Promise<T>) =>
      withCfEnv(env, () => runWithExecutionCtx({ waitUntil }, read));
    const readWork = (
      data: Parameters<
        typeof machineryHandlers.operations.backgroundWork
      >[0]["data"],
    ) => machineryHandlers.operations.backgroundWork({ data, request });

    const [overview, work, live, bounded, jobs, status] = await run(() =>
      Promise.all([
        observabilityHandlers.operations.backgroundOverview({
          data: { accountLimit: 1, readOnly: true },
          request,
        }),
        readWork({ readOnly: true }),
        readWork({ includeItems: true, readOnly: true }),
        readWork({ includeItems: true, readOnly: true, limit: 1 }),
        machineryHandlers.operations.scheduledJobs({
          data: { readOnly: true },
          request,
        }),
        workQueueHandlers.operations.status({
          data: { readOnly: true },
          request,
        }),
      ]),
    );
    expect(overview.ok).toBe(true);
    if (!overview.ok) throw new Error(JSON.stringify(overview.error));
    expect(overview.data.data?.goals.map((goal) => goal.id)).toEqual(
      Object.keys(WORK_GOAL_LABEL),
    );
    expect(overview.data.data?.inputComputedAt).toMatchObject({
      sources: DAYTIME_NOW.toISOString(),
      mailSearches: DAYTIME_NOW.toISOString(),
      mailAccounts: DAYTIME_NOW.toISOString(),
    });
    expect(work).toMatchObject({
      ok: true,
      data: { count: 2, items: [], sources: { runsAvailable: true } },
    });
    if (!work.ok || !live.ok) throw new Error("Background Work read failed");
    expect(live.data.groups).toEqual(work.data.groups);
    expect(live.data.count).toBe(2);
    expect(new Set(live.data.items.map((item) => item.run?.id))).toEqual(
      new Set([firstRun.shortcode, secondRun.shortcode]),
    );
    expect(bounded).toMatchObject({
      ok: true,
      data: { count: 2, items: live.data.items.slice(0, 1), nextCursor: null },
    });
    expect(jobs).toMatchObject({ ok: true, data: { runsAvailable: true } });
    expect(status).toMatchObject({
      ok: true,
      data: { sources: { runsAvailable: true } },
    });
    expect(readSnapshot.mock.calls).not.toHaveLength(0);
    expect(readSnapshot.mock.calls.every(([, readOnly]) => readOnly)).toBe(
      true,
    );
    expect(writeSnapshot).not.toHaveBeenCalled();
    expect(waitUntil).not.toHaveBeenCalled();
    expect(inspectCalendar).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(await q.select().from(observabilitySnapshot)).toEqual([]);
    expect(
      await q
        .select()
        .from(mailboxCursor)
        .where(eq(mailboxCursor.ledgerPartyId, member.partyId)),
    ).toEqual([cursor]);

    const background = await run(() =>
      observabilityHandlers.operations.backgroundOverview({
        data: { accountLimit: 1 },
        request,
      }),
    );
    expect(background.ok).toBe(true);
    expect(waitUntil).toHaveBeenCalled();
    await Promise.all(waitUntil.mock.calls.map(([task]) => task));
    expect(inspectCalendar).toHaveBeenCalled();
    expect(writeSnapshot).toHaveBeenCalled();
    expect(await q.select().from(observabilitySnapshot)).not.toHaveLength(0);
  });

  it("enforces privacy across members and delegated agents, removes pushes, respects attribution/frozen rosters/product stops, and computes true progress", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(DAYTIME_NOW);
    const q = getDb(ctx.db);
    const rawGoogleAccountIdA = "109876543210987654321";
    const memberA = await seedMember(
      ctx.db,
      "ovma1",
      "Member Alpha",
      rawGoogleAccountIdA,
    );
    const memberB = await seedMember(
      ctx.db,
      "ovmb2",
      "Member Beta",
      "209876543210987654322",
    );

    await setHistoricalMailImport(ctx.db, false);

    // Two sibling brands sharing a sender; vendorAlpha also has a browserDomain and unverified sender.
    const sharedSender = "orders@shared-store.example";
    const vendorAlpha = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Store Alpha",
      website: "https://alpha.example",
      browserDomains: ["alpha-browser-only.example"],
      orderEmailSenders: [sharedSender, "unverified@noise.example"],
      orderEmailSenderPolicies: { "unverified@noise.example": "learned" },
    });
    const vendorBeta = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Store Beta",
      website: "https://beta.example",
      browserDomains: ["beta.example"],
      orderEmailSenders: [sharedSender],
    });

    const accountAlpha = await insertFieldsFixture(ctx.db, "vendorAccount", {
      vendorId: vendorAlpha.id,
      ledgerPartyId: memberA.partyId,
    });
    const accountBeta = await insertFieldsFixture(ctx.db, "vendorAccount", {
      vendorId: vendorBeta.id,
      ledgerPartyId: memberA.partyId,
    });

    await q.insert(mailboxCursor).values({
      ledgerPartyId: memberA.partyId,
      provider: "gmail",
      mailboxId: rawGoogleAccountIdA,
      lastPolledAt: new Date(DAYTIME_NOW.getTime() - 10 * 60_000),
    });

    await q.insert(shopSyncWindowReceipt).values({
      ledgerPartyId: memberA.partyId,
      mode: "backfill",
      windowFrom: new Date("2025-09-12T00:00:00Z"),
      windowTo: new Date("2025-10-12T00:00:00Z"),
      nativeOrders: 0,
      emailOrders: 0,
      standaloneShipments: 0,
      linkedPurchases: 0,
      pagesFetched: 1,
      upstream429Count: 0,
      localDeferralCount: 0,
      completedAt: new Date(DAYTIME_NOW.getTime() - 30 * 60_000),
    });

    // Seed an active mail_import Run for vendorAlpha (no vendorAccountId) with a frozen source roster,
    // and a later mail_import Run that moved Email.runId away from mailRun.
    const [omAlpha] = await q
      .insert(orderMail)
      .values({
        ledgerPartyId: memberA.partyId,
        vendorId: vendorAlpha.id,
        rawChecksum: "1".repeat(64),
      })
      .returning({ id: orderMail.id });
    if (!omAlpha) throw new Error("Failed to seed orderMail");
    const orderMailIdAlpha = omAlpha.id;
    const mailRun = await insertFieldsFixture(ctx.db, "run", {
      purpose: "mail_import",
      trigger: "discovery",
      cause: "source_discovered",
      status: "running",
      actorUserId: memberA.userId,
      actorName: "Member Alpha",
      actorEmail: "ovma1@example.test",
      actorLedgerPartyShortcode: memberA.partyShortcode,
      actorLedgerPartyName: "Member Alpha",
      actorLedgerPartyKind: "member",
      coordinatorModel: coordinatorModelFor("mail_import"),
      ledgerPartyId: memberA.partyId,
      vendorId: null,
      vendorAccountId: null,
      startedAt: new Date(DAYTIME_NOW.getTime() - 5 * 60_000),
      heartbeatAt: DAYTIME_NOW,
      input: {
        kind: "mail_research",
        selection: "backlog",
        sources: [{ orderMailId: orderMailIdAlpha, checksum: "1".repeat(64) }],
      },
    });
    const newerMailRun = await insertFieldsFixture(ctx.db, "run", {
      purpose: "mail_import",
      trigger: "discovery",
      cause: "source_discovered",
      status: "completed",
      actorUserId: memberA.userId,
      actorName: "Member Alpha",
      actorEmail: "ovma1@example.test",
      actorLedgerPartyShortcode: memberA.partyShortcode,
      actorLedgerPartyName: "Member Alpha",
      actorLedgerPartyKind: "member",
      coordinatorModel: coordinatorModelFor("mail_import"),
      ledgerPartyId: memberA.partyId,
      vendorId: null,
      vendorAccountId: null,
      startedAt: new Date(DAYTIME_NOW.getTime() - 2 * 60_000),
      endedAt: new Date(DAYTIME_NOW.getTime() - 60_000),
      input: { kind: "mail_research", selection: "backlog", sources: [] },
    });

    // Email 1: explicitly attributed to vendorAlpha, Email.runId moved to newerMailRun (frozen roster keeps mailRun!).
    const emailA1 = await insertFieldsFixture(ctx.db, "email", {
      provider: "gmail",
      mailboxId: rawGoogleAccountIdA,
      messageId: "msg-syn-a1",
      checksum: "1".repeat(64),
      ledgerPartyId: memberA.partyId,
      sender: sharedSender,
      subject: "Synthetic Order 1",
      receivedAt: new Date(DAYTIME_NOW.getTime() - 60 * 60_000),
      classification: "related",
      status: "pending",
      attributedVendorId: vendorAlpha.id,
      runId: newerMailRun.id,
    });
    await q
      .update(emailTable)
      .set({
        orderMailId: orderMailIdAlpha,
        attributedVendorId: vendorAlpha.id,
      })
      .where(eq(emailTable.id, emailA1.id));

    // Email 2: explicitly attributed to vendorBeta on sharedSender (must NOT count under vendorAlpha!).
    const [omBeta] = await q
      .insert(orderMail)
      .values({
        ledgerPartyId: memberA.partyId,
        vendorId: vendorBeta.id,
        rawChecksum: "2".repeat(64),
        hasRetainedText: true,
      })
      .returning({ id: orderMail.id });
    const emailA2 = await insertFieldsFixture(ctx.db, "email", {
      provider: "gmail",
      mailboxId: rawGoogleAccountIdA,
      messageId: "msg-syn-a2",
      checksum: "2".repeat(64),
      ledgerPartyId: memberA.partyId,
      sender: sharedSender,
      subject: "Synthetic Order 2",
      receivedAt: new Date(DAYTIME_NOW.getTime() - 50 * 60_000),
      classification: "related",
      status: "pending",
      attributedVendorId: vendorBeta.id,
    });
    await q
      .update(emailTable)
      .set({ attributedVendorId: vendorBeta.id, orderMailId: omBeta!.id })
      .where(eq(emailTable.id, emailA2.id));

    // Email 3: unattributed (attributedVendorId: null) on sharedSender (counts under both sibling brands as shared).
    const [omShared] = await q
      .insert(orderMail)
      .values({
        ledgerPartyId: memberA.partyId,
        vendorId: null,
        rawChecksum: "3".repeat(64),
        hasRetainedText: true,
      })
      .returning({ id: orderMail.id });
    const emailA3 = await insertFieldsFixture(ctx.db, "email", {
      provider: "gmail",
      mailboxId: rawGoogleAccountIdA,
      messageId: "msg-syn-a3",
      checksum: "3".repeat(64),
      ledgerPartyId: memberA.partyId,
      sender: sharedSender,
      subject: "Synthetic Shared Order",
      receivedAt: new Date(DAYTIME_NOW.getTime() - 45 * 60_000),
      classification: "related",
      status: "pending",
      attributedVendorId: null,
    });
    await q
      .update(emailTable)
      .set({ orderMailId: omShared!.id })
      .where(eq(emailTable.id, emailA3.id));

    // Email 4: undecided email for vendorAlpha.
    await insertFieldsFixture(ctx.db, "email", {
      provider: "gmail",
      mailboxId: rawGoogleAccountIdA,
      messageId: "msg-syn-a4",
      checksum: "4".repeat(64),
      ledgerPartyId: memberA.partyId,
      sender: sharedSender,
      subject: "Synthetic Undecided",
      receivedAt: new Date(DAYTIME_NOW.getTime() - 40 * 60_000),
      classification: "uncertain",
      status: "pending",
      attributedVendorId: vendorAlpha.id,
    });

    // Seed a Product bought across BOTH accountAlpha and accountBeta (triggers shared product counts),
    // plus an unassessed product on accountBeta (must not count as complete).
    const sharedProduct = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Coffee Beans",
    });
    const unassessedProduct = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Unassessed Mug",
    });
    const purchaseAlpha = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendorAlpha.id,
      vendorAccountId: accountAlpha.id,
      date: "2026-12-03",
    });
    const purchaseBeta = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendorBeta.id,
      vendorAccountId: accountBeta.id,
      date: "2026-12-03",
    });
    const expenseAlpha = await insertFieldsFixture(ctx.db, "expense", {
      purchaseId: purchaseAlpha.id,
      productId: sharedProduct.id,
      name: "Synthetic Coffee Beans",
      cost: 1299n,
      costType: "materials",
      lineKind: "principal",
      date: "2026-12-03",
    });
    await insertFieldsFixture(ctx.db, "expense", {
      purchaseId: purchaseBeta.id,
      productId: sharedProduct.id,
      name: "Synthetic Coffee Beans",
      cost: 1299n,
      costType: "materials",
      lineKind: "principal",
      date: "2026-12-03",
    });
    await insertFieldsFixture(ctx.db, "expense", {
      purchaseId: purchaseBeta.id,
      productId: unassessedProduct.id,
      name: "Synthetic Unassessed Mug",
      cost: 899n,
      costType: "materials",
      lineKind: "principal",
      date: "2026-12-03",
    });
    await q.insert(qualitySnapshot).values([
      {
        entityId: purchaseAlpha.id,
        kind: "purchase",
        rulesVersion: storedEntryFor("purchase").rulesVersion,
        checks: {
          purchase_itemization: "gap",
          purchase_vendor_account: "pass",
        },
      },
      {
        entityId: purchaseBeta.id,
        kind: "purchase",
        rulesVersion: storedEntryFor("purchase").rulesVersion,
        checks: {
          purchase_itemization: "gap",
          purchase_vendor_account: "pass",
        },
      },
      {
        entityId: sharedProduct.id,
        kind: "product",
        rulesVersion: storedEntryFor("product").rulesVersion,
        checks: {
          product_external_id: "gap",
          product_nutrition: "gap",
        },
      },
    ]);

    // Seed two posted purchase charges: one normal unmatched, one accepted WITHOUT a purchase (must NOT count as matched!).
    const finAccount = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic Checking",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: memberA.partyId,
    });
    await seedBankTransaction(ctx.db, {
      accountId: finAccount.id,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-12-03",
      postedDate: "2026-12-03",
      merchant: "Synthetic Store Alpha",
      amount: 1299n,
    });
    await seedBankTransaction(ctx.db, {
      accountId: finAccount.id,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-12-03",
      postedDate: "2026-12-03",
      merchant: "Synthetic Accepted No Purchase",
      amount: 550n,
    });

    // Seed a product_enrichment Run with host_changed redirect back-off + failed Chrome command,
    // AND a product-only store stop (`result: "sign_in"`) that must pause research_products but NOT itemize_purchases.
    const placeholderUuid = "10000000-0000-4000-8000-000000000001";
    const researchWarning =
      "The history did not show the exact synthetic order.";
    const redirectRun = await insertFieldsFixture(ctx.db, "run", {
      purpose: "product_enrichment",
      trigger: "scheduled",
      cause: "scheduled",
      status: "completed",
      dispatchError: researchWarning,
      actorUserId: memberA.userId,
      actorName: "Member Alpha",
      actorEmail: "ovma1@example.test",
      actorLedgerPartyShortcode: memberA.partyShortcode,
      actorLedgerPartyName: "Member Alpha",
      actorLedgerPartyKind: "member",
      coordinatorModel: "synthetic-model",
      ledgerPartyId: memberA.partyId,
      vendorId: vendorAlpha.id,
      vendorAccountId: accountAlpha.id,
      startedAt: new Date(DAYTIME_NOW.getTime() - 20 * 60_000),
      endedAt: new Date(DAYTIME_NOW.getTime() - 19 * 60_000),
      updatedAt: new Date(DAYTIME_NOW.getTime() - 19 * 60_000),
      input: {
        kind: CAPTURE_PRODUCT_KIND,
        productId: sharedProduct.id,
        revision: "a".repeat(64),
        publicRunId: null,
        targetGrantId: placeholderUuid,
        accountId: accountAlpha.id,
        vendorId: vendorAlpha.id,
        binding: {
          purchaseId: purchaseAlpha.id,
          expenseId: expenseAlpha.id,
          observationId: placeholderUuid,
          lineKey: "line-1",
        },
        evidenceKey: "b".repeat(64),
        orderNumber: "SYN-001",
        historyUrl: null,
        directUrl: "https://alpha.example/item/1",
        visit: {
          id: placeholderUuid,
          kind: "listing",
          url: "https://alpha.example/item/1",
        },
        visitedHistory: [],
        result: "unresolved",
        observedRedirectOrigin: "https://other-host.example",
      },
    });
    const [cmdRow] = await q
      .insert(browserAgentCommand)
      .values({
        runId: redirectRun.id,
        ledgerPartyId: memberA.partyId,
        userId: memberA.userId,
        generation: "gen-1",
        piTaskId: "task-1",
        kind: "read",
        url: "https://alpha.example/item/1",
        expectedHost: "alpha.example",
        status: "failed",
        errorCode: "host_changed",
        errorMessage: "The store redirected Chrome to another site.",
        expiresAt: new Date(DAYTIME_NOW.getTime() + 60_000),
        completedAt: new Date(DAYTIME_NOW.getTime() - 19 * 60_000),
      })
      .returning({ id: browserAgentCommand.id });
    if (!cmdRow) throw new Error("Failed to seed browserAgentCommand");
    const [warningCommand] = await q
      .insert(browserAgentCommand)
      .values({
        runId: redirectRun.id,
        ledgerPartyId: memberA.partyId,
        userId: memberA.userId,
        generation: "gen-1",
        piTaskId: "task-2",
        kind: "read",
        url: "https://alpha.example/orders",
        expectedHost: "alpha.example",
        status: "failed",
        errorMessage: researchWarning,
        expiresAt: new Date(DAYTIME_NOW.getTime() + 60_000),
        completedAt: new Date(DAYTIME_NOW.getTime() - 19 * 60_000),
      })
      .returning({ id: browserAgentCommand.id });
    if (!warningCommand)
      throw new Error("Failed to seed browser command warning");
    await q
      .update(runTable)
      .set({
        updatedAt: new Date(DAYTIME_NOW.getTime() - 19 * 60_000),
        input: {
          kind: CAPTURE_PRODUCT_KIND,
          productId: sharedProduct.id,
          revision: "a".repeat(64),
          publicRunId: null,
          targetGrantId: placeholderUuid,
          accountId: accountAlpha.id,
          vendorId: vendorAlpha.id,
          binding: {
            purchaseId: purchaseAlpha.id,
            expenseId: expenseAlpha.id,
            observationId: placeholderUuid,
            lineKey: "line-1",
          },
          evidenceKey: "b".repeat(64),
          orderNumber: "SYN-001",
          historyUrl: null,
          directUrl: "https://alpha.example/item/1",
          visit: {
            id: cmdRow.id,
            kind: "listing",
            url: "https://alpha.example/item/1",
          },
          visitedHistory: [],
          result: "unresolved",
          observedRedirectOrigin: "https://other-host.example",
        },
      })
      .where(eq(runTable.id, redirectRun.id));

    // Product-only store stop (`result: "sign_in"`) on accountBeta (no redirect backoff) to prove it pauses research_products but NOT itemize_purchases.
    await insertFieldsFixture(ctx.db, "run", {
      purpose: "product_enrichment",
      trigger: "scheduled",
      cause: "scheduled",
      status: "completed",
      actorUserId: memberA.userId,
      actorName: "Member Alpha",
      actorEmail: "ovma1@example.test",
      actorLedgerPartyShortcode: memberA.partyShortcode,
      actorLedgerPartyName: "Member Alpha",
      actorLedgerPartyKind: "member",
      coordinatorModel: "synthetic-model",
      ledgerPartyId: memberA.partyId,
      vendorId: vendorBeta.id,
      vendorAccountId: accountBeta.id,
      startedAt: new Date(DAYTIME_NOW.getTime() - 18 * 60_000),
      endedAt: new Date(DAYTIME_NOW.getTime() - 17 * 60_000),
      updatedAt: new Date(DAYTIME_NOW.getTime() - 17 * 60_000),
      input: {
        kind: CAPTURE_PRODUCT_KIND,
        productId: sharedProduct.id,
        revision: "c".repeat(64),
        publicRunId: null,
        targetGrantId: placeholderUuid,
        accountId: accountBeta.id,
        vendorId: vendorBeta.id,
        binding: {
          purchaseId: purchaseBeta.id,
          expenseId: expenseAlpha.id,
          observationId: placeholderUuid,
          lineKey: "line-1",
        },
        evidenceKey: "d".repeat(64),
        orderNumber: "SYN-001",
        historyUrl: null,
        directUrl: "https://beta.example/item/1",
        visit: {
          id: placeholderUuid,
          kind: "listing",
          url: "https://beta.example/item/1",
        },
        visitedHistory: [],
        result: "sign_in",
      },
    });

    // Seed a browser_evidence Run owned by Member A so we can verify delegated-agent redaction.
    const browserEvidenceRun = await insertFieldsFixture(ctx.db, "run", {
      purpose: "background",
      trigger: "scheduled",
      cause: "scheduled",
      status: "failed",
      failureCode: "step_failed",
      dispatchError: "Private Chrome evidence detail",
      actorUserId: memberA.userId,
      actorName: "Member Alpha",
      actorEmail: "ovma1@example.test",
      actorLedgerPartyShortcode: memberA.partyShortcode,
      actorLedgerPartyName: "Member Alpha",
      actorLedgerPartyKind: "member",
      coordinatorModel: "synthetic-model",
      ledgerPartyId: memberA.partyId,
      vendorId: vendorAlpha.id,
      vendorAccountId: accountAlpha.id,
      startedAt: new Date(DAYTIME_NOW.getTime() - 16 * 60_000),
      endedAt: new Date(DAYTIME_NOW.getTime() - 15 * 60_000),
      updatedAt: new Date(DAYTIME_NOW.getTime() - 15 * 60_000),
      input: {
        kind: "browser_evidence",
        version: 1,
        grantId: placeholderUuid,
        approval: {
          kind: "missing_order",
          vendorAccount: parseShortcodeFor(
            "vendorAccount",
            accountAlpha.shortcode,
          ),
          accountIdentityDigest: "f".repeat(64),
          orderNumber: "SYN-002",
        },
        binding: "e".repeat(64),
        approvedUntil: new Date(DAYTIME_NOW.getTime() + 60_000).toISOString(),
        nextPage: 1,
        attempts: 1,
        leaseUntil: null,
        retryAfter: null,
        result: null,
      },
    });

    // Stuck failed Run for Member A (Member B sees otherMemberStuckWork: true).
    const stuckRun = await insertFieldsFixture(ctx.db, "run", {
      purpose: "photo_inventory",
      trigger: "manual",
      cause: "member_request",
      status: "failed",
      failureCode: "step_failed",
      dispatchError: "Synthetic photo failure",
      actorUserId: memberA.userId,
      actorName: "Member Alpha",
      actorEmail: "ovma1@example.test",
      actorLedgerPartyShortcode: memberA.partyShortcode,
      actorLedgerPartyName: "Member Alpha",
      actorLedgerPartyKind: "member",
      coordinatorModel: coordinatorModelFor("photo_inventory"),
      ledgerPartyId: memberA.partyId,
      updatedAt: new Date(DAYTIME_NOW.getTime() - 14 * 60_000),
    });

    // Seed a DeviceAlertDelivery row (item 6: MUST NEVER appear as a push event in recentEvents!).
    const devRow = await insertFieldsFixture(ctx.db, "device", {
      name: "Synthetic Phone",
      platform: "ios",
      ledgerPartyId: memberA.partyId,
    });
    const installRow = await insertFieldsFixture(ctx.db, "deviceInstall", {
      deviceId: devRow.id,
      installationId: "inst-syn-a1",
    });
    const [auditRow] = await q
      .insert(auditLog)
      .values({
        entityKind: "purchase",
        entityId: purchaseAlpha.id,
        action: "create",
        userId: memberA.userId,
        runId: mailRun.id,
      })
      .returning({ id: auditLog.id });
    if (!auditRow) throw new Error("Failed to seed auditLog");
    await q.insert(deviceAlertDelivery).values({
      deviceId: parseEntityId("deviceInstall", installRow.id),
      auditId: auditRow.id,
      creationKey: "push:syn:1",
      registration: "20000000-0000-4000-8000-000000000001",
      batchId: "30000000-0000-4000-8000-000000000001",
      acceptedAt: new Date(DAYTIME_NOW.getTime() - 4 * 60_000),
    });

    vi.spyOn(readCronGateModule, "readCronGate").mockResolvedValue({
      nowMs: DAYTIME_NOW.getTime(),
      quietHoursUntilMs: null,
      gates: [],
      jobs: [],
      activeSlots: { [COORDINATOR_SLOT_POOL]: 1 },
      activeSlotHolders: { [COORDINATOR_SLOT_POOL]: [mailRun.id] },
      sweeps: [],
    });

    const readOverviewFor = (
      actor: ReturnType<typeof buildActorContext>,
      party: { id: typeof memberA.partyId; shortcode: string },
    ) =>
      readBackgroundOverview(
        ctx.db,
        actor,
        {
          readSources: async () => ({
            data: await readSourcesOverview(
              ctx.db,
              {
                shopGate: async () => ({
                  provider: "shop",
                  connected: true,
                  status: "open",
                  retryAt: null,
                  streak: 0,
                  upstream429Count: 0,
                  localDeferralCount: 0,
                  lastUpstream429At: null,
                  lastErrorDetail: null,
                  updatedAt: null,
                }),
                parcelAccount: async () => null,
              },
              DAYTIME_NOW,
            ),
            computedAt: DAYTIME_NOW.toISOString(),
          }),
          readQuality: async () => ({
            data: await readQualityOverview(ctx.db),
            computedAt: DAYTIME_NOW.toISOString(),
          }),
          readPulse: async () => {
            const snap = await readHouseholdPulse(
              actor.userId,
              () => ctx.db,
              async () => null,
              true,
              false,
              true,
            );
            return { data: snap.data, computedAt: snap.meta.computedAt };
          },
          readMailSearches: async () => ({
            data: await readMailboxSearches(ctx.db, DAYTIME_NOW),
            computedAt: DAYTIME_NOW.toISOString(),
          }),
          resolveParty: async () => party,
        },
        { now: DAYTIME_NOW },
      );

    // 1. Member A (direct owner) reads household overview.
    const overviewA = await readOverviewFor(memberA.actor, {
      id: memberA.partyId,
      shortcode: memberA.partyShortcode,
    });
    const dataA = overviewA.data!;
    expect(dataA.goals.map((g) => g.id)).toEqual(Object.keys(WORK_GOAL_LABEL));
    expect(dataA.inputComputedAt).toEqual({
      sources: DAYTIME_NOW.toISOString(),
      quality: DAYTIME_NOW.toISOString(),
      pulse: expect.any(String),
      mailSearches: DAYTIME_NOW.toISOString(),
      mailAccounts: expect.any(String),
      itemizationAccounts: expect.any(String),
      productAccounts: expect.any(String),
      paymentMatch: expect.any(String),
      activeParcels: expect.any(String),
    });
    // Raw Google account id must NEVER appear in the serialized response.
    expect(JSON.stringify(overviewA)).not.toContain(rawGoogleAccountIdA);
    expect(
      dataA.goals
        .find((g) => g.id === "find_old_order_email")
        ?.sources.map((s) => s.id),
    ).toContain(`find-old-mail:${memberA.partyShortcode}:1`);

    // Item 6: Push events are completely removed from recentEvents.
    expect(dataA.recentEvents.every((e) => (e.kind as string) !== "push")).toBe(
      true,
    );

    // Item 10: runsByHour uses true clock-hour buckets; accepted charge without purchase is NOT matched.
    expect(dataA.runsByHour).toHaveLength(24);
    expect(
      dataA.runsByHour.every(
        (b) => new Date(b.hourStart).getUTCMinutes() === 0,
      ),
    ).toBe(true);
    expect(dataA.runsByHour.at(-1)?.partial).toBe(true);
    expect(dataA.runsByHour.slice(0, -1).every((b) => !b.partial)).toBe(true);
    const matchPayments = dataA.goals.find((g) => g.id === "match_payments")!;
    expect(matchPayments.progress).toMatchObject({
      kind: "fraction",
      done: 0,
      total: 2,
    });

    // Item 11: Only accountAlpha (being imported by mailRun) reads as running; sibling accountBeta reads as waiting.
    const importMail = dataA.goals.find((g) => g.id === "import_order_email")!;
    expect(importMail.progress).toMatchObject({ kind: "fraction", total: 3 });
    expect(importMail.overlapNote).toBeNull();
    expect(importMail.oldestWaitingAt).toBe(
      new Date(DAYTIME_NOW.getTime() - 50 * 60_000).toISOString(),
    );
    const memberASource = importMail.sources.find(
      (s) => s.memberShortcode === memberA.partyShortcode,
    );
    expect(memberASource?.overlap).toEqual({
      inSeveralRows: 1,
      extraRowCount: 1,
      inNoRow: 0,
    });
    const mailAccounts = importMail.sources.flatMap((s) => s.accounts);
    const alphaRow = mailAccounts.find(
      (a) => a.vendorAccountId === accountAlpha.shortcode,
    );
    const betaRow = mailAccounts.find(
      (a) => a.vendorAccountId === accountBeta.shortcode,
    );
    expect(alphaRow?.state).toBe("running");
    expect(betaRow?.state).toBe("waiting");
    expect(alphaRow?.measures).toMatchObject({
      kind: "import_mail",
      lastImportAt: new Date(DAYTIME_NOW.getTime() - 60_000).toISOString(),
    });
    expect(betaRow?.measures).toMatchObject({
      kind: "import_mail",
      waiting: 2,
      triedNoOrder: 0,
      failed: 0,
      notImportable: 0,
    });

    // An unattributed email in the active Run reaches its brands by sender.
    await q
      .update(emailTable)
      .set({ runId: mailRun.id })
      .where(eq(emailTable.id, emailA3.id));
    const bySender = await readOverviewFor(memberA.actor, {
      id: memberA.partyId,
      shortcode: memberA.partyShortcode,
    });
    expect(
      bySender
        .data!.goals.find((g) => g.id === "import_order_email")!
        .sources.flatMap((s) => s.accounts)
        .find((a) => a.vendorAccountId === accountBeta.shortcode)?.state,
    ).toBe("running");
    await q
      .update(emailTable)
      .set({ runId: null })
      .where(eq(emailTable.id, emailA3.id));

    // Item 12: Shared products across accountAlpha and accountBeta flag countsShared + structured overlap (overlapNote dropped),
    // failure text appears ONCE on goal blocker (not repeated in reason or source blocker), and direct owner sees per-account Chrome failures.
    const researchGoal = dataA.goals.find((g) => g.id === "research_products")!;
    expect(researchGoal.overlapNote).toBeNull();
    expect(researchGoal.sources[0]?.overlap).toEqual({
      inSeveralRows: 1,
      extraRowCount: 1,
      inNoRow: 0,
    });
    expect(researchGoal.blocker?.summary).toBe(
      "The store redirected Chrome to another site.",
    );
    expect(researchGoal.reason).not.toContain(
      "The store redirected Chrome to another site.",
    );
    expect(researchGoal.sources[0]?.blocker).toBeNull();
    const researchAccounts = researchGoal.sources.flatMap((s) => s.accounts);
    expect(researchAccounts.every((a) => a.countsShared)).toBe(true);
    expect(
      researchAccounts.find((a) => a.vendorAccountId === accountAlpha.shortcode)
        ?.measures,
    ).toMatchObject({ kind: "research", failed: 1 });
    expect(
      researchAccounts.find((a) => a.vendorAccountId === accountBeta.shortcode)
        ?.measures,
    ).toMatchObject({ kind: "research", failed: 0 });

    // A completed research Run keeps its warning and genuine browser failures.
    expect(dataA.recentEvents).toContainEqual(
      expect.objectContaining({
        kind: "run",
        runId: redirectRun.shortcode,
        status: "completed",
        outcome: "Nothing changed",
        error: researchWarning,
      }),
    );
    expect(dataA.recentEvents.map(({ id }) => id)).not.toContain(
      `browser:${warningCommand.id}`,
    );
    // Direct owner sees browser_read_failed, redirectOrigin, and browser_evidence Run details.
    expect(
      dataA.recentEvents.some(
        (e) =>
          e.kind === "browser_read_failed" &&
          e.runId === redirectRun.shortcode &&
          e.status === "failed" &&
          e.redirectOrigin === "https://other-host.example",
      ),
    ).toBe(true);
    const directEvidenceEvent = dataA.recentEvents.find(
      (e) => e.runId === browserEvidenceRun.shortcode,
    );
    expect(directEvidenceEvent?.error).toBe("Private Chrome evidence detail");

    // 2. Member B (other member) gets NO private Runs, NO Chrome details, and otherMemberStuckWork: true.
    const overviewB = await readOverviewFor(memberB.actor, {
      id: memberB.partyId,
      shortcode: memberB.partyShortcode,
    });
    const dataB = overviewB.data!;
    expect(
      dataB.activeNow.items.some((r) => r.runId === mailRun.shortcode),
    ).toBe(false);
    expect(
      dataB.recentEvents.some(
        (e) => e.kind === "browser_read_failed" || e.redirectOrigin !== null,
      ),
    ).toBe(false);
    expect(dataB.stuck.items.some((s) => s.runId === stuckRun.shortcode)).toBe(
      false,
    );
    expect(dataB.stuck.otherMemberStuckWork).toBe(true);
    // Member B never sees Member A's per-account Chrome research failures.
    expect(
      dataB.goals
        .find((g) => g.id === "research_products")!
        .sources.flatMap((s) => s.accounts)
        .every(
          (a) => a.measures?.kind === "research" && a.measures.failed === null,
        ),
    ).toBe(true);

    // 3. Delegated agent acting for Member A gets NO Chrome-derived details (item 7).
    const overviewAgent = await readOverviewFor(memberA.delegatedActor, {
      id: memberA.partyId,
      shortcode: memberA.partyShortcode,
    });
    const dataAgent = overviewAgent.data!;
    expect(
      dataAgent.recentEvents.some((e) => e.kind === "browser_read_failed"),
    ).toBe(false);
    expect(dataAgent.recentEvents.every((e) => e.redirectOrigin === null)).toBe(
      true,
    );
    const agentEvidenceEvent = dataAgent.recentEvents.find(
      (e) => e.runId === browserEvidenceRun.shortcode,
    );
    expect(agentEvidenceEvent).toMatchObject({
      reason: null,
      outcome: null,
      error: null,
    });
    expect(
      dataAgent.goals
        .find((g) => g.id === "research_products")!
        .sources.flatMap((s) => s.accounts)
        .every(
          (a) => a.measures?.kind === "research" && a.measures.failed === null,
        ),
    ).toBe(true);

    // 4. Per-VendorAccount read for direct owner (Member A).
    const vacAlphaCode = parseShortcodeFor(
      "vendorAccount",
      accountAlpha.shortcode,
    );
    const vacOwner = await readVendorAccountOverview(
      ctx.db,
      memberA.actor,
      vacAlphaCode,
      DAYTIME_NOW,
    );
    expect(vacOwner.accessScope).toBe("owner");
    // Item 11: Discovery targets exclude browserDomains and unverified senders (only alpha.example = 1 search).
    expect(vacOwner.mail?.searches).toMatchObject({
      kind: "fraction",
      total: 1,
    });
    // Item 11: Explicit vendorBeta attribution excluded; emailA1 (vendorAlpha) + emailA3 (unattributed shared) = 2.
    expect(vacOwner.mail).toMatchObject({
      shared: true,
      sharedBrandCount: 2,
      undecidedCount: 1,
      unlinkedRelatedCount: 2,
    });
    // Item 11: Frozen mail Run roster keeps mailRun even though Email.runId moved to newerMailRun!
    expect(vacOwner.runs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          runId: mailRun.shortcode,
          matchedWithoutVendorAccountId: true,
        }),
      ]),
    );
    // Redirect back-off active on accountAlpha.
    expect(vacOwner.chromeStatus).toMatchObject({
      redirectBackoffActive: true,
      redirectOrigin: "https://other-host.example",
      storeStopActive: false,
    });
    // Item 12: Shared product flag set on VendorAccount overview.
    expect(vacOwner.products.countsShared).toBe(true);

    // Item 8 & 12: On accountBeta, unassessed product is never complete, AND product-only store stop
    // pauses research_products without pausing itemize_purchases!
    const vacBetaOwner = await readVendorAccountOverview(
      ctx.db,
      memberA.actor,
      parseShortcodeFor("vendorAccount", accountBeta.shortcode),
      DAYTIME_NOW,
    );
    expect(vacBetaOwner.chromeStatus).toMatchObject({
      redirectBackoffActive: false,
      storeStopActive: true,
      storeStopKind: "product",
    });
    expect(vacBetaOwner.products.totalCount).toBe(2);
    expect(vacBetaOwner.products.completeCount).toBe(0);
    expect(vacBetaOwner.products.unassessedCount).toBe(1);
    expect(
      vacBetaOwner.goals.find((g) => g.goalId === "research_products")?.state,
    ).toBe("paused");
    expect(
      vacBetaOwner.goals.find((g) => g.goalId === "itemize_purchases")?.state,
    ).toBe("waiting");

    // Item 8, 9, 12: Account with unassessed purchase, partial/empty/waived product snapshot,
    // and a product-targeted purchase_repair stop (must pause research_products, NOT itemize_purchases!).
    const vendorGamma = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Store Gamma",
      website: "https://gamma.example",
    });
    const accountGamma = await insertFieldsFixture(ctx.db, "vendorAccount", {
      vendorId: vendorGamma.id,
      ledgerPartyId: memberA.partyId,
    });
    const unassessedPurchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendorGamma.id,
      vendorAccountId: accountGamma.id,
      date: "2026-12-03",
    });
    const emptyChecksProduct = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Empty Checks Item",
    });
    const terminalWaivedProduct = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Terminal Waived Item",
    });
    await insertFieldsFixture(ctx.db, "expense", {
      purchaseId: unassessedPurchase.id,
      productId: emptyChecksProduct.id,
      name: "Synthetic Empty Checks Item",
      cost: 500n,
      costType: "materials",
      lineKind: "principal",
      date: "2026-12-03",
    });
    await insertFieldsFixture(ctx.db, "expense", {
      purchaseId: unassessedPurchase.id,
      productId: terminalWaivedProduct.id,
      name: "Synthetic Terminal Waived Item",
      cost: 600n,
      costType: "materials",
      lineKind: "principal",
      date: "2026-12-03",
    });
    const allProductChecks: Record<string, "pass" | "waived"> =
      Object.fromEntries(
        dataChecksByEntity.product.options.map((k, idx) => [
          k,
          idx === 0 ? "waived" : "pass",
        ]),
      );
    await q.insert(qualitySnapshot).values([
      {
        entityId: emptyChecksProduct.id,
        kind: "product",
        rulesVersion: storedEntryFor("product").rulesVersion,
        // Empty/partial checks must NEVER count as complete (reuses cohorts.ts predicate).
        checks: {},
      },
      {
        entityId: terminalWaivedProduct.id,
        kind: "product",
        rulesVersion: storedEntryFor("product").rulesVersion,
        // Terminal waiver without waiting DataException must NEVER count as complete either.
        checks: allProductChecks,
      },
    ]);
    const productRepairStopRun = await insertFieldsFixture(ctx.db, "run", {
      purpose: "purchase_repair",
      trigger: "scheduled",
      cause: "scheduled",
      status: "paused",
      actorUserId: memberA.userId,
      actorName: "Member Alpha",
      actorEmail: "ovma1@example.test",
      actorLedgerPartyShortcode: memberA.partyShortcode,
      actorLedgerPartyName: "Member Alpha",
      actorLedgerPartyKind: "member",
      coordinatorModel: coordinatorModelFor("purchase_repair"),
      ledgerPartyId: memberA.partyId,
      vendorId: vendorGamma.id,
      vendorAccountId: accountGamma.id,
      startedAt: new Date(DAYTIME_NOW.getTime() - 26 * 60_000),
      updatedAt: new Date(DAYTIME_NOW.getTime() - 25 * 60_000),
      input: fromPartial({
        targetKind: "product",
        productId: emptyChecksProduct.id,
        targetGrantId: placeholderUuid,
      }),
    });
    await q.insert(browserAgentCommand).values({
      runId: productRepairStopRun.id,
      ledgerPartyId: memberA.partyId,
      userId: memberA.userId,
      generation: "gen-gamma",
      piTaskId: "task-gamma",
      kind: "read",
      url: "https://gamma.example/item/1",
      expectedHost: "gamma.example",
      status: "failed",
      errorCode: "login_required",
      errorMessage: "Sign-in required on product page.",
      expiresAt: new Date(DAYTIME_NOW.getTime() + 60_000),
      completedAt: new Date(DAYTIME_NOW.getTime() - 25 * 60_000),
    });
    const vacGamma = await readVendorAccountOverview(
      ctx.db,
      memberA.actor,
      parseShortcodeFor("vendorAccount", accountGamma.shortcode),
      DAYTIME_NOW,
    );
    expect(vacGamma.purchases.unassessedCount).toBe(1);
    expect(vacGamma.products.completeCount).toBe(0);
    expect(vacGamma.chromeStatus).toMatchObject({
      storeStopActive: true,
      storeStopKind: "product",
    });
    expect(
      vacGamma.goals.find((g) => g.goalId === "itemize_purchases"),
    ).toMatchObject({ state: "waiting", stateLabel: "Unassessed" });
    expect(
      vacGamma.goals.find((g) => g.goalId === "research_products")?.state,
    ).toBe("paused");

    // 5. Member B AND delegated agent acting for Member A both get `restricted` VendorAccount view (item 7).
    for (const restrictedActor of [memberB.actor, memberA.delegatedActor]) {
      const restricted = await readVendorAccountOverview(
        ctx.db,
        restrictedActor,
        vacAlphaCode,
        DAYTIME_NOW,
      );
      expect(restricted.accessScope).toBe("restricted");
      expect(restricted.mail).toBeNull();
      expect(restricted.chromeStatus).toBeNull();
      expect(restricted.runs).toEqual([]);
    }

    // 6. Item 11: A completed command on another store OR with a challenge does NOT clear the
    // newest product failure; only a usable observation matching the same store/target clears it.
    const otherStoreProductRun = await insertFieldsFixture(ctx.db, "run", {
      purpose: "product_enrichment",
      trigger: "scheduled",
      cause: "scheduled",
      status: "completed",
      actorUserId: memberA.userId,
      actorName: "Member Alpha",
      actorEmail: "ovma1@example.test",
      actorLedgerPartyShortcode: memberA.partyShortcode,
      actorLedgerPartyName: "Member Alpha",
      actorLedgerPartyKind: "member",
      coordinatorModel: "synthetic-model",
      ledgerPartyId: memberA.partyId,
      vendorId: vendorBeta.id,
      vendorAccountId: accountBeta.id,
      startedAt: new Date(DAYTIME_NOW.getTime() - 5 * 60_000),
      endedAt: new Date(DAYTIME_NOW.getTime() - 4 * 60_000),
      input: fromPartial({
        kind: CAPTURE_PRODUCT_KIND,
        productId: sharedProduct.id,
      }),
    });
    const usableObservation = {
      url: "https://alpha.example/item/1",
      finalUrl: "https://alpha.example/item/1",
      origin: "https://alpha.example",
      title: "Synthetic Coffee Beans",
      kind: "product" as const,
      headings: ["Synthetic Coffee Beans"],
      text: "Synthetic Coffee Beans",
      tables: [],
      identifiers: {},
      links: [],
      images: [],
      challenge: { detected: false },
      truncated: false,
      observedAt: new Date(DAYTIME_NOW.getTime() - 3 * 60_000).toISOString(),
    };
    await q.insert(browserAgentCommand).values([
      {
        runId: otherStoreProductRun.id,
        ledgerPartyId: memberA.partyId,
        userId: memberA.userId,
        generation: "gen-other",
        piTaskId: "task-other",
        kind: "read",
        url: "https://beta.example/item/1",
        expectedHost: "beta.example",
        status: "completed",
        observation: {
          ...usableObservation,
          url: "https://beta.example/item/1",
          finalUrl: "https://beta.example/item/1",
          origin: "https://beta.example",
        },
        expiresAt: new Date(DAYTIME_NOW.getTime() + 60_000),
        completedAt: new Date(DAYTIME_NOW.getTime() - 4 * 60_000),
      },
      {
        runId: redirectRun.id,
        ledgerPartyId: memberA.partyId,
        userId: memberA.userId,
        generation: "gen-challenge",
        piTaskId: "task-challenge",
        kind: "read",
        url: "https://alpha.example/item/1",
        expectedHost: "alpha.example",
        status: "completed",
        observation: {
          ...usableObservation,
          challenge: { detected: true, reason: "captcha" as const },
        },
        expiresAt: new Date(DAYTIME_NOW.getTime() + 60_000),
        completedAt: new Date(DAYTIME_NOW.getTime() - 3 * 60_000),
      },
    ]);
    const overviewStillFailed = await readOverviewFor(memberA.actor, {
      id: memberA.partyId,
      shortcode: memberA.partyShortcode,
    });
    expect(
      overviewStillFailed.data!.goals.find((g) => g.id === "research_products")
        ?.state,
    ).toBe("failed");

    await q.insert(browserAgentCommand).values({
      runId: redirectRun.id,
      ledgerPartyId: memberA.partyId,
      userId: memberA.userId,
      generation: "gen-2",
      piTaskId: "task-2",
      kind: "read",
      url: "https://alpha.example/item/1",
      expectedHost: "alpha.example",
      status: "completed",
      observation: usableObservation,
      expiresAt: new Date(DAYTIME_NOW.getTime() + 60_000),
      completedAt: new Date(DAYTIME_NOW.getTime() - 2 * 60_000),
    });
    const overviewAfterSuccess = await readOverviewFor(memberA.actor, {
      id: memberA.partyId,
      shortcode: memberA.partyShortcode,
    });
    expect(
      overviewAfterSuccess.data!.goals.find((g) => g.id === "research_products")
        ?.state,
    ).toBe("waiting");

    // 7. Item 14: Throwing Sources, Quality, or pulse reads degrade to null without aborting the overview.
    const degradedOverview = await readBackgroundOverview(
      ctx.db,
      memberA.actor,
      {
        readSources: async () => {
          throw new Error("synthetic sources outage");
        },
        readQuality: async () => {
          throw new Error("synthetic quality outage");
        },
        readPulse: async () => {
          throw new Error("synthetic pulse outage");
        },
        readMailSearches: async () => {
          throw new Error("synthetic mail search outage");
        },
        resolveParty: async () => ({
          id: memberA.partyId,
          shortcode: memberA.partyShortcode,
        }),
      },
      { now: DAYTIME_NOW },
    );
    expect(degradedOverview.data).not.toBeNull();
    expect(degradedOverview.data!.inputComputedAt).toEqual({
      sources: null,
      quality: null,
      pulse: null,
      mailSearches: null,
      mailAccounts: expect.any(String),
      itemizationAccounts: expect.any(String),
      productAccounts: expect.any(String),
      paymentMatch: expect.any(String),
      activeParcels: expect.any(String),
    });
    expect(
      degradedOverview.data!.goals.find((g) => g.id === "sort_retained_mail")
        ?.state,
    ).toBe("unknown");
    // Itemize and research read their own live totals directly from Postgres,
    // so a Quality snapshot outage degrades scorecard-only details without
    // losing their live totals; nutrition still requires the quality scorecard.
    expect(
      degradedOverview.data!.goals.find((g) => g.id === "itemize_purchases")
        ?.state,
    ).not.toBe("unknown");
    expect(
      degradedOverview.data!.goals.find((g) => g.id === "research_products")
        ?.state,
    ).not.toBe("unknown");
    expect(
      degradedOverview.data!.goals.find((g) => g.id === "nutrition")?.state,
    ).toBe("unknown");
    // Unaffected goals still project cleanly.
    expect(
      degradedOverview.data!.goals.find((g) => g.id === "find_old_order_email")
        ?.state,
    ).toBe("off");
    expect(
      degradedOverview.data!.goals.find((g) => g.id === "questions_for_you")
        ?.state,
    ).toBe("done");
  });

  it("uses indexes for real overview Runs, unlinked Email, and VendorAccount Runs queries on a seeded table", async () => {
    const q = getDb(ctx.db);
    const member = await seedMember(
      ctx.db,
      "ovidx",
      "Member Index",
      "309876543210987654323",
    );
    const vendorRow = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Index Store",
      orderEmailSenders: ["orders@index-store.example"],
    });
    const vendorAccountRow = await insertFieldsFixture(
      ctx.db,
      "vendorAccount",
      {
        vendorId: vendorRow.id,
        ledgerPartyId: member.partyId,
      },
    );

    // Seed 2000 old historical completed Runs (varied timestamps/purposes) and 2000 historical linked Emails
    // so a full scan costs more than indexes.
    const oldTs = new Date(DAYTIME_NOW.getTime() - 240 * 86_400_000);
    await q.execute(sql`
      WITH seeded AS (
        SELECT g, gen_random_uuid() AS id, 'RUN-IDX' || lpad(g::text, 4, '0') AS shortcode
        FROM generate_series(1, 2000) g
      ),
      ent AS (
        INSERT INTO "Entity" (id, kind, shortcode)
        SELECT id, ${"run"}, shortcode FROM seeded
        RETURNING id, shortcode
      )
      INSERT INTO "Run" (
        id, shortcode, purpose, trigger, cause, status, "actorUserId", "actorName",
        "actorEmail", "actorLedgerPartyShortcode", "actorLedgerPartyName", "actorLedgerPartyKind",
        "coordinatorModel", "ledgerPartyId", "startedAt", "endedAt", "createdAt", "updatedAt", routine
      )
      SELECT
        s.id, s.shortcode,
        CASE s.g % 4
          WHEN 0 THEN ${runPurpose.enum.mail_import}
          WHEN 1 THEN ${runPurpose.enum.shop_sync}
          WHEN 2 THEN ${runPurpose.enum.mail_discovery}
          ELSE ${runPurpose.enum.product_enrichment}
        END,
        ${runTrigger.enum.discovery}, ${runCause.enum.source_discovered}, ${runStatus.enum.completed},
        ${member.userId}, ${"Member Index"}, ${"ovidx@example.test"},
        ${member.partyShortcode}, ${"Member Index"}, ${"member"},
        CASE WHEN s.g % 4 = 0 THEN ${"synthetic-model"} ELSE NULL END,
        ${member.partyId}::uuid,
        ${oldTs}::timestamp - (s.g * interval '1 hour'),
        ${oldTs}::timestamp - (s.g * interval '1 hour'),
        ${oldTs}::timestamp - (s.g * interval '1 hour'),
        ${oldTs}::timestamp - (s.g * interval '1 hour'),
        true
      FROM seeded s JOIN ent e ON e.id = s.id
    `);
    await q.execute(sql`
      WITH seeded AS (
        SELECT g, gen_random_uuid() AS id, 'EML-IDX' || lpad(g::text, 4, '0') AS shortcode
        FROM generate_series(1, 2000) g
      ),
      ent AS (
        INSERT INTO "Entity" (id, kind, shortcode)
        SELECT id, ${"email"}, shortcode FROM seeded
        RETURNING id, shortcode
      )
      INSERT INTO "Email" (
        id, shortcode, provider, "mailboxId", "messageId", checksum, "ledgerPartyId",
        sender, subject, "receivedAt", classification, status, "linkState", "funnelLinked", "attributedVendorId"
      )
      SELECT
        s.id, s.shortcode,
        ${"gmail"}, ${"309876543210987654323"}, 'msg-idx-' || s.g::text,
        lpad(s.g::text, 64, '0'),
        ${member.partyId}::uuid, ${"orders@index-store.example"}, 'Historical Order ' || s.g::text,
        ${oldTs}, ${mailboxClassification.enum.related}, ${"completed"}, ${emailLinkState.enum.linked}, true, ${vendorRow.id}::uuid
      FROM seeded s JOIN ent e ON e.id = s.id
    `);
    await q.execute(sql`ANALYZE "Run"`);
    await q.execute(sql`ANALYZE "Email"`);

    const recentCutoff = new Date(
      DAYTIME_NOW.getTime() - 14 * 86_400_000,
    ).toISOString();
    const runPlanRows = await q.execute<{ "QUERY PLAN": { Plan: PlanNode }[] }>(
      sql`EXPLAIN (FORMAT JSON) ${buildOverviewRunRowsSql({
        viewerUserId: member.userId,
        recentCutoffIso: recentCutoff,
        now: DAYTIME_NOW,
        coordinatorHolderIds: [],
      })}`,
    );
    const runNodes = collectPlanNodes(
      runPlanRows.rows[0]!["QUERY PLAN"][0]!.Plan,
    );
    expect(
      runNodes.filter(
        (n) =>
          n["Node Type"] === "Seq Scan" &&
          n["Relation Name"] === "Run" &&
          n["Parent Relationship"] !== "SubPlan",
      ),
    ).toEqual([]);
    expect(
      runNodes.some(
        (n) =>
          (n["Node Type"] === "Index Scan" ||
            n["Node Type"] === "Index Only Scan" ||
            n["Node Type"] === "Bitmap Index Scan") &&
          (n["Relation Name"] === "Run" ||
            (n["Index Name"] ?? "").startsWith("Run_")),
      ),
    ).toBe(true);

    const emailPlanRows = await q.execute<{
      "QUERY PLAN": { Plan: PlanNode }[];
    }>(sql`EXPLAIN (FORMAT JSON) ${buildUnlinkedMailAccountsSql(10)}`);
    const emailNodes = collectPlanNodes(
      emailPlanRows.rows[0]!["QUERY PLAN"][0]!.Plan,
    );
    const unlinkedRelatedCte = emailNodes.find(
      (n) => n["Subplan Name"] === "CTE unlinked_related",
    );
    expect(unlinkedRelatedCte).toBeDefined();
    const unlinkedRelatedNodes = collectPlanNodes(unlinkedRelatedCte!);
    expect(
      unlinkedRelatedNodes.some(
        (n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "Email",
      ),
    ).toBe(false);
    expect(
      unlinkedRelatedNodes.some(
        (n) =>
          (n["Node Type"] === "Index Scan" ||
            n["Node Type"] === "Index Only Scan" ||
            n["Node Type"] === "Bitmap Index Scan") &&
          (n["Relation Name"] === "Email" ||
            (n["Index Name"] ?? "").startsWith("Email_")),
      ),
    ).toBe(true);

    const bucketSendersPlanRows = await q.execute<{
      "QUERY PLAN": { Plan: PlanNode }[];
    }>(
      sql`EXPLAIN (FORMAT JSON) ${buildMailImportBucketSendersSql([
        emailLinkState.enum.none,
        emailLinkState.enum.suggested,
        emailLinkState.enum.dismissed,
        emailLinkState.enum.distinct,
      ])}`,
    );
    const bucketSendersNodes = collectPlanNodes(
      bucketSendersPlanRows.rows[0]!["QUERY PLAN"][0]!.Plan,
    );
    expect(
      bucketSendersNodes.some(
        (n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "Email",
      ),
    ).toBe(false);
    expect(
      bucketSendersNodes.some(
        (n) =>
          (n["Node Type"] === "Index Scan" ||
            n["Node Type"] === "Index Only Scan" ||
            n["Node Type"] === "Bitmap Index Scan") &&
          (n["Relation Name"] === "Email" ||
            (n["Index Name"] ?? "").startsWith("Email_")),
      ),
    ).toBe(true);

    const mailCutoff = new Date(
      DAYTIME_NOW.getTime() - 180 * 86_400_000,
    ).toISOString();
    const vacRunPlanRows = await q.execute<{
      "QUERY PLAN": { Plan: PlanNode }[];
    }>(
      sql`EXPLAIN (FORMAT JSON) ${buildVendorAccountRunsSql({
        accountId: vendorAccountRow.id,
        accountShortcode: vendorAccountRow.shortcode,
        vendorId: vendorRow.id,
        ledgerPartyId: member.partyId,
        viewerUserId: member.userId,
        mailCutoff,
        fallbackSenders: ["orders@index-store.example"],
      })}`,
    );
    const vacRunNodes = collectPlanNodes(
      vacRunPlanRows.rows[0]!["QUERY PLAN"][0]!.Plan,
    );
    expect(
      vacRunNodes.filter(
        (n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "Run",
      ),
    ).toEqual([]);
    expect(
      vacRunNodes.filter(
        (n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "Email",
      ),
    ).toEqual([]);
    expect(
      vacRunNodes.some((n) => n["Index Name"] === "Email_orderMailId_key"),
    ).toBe(true);
  });

  it("classifies disjoint complete email buckets, excludes finished mail, never shows Queued for tried-only, and aligns sort_retained_mail", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(DAYTIME_NOW);
    const q = getDb(ctx.db);
    const member = await seedMember(
      ctx.db,
      "bktm1",
      "Member Buckets",
      "409876543210987654324",
    );
    const memberTriedOnly = await seedMember(
      ctx.db,
      "bktm2",
      "Member Tried Only",
      "409876543210987654325",
    );

    const vendorMain = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Bucket Store",
      orderEmailSenders: ["orders@bucket-store.example"],
    });
    const vendorFinishedOnly = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Finished Only Store",
      orderEmailSenders: ["orders@finished-only.example"],
    });
    const vendorNewSender = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Newly Mapped Store",
      orderEmailSenders: ["orders@newly-mapped.example"],
    });

    const acctMain = await insertFieldsFixture(ctx.db, "vendorAccount", {
      vendorId: vendorMain.id,
      ledgerPartyId: member.partyId,
    });
    const acctFinishedOnly = await insertFieldsFixture(
      ctx.db,
      "vendorAccount",
      {
        vendorId: vendorFinishedOnly.id,
        ledgerPartyId: member.partyId,
      },
    );
    const acctNewSender = await insertFieldsFixture(ctx.db, "vendorAccount", {
      vendorId: vendorNewSender.id,
      ledgerPartyId: member.partyId,
    });
    const acctTriedOnly = await insertFieldsFixture(ctx.db, "vendorAccount", {
      vendorId: vendorMain.id,
      ledgerPartyId: memberTriedOnly.partyId,
    });

    const makeRun = (
      party: typeof member,
      overrides: Partial<Parameters<typeof insertFieldsFixture<"run">>[2]> = {},
    ) =>
      insertFieldsFixture(ctx.db, "run", {
        purpose: "mail_import",
        trigger: "discovery",
        cause: "source_discovered",
        status: "completed",
        actorUserId: party.userId,
        actorName: "Member",
        actorEmail: "member@example.test",
        actorLedgerPartyShortcode: party.partyShortcode,
        actorLedgerPartyName: "Member",
        actorLedgerPartyKind: "member",
        coordinatorModel: coordinatorModelFor("mail_import"),
        ledgerPartyId: party.partyId,
        startedAt: new Date(DAYTIME_NOW.getTime() - 40 * 60_000),
        endedAt: new Date(DAYTIME_NOW.getTime() - 30 * 60_000),
        input: { kind: "mail_research", selection: "backlog", sources: [] },
        ...overrides,
      });

    const endedRun = await makeRun(member, {
      endedAt: new Date(DAYTIME_NOW.getTime() - 10 * 60_000),
    });
    const oldSkillRun = await makeRun(member, {
      skillRevision: "purchase-import@0",
      endedAt: new Date(DAYTIME_NOW.getTime() - 25 * 60_000),
    });
    const liveHolderRun = await makeRun(member, {
      status: "running",
      endedAt: null,
      heartbeatAt: DAYTIME_NOW,
    });
    const triedOnlyRun = await makeRun(memberTriedOnly, {
      endedAt: new Date(DAYTIME_NOW.getTime() - 15 * 60_000),
    });

    let msgSeq = 0;
    const seedMail = async (opts: {
      party?: typeof member;
      vendorId?: typeof vendorMain.id | null;
      sender?: string;
      status:
        | "pending"
        | "researching"
        | "unsettled"
        | "completed"
        | "excluded"
        | "deleted";
      classification?: "related" | "unrelated" | "uncertain";
      checksum?: string;
      withRetainedOrderMail?: boolean;
      orderMailChecksum?: string;
      hasRetainedText?: boolean;
      runId?: typeof endedRun.id | null;
      funnelFailed?: boolean;
      importAttempts?: { revision: string; count: number; transient?: number };
    }) => {
      msgSeq += 1;
      const party = opts.party ?? member;
      const checksum = opts.checksum ?? String(msgSeq).padStart(64, "a");
      let omId: string | null = null;
      if (opts.withRetainedOrderMail) {
        const [om] = await q
          .insert(orderMail)
          .values({
            ledgerPartyId: party.partyId,
            vendorId: opts.vendorId ?? null,
            rawChecksum: opts.orderMailChecksum ?? checksum,
            hasRetainedText: opts.hasRetainedText ?? true,
          })
          .returning({ id: orderMail.id });
        omId = om!.id;
      }
      const row = await insertFieldsFixture(ctx.db, "email", {
        provider: "gmail",
        mailboxId:
          party === member ? "409876543210987654324" : "409876543210987654325",
        messageId: `msg-bkt-${msgSeq}`,
        checksum,
        ledgerPartyId: party.partyId,
        sender: opts.sender ?? "orders@bucket-store.example",
        subject: `Synthetic Bucket Email ${msgSeq}`,
        receivedAt: new Date(DAYTIME_NOW.getTime() - msgSeq * 60_000),
        classification: opts.classification ?? "related",
        status: opts.status,
        attributedVendorId: opts.vendorId ?? null,
        runId: opts.runId ?? null,
      });
      await q
        .update(emailTable)
        .set({
          orderMailId: omId,
          attributedVendorId: opts.vendorId ?? null,
          funnelFailed: opts.funnelFailed ?? false,
          importAttempts: opts.importAttempts ?? null,
        })
        .where(eq(emailTable.id, row.id));
      return { email: row, orderMailId: omId, checksum };
    };

    // --- WAITING on acctMain (5 distinct reasons) ---
    // 1. First admission (pending + retained content, unowned)
    await seedMail({
      vendorId: vendorMain.id,
      status: "pending",
      withRetainedOrderMail: true,
    });
    // 2. Actively researching / live mail_import holder
    await seedMail({
      vendorId: vendorMain.id,
      status: "researching",
      withRetainedOrderMail: true,
      runId: liveHolderRun.id,
    });
    // 3. Changed evidence (Stage 1): ended run attempted old checksum, OrderMail + Email now have new checksum
    const oldChecksum = "b".repeat(64);
    const newChecksum = "c".repeat(64);
    const changed = await seedMail({
      vendorId: vendorMain.id,
      status: "pending",
      checksum: newChecksum,
      withRetainedOrderMail: true,
      orderMailChecksum: newChecksum,
      runId: endedRun.id,
    });
    await q
      .update(runTable)
      .set({
        input: {
          kind: "mail_research",
          selection: "backlog",
          sources: [
            { orderMailId: changed.orderMailId!, checksum: oldChecksum },
          ],
        },
      })
      .where(eq(runTable.id, endedRun.id));
    // 4. Settled wait (Stage 2a): ended run waited on an order that has since arrived
    const waited = await seedMail({
      vendorId: vendorMain.id,
      status: "unsettled",
      withRetainedOrderMail: true,
      runId: endedRun.id,
    });
    await q.insert(runOperation).values({
      runId: endedRun.id,
      operationId: "op-wait-1",
      kind: "target_outcome",
      inputFingerprint: "fp-wait-1",
      state: "completed",
      completedAt: new Date(DAYTIME_NOW.getTime() - 20 * 60_000),
      result: {
        target: {
          entityKind: "email",
          entityId: waited.email.id,
          state: "unresolved",
          targetFingerprint: waited.checksum,
        },
        mailOutcome: {
          id: "outcome-wait-1",
          checksum: waited.checksum,
          judgment: {
            kind: "unresolved",
            category: "missing_evidence",
            waitingOn: {
              kind: "order",
              orderId: "SYN-WAIT-100",
              vendorId: vendorMain.id,
            },
          },
        },
      },
    });
    const arrivedPurchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendorMain.id,
      vendorAccountId: acctMain.id,
      orderId: "SYN-WAIT-100",
      date: "2026-12-04",
    });
    await q
      .update(purchaseTable)
      .set({ createdAt: new Date(DAYTIME_NOW.getTime() - 5 * 60_000) })
      .where(eq(purchaseTable.id, arrivedPurchase.id));
    // 5. Importer capability revision (Stage 3): old skillRevision + agent-gap unresolved outcome
    const outdated = await seedMail({
      vendorId: vendorMain.id,
      status: "unsettled",
      withRetainedOrderMail: true,
      runId: oldSkillRun.id,
    });
    await q.insert(runOperation).values({
      runId: oldSkillRun.id,
      operationId: "op-cap-1",
      kind: "target_outcome",
      inputFingerprint: "fp-cap-1",
      state: "completed",
      completedAt: new Date(DAYTIME_NOW.getTime() - 25 * 60_000),
      result: {
        target: {
          entityKind: "email",
          entityId: outdated.email.id,
          state: "unresolved",
          targetFingerprint: outdated.checksum,
        },
        mailOutcome: {
          id: "outcome-cap-1",
          checksum: outdated.checksum,
          judgment: {
            kind: "unresolved",
            category: "missing_evidence",
          },
        },
      },
    });

    // --- WAITING via Stage 4 verified new sender mapping (on acctNewSender) ---
    const senderEmail = await seedMail({
      vendorId: vendorNewSender.id,
      sender: "orders@newly-mapped.example",
      status: "unsettled",
      withRetainedOrderMail: true,
      runId: endedRun.id,
    });
    await q.insert(runOperation).values({
      runId: endedRun.id,
      operationId: "op-sender-1",
      kind: "target_outcome",
      inputFingerprint: "fp-sender-1",
      state: "completed",
      completedAt: new Date(DAYTIME_NOW.getTime() - 12 * 60_000),
      result: {
        target: {
          entityKind: "email",
          entityId: senderEmail.email.id,
          state: "unresolved",
          targetFingerprint: senderEmail.checksum,
        },
        mailOutcome: {
          id: "outcome-sender-1",
          checksum: senderEmail.checksum,
          judgment: {
            kind: "unresolved",
            category: "unattributed",
          },
        },
      },
    });

    // --- FAILED on acctMain (1) ---
    await seedMail({
      vendorId: vendorMain.id,
      status: "unsettled",
      withRetainedOrderMail: false,
      runId: endedRun.id,
      funnelFailed: true,
    });

    // --- TRIED NO ORDER on acctMain (1): recent unsettled email must NOT be waiting ---
    await seedMail({
      vendorId: vendorMain.id,
      status: "unsettled",
      withRetainedOrderMail: true,
      runId: endedRun.id,
      funnelFailed: false,
    });

    // --- NOT IMPORTABLE on acctMain (3 distinct reasons) ---
    // a. Missing retained content (shell)
    await seedMail({
      vendorId: vendorMain.id,
      status: "pending",
      withRetainedOrderMail: true,
      hasRetainedText: false,
    });
    // b. Attempts exhausted
    const exhaustedChecksum = "d".repeat(64);
    await seedMail({
      vendorId: vendorMain.id,
      status: "pending",
      checksum: exhaustedChecksum,
      withRetainedOrderMail: true,
      importAttempts: { revision: exhaustedChecksum, count: 99 },
    });
    // c. Recently unreadable stored original (`recentlyUnreadable` compares
    // against Postgres `statement_timestamp()`, not fake JS timers).
    const unreadable = await seedMail({
      vendorId: vendorMain.id,
      status: "pending",
      withRetainedOrderMail: true,
    });
    await q.execute(sql`
      INSERT INTO "EmailRetrievalFailure" ("emailId", error, "createdAt")
      VALUES (${unreadable.email.id}::uuid, ${"The stored original could not be read."}, statement_timestamp() - interval '10 minutes')
    `);

    // --- FINISHED statuses: included in the unified population ---
    // completed without a link = triedNoOrder; excluded/deleted = notImportable.
    await seedMail({
      vendorId: vendorFinishedOnly.id,
      sender: "orders@finished-only.example",
      status: "completed",
      withRetainedOrderMail: true,
    });
    await seedMail({
      vendorId: vendorFinishedOnly.id,
      sender: "orders@finished-only.example",
      status: "excluded",
      withRetainedOrderMail: true,
    });
    await seedMail({
      vendorId: vendorFinishedOnly.id,
      sender: "orders@finished-only.example",
      status: "deleted",
      withRetainedOrderMail: true,
    });

    // Finished undecided email: must count as sorted in BOTH sort_retained_mail goal and member row!
    await seedMail({
      vendorId: vendorMain.id,
      status: "excluded",
      classification: "uncertain",
    });

    // --- Member 2: ONLY triedNoOrder emails (never "Queued") ---
    await seedMail({
      party: memberTriedOnly,
      vendorId: vendorMain.id,
      status: "unsettled",
      withRetainedOrderMail: true,
      runId: triedOnlyRun.id,
    });

    vi.spyOn(readCronGateModule, "readCronGate").mockResolvedValue({
      nowMs: DAYTIME_NOW.getTime(),
      quietHoursUntilMs: null,
      gates: [],
      jobs: [],
      activeSlots: {},
      activeSlotHolders: {},
      sweeps: [],
    });

    const overview = await readBackgroundOverview(
      ctx.db,
      member.actor,
      {
        readSources: async () => ({
          data: await readSourcesOverview(
            ctx.db,
            {
              shopGate: async () => ({
                provider: "shop",
                connected: false,
                status: "open",
                retryAt: null,
                streak: 0,
                upstream429Count: 0,
                localDeferralCount: 0,
                lastUpstream429At: null,
                lastErrorDetail: null,
                updatedAt: null,
              }),
              parcelAccount: async () => null,
            },
            DAYTIME_NOW,
          ),
          computedAt: DAYTIME_NOW.toISOString(),
        }),
        readQuality: async () => ({
          data: await readQualityOverview(ctx.db),
          computedAt: DAYTIME_NOW.toISOString(),
        }),
        readPulse: async () => ({ data: null, computedAt: null }),
        readMailSearches: async () => ({
          data: await readMailboxSearches(ctx.db, DAYTIME_NOW),
          computedAt: DAYTIME_NOW.toISOString(),
        }),
        resolveParty: async () => ({
          id: member.partyId,
          shortcode: member.partyShortcode,
        }),
      },
      { now: DAYTIME_NOW, accountLimit: BACKGROUND_ACCOUNT_LIMIT_MAX },
    );

    const data = overview.data!;
    const importGoal = data.goals.find((g) => g.id === "import_order_email")!;
    const mainSource = importGoal.sources.find(
      (s) => s.memberShortcode === member.partyShortcode,
    )!;
    const mainAcctRow = mainSource.accounts.find(
      (a) => a.vendorAccountId === acctMain.shortcode,
    )!;
    expect(mainAcctRow.measures).toEqual({
      kind: "import_mail",
      waiting: 5,
      failed: 1,
      triedNoOrder: 1,
      notImportable: 3,
      lastImportAt: new Date(DAYTIME_NOW.getTime() - 10 * 60_000).toISOString(),
    });
    // Disjoint and complete: sum of the 4 buckets equals account openCount (10).
    const mainMeasures = mainAcctRow.measures;
    if (mainMeasures?.kind !== "import_mail") {
      throw new Error("Expected import_mail measures");
    }
    expect(
      mainMeasures.waiting +
        mainMeasures.failed +
        mainMeasures.triedNoOrder +
        mainMeasures.notImportable,
    ).toBe(10);

    // Verified new sender mapping counted as waiting on acctNewSender.
    const newSenderRow = mainSource.accounts.find(
      (a) => a.vendorAccountId === acctNewSender.shortcode,
    )!;
    expect(newSenderRow.measures).toMatchObject({
      kind: "import_mail",
      waiting: 1,
      failed: 0,
      triedNoOrder: 0,
      notImportable: 0,
    });

    // Account with only finished unlinked emails reconciles as triedNoOrder (completed) + notImportable (excluded/deleted).
    const finishedOnlyRow = mainSource.accounts.find(
      (a) => a.vendorAccountId === acctFinishedOnly.shortcode,
    )!;
    expect(finishedOnlyRow.state).toBe("done");
    expect(finishedOnlyRow.stateLabel).toBe("Tried");
    expect(finishedOnlyRow.measures).toMatchObject({
      kind: "import_mail",
      waiting: 0,
      triedNoOrder: 1,
      failed: 0,
      notImportable: 2,
    });

    // Member source carries distinct import_mail measures and reconciles exactly with goal totals.
    expect(mainSource.measures).toEqual({
      kind: "import_mail",
      waiting: 6,
      triedNoOrder: 2,
      failed: 1,
      notImportable: 5,
      lastImportAt: new Date(DAYTIME_NOW.getTime() - 10 * 60_000).toISOString(),
    });

    // Tried-only member must NOT show "Queued" (neither member nor account row).
    const triedSource = importGoal.sources.find(
      (s) => s.memberShortcode === memberTriedOnly.partyShortcode,
    )!;
    expect(triedSource.state).toBe("done");
    expect(triedSource.stateLabel).not.toBe("Queued");
    expect(triedSource.measures).toEqual({
      kind: "import_mail",
      waiting: 0,
      triedNoOrder: 1,
      failed: 0,
      notImportable: 0,
      lastImportAt: new Date(DAYTIME_NOW.getTime() - 15 * 60_000).toISOString(),
    });
    const triedAcctRow = triedSource.accounts.find(
      (a) => a.vendorAccountId === acctTriedOnly.shortcode,
    )!;
    expect(triedAcctRow.state).toBe("done");
    expect(triedAcctRow.stateLabel).not.toBe("Queued");
    expect(triedAcctRow.measures).toMatchObject({
      kind: "import_mail",
      waiting: 0,
      triedNoOrder: 1,
      failed: 0,
      notImportable: 0,
      lastImportAt: new Date(DAYTIME_NOW.getTime() - 15 * 60_000).toISOString(),
    });

    // Exact goal-to-member-to-account reconciliation and daily fraction unity.
    expect(importGoal.progress).toMatchObject({
      kind: "fraction",
      done: 0,
      total: 15,
    });
    expect(await readImportOrderEmailFraction(ctx.db)).toEqual({
      done: 0,
      total: 15,
    });

    // Sort goal and member rows agree (done = known - waiting, even with finished undecided mail).
    const sortGoal = data.goals.find((g) => g.id === "sort_retained_mail")!;
    const memberSortedSum = sortGoal.sources.reduce(
      (sum, s) =>
        sum + (s.measures?.kind === "sort_mail" ? s.measures.sorted : 0),
      0,
    );
    const memberTotalSum = sortGoal.sources.reduce(
      (sum, s) =>
        sum + (s.measures?.kind === "sort_mail" ? s.measures.total : 0),
      0,
    );
    expect(sortGoal.progress).toMatchObject({
      kind: "fraction",
      done: memberSortedSum,
      total: memberTotalSum,
    });
    expect(memberSortedSum).toBe(memberTotalSum);
    expect(sortGoal.state).toBe("done");
    expect(MAIL_IMPORT_SKILL_REVISION).toBeTruthy();
  });

  it("reconciles 3-way shared senders/products and unassigned records via overlap, handles >100 merchants + unnamed merchant, and records daily progress idempotently", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(DAYTIME_NOW);
    const q = getDb(ctx.db);
    const member = await seedMember(
      ctx.db,
      "recm1",
      "Member Reconcile",
      "509876543210987654325",
    );
    const sharedSender = "orders@three-brands.example";
    const vendors = await Promise.all(
      ["Brand One", "Brand Two", "Brand Three"].map((name) =>
        insertFieldsFixture(ctx.db, "vendor", {
          name: `Synthetic ${name}`,
          orderEmailSenders: [sharedSender],
        }),
      ),
    );
    const accounts = await Promise.all(
      vendors.map((v) =>
        insertFieldsFixture(ctx.db, "vendorAccount", {
          vendorId: v.id,
          ledgerPartyId: member.partyId,
        }),
      ),
    );

    // 1. One unattributed email shared across 3 accounts -> inSeveralRows: 1, extraRowCount: 2.
    //    One unassigned email (unknown sender) -> inNoRow: 1.
    const [om1, om2] = await q
      .insert(orderMail)
      .values([
        {
          ledgerPartyId: member.partyId,
          rawChecksum: "e".repeat(64),
          hasRetainedText: true,
        },
        {
          ledgerPartyId: member.partyId,
          rawChecksum: "f".repeat(64),
          hasRetainedText: true,
        },
      ])
      .returning({ id: orderMail.id });
    const sharedMail = await insertFieldsFixture(ctx.db, "email", {
      provider: "gmail",
      mailboxId: "509876543210987654325",
      messageId: "msg-rec-shared",
      checksum: "e".repeat(64),
      ledgerPartyId: member.partyId,
      sender: sharedSender,
      subject: "Shared 3-way",
      receivedAt: new Date(DAYTIME_NOW.getTime() - 30 * 60_000),
      classification: "related",
      status: "pending",
    });
    const unassignedMail = await insertFieldsFixture(ctx.db, "email", {
      provider: "gmail",
      mailboxId: "509876543210987654325",
      messageId: "msg-rec-unassigned",
      checksum: "f".repeat(64),
      ledgerPartyId: member.partyId,
      sender: "orders@no-vendor-account.example",
      subject: "No account",
      receivedAt: new Date(DAYTIME_NOW.getTime() - 20 * 60_000),
      classification: "related",
      status: "pending",
    });
    await q
      .update(emailTable)
      .set({ orderMailId: om1!.id })
      .where(eq(emailTable.id, sharedMail.id));
    await q
      .update(emailTable)
      .set({ orderMailId: om2!.id })
      .where(eq(emailTable.id, unassignedMail.id));

    // 2. Itemize: 1 assigned gap purchase + 1 unassigned gap purchase (vendorAccountId: null) -> inNoRow: 1.
    const assignedPurchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendors[0]!.id,
      vendorAccountId: accounts[0]!.id,
      date: "2026-12-03",
    });
    const unassignedPurchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendors[0]!.id,
      vendorAccountId: null,
      date: "2026-12-03",
    });
    const purchasesFor3Way = await Promise.all(
      accounts.slice(1).map((acct, idx) =>
        insertFieldsFixture(ctx.db, "purchase", {
          vendorId: vendors[idx + 1]!.id,
          vendorAccountId: acct.id,
          date: "2026-12-03",
        }),
      ),
    );
    await q.insert(qualitySnapshot).values([
      {
        entityId: assignedPurchase.id,
        kind: "purchase",
        rulesVersion: storedEntryFor("purchase").rulesVersion,
        checks: { purchase_itemization: "gap" },
      },
      {
        entityId: unassignedPurchase.id,
        kind: "purchase",
        rulesVersion: storedEntryFor("purchase").rulesVersion,
        checks: { purchase_itemization: "gap" },
      },
    ]);

    // 3. Research: 1 incomplete product bought on all 3 accounts (inSeveralRows: 1, extraRowCount: 2)
    //    + 1 incomplete product with no account (inNoRow: 1).
    const sharedProd = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic 3-Account Product",
    });
    await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Unassigned Product",
    });
    for (const p of [assignedPurchase, ...purchasesFor3Way]) {
      await insertFieldsFixture(ctx.db, "expense", {
        purchaseId: p.id,
        productId: sharedProd.id,
        name: "Synthetic 3-Account Product",
        cost: 500n,
        costType: "materials",
        lineKind: "principal",
        date: "2026-12-03",
      });
    }

    // 4. Charges: 105 distinct unmatched merchants (103 named + 1 unnamed "" + 1 matching known vendor
    //    with a soft-deleted purchase allocation so it MUST still count as unmatched!).
    const finAccount = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic Card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: member.partyId,
    });
    for (let i = 1; i <= 103; i++) {
      await seedBankTransaction(ctx.db, {
        accountId: finAccount.id,
        kind: "purchase",
        status: "posted",
        transactionDate: "2026-12-03",
        postedDate: "2026-12-03",
        merchant: `Synthetic Merchant ${String(i).padStart(3, "0")}`,
        amount: BigInt(i * 100),
      });
    }
    await seedBankTransaction(ctx.db, {
      accountId: finAccount.id,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-12-03",
      postedDate: "2026-12-03",
      merchant: "   ",
      amount: 99999n,
    });
    const deletedPurchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendors[0]!.id,
      vendorAccountId: accounts[0]!.id,
      date: "2026-12-03",
    });
    await q
      .update(purchaseTable)
      .set({ deletedAt: DAYTIME_NOW })
      .where(eq(purchaseTable.id, deletedPurchase.id));
    const chargeWithDeletedPurchase = await seedBankTransaction(ctx.db, {
      accountId: finAccount.id,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-12-03",
      postedDate: "2026-12-03",
      merchant: `  ${vendors[0]!.name}  `,
      amount: 88888n,
    });
    await q.insert(financialTransactionAllocation).values({
      transactionId: chargeWithDeletedPurchase.id,
      purchaseId: deletedPurchase.id,
      amountMinor: 88888n,
    });

    // 5. Daily progress: missing inputs write nothing; same-day upsert is idempotent;
    //    5+ days over 7+ days produces trend with estimatedFinishDay.
    expect(await upsertDailyGoalProgress(ctx.db, {}, DAYTIME_NOW)).toEqual([]);
    const beforeRows = await q.select().from(goalProgressDay);
    expect(beforeRows).toHaveLength(0);

    // Seed 4 prior saved days for `match_payments` showing steady net open drop (200 -> 140 -> 105).
    await q.insert(goalProgressDay).values([
      { goalId: "match_payments", day: "2026-11-26", done: 0, total: 185 },
      { goalId: "match_payments", day: "2026-11-28", done: 20, total: 185 },
      { goalId: "match_payments", day: "2026-11-30", done: 40, total: 185 },
      { goalId: "match_payments", day: "2026-12-02", done: 60, total: 185 },
    ]);
    const firstWrite = await recordDailyGoalProgress(ctx.db, DAYTIME_NOW);
    const secondWrite = await recordDailyGoalProgress(ctx.db, DAYTIME_NOW);
    expect(firstWrite.length).toBeGreaterThanOrEqual(7);
    expect(secondWrite).toEqual(firstWrite);
    const todayRows = await q
      .select()
      .from(goalProgressDay)
      .where(eq(goalProgressDay.day, "2026-12-04"));
    expect(todayRows).toHaveLength(firstWrite.length);

    vi.spyOn(readCronGateModule, "readCronGate").mockResolvedValue({
      nowMs: DAYTIME_NOW.getTime(),
      quietHoursUntilMs: null,
      gates: [],
      jobs: [],
      activeSlots: {},
      activeSlotHolders: {},
      sweeps: [],
    });

    const ports = {
      readSources: async () => ({
        data: await readSourcesOverview(
          ctx.db,
          {
            shopGate: async () => ({
              provider: "shop",
              connected: false,
              status: "open",
              retryAt: null,
              streak: 0,
              upstream429Count: 0,
              localDeferralCount: 0,
              lastUpstream429At: null,
              lastErrorDetail: null,
              updatedAt: null,
            }),
            parcelAccount: async () => null,
          },
          DAYTIME_NOW,
        ),
        computedAt: DAYTIME_NOW.toISOString(),
      }),
      readQuality: async () => ({
        data: await readQualityOverview(ctx.db),
        computedAt: DAYTIME_NOW.toISOString(),
      }),
      readPulse: async () => ({ data: null, computedAt: null }),
      readMailSearches: async () => ({
        data: await readMailboxSearches(ctx.db, DAYTIME_NOW),
        computedAt: DAYTIME_NOW.toISOString(),
      }),
      resolveParty: async () => ({
        id: member.partyId,
        shortcode: member.partyShortcode,
      }),
    };

    const fullOverview = await readBackgroundOverview(
      ctx.db,
      member.actor,
      ports,
      { now: DAYTIME_NOW, accountLimit: BACKGROUND_ACCOUNT_LIMIT_MAX },
    );
    const defaultOverview = await readBackgroundOverview(
      ctx.db,
      member.actor,
      ports,
      { now: DAYTIME_NOW },
    );
    const data = fullOverview.data!;

    // Import reconciliation: 3 rows of 1 each - extraRowCount(2) + inNoRow(1) = 2 distinct emails.
    const importSrc = data.goals
      .find((g) => g.id === "import_order_email")!
      .sources.find((s) => s.memberShortcode === member.partyShortcode)!;
    expect(importSrc.overlap).toEqual({
      inSeveralRows: 1,
      extraRowCount: 2,
      inNoRow: 1,
    });
    const importRowSum = importSrc.accounts.reduce(
      (sum, a) =>
        sum +
        (a.measures?.kind === "import_mail"
          ? a.measures.waiting +
            a.measures.triedNoOrder +
            a.measures.failed +
            a.measures.notImportable
          : 0),
      0,
    );
    expect(
      importRowSum -
        importSrc.overlap!.extraRowCount +
        importSrc.overlap!.inNoRow,
    ).toBe(2);

    // Itemize reconciliation: sum(missing) + inNoRow === goal open (2).
    const itemizeGoal = data.goals.find((g) => g.id === "itemize_purchases")!;
    const itemizeSrc = itemizeGoal.sources[0]!;
    expect(itemizeSrc.overlap).toEqual({
      inSeveralRows: 0,
      extraRowCount: 0,
      inNoRow: 1,
    });
    const itemizeMissingSum = itemizeSrc.accounts.reduce(
      (sum, a) =>
        sum + (a.measures?.kind === "itemize" ? a.measures.missing : 0),
      0,
    );
    expect(itemizeMissingSum + itemizeSrc.overlap!.inNoRow).toBe(2);

    // Research reconciliation: 3 rows of 1 left each - extraRowCount(2) + inNoRow(1) === 2 incomplete products.
    const researchGoal = data.goals.find((g) => g.id === "research_products")!;
    const researchSrc = researchGoal.sources[0]!;
    expect(researchSrc.overlap).toEqual({
      inSeveralRows: 1,
      extraRowCount: 2,
      inNoRow: 1,
    });
    const researchLeftSum = researchSrc.accounts.reduce(
      (sum, a) => sum + (a.measures?.kind === "research" ? a.measures.left : 0),
      0,
    );
    expect(
      researchLeftSum -
        researchSrc.overlap!.extraRowCount +
        researchSrc.overlap!.inNoRow,
    ).toBe(2);

    // Match payments: >100 merchants (105 total), default slices to 10, max returns all 105,
    // unnamed merchant has `merchant: null`, deleted-purchase allocation counts as unmatched.
    const paymentsGoal = data.goals.find((g) => g.id === "match_payments")!;
    expect(paymentsGoal.progress).toMatchObject({
      kind: "fraction",
      done: 0,
      total: 105,
    });
    const paymentsSrc = paymentsGoal.sources[0]!;
    expect(paymentsSrc.accounts).toHaveLength(105);
    expect(paymentsSrc.accountsTotal).toBe(105);
    expect(paymentsSrc.accountsTruncated).toBe(false);
    const totalChargesInRows = paymentsSrc.accounts.reduce(
      (sum, a) =>
        sum + (a.measures?.kind === "charges" ? a.measures.charges : 0),
      0,
    );
    expect(totalChargesInRows + (paymentsSrc.overlap?.inNoRow ?? 0)).toBe(105);
    const unnamedRow = paymentsSrc.accounts.find(
      (a) => a.measures?.kind === "charges" && a.measures.merchant === null,
    );
    expect(unnamedRow).toBeDefined();
    expect(unnamedRow?.label).toBe("Unknown merchant");
    const knownVendorRow = paymentsSrc.accounts.find(
      (a) => a.vendorId === vendors[0]!.shortcode,
    );
    expect(knownVendorRow?.measures).toEqual({
      kind: "charges",
      charges: 1,
      totalCents: 88888,
      merchant: vendors[0]!.name,
    });

    const defaultPaymentsSrc = defaultOverview.data!.goals.find(
      (g) => g.id === "match_payments",
    )!.sources[0]!;
    expect(defaultPaymentsSrc.accounts).toHaveLength(10);
    expect(defaultPaymentsSrc.accountsTotal).toBe(105);
    expect(defaultPaymentsSrc.accountsTruncated).toBe(true);

    // Daily progress recorded matches live overview fractions and feeds `trend`.
    const recordedMatches = firstWrite.map((saved) => {
      const g = data.goals.find((goal) => goal.id === saved.goalId)!;
      if (g.progress.kind !== "fraction") {
        throw new Error(`Expected fraction progress for ${saved.goalId}`);
      }
      return { goalId: g.id, done: g.progress.done, total: g.progress.total };
    });
    expect(recordedMatches).toEqual(
      firstWrite.map(({ goalId, done, total }) => ({ goalId, done, total })),
    );
    expect(paymentsGoal.trend).not.toBeNull();
    expect(paymentsGoal.trend?.points).toHaveLength(5);
    expect(paymentsGoal.trend?.estimatedFinishDay).not.toBeNull();

    // Verify bucket context + query plan helper compiles and runs cleanly.
    const bucketCtx = await loadMailImportBucketContext(ctx.db, [
      emailLinkState.enum.none,
      emailLinkState.enum.suggested,
      emailLinkState.enum.dismissed,
      emailLinkState.enum.distinct,
    ]);
    const bucketPlan = await q.execute<{ "QUERY PLAN": { Plan: PlanNode }[] }>(
      sql`EXPLAIN (FORMAT JSON) ${buildUnlinkedMailAccountsSql(10, bucketCtx)}`,
    );
    expect(bucketPlan.rows[0]?.["QUERY PLAN"][0]?.Plan).toBeDefined();
  });

  it("reconciles live itemize/research totals against stale quality, counts distinct latest-failed incomplete products, projects itemize repair row states, prefers consistent stored merchantVendorId with trimTextSql, preserves saved progress on malformed mailbox coverage, and runs daily_goal_progress idempotently", async () => {
    // Use the fixture's daytime for both the quiet-hours gate and the progress day.
    vi.stubGlobal(Symbol.for("cubby.test.admission-clock-offset"), 0);
    vi.useFakeTimers({ toFake: ["Date"], now: DAYTIME_NOW });
    const q = getDb(ctx.db);
    const memberA = await seedMember(
      ctx.db,
      "rfma1",
      "Member Review A",
      "609876543210987654321",
    );
    const memberB = await seedMember(
      ctx.db,
      "rfmb2",
      "Member Review B",
      "609876543210987654322",
    );
    await setHistoricalMailImport(ctx.db, true);

    const [
      vendorRun,
      vendorStall,
      vendorFail,
      vendorCleared,
      vendorNameMatch,
      vendorOther,
    ] = await Promise.all([
      insertFieldsFixture(ctx.db, "vendor", { name: "Synthetic Repair Run" }),
      insertFieldsFixture(ctx.db, "vendor", { name: "Synthetic Repair Stall" }),
      insertFieldsFixture(ctx.db, "vendor", { name: "Synthetic Repair Fail" }),
      insertFieldsFixture(ctx.db, "vendor", {
        name: "Synthetic Repair Cleared",
      }),
      insertFieldsFixture(ctx.db, "vendor", {
        name: "Synthetic Unique Store",
      }),
      insertFieldsFixture(ctx.db, "vendor", { name: "Synthetic Alt Vendor" }),
    ]);

    const [acctRun, acctStall, acctFail, acctCleared] = await Promise.all([
      insertFieldsFixture(ctx.db, "vendorAccount", {
        vendorId: vendorRun.id,
        ledgerPartyId: memberA.partyId,
      }),
      insertFieldsFixture(ctx.db, "vendorAccount", {
        vendorId: vendorStall.id,
        ledgerPartyId: memberA.partyId,
      }),
      insertFieldsFixture(ctx.db, "vendorAccount", {
        vendorId: vendorFail.id,
        ledgerPartyId: memberA.partyId,
      }),
      insertFieldsFixture(ctx.db, "vendorAccount", {
        vendorId: vendorCleared.id,
        ledgerPartyId: memberA.partyId,
      }),
    ]);

    // 1. Itemize purchases: 4 accounts each with 1 gap purchase + 1 unassigned gap + 1 passed purchase
    //    -> live totals: total=6, open=5, done=1, inNoRow=1; sum(rows open)=4; 4 + 1 = 5.
    const [pRun, pStall, pFail, pCleared, pUnassigned, pDone] =
      await Promise.all([
        insertFieldsFixture(ctx.db, "purchase", {
          vendorId: vendorRun.id,
          vendorAccountId: acctRun.id,
          date: "2026-12-03",
        }),
        insertFieldsFixture(ctx.db, "purchase", {
          vendorId: vendorStall.id,
          vendorAccountId: acctStall.id,
          date: "2026-12-03",
        }),
        insertFieldsFixture(ctx.db, "purchase", {
          vendorId: vendorFail.id,
          vendorAccountId: acctFail.id,
          date: "2026-12-03",
        }),
        insertFieldsFixture(ctx.db, "purchase", {
          vendorId: vendorCleared.id,
          vendorAccountId: acctCleared.id,
          date: "2026-12-03",
        }),
        insertFieldsFixture(ctx.db, "purchase", {
          vendorId: vendorRun.id,
          vendorAccountId: null,
          date: "2026-12-03",
        }),
        insertFieldsFixture(ctx.db, "purchase", {
          vendorId: vendorRun.id,
          vendorAccountId: acctRun.id,
          date: "2026-12-03",
        }),
      ]);
    const purchaseRulesVersion = storedEntryFor("purchase").rulesVersion;
    await q.insert(qualitySnapshot).values([
      {
        entityId: pRun.id,
        kind: "purchase",
        rulesVersion: purchaseRulesVersion,
        checks: { purchase_itemization: "gap" },
      },
      {
        entityId: pStall.id,
        kind: "purchase",
        rulesVersion: purchaseRulesVersion,
        checks: { purchase_itemization: "gap" },
      },
      {
        entityId: pFail.id,
        kind: "purchase",
        rulesVersion: purchaseRulesVersion,
        checks: { purchase_itemization: "gap" },
      },
      {
        entityId: pCleared.id,
        kind: "purchase",
        rulesVersion: purchaseRulesVersion,
        checks: { purchase_itemization: "gap" },
      },
      {
        entityId: pUnassigned.id,
        kind: "purchase",
        rulesVersion: purchaseRulesVersion,
        checks: { purchase_itemization: "gap" },
      },
      {
        entityId: pDone.id,
        kind: "purchase",
        rulesVersion: purchaseRulesVersion,
        checks: { purchase_itemization: "pass" },
      },
    ]);

    // Itemize repair runs for the 4 accounts (Fix 3):
    const repairBase = {
      purpose: "purchase_repair" as const,
      trigger: "scheduled" as const,
      cause: "scheduled" as const,
      actorUserId: memberA.userId,
      actorName: "Member Review A",
      actorEmail: "rfma1@example.test",
      actorLedgerPartyShortcode: memberA.partyShortcode,
      actorLedgerPartyName: "Member Review A",
      actorLedgerPartyKind: "member" as const,
      coordinatorModel: coordinatorModelFor("purchase_repair"),
      ledgerPartyId: memberA.partyId,
    };
    // Account 1: active running (fresh heartbeat) -> Repairing.
    await insertFieldsFixture(ctx.db, "run", {
      ...repairBase,
      status: "running",
      vendorId: vendorRun.id,
      vendorAccountId: acctRun.id,
      startedAt: new Date(DAYTIME_NOW.getTime() - 2 * 60_000),
      updatedAt: new Date(DAYTIME_NOW.getTime() - 30_000),
      input: fromPartial({
        kind: "purchase_repair",
        targetKind: "vendor_account",
        vendorAccountId: acctRun.id,
      }),
    });
    // Account 2: active running but stalled (stale updatedAt > 20m ago) -> paused / Stalled.
    await insertFieldsFixture(ctx.db, "run", {
      ...repairBase,
      status: "running",
      vendorId: vendorStall.id,
      vendorAccountId: acctStall.id,
      startedAt: new Date(DAYTIME_NOW.getTime() - 45 * 60_000),
      updatedAt: new Date(DAYTIME_NOW.getTime() - 40 * 60_000),
      input: fromPartial({
        kind: "purchase_repair",
        targetKind: "vendor_account",
        vendorAccountId: acctStall.id,
      }),
    });
    // Account 3: earlier completed, then newer failed -> failed / Failed.
    await insertFieldsFixture(ctx.db, "run", {
      ...repairBase,
      status: "completed",
      vendorId: vendorFail.id,
      vendorAccountId: acctFail.id,
      startedAt: new Date(DAYTIME_NOW.getTime() - 60 * 60_000),
      endedAt: new Date(DAYTIME_NOW.getTime() - 55 * 60_000),
      updatedAt: new Date(DAYTIME_NOW.getTime() - 55 * 60_000),
      input: fromPartial({
        kind: "purchase_repair",
        targetKind: "vendor_account",
        vendorAccountId: acctFail.id,
      }),
    });
    await insertFieldsFixture(ctx.db, "run", {
      ...repairBase,
      status: "failed",
      vendorId: vendorFail.id,
      vendorAccountId: acctFail.id,
      startedAt: new Date(DAYTIME_NOW.getTime() - 20 * 60_000),
      endedAt: new Date(DAYTIME_NOW.getTime() - 18 * 60_000),
      updatedAt: new Date(DAYTIME_NOW.getTime() - 18 * 60_000),
      input: fromPartial({
        kind: "purchase_repair",
        targetKind: "vendor_account",
        vendorAccountId: acctFail.id,
      }),
    });
    // Account 4: earlier failed, then newer completed -> waiting (cleared).
    await insertFieldsFixture(ctx.db, "run", {
      ...repairBase,
      status: "failed",
      vendorId: vendorCleared.id,
      vendorAccountId: acctCleared.id,
      startedAt: new Date(DAYTIME_NOW.getTime() - 60 * 60_000),
      endedAt: new Date(DAYTIME_NOW.getTime() - 55 * 60_000),
      updatedAt: new Date(DAYTIME_NOW.getTime() - 55 * 60_000),
      input: fromPartial({
        kind: "purchase_repair",
        targetKind: "vendor_account",
        vendorAccountId: acctCleared.id,
      }),
    });
    await insertFieldsFixture(ctx.db, "run", {
      ...repairBase,
      status: "completed",
      vendorId: vendorCleared.id,
      vendorAccountId: acctCleared.id,
      startedAt: new Date(DAYTIME_NOW.getTime() - 15 * 60_000),
      endedAt: new Date(DAYTIME_NOW.getTime() - 10 * 60_000),
      updatedAt: new Date(DAYTIME_NOW.getTime() - 10 * 60_000),
      input: fromPartial({
        kind: "purchase_repair",
        targetKind: "vendor_account",
        vendorAccountId: acctCleared.id,
      }),
    });

    // 2. Research products (Fix 2):
    //    - prodMultiFail (incomplete, bought on acctRun): 2 failed commands -> counts as 1 distinct product.
    //    - prodCleared (incomplete, bought on acctRun): failed then usable completed -> cleared (0).
    //    - prodChallenge (incomplete, bought on acctRun): failed then completed with challenge -> still failed (1).
    //    - prodComplete (complete, bought on acctRun): failed command -> excluded because complete (0).
    //    - prodUnbought (incomplete, NOT bought on acctRun): failed command referencing acctRun -> excluded (0).
    const [
      prodMultiFail,
      prodCleared,
      prodChallenge,
      prodComplete,
      prodUnbought,
    ] = await Promise.all([
      insertFieldsFixture(ctx.db, "product", {
        name: "Synthetic Multi-Fail Product",
      }),
      insertFieldsFixture(ctx.db, "product", {
        name: "Synthetic Cleared Product",
      }),
      insertFieldsFixture(ctx.db, "product", {
        name: "Synthetic Challenge Product",
      }),
      insertFieldsFixture(ctx.db, "product", {
        name: "Synthetic Complete Product",
      }),
      insertFieldsFixture(ctx.db, "product", {
        name: "Synthetic Unbought Product",
      }),
    ]);
    const allPassProductChecks = Object.fromEntries(
      dataChecksByEntity.product.options.map((check) => [
        check,
        "pass" as const,
      ]),
    );
    await q.insert(qualitySnapshot).values({
      entityId: prodComplete.id,
      kind: "product",
      rulesVersion: storedEntryFor("product").rulesVersion,
      checks: allPassProductChecks,
    });
    for (const prod of [
      prodMultiFail,
      prodCleared,
      prodChallenge,
      prodComplete,
    ]) {
      await insertFieldsFixture(ctx.db, "expense", {
        purchaseId: pRun.id,
        productId: prod.id,
        name: prod.name,
        cost: 500n,
        costType: "materials",
        lineKind: "principal",
        date: "2026-12-03",
      });
    }
    const seedProductRun = (productId: string, minutesAgo: number) =>
      insertFieldsFixture(ctx.db, "run", {
        purpose: "product_enrichment",
        trigger: "scheduled",
        cause: "scheduled",
        status: "completed",
        actorUserId: memberA.userId,
        actorName: "Member Review A",
        actorEmail: "rfma1@example.test",
        actorLedgerPartyShortcode: memberA.partyShortcode,
        actorLedgerPartyName: "Member Review A",
        actorLedgerPartyKind: "member",
        coordinatorModel: "synthetic-model",
        ledgerPartyId: memberA.partyId,
        vendorId: vendorRun.id,
        vendorAccountId: acctRun.id,
        startedAt: new Date(DAYTIME_NOW.getTime() - minutesAgo * 60_000),
        endedAt: new Date(DAYTIME_NOW.getTime() - (minutesAgo - 1) * 60_000),
        updatedAt: new Date(DAYTIME_NOW.getTime() - (minutesAgo - 1) * 60_000),
        input: fromPartial({
          kind: CAPTURE_PRODUCT_KIND,
          productId,
        }),
      });
    const [runMultiFail, runCleared, runChallenge, runComplete, runUnbought] =
      await Promise.all([
        seedProductRun(prodMultiFail.id, 30),
        seedProductRun(prodCleared.id, 28),
        seedProductRun(prodChallenge.id, 26),
        seedProductRun(prodComplete.id, 24),
        seedProductRun(prodUnbought.id, 22),
      ]);
    const okObservation = {
      url: "https://repair-run.example/item/1",
      finalUrl: "https://repair-run.example/item/1",
      origin: "https://repair-run.example",
      title: "Synthetic Item",
      kind: "product" as const,
      headings: ["Synthetic Item"],
      text: "Synthetic Item",
      tables: [],
      identifiers: {},
      links: [],
      images: [],
      challenge: { detected: false },
      truncated: false,
      observedAt: new Date(DAYTIME_NOW.getTime() - 5 * 60_000).toISOString(),
    };
    await q.insert(browserAgentCommand).values([
      {
        runId: runMultiFail.id,
        ledgerPartyId: memberA.partyId,
        userId: memberA.userId,
        generation: "gen-mf-1",
        piTaskId: "task-mf-1",
        kind: "read",
        url: "https://repair-run.example/item/mf-1",
        expectedHost: "repair-run.example",
        status: "failed",
        errorCode: "timeout",
        expiresAt: new Date(DAYTIME_NOW.getTime() + 60_000),
        completedAt: new Date(DAYTIME_NOW.getTime() - 25 * 60_000),
      },
      {
        runId: runMultiFail.id,
        ledgerPartyId: memberA.partyId,
        userId: memberA.userId,
        generation: "gen-mf-2",
        piTaskId: "task-mf-2",
        kind: "read",
        url: "https://repair-run.example/item/mf-2",
        expectedHost: "repair-run.example",
        status: "failed",
        errorCode: "timeout",
        expiresAt: new Date(DAYTIME_NOW.getTime() + 60_000),
        completedAt: new Date(DAYTIME_NOW.getTime() - 20 * 60_000),
      },
      {
        runId: runCleared.id,
        ledgerPartyId: memberA.partyId,
        userId: memberA.userId,
        generation: "gen-cl-1",
        piTaskId: "task-cl-1",
        kind: "read",
        url: "https://repair-run.example/item/cl-1",
        expectedHost: "repair-run.example",
        status: "failed",
        errorCode: "timeout",
        expiresAt: new Date(DAYTIME_NOW.getTime() + 60_000),
        completedAt: new Date(DAYTIME_NOW.getTime() - 18 * 60_000),
      },
      {
        runId: runCleared.id,
        ledgerPartyId: memberA.partyId,
        userId: memberA.userId,
        generation: "gen-cl-2",
        piTaskId: "task-cl-2",
        kind: "read",
        url: "https://repair-run.example/item/cl-2",
        expectedHost: "repair-run.example",
        status: "completed",
        observation: okObservation,
        expiresAt: new Date(DAYTIME_NOW.getTime() + 60_000),
        completedAt: new Date(DAYTIME_NOW.getTime() - 10 * 60_000),
      },
      {
        runId: runChallenge.id,
        ledgerPartyId: memberA.partyId,
        userId: memberA.userId,
        generation: "gen-ch-1",
        piTaskId: "task-ch-1",
        kind: "read",
        url: "https://repair-run.example/item/ch-1",
        expectedHost: "repair-run.example",
        status: "failed",
        errorCode: "timeout",
        expiresAt: new Date(DAYTIME_NOW.getTime() + 60_000),
        completedAt: new Date(DAYTIME_NOW.getTime() - 16 * 60_000),
      },
      {
        runId: runChallenge.id,
        ledgerPartyId: memberA.partyId,
        userId: memberA.userId,
        generation: "gen-ch-2",
        piTaskId: "task-ch-2",
        kind: "read",
        url: "https://repair-run.example/item/ch-2",
        expectedHost: "repair-run.example",
        status: "completed",
        observation: {
          ...okObservation,
          challenge: { detected: true, reason: "captcha" as const },
        },
        expiresAt: new Date(DAYTIME_NOW.getTime() + 60_000),
        completedAt: new Date(DAYTIME_NOW.getTime() - 8 * 60_000),
      },
      {
        runId: runComplete.id,
        ledgerPartyId: memberA.partyId,
        userId: memberA.userId,
        generation: "gen-co-1",
        piTaskId: "task-co-1",
        kind: "read",
        url: "https://repair-run.example/item/co-1",
        expectedHost: "repair-run.example",
        status: "failed",
        errorCode: "timeout",
        expiresAt: new Date(DAYTIME_NOW.getTime() + 60_000),
        completedAt: new Date(DAYTIME_NOW.getTime() - 14 * 60_000),
      },
      {
        runId: runUnbought.id,
        ledgerPartyId: memberA.partyId,
        userId: memberA.userId,
        generation: "gen-ub-1",
        piTaskId: "task-ub-1",
        kind: "read",
        url: "https://repair-run.example/item/ub-1",
        expectedHost: "repair-run.example",
        status: "failed",
        errorCode: "timeout",
        expiresAt: new Date(DAYTIME_NOW.getTime() + 60_000),
        completedAt: new Date(DAYTIME_NOW.getTime() - 12 * 60_000),
      },
    ]);

    // 3. Payment merchant trimming (Fix 4) + consistent stored merchantVendorId (Fix 5):
    const finAcct = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic Review Card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: memberA.partyId,
    });
    // Consistent stored merchantVendorId across a tab/newline-padded group (one set, one null).
    const storedTx1 = await seedBankTransaction(ctx.db, {
      accountId: finAcct.id,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-12-03",
      postedDate: "2026-12-03",
      merchant: "\tCORNER CAFE POS #9\n",
      amount: 1500n,
    });
    await seedBankTransaction(ctx.db, {
      accountId: finAcct.id,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-12-03",
      postedDate: "2026-12-03",
      merchant: "CORNER CAFE POS #9",
      amount: 2500n,
    });
    await q
      .update(financialTransaction)
      .set({ merchantVendorId: vendorRun.id })
      .where(eq(financialTransaction.id, storedTx1.id));

    // Conflicting stored merchantVendorId on a group whose text matches vendorNameMatch -> falls back to unique name match.
    const conflictTx1 = await seedBankTransaction(ctx.db, {
      accountId: finAcct.id,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-12-03",
      postedDate: "2026-12-03",
      merchant: `  ${vendorNameMatch.name}\t`,
      amount: 1000n,
    });
    const conflictTx2 = await seedBankTransaction(ctx.db, {
      accountId: finAcct.id,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-12-03",
      postedDate: "2026-12-03",
      merchant: vendorNameMatch.name,
      amount: 1200n,
    });
    await q
      .update(financialTransaction)
      .set({ merchantVendorId: vendorRun.id })
      .where(eq(financialTransaction.id, conflictTx1.id));
    await q
      .update(financialTransaction)
      .set({ merchantVendorId: vendorOther.id })
      .where(eq(financialTransaction.id, conflictTx2.id));

    // Tab/newline whitespace-only merchant collapses into merchant: null.
    await seedBankTransaction(ctx.db, {
      accountId: finAcct.id,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-12-03",
      postedDate: "2026-12-03",
      merchant: " \t\n ",
      amount: 900n,
    });

    // 4. Malformed mailbox coverage (Fix 7):
    //    Seed a good saved point for today, then write malformed JSON to Member A's MailboxCursor.coverage.
    await q.insert(goalProgressDay).values({
      goalId: "find_old_order_email",
      day: "2026-12-04",
      done: 5,
      total: 10,
      recordedAt: new Date(DAYTIME_NOW.getTime() - 60_000),
    });
    await q.insert(mailboxCursor).values({
      ledgerPartyId: memberA.partyId,
      provider: "gmail",
      mailboxId: "609876543210987654321",
      coverage: { broken: "not-a-valid-coverage-object" } as never,
    });

    const searchedMailboxes = await readMailboxSearches(ctx.db, DAYTIME_NOW);
    const mbA = searchedMailboxes.find(
      (m) => m.memberShortcode === memberA.partyShortcode,
    );
    const mbB = searchedMailboxes.find(
      (m) => m.memberShortcode === memberB.partyShortcode,
    );
    expect(mbA?.coverageInvalid).toBe(true);
    // Absent coverage (no cursor row for memberB) is NOT invalid.
    expect(mbB?.coverageInvalid).toBeUndefined();

    // Fix 6 + Fix 7: execute daily_goal_progress twice (idempotent), preserving saved find_old_order_email (5/10).
    await executeBackgroundJobV4(ctx.db, {
      version: 4,
      kind: "daily_goal_progress",
    });
    await executeBackgroundJobV4(ctx.db, {
      version: 4,
      kind: "daily_goal_progress",
    });
    const savedToday = await q
      .select()
      .from(goalProgressDay)
      .where(eq(goalProgressDay.day, "2026-12-04"));
    const savedByGoal = new Map(savedToday.map((r) => [r.goalId, r]));
    expect(savedByGoal.get("find_old_order_email")).toMatchObject({
      done: 5,
      total: 10,
    });
    expect(savedByGoal.get("itemize_purchases")).toMatchObject({
      done: 1,
      total: 6,
    });
    expect(savedByGoal.get("research_products")).toMatchObject({
      done: 1,
      total: 5,
    });

    vi.spyOn(readCronGateModule, "readCronGate").mockResolvedValue({
      nowMs: DAYTIME_NOW.getTime(),
      quietHoursUntilMs: null,
      gates: [],
      jobs: [],
      activeSlots: {},
      activeSlotHolders: {},
      sweeps: [],
    });

    // Deliberately stale quality snapshot (Fix 1): says 0 open purchases & 0 incomplete products
    // while live DB has 5 open purchases & 4 incomplete products.
    const staleQuality = await readQualityOverview(ctx.db);
    const staleQualityModified = {
      ...staleQuality,
      entityScorecard: staleQuality.entityScorecard.map((entry) =>
        entry.entityType === "purchase"
          ? {
              ...entry,
              unassessed: 2,
              checkCounts: {
                ...entry.checkCounts,
                purchase_itemization: { open: 0, applicable: 99 },
              },
            }
          : entry.entityType === "product"
            ? {
                ...entry,
                totalRecords: 99,
                completeRecords: 99,
                unassessed: 0,
              }
            : entry,
      ),
    };
    const ports = {
      readSources: async () => ({
        data: await readSourcesOverview(
          ctx.db,
          {
            shopGate: async () => ({
              provider: "shop",
              connected: false,
              status: "open",
              retryAt: null,
              streak: 0,
              upstream429Count: 0,
              localDeferralCount: 0,
              lastUpstream429At: null,
              lastErrorDetail: null,
              updatedAt: null,
            }),
            parcelAccount: async () => null,
          },
          DAYTIME_NOW,
        ),
        computedAt: DAYTIME_NOW.toISOString(),
      }),
      readQuality: async () => ({
        data: staleQualityModified,
        computedAt: DAYTIME_NOW.toISOString(),
      }),
      readPulse: async () => ({ data: null, computedAt: null }),
      readMailSearches: async () => ({
        data: searchedMailboxes,
        computedAt: DAYTIME_NOW.toISOString(),
      }),
      resolveParty: async () => ({
        id: memberA.partyId,
        shortcode: memberA.partyShortcode,
      }),
    };

    const overviewA = await readBackgroundOverview(
      ctx.db,
      memberA.actor,
      ports,
      {
        now: DAYTIME_NOW,
        accountLimit: BACKGROUND_ACCOUNT_LIMIT_MAX,
      },
    );
    const dataA = overviewA.data!;

    // Fix 1: itemize_purchases matches live totals (1/6, 5 open) and reconciles exactly, ignoring stale 99/99 scorecard.
    const itemizeGoal = dataA.goals.find((g) => g.id === "itemize_purchases")!;
    expect(itemizeGoal.progress).toMatchObject({
      kind: "fraction",
      done: 1,
      total: 6,
    });
    expect(itemizeGoal.state).toBe("running");
    expect(itemizeGoal.reason).toContain("5 of 6");
    expect(itemizeGoal.progress.detail).toContain("2 unassessed");
    const itemizeSrc = itemizeGoal.sources[0]!;
    const itemizeOpenSum = itemizeSrc.accounts.reduce(
      (sum, a) =>
        sum + (a.measures?.kind === "itemize" ? a.measures.missing : 0),
      0,
    );
    expect(
      itemizeOpenSum -
        (itemizeSrc.overlap?.extraRowCount ?? 0) +
        (itemizeSrc.overlap?.inNoRow ?? 0),
    ).toBe(5);

    // Fix 3: Itemize row statuses for Member A.
    const itemizeAcctById = new Map(
      itemizeSrc.accounts.map((a) => [a.vendorAccountId, a]),
    );
    expect(itemizeAcctById.get(acctRun.shortcode)).toMatchObject({
      state: "running",
      stateLabel: "Repairing",
    });
    expect(itemizeAcctById.get(acctStall.shortcode)).toMatchObject({
      state: "paused",
      stateLabel: "Stalled",
    });
    expect(itemizeAcctById.get(acctFail.shortcode)).toMatchObject({
      state: "failed",
      stateLabel: "Failed",
    });
    expect(itemizeAcctById.get(acctCleared.shortcode)).toMatchObject({
      state: "waiting",
    });

    // Fix 1 & 2: research_products matches live totals (1/5, 4 open), reconciles exactly, and failed === 2
    // (prodMultiFail + prodChallenge; prodCleared cleared, prodComplete excluded, prodUnbought excluded).
    const researchGoal = dataA.goals.find((g) => g.id === "research_products")!;
    expect(researchGoal.progress).toMatchObject({
      kind: "fraction",
      done: 1,
      total: 5,
    });
    expect(researchGoal.sources[0]?.progress).toMatchObject({
      kind: "count",
      value: 4,
    });
    const researchSrc = researchGoal.sources[0]!;
    const researchOpenSum = researchSrc.accounts.reduce(
      (sum, a) => sum + (a.measures?.kind === "research" ? a.measures.left : 0),
      0,
    );
    expect(
      researchOpenSum -
        (researchSrc.overlap?.extraRowCount ?? 0) +
        (researchSrc.overlap?.inNoRow ?? 0),
    ).toBe(4);
    expect(
      researchSrc.accounts.find((a) => a.vendorAccountId === acctRun.shortcode)
        ?.measures,
    ).toEqual({
      kind: "research",
      researched: 1,
      left: 3,
      failed: 2,
      total: 4,
    });

    // Fix 4 & 5: Merchant grouping uses trimTextSql and prefers consistent stored merchantVendorId.
    const paymentsSrc = dataA.goals.find((g) => g.id === "match_payments")!
      .sources[0]!;
    const storedVendorRow = paymentsSrc.accounts.find(
      (a) =>
        a.measures?.kind === "charges" &&
        a.measures.merchant === "CORNER CAFE POS #9",
    );
    expect(storedVendorRow).toMatchObject({
      vendorId: vendorRun.shortcode,
      label: vendorRun.name,
      measures: {
        kind: "charges",
        charges: 2,
        totalCents: 4000,
        merchant: "CORNER CAFE POS #9",
      },
    });
    const conflictFallbackRow = paymentsSrc.accounts.find(
      (a) =>
        a.measures?.kind === "charges" &&
        a.measures.merchant === vendorNameMatch.name,
    );
    expect(conflictFallbackRow).toMatchObject({
      vendorId: vendorNameMatch.shortcode,
      label: vendorNameMatch.name,
      measures: {
        kind: "charges",
        charges: 2,
        totalCents: 2200,
        merchant: vendorNameMatch.name,
      },
    });
    const blankRow = paymentsSrc.accounts.find(
      (a) => a.measures?.kind === "charges" && a.measures.merchant === null,
    );
    expect(blankRow?.measures).toEqual({
      kind: "charges",
      charges: 1,
      totalCents: 900,
      merchant: null,
    });

    // Fix 7: Malformed mailbox coverage renders find_old_order_email as unknown (unavailable), not zero.
    const oldMailGoal = dataA.goals.find(
      (g) => g.id === "find_old_order_email",
    )!;
    expect(oldMailGoal.state).toBe("unknown");
    expect(oldMailGoal.progress).toMatchObject({
      kind: "freshness",
      label: "Unavailable",
    });

    // Privacy check (Fix 2 & Fix 3): Member B sees waiting on Member A's itemize rows and null failed on research rows.
    const overviewB = await readBackgroundOverview(
      ctx.db,
      memberB.actor,
      {
        ...ports,
        resolveParty: async () => ({
          id: memberB.partyId,
          shortcode: memberB.partyShortcode,
        }),
      },
      { now: DAYTIME_NOW, accountLimit: BACKGROUND_ACCOUNT_LIMIT_MAX },
    );
    const itemizeB = overviewB.data!.goals.find(
      (g) => g.id === "itemize_purchases",
    )!;
    expect(
      itemizeB.sources[0]!.accounts.every((a) => a.state === "waiting"),
    ).toBe(true);
    const researchB = overviewB.data!.goals.find(
      (g) => g.id === "research_products",
    )!;
    expect(
      researchB.sources[0]!.accounts.every(
        (a) => a.measures?.kind === "research" && a.measures.failed === null,
      ),
    ).toBe(true);

    // Verify EXPLAIN plans for changed account queries compile cleanly and execute without error.
    const itemizePlan = await q.execute<{ "QUERY PLAN": { Plan: PlanNode }[] }>(
      sql`EXPLAIN (FORMAT JSON) ${buildItemizationAccountsSql(10)}`,
    );
    expect(itemizePlan.rows[0]?.["QUERY PLAN"][0]?.Plan).toBeDefined();
    const productPlan = await q.execute<{ "QUERY PLAN": { Plan: PlanNode }[] }>(
      sql`EXPLAIN (FORMAT JSON) ${buildProductAccountsSql(10, {
        userId: memberA.userId,
        partyId: memberA.partyId,
      })}`,
    );
    expect(productPlan.rows[0]?.["QUERY PLAN"][0]?.Plan).toBeDefined();
    const paymentsPlan = await q.execute<{
      "QUERY PLAN": { Plan: PlanNode }[];
    }>(sql`EXPLAIN (FORMAT JSON) ${buildPaymentMatchSummarySql(10)}`);
    expect(paymentsPlan.rows[0]?.["QUERY PLAN"][0]?.Plan).toBeDefined();
  });

  it("enforces one-population reconciliation, mailbox gate, recheck protections, purchase-evidence retries, oldestWaitingAt, member measures, and account side-panel buckets", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(DAYTIME_NOW);
    const q = getDb(ctx.db);

    const enabledMailboxId = "609876543210987654321";
    const disabledMailboxId = "609876543210987654322";
    const disconnectedMailboxId = "609876543210987654323";

    const memberEnabled = await seedMember(
      ctx.db,
      "fixm1",
      "Member Enabled",
      enabledMailboxId,
      { enableMailImport: true, connectGoogleAccount: true },
    );
    const memberDisabled = await seedMember(
      ctx.db,
      "fixm2",
      "Member Disabled",
      disabledMailboxId,
      { enableMailImport: false, connectGoogleAccount: true },
    );
    const memberDisconnected = await seedMember(
      ctx.db,
      "fixm3",
      "Member Disconnected",
      disconnectedMailboxId,
      { enableMailImport: true, connectGoogleAccount: false },
    );

    const sharedNotImportableSender = "orders@shared-ni.example";
    const vendorA = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Fix Store A",
      orderEmailSenders: ["orders@fix-a.example", sharedNotImportableSender],
    });
    const vendorB = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Fix Store B",
      orderEmailSenders: ["orders@fix-b.example", sharedNotImportableSender],
    });
    await insertFieldsFixture(ctx.db, "vendorAccount", {
      vendorId: vendorA.id,
      ledgerPartyId: memberEnabled.partyId,
    });
    const acctB = await insertFieldsFixture(ctx.db, "vendorAccount", {
      vendorId: vendorB.id,
      ledgerPartyId: memberEnabled.partyId,
    });
    const acctDisabled = await insertFieldsFixture(ctx.db, "vendorAccount", {
      vendorId: vendorA.id,
      ledgerPartyId: memberDisabled.partyId,
    });
    const acctDisconnected = await insertFieldsFixture(
      ctx.db,
      "vendorAccount",
      {
        vendorId: vendorA.id,
        ledgerPartyId: memberDisconnected.partyId,
      },
    );

    const makeRun = (
      party: typeof memberEnabled,
      overrides: Partial<Parameters<typeof insertFieldsFixture<"run">>[2]> = {},
    ) =>
      insertFieldsFixture(ctx.db, "run", {
        purpose: "mail_import",
        trigger: "discovery",
        cause: "source_discovered",
        status: "completed",
        actorUserId: party.userId,
        actorName: "Member",
        actorEmail: "member@example.test",
        actorLedgerPartyShortcode: party.partyShortcode,
        actorLedgerPartyName: "Member",
        actorLedgerPartyKind: "member",
        coordinatorModel: coordinatorModelFor("mail_import"),
        ledgerPartyId: party.partyId,
        createdAt: new Date(DAYTIME_NOW.getTime() - 95 * 60_000),
        startedAt: new Date(DAYTIME_NOW.getTime() - 90 * 60_000),
        endedAt: new Date(DAYTIME_NOW.getTime() - 60 * 60_000),
        input: { kind: "mail_research", selection: "backlog", sources: [] },
        ...overrides,
      });

    // --- Fix 1: Linked emails + finished statuses + disjoint failed (funnelFailed on waiting & excluded must NOT count as failed) ---
    // 2 linked related emails on memberEnabled -> done = 2
    for (let i = 1; i <= 2; i++) {
      const linkedRow = await insertFieldsFixture(ctx.db, "email", {
        provider: "gmail",
        mailboxId: enabledMailboxId,
        messageId: `msg-fix-linked-${i}`,
        checksum: String(100 + i).padStart(64, "1"),
        ledgerPartyId: memberEnabled.partyId,
        sender: "orders@fix-a.example",
        subject: `Linked Order ${i}`,
        receivedAt: new Date(DAYTIME_NOW.getTime() - (200 + i) * 60_000),
        classification: "related",
        status: "completed",
        attributedVendorId: vendorA.id,
      });
      await q
        .update(emailTable)
        .set({ linkState: "linked", funnelLinked: true })
        .where(eq(emailTable.id, linkedRow.id));
    }

    // Completed unlinked email on acctA -> triedNoOrder (1)
    await insertFieldsFixture(ctx.db, "email", {
      provider: "gmail",
      mailboxId: enabledMailboxId,
      messageId: "msg-fix-completed-unlinked",
      checksum: "2".repeat(64),
      ledgerPartyId: memberEnabled.partyId,
      sender: "orders@fix-a.example",
      subject: "Completed Without Link",
      receivedAt: new Date(DAYTIME_NOW.getTime() - 180 * 60_000),
      classification: "related",
      status: "completed",
      attributedVendorId: vendorA.id,
    });

    // Excluded email with funnelFailed = true -> MUST be notImportable, NOT failed!
    const excludedWithFail = await insertFieldsFixture(ctx.db, "email", {
      provider: "gmail",
      mailboxId: enabledMailboxId,
      messageId: "msg-fix-excluded-fail",
      checksum: "3".repeat(64),
      ledgerPartyId: memberEnabled.partyId,
      sender: "orders@fix-a.example",
      subject: "Excluded With Stale Fail Flag",
      receivedAt: new Date(DAYTIME_NOW.getTime() - 170 * 60_000),
      classification: "related",
      status: "excluded",
      attributedVendorId: vendorA.id,
    });
    await q
      .update(emailTable)
      .set({ funnelFailed: true })
      .where(eq(emailTable.id, excludedWithFail.id));

    // Shared notImportable email (unattributed on sharedNotImportableSender -> in BOTH acctA and acctB)
    // AND unassigned notImportable email (unknown sender -> in NO account row).
    // Proves source.measures.notImportable uses distinct member total (not sum of account rows!).
    await insertFieldsFixture(ctx.db, "email", {
      provider: "gmail",
      mailboxId: enabledMailboxId,
      messageId: "msg-fix-shared-deleted",
      checksum: "4".repeat(64),
      ledgerPartyId: memberEnabled.partyId,
      sender: sharedNotImportableSender,
      subject: "Shared Deleted Status",
      receivedAt: new Date(DAYTIME_NOW.getTime() - 165 * 60_000),
      classification: "related",
      status: "deleted",
      attributedVendorId: null,
    });
    await insertFieldsFixture(ctx.db, "email", {
      provider: "gmail",
      mailboxId: enabledMailboxId,
      messageId: "msg-fix-unassigned-excluded",
      checksum: "5".repeat(64),
      ledgerPartyId: memberEnabled.partyId,
      sender: "orders@no-account-at-all.example",
      subject: "Unassigned Excluded",
      receivedAt: new Date(DAYTIME_NOW.getTime() - 160 * 60_000),
      classification: "related",
      status: "excluded",
      attributedVendorId: null,
    });

    // Waiting email with stale funnelFailed = true -> MUST be waiting, NOT failed!
    const waitingNewerAt = new Date(DAYTIME_NOW.getTime() - 30 * 60_000);
    const [omWaitingNewer] = await q
      .insert(orderMail)
      .values({
        ledgerPartyId: memberEnabled.partyId,
        vendorId: vendorA.id,
        rawChecksum: "6".repeat(64),
        hasRetainedText: true,
      })
      .returning({ id: orderMail.id });
    const waitingWithFailFlag = await insertFieldsFixture(ctx.db, "email", {
      provider: "gmail",
      mailboxId: enabledMailboxId,
      messageId: "msg-fix-waiting-fail-flag",
      checksum: "6".repeat(64),
      ledgerPartyId: memberEnabled.partyId,
      sender: "orders@fix-a.example",
      subject: "Waiting With Stale Fail",
      receivedAt: waitingNewerAt,
      classification: "related",
      status: "pending",
      attributedVendorId: vendorA.id,
    });
    await q
      .update(emailTable)
      .set({ orderMailId: omWaitingNewer!.id, funnelFailed: true })
      .where(eq(emailTable.id, waitingWithFailFlag.id));

    // --- Fix 3a: Member-review protected capability recheck must NOT count as waiting ---
    const oldSkillRun = await makeRun(memberEnabled, {
      status: "running",
      skillRevision: "purchase-import@0",
      endedAt: null,
    });
    const protectedCapMail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: memberEnabled.partyId,
      mailboxId: enabledMailboxId,
      messageId: "msg-fix-protected-cap",
      sender: "orders@fix-a.example",
      subject: "Protected Capability Gap",
      receivedAt: new Date(DAYTIME_NOW.getTime() - 400 * 60_000),
      checksum: "7".repeat(64),
      content: {
        snippet: null,
        bodyText: "Synthetic protected capability gap email",
        bodyHtml: null,
      },
    });
    await q
      .update(emailTable)
      .set({
        status: "researching",
        attributedVendorId: vendorA.id,
        runId: oldSkillRun.id,
      })
      .where(eq(emailTable.id, protectedCapMail.emailId));
    await settleMail(ctx.db, {
      mail: protectedCapMail,
      importRunId: oldSkillRun.id,
      status: "unsettled",
      detail: "Synthetic missing order details",
      judgment: {
        kind: "unresolved",
        category: "missing_evidence",
        reason: "Synthetic missing order details",
      },
    });
    await q
      .update(runTable)
      .set({
        status: "needs_review",
        endedAt: new Date(DAYTIME_NOW.getTime() - 50 * 60_000),
      })
      .where(eq(runTable.id, oldSkillRun.id));
    // Member relevance review protects this email from automatic capability recheck.
    const capPrediction = await recordEmailClassificationObservation(ctx.db, {
      emailId: protectedCapMail.emailId,
      checksum: "7".repeat(64),
      classification: "related",
      stage: "decision",
      reason: "Synthetic retained prediction",
      classificationVersion: "synthetic-v1",
    });
    await reviewEmailEvidence(
      ctx.db,
      {
        db: ctx.db,
        actorContext: memberEnabled.actor,
        currentUserId: () => memberEnabled.userId,
        currentParty: async () => ({
          id: memberEnabled.partyId,
          shortcode: memberEnabled.partyShortcode,
        }),
      } as unknown as Parameters<typeof reviewEmailEvidence>[1],
      {
        kind: "email_relevance",
        id: capPrediction.id,
        checksum: capPrediction.checksum,
        operationId: crypto.randomUUID(),
        verdict: "wrong",
        intent: "history",
      },
    );

    // --- Fix 3b: Purchaser question without recorded purchaserGroup ---
    // Standing purchaser is enabled on acctB (Vendor B), NOT on acctA (Vendor A).
    // Email actually comes from Vendor A -> readStandingPurchaserRecheck rejects it -> triedNoOrder!
    await q
      .update(vendorAccountTable)
      .set({
        standingMailPurchaser: true,
        updatedAt: new Date(DAYTIME_NOW.getTime() - 20 * 60_000),
      })
      .where(eq(vendorAccountTable.id, acctB.id));
    const purchaserRun = await makeRun(memberEnabled, {
      endedAt: new Date(DAYTIME_NOW.getTime() - 40 * 60_000),
    });
    const wrongVendorPurchaserMail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: memberEnabled.partyId,
      mailboxId: enabledMailboxId,
      messageId: "msg-fix-wrong-vendor-purchaser",
      sender: "orders@fix-a.example",
      subject: "Synthetic Order Receipt From A",
      receivedAt: new Date(DAYTIME_NOW.getTime() - 350 * 60_000),
      checksum: "8".repeat(64),
      content: {
        snippet: null,
        bodyText: "Thanks for your order at Synthetic Fix Store A.",
        bodyHtml: null,
        headers: {
          from: "orders@fix-a.example",
          to: "fixm1@example.test",
        },
      },
    });
    await q
      .update(emailTable)
      .set({
        status: "unsettled",
        attributedVendorId: vendorA.id,
        runId: purchaserRun.id,
      })
      .where(eq(emailTable.id, wrongVendorPurchaserMail.emailId));
    await q.insert(runOperation).values([
      {
        runId: purchaserRun.id,
        operationId: "op-fix-purchaser-claim",
        kind: "claim_next_work",
        inputFingerprint: "fp-fix-purchaser-claim",
        state: "completed",
        completedAt: new Date(DAYTIME_NOW.getTime() - 43 * 60_000),
        result: {
          email: {
            mailboxId: enabledMailboxId,
            messageId: "msg-fix-wrong-vendor-purchaser",
            checksum: "8".repeat(64),
          },
          known: { senderVendor: { id: vendorA.shortcode } },
        },
      },
      {
        runId: purchaserRun.id,
        operationId: "op-fix-purchaser-wrong-vendor",
        kind: "target_outcome",
        inputFingerprint: "fp-fix-purchaser-wrong-vendor",
        state: "completed",
        completedAt: new Date(DAYTIME_NOW.getTime() - 42 * 60_000),
        result: {
          target: {
            entityKind: "email",
            entityId: wrongVendorPurchaserMail.emailId,
            state: "unresolved",
            targetFingerprint: "8".repeat(64),
          },
          mailOutcome: {
            id: "outcome-fix-purchaser-wrong-vendor",
            checksum: "8".repeat(64),
            judgment: {
              kind: "unresolved",
              category: "identity_ambiguity",
              question: "purchaser",
              reason: "Who bought this order?",
            },
          },
        },
      },
    ]);

    // --- Fix 4 & Fix 5: Purchase-evidence retry when newSenderMapping() is false, AND oldestWaitingAt ---
    // Email on acctB was already attempted with the verified sender mapping (newSenderMapping() = false via claimedWithSenderVendor / evidenceRevision),
    // prints order SYN-RETRY-777, and a newer accepted Purchase for SYN-RETRY-777 arrives -> counts as WAITING!
    // Received 240 min ago -> MUST become importGoal.oldestWaitingAt (older than 30m pending email, newer than 400m protected non-waiting & 500m disabled-mailbox email!).
    const retryReceivedAt = new Date(DAYTIME_NOW.getTime() - 240 * 60_000);
    const retryMail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: memberEnabled.partyId,
      mailboxId: enabledMailboxId,
      messageId: "msg-fix-pe-retry",
      sender: "orders@fix-b.example",
      subject: "Order SYN-RETRY-777 update",
      receivedAt: retryReceivedAt,
      checksum: "9".repeat(64),
      content: {
        snippet: null,
        bodyText: "Order SYN-RETRY-777 shipped.",
        bodyHtml: null,
      },
    });
    const prevAttemptedSenderRun = await makeRun(memberEnabled, {
      endedAt: new Date(DAYTIME_NOW.getTime() - 45 * 60_000),
    });
    await q
      .update(emailTable)
      .set({
        status: "unsettled",
        attributedVendorId: vendorB.id,
        runId: prevAttemptedSenderRun.id,
      })
      .where(eq(emailTable.id, retryMail.emailId));
    // Claim op proving senderVendor was already known -> makes newSenderMapping() FALSE!
    await q.insert(runOperation).values([
      {
        runId: prevAttemptedSenderRun.id,
        operationId: "op-fix-pe-claim",
        kind: "claim_next_work",
        inputFingerprint: "fp-fix-pe-claim",
        state: "completed",
        completedAt: new Date(DAYTIME_NOW.getTime() - 48 * 60_000),
        result: {
          email: {
            mailboxId: enabledMailboxId,
            messageId: "msg-fix-pe-retry",
            checksum: "9".repeat(64),
          },
          known: { senderVendor: { id: vendorB.shortcode } },
        },
      },
      {
        runId: prevAttemptedSenderRun.id,
        operationId: "op-fix-pe-outcome",
        kind: "target_outcome",
        inputFingerprint: "fp-fix-pe-outcome",
        state: "completed",
        completedAt: new Date(DAYTIME_NOW.getTime() - 46 * 60_000),
        result: {
          target: {
            entityKind: "email",
            entityId: retryMail.emailId,
            state: "unresolved",
            targetFingerprint: "9".repeat(64),
          },
          mailOutcome: {
            id: "outcome-fix-pe-retry",
            checksum: "9".repeat(64),
            judgment: { kind: "unresolved", category: "missing_evidence" },
          },
        },
      },
    ]);
    // Commit an accepted order for SYN-RETRY-777 AFTER the unresolved outcome -> enables Stage 4 purchase-evidence retry!
    const retryProduct = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Retry Bottle" }),
      memberEnabled.actor,
    );
    const captureRun = await startImportRunFixture(ctx.db, {
      ledgerPartyId: memberEnabled.partyId,
      vendorAccountId: acctB.id,
      trigger: "manual",
    });
    const preparedRetry = await preparePurchaseImport(
      ctx.db,
      {
        _runExecution: {
          runId: captureRun.id,
          operationId: "prepare:syn-retry-777",
        },
        orders: [
          {
            stableOrderId: "syn-retry-777",
            itemOperationId: "item:syn-retry-777",
            vendorId: vendorB.shortcode,
            source: {
              kind: "vendor_export",
              externalKey: "syn-retry:777:v1",
              checksum: "e".repeat(64),
            },
            evidenceChecksum: "e".repeat(64),
            extractionRevision: "syn-retry@1",
            extraction: {
              status: "ready",
              candidate: {
                orderId: "SYN-RETRY-777",
                orderedAt: "2026-12-04",
                merchant: vendorB.name,
                currency: "USD",
                printedGrandTotal: 19,
                lines: [
                  {
                    title: "Synthetic Retry Bottle",
                    amount: 19,
                    quantity: 1,
                    lineKind: "principal",
                  },
                ],
                payments: [],
              },
            },
            lineIds: ["syn-retry-line-1"],
            primaryDocumentImageId: null,
            screenshotImageId: null,
          },
        ],
      },
      memberEnabled.actor,
    );
    await commitPurchaseImport(
      ctx.db,
      {
        _runExecution: {
          runId: captureRun.id,
          operationId: "commit:syn-retry-777",
        },
        prepareOperationId: preparedRetry.operationId,
        defaultTrade: "other",
        resolutions: [
          {
            stableOrderId: "syn-retry-777",
            stableLineId: "syn-retry-line-1",
            resolution: { kind: "existing", productId: retryProduct.id },
          },
        ],
      },
      memberEnabled.actor,
    );

    // --- Fix 2: Disabled mailbox & Disconnected mailbox ---
    // Disabled mailbox: never-imported pending email (received 500m ago) -> notImportable (NOT waiting, must NOT affect oldestWaitingAt!),
    // tried unsettled email -> triedNoOrder, AND actively researching email -> STILL waiting!
    const disabledPendingAt = new Date(DAYTIME_NOW.getTime() - 500 * 60_000);
    const [omDisabledPending] = await q
      .insert(orderMail)
      .values({
        ledgerPartyId: memberDisabled.partyId,
        vendorId: vendorA.id,
        rawChecksum: "a".repeat(64),
        hasRetainedText: true,
      })
      .returning({ id: orderMail.id });
    const disabledPending = await insertFieldsFixture(ctx.db, "email", {
      provider: "gmail",
      mailboxId: disabledMailboxId,
      messageId: "msg-fix-disabled-pending",
      checksum: "a".repeat(64),
      ledgerPartyId: memberDisabled.partyId,
      sender: "orders@fix-a.example",
      subject: "Disabled Mailbox Pending",
      receivedAt: disabledPendingAt,
      classification: "related",
      status: "pending",
      attributedVendorId: vendorA.id,
    });
    await q
      .update(emailTable)
      .set({ orderMailId: omDisabledPending!.id })
      .where(eq(emailTable.id, disabledPending.id));

    const disabledEndedRun = await makeRun(memberDisabled, {
      endedAt: new Date(DAYTIME_NOW.getTime() - 25 * 60_000),
    });
    const disabledTried = await insertFieldsFixture(ctx.db, "email", {
      provider: "gmail",
      mailboxId: disabledMailboxId,
      messageId: "msg-fix-disabled-tried",
      checksum: "b".repeat(64),
      ledgerPartyId: memberDisabled.partyId,
      sender: "orders@fix-a.example",
      subject: "Disabled Mailbox Tried",
      receivedAt: new Date(DAYTIME_NOW.getTime() - 20 * 60_000),
      classification: "related",
      status: "unsettled",
      attributedVendorId: vendorA.id,
      runId: disabledEndedRun.id,
    });
    await q
      .update(emailTable)
      .set({ funnelFailed: false })
      .where(eq(emailTable.id, disabledTried.id));

    const disabledActiveAt = new Date(DAYTIME_NOW.getTime() - 10 * 60_000);
    const disabledActiveRun = await makeRun(memberDisabled, {
      status: "running",
      endedAt: null,
      heartbeatAt: DAYTIME_NOW,
    });
    await insertFieldsFixture(ctx.db, "email", {
      provider: "gmail",
      mailboxId: disabledMailboxId,
      messageId: "msg-fix-disabled-active",
      checksum: "c".repeat(64),
      ledgerPartyId: memberDisabled.partyId,
      sender: "orders@fix-a.example",
      subject: "Disabled Mailbox Active Import",
      receivedAt: disabledActiveAt,
      classification: "related",
      status: "researching",
      attributedVendorId: vendorA.id,
      runId: disabledActiveRun.id,
    });

    // Disconnected mailbox (no Google account row, even though mailboxId is enabled):
    // never-imported pending email -> notImportable (NOT waiting!).
    const [omDisconnectedPending] = await q
      .insert(orderMail)
      .values({
        ledgerPartyId: memberDisconnected.partyId,
        vendorId: vendorA.id,
        rawChecksum: "d".repeat(64),
        hasRetainedText: true,
      })
      .returning({ id: orderMail.id });
    const disconnectedPending = await insertFieldsFixture(ctx.db, "email", {
      provider: "gmail",
      mailboxId: disconnectedMailboxId,
      messageId: "msg-fix-disconnected-pending",
      checksum: "d".repeat(64),
      ledgerPartyId: memberDisconnected.partyId,
      sender: "orders@fix-a.example",
      subject: "Disconnected Mailbox Pending",
      receivedAt: new Date(DAYTIME_NOW.getTime() - 600 * 60_000),
      classification: "related",
      status: "pending",
      attributedVendorId: vendorA.id,
    });
    await q
      .update(emailTable)
      .set({ orderMailId: omDisconnectedPending!.id })
      .where(eq(emailTable.id, disconnectedPending.id));

    vi.spyOn(readCronGateModule, "readCronGate").mockResolvedValue({
      nowMs: DAYTIME_NOW.getTime(),
      quietHoursUntilMs: null,
      gates: [],
      jobs: [],
      activeSlots: {},
      activeSlotHolders: {},
      sweeps: [],
    });

    // Intentionally return STALE sources globalEmailFunnel values (999/1000/99) to prove
    // buildImportOrderEmailGoal derives done, total, failed, and member fractions from the live read.
    const liveSources = await readSourcesOverview(
      ctx.db,
      {
        shopGate: async () => ({
          provider: "shop",
          connected: false,
          status: "open",
          retryAt: null,
          streak: 0,
          upstream429Count: 0,
          localDeferralCount: 0,
          lastUpstream429At: null,
          lastErrorDetail: null,
          updatedAt: null,
        }),
        parcelAccount: async () => null,
      },
      DAYTIME_NOW,
    );
    const staleSources = {
      ...liveSources,
      globalEmailFunnel: {
        ...liveSources.globalEmailFunnel,
        linked: 999,
        related: 1000,
        failed: 99,
      },
    };

    const overview = await readBackgroundOverview(
      ctx.db,
      memberEnabled.actor,
      {
        readSources: async () => ({
          data: staleSources,
          computedAt: DAYTIME_NOW.toISOString(),
        }),
        readQuality: async () => ({
          data: await readQualityOverview(ctx.db),
          computedAt: DAYTIME_NOW.toISOString(),
        }),
        readPulse: async () => ({ data: null, computedAt: null }),
        readMailSearches: async () => ({
          data: await readMailboxSearches(ctx.db, DAYTIME_NOW),
          computedAt: DAYTIME_NOW.toISOString(),
        }),
        resolveParty: async () => ({
          id: memberEnabled.partyId,
          shortcode: memberEnabled.partyShortcode,
        }),
      },
      { now: DAYTIME_NOW, accountLimit: BACKGROUND_ACCOUNT_LIMIT_MAX },
    );

    const importGoal = overview.data!.goals.find(
      (g) => g.id === "import_order_email",
    )!;

    // Member Enabled:
    // - linked = 2
    // - waiting = 2 (waitingWithFailFlag on acctA + retryMail purchase-evidence retry on acctB)
    // - triedNoOrder = 3 (completed unlinked + protectedCapEmail + wrongVendorPurchaserMail on acctA)
    // - failed = 0 (stale funnelFailed on waiting & excluded are NOT in the disjoint failed bucket!)
    // - notImportable = 3 (excludedWithFail on acctA + sharedDeleted on acctA&acctB + unassignedExcluded in no row)
    // Total = 2 + 8 = 10.
    const enabledSrc = importGoal.sources.find(
      (s) => s.memberShortcode === memberEnabled.partyShortcode,
    )!;
    expect(enabledSrc.progress).toMatchObject({
      kind: "fraction",
      done: 2,
      total: 10,
    });
    expect(enabledSrc.measures).toMatchObject({
      kind: "import_mail",
      waiting: 2,
      triedNoOrder: 3,
      failed: 0,
      notImportable: 3,
    });
    // Account row sums double-count sharedDeleted (in acctA & acctB) and omit unassignedExcluded,
    // while source.measures.notImportable holds the exact distinct member count (3) and overlap reconciles!
    expect(enabledSrc.overlap).toEqual({
      inSeveralRows: 1,
      extraRowCount: 1,
      inNoRow: 1,
    });
    const enabledRowSum = enabledSrc.accounts.reduce(
      (sum, a) =>
        sum +
        (a.measures?.kind === "import_mail"
          ? a.measures.waiting +
            a.measures.triedNoOrder +
            a.measures.failed +
            a.measures.notImportable
          : 0),
      0,
    );
    expect(
      enabledRowSum -
        enabledSrc.overlap!.extraRowCount +
        enabledSrc.overlap!.inNoRow,
    ).toBe(8);
    expect(
      enabledSrc.accounts.find((a) => a.vendorAccountId === acctB.shortcode)
        ?.measures,
    ).toMatchObject({
      kind: "import_mail",
      waiting: 1, // Fix 4: purchase-evidence retry!
      triedNoOrder: 0,
      failed: 0,
      notImportable: 1, // sharedDeleted
    });

    // Member Disabled (Fix 2): active researching = waiting (1), tried = 1, pending = notImportable (1).
    const disabledSrc = importGoal.sources.find(
      (s) => s.memberShortcode === memberDisabled.partyShortcode,
    )!;
    expect(disabledSrc.progress).toMatchObject({
      kind: "fraction",
      done: 0,
      total: 3,
    });
    expect(disabledSrc.measures).toMatchObject({
      kind: "import_mail",
      waiting: 1,
      triedNoOrder: 1,
      failed: 0,
      notImportable: 1,
    });

    // Member Disconnected (Fix 2): never-imported pending = notImportable (1), NOT waiting!
    const disconnectedSrc = importGoal.sources.find(
      (s) => s.memberShortcode === memberDisconnected.partyShortcode,
    )!;
    expect(disconnectedSrc.progress).toMatchObject({
      kind: "fraction",
      done: 0,
      total: 1,
    });
    expect(disconnectedSrc.measures).toMatchObject({
      kind: "import_mail",
      waiting: 0,
      triedNoOrder: 0,
      failed: 0,
      notImportable: 1,
    });
    expect(disconnectedSrc.state).toBe("done");
    expect(disconnectedSrc.stateLabel).toBe("Not importable");

    // Household Goal reconciliation (Fix 1):
    // done = 2, remaining = 8 + 3 + 1 = 12, total = 14. Disjoint failed = 0 (NOT stale 99 or funnelFailed!).
    expect(importGoal.progress).toMatchObject({
      kind: "fraction",
      done: 2,
      total: 14,
      detail: "0 failed · 3 waiting",
    });
    expect(importGoal.blocker).toBeNull();
    const totalFromMembers = importGoal.sources.reduce(
      (sum, s) =>
        sum +
        (s.measures?.kind === "import_mail"
          ? s.measures.waiting +
            s.measures.triedNoOrder +
            s.measures.failed +
            s.measures.notImportable
          : 0),
      0,
    );
    expect(totalFromMembers).toBe(12);

    // Fix 5: oldestWaitingAt = retryReceivedAt (240m ago), NOT newer pending (30m), NOT protected/disabled older non-waiting emails!
    expect(importGoal.oldestWaitingAt).toBe(retryReceivedAt.toISOString());

    // Fix 1 daily progress recorder parity: recordDailyGoalProgress writes the exact same done/total!
    const recorded = await recordDailyGoalProgress(ctx.db, DAYTIME_NOW);
    const savedImport = recorded.find((r) => r.goalId === "import_order_email");
    expect(savedImport).toMatchObject({
      goalId: "import_order_email",
      done: 2,
      total: 14,
    });

    // Fix 6: Account side panel (vendor-account-overview.ts) reuses bucket classification!
    // 1. Disconnected account (only notImportable email) -> NOT "Queued"!
    const vacDisconnected = await readVendorAccountOverview(
      ctx.db,
      memberDisconnected.actor,
      parseShortcodeFor("vendorAccount", acctDisconnected.shortcode),
      DAYTIME_NOW,
    );
    const vacDisconnectedImport = vacDisconnected.goals.find(
      (g) => g.goalId === "import_order_email",
    )!;
    expect(vacDisconnectedImport.state).toBe("done");
    expect(vacDisconnectedImport.stateLabel).toBe("Not importable");

    // 2. Tried-only account: flip disabledActive to unsettled so acctDisabled has ONLY triedNoOrder + notImportable (0 waiting).
    await q
      .update(emailTable)
      .set({ status: "unsettled", runId: disabledEndedRun.id })
      .where(eq(emailTable.messageId, "msg-fix-disabled-active"));
    await q
      .update(runTable)
      .set({ status: "completed", endedAt: DAYTIME_NOW })
      .where(eq(runTable.id, disabledActiveRun.id));
    const vacTriedOnly = await readVendorAccountOverview(
      ctx.db,
      memberDisabled.actor,
      parseShortcodeFor("vendorAccount", acctDisabled.shortcode),
      DAYTIME_NOW,
    );
    const vacTriedImport = vacTriedOnly.goals.find(
      (g) => g.goalId === "import_order_email",
    )!;
    expect(vacTriedImport.state).toBe("done");
    expect(vacTriedImport.stateLabel).toBe("Tried");
    expect(vacTriedImport.stateLabel).not.toBe("Queued");

    // 3. Account with a waiting purchase-evidence retry (acctB) -> "Queued"!
    const vacWaiting = await readVendorAccountOverview(
      ctx.db,
      memberEnabled.actor,
      parseShortcodeFor("vendorAccount", acctB.shortcode),
      DAYTIME_NOW,
    );
    const vacWaitingImport = vacWaiting.goals.find(
      (g) => g.goalId === "import_order_email",
    )!;
    expect(vacWaitingImport.state).toBe("waiting");
    expect(vacWaitingImport.stateLabel).toBe("Queued");
  });

  it("executes mail bucket and fraction queries well under 1s on 5,000 synthetic emails", async () => {
    const q = getDb(ctx.db);
    const mailboxId = "909876543210987654321";
    const member = await seedMember(ctx.db, "bnch1", "Member Bench", mailboxId);
    const vendors = [];
    for (let i = 1; i <= 10; i++) {
      const v = await insertFieldsFixture(ctx.db, "vendor", {
        name: `Synthetic Bench Store ${i}`,
        orderEmailSenders: [`orders@bench-${i}.example`],
      });
      await insertFieldsFixture(ctx.db, "vendorAccount", {
        vendorId: v.id,
        ledgerPartyId: member.partyId,
      });
      vendors.push(v);
    }
    const endedRun = await insertFieldsFixture(ctx.db, "run", {
      purpose: runPurpose.enum.mail_import,
      trigger: runTrigger.enum.discovery,
      cause: runCause.enum.source_discovered,
      status: runStatus.enum.completed,
      // An older importer read these, so each is a capability recheck.
      skillRevision: "purchase-import@bench-old",
      actorUserId: member.userId,
      actorName: "Member Bench",
      actorEmail: "bnch1@example.test",
      actorLedgerPartyShortcode: member.partyShortcode,
      actorLedgerPartyName: "Member Bench",
      actorLedgerPartyKind: "member",
      coordinatorModel: coordinatorModelFor("mail_import"),
      ledgerPartyId: member.partyId,
      startedAt: new Date("2026-12-01T10:00:00Z"),
      endedAt: new Date("2026-12-01T10:05:00Z"),
      input: { kind: "mail_research", selection: "backlog", sources: [] },
    });
    const vendorIds = vendors.map((v) => v.id);
    const oldTs = new Date("2026-08-01T00:00:00Z");

    await q.execute(sql`
      WITH seeded AS (
        SELECT g, gen_random_uuid() AS id, 'EML-BN' || lpad(g::text, 5, '0') AS shortcode
        FROM generate_series(1, 5000) g
      ),
      ent AS (
        INSERT INTO "Entity" (id, kind, shortcode)
        SELECT id, ${"email"}, shortcode FROM seeded
        RETURNING id
      ),
      om_rows AS (
        INSERT INTO "OrderMail" (id, "ledgerPartyId", "vendorId", "rawChecksum", "hasRetainedText")
        SELECT
          gen_random_uuid(),
          ${member.partyId}::uuid,
          (${sql.raw(`ARRAY[${vendorIds.map((id) => `'${id}'::uuid`).join(",")}]`)})[(s.g % 10) + 1],
          lpad(s.g::text, 64, '0'),
          true
        FROM seeded s
        WHERE s.g > 4700 AND s.g <= 4900
        RETURNING id, "rawChecksum"
      )
      INSERT INTO "Email" (
        id, shortcode, provider, "mailboxId", "messageId", checksum, "ledgerPartyId",
        sender, subject, "receivedAt", classification, status, "linkState", "funnelLinked",
        "funnelFailed", "attributedVendorId", "orderMailId", "runId"
      )
      SELECT
        s.id,
        s.shortcode,
        ${"gmail"},
        ${mailboxId},
        'msg-bench-' || s.g::text,
        lpad(s.g::text, 64, '0'),
        ${member.partyId}::uuid,
        'orders@bench-' || ((s.g % 10) + 1)::text || '.example',
        'Synthetic Bench Mail ' || s.g::text,
        ${oldTs}::timestamp + (s.g * interval '1 minute'),
        CASE WHEN s.g <= 2500 THEN ${mailboxClassification.enum.unrelated} ELSE ${mailboxClassification.enum.related} END,
        CASE
          WHEN s.g <= 2500 THEN ${"completed"}
          WHEN s.g <= 4700 THEN ${"completed"}
          WHEN s.g <= 4780 THEN ${"pending"}
          WHEN s.g <= 4940 THEN ${"unsettled"}
          WHEN s.g <= 4970 THEN ${"completed"}
          ELSE ${"excluded"}
        END,
        CASE WHEN s.g > 2500 AND s.g <= 4700 THEN ${emailLinkState.enum.linked} ELSE ${emailLinkState.enum.none} END,
        (s.g > 2500 AND s.g <= 4700),
        (s.g > 4900 AND s.g <= 4940),
        (${sql.raw(`ARRAY[${vendorIds.map((id) => `'${id}'::uuid`).join(",")}]`)})[(s.g % 10) + 1],
        om.id,
        CASE WHEN s.g > 4780 AND s.g <= 4940 THEN ${endedRun.id}::uuid ELSE NULL END
      FROM seeded s
      JOIN ent e ON e.id = s.id
      LEFT JOIN om_rows om ON om."rawChecksum" = lpad(s.g::text, 64, '0')
    `);
    // Household shape: every tried Email runs the whole recheck chain, and many
    // Runs already share the current importer revision.
    await q.execute(sql`UPDATE "Vendor" SET "orderEmailSenders" = '{}'`);
    await q.execute(sql`
      INSERT INTO "RunOperation" ("runId", "operationId", kind, "inputFingerprint", state, "completedAt", result)
      SELECT e."runId", 'bench-' || e.id::text, 'target_outcome', e.checksum, ${"completed"}::text, ${endedRun.endedAt!.toISOString()}::timestamp,
        jsonb_build_object(
          'target', jsonb_build_object('entityKind', ${"email"}::text, 'entityId', e.id, 'state', ${"unresolved"}::text, 'targetFingerprint', e.checksum),
          'mailOutcome', jsonb_build_object('id', e.id, 'checksum', e.checksum, 'judgment', jsonb_build_object('kind', ${"unresolved"}::text, 'category', ${"missing_evidence"}::text,
            'waitingOn', CASE
              WHEN right(e.shortcode, 1)::int % 2 = 0
              THEN jsonb_build_object('kind', ${"payment"}::text, 'amountMinor', -999999, 'on', ${"2026-10-15"}::text)
              ELSE jsonb_build_object('kind', ${"order"}::text, 'orderId', 'WAIT-' || e.id::text)
            END)))
      FROM "Email" e WHERE e."runId" = ${endedRun.id}::uuid AND e."orderMailId" IS NOT NULL
    `);
    const benchFinAcct = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Bench Card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: member.partyId,
    });
    await q.execute(sql`
      WITH seeded AS (
        SELECT g, gen_random_uuid() AS id, 'FTX-BN' || lpad(g::text, 5, '0') AS shortcode
        FROM generate_series(1, 2000) g
      ),
      ent AS (
        INSERT INTO "Entity" (id, kind, shortcode)
        SELECT id, ${"financialTransaction"}, shortcode FROM seeded RETURNING id
      )
      INSERT INTO "FinancialTransaction" (id, shortcode, "accountId", kind, status, "amountMinor", "transactionDate", "postedDate", merchant)
      SELECT s.id, s.shortcode, ${benchFinAcct.id}::uuid, ${"purchase"}, ${"posted"}, -(s.g * 100)::bigint,
        DATE '2026-10-01' + (s.g % 30), DATE '2026-10-01' + (s.g % 30), 'Bench Merchant ' || (s.g % 50)
      FROM seeded s JOIN ent ON ent.id = s.id
    `);
    await q.execute(sql`
      WITH seeded AS (
        SELECT g, gen_random_uuid() AS id, 'SHO-BN' || lpad(g::text, 5, '0') AS shortcode
        FROM generate_series(1, 1000) g
      ),
      ent AS (
        INSERT INTO "Entity" (id, kind, shortcode)
        SELECT id, ${"shopOrder"}, shortcode FROM seeded RETURNING id
      )
      INSERT INTO "ShopOrder" (id, shortcode, "ledgerPartyId", "shopOrderId", source, "displayName", "rawPayload")
      SELECT s.id, s.shortcode, ${member.partyId}::uuid, 'bench-' || s.g, ${"shopify"}, 'Order #B' || s.g, '{}'::jsonb
      FROM seeded s JOIN ent ON ent.id = s.id
    `);
    const runColumns = Object.values(getTableColumns(runTable))
      .filter(
        (column) =>
          !column.generated &&
          !["id", "shortcode", "input", "replayKey"].includes(column.name),
      )
      .map((column) => column.name);
    const [attemptedEmail] = await q
      .select({
        id: emailTable.id,
        orderMailId: emailTable.orderMailId,
        checksum: emailTable.checksum,
      })
      .from(emailTable)
      .where(eq(emailTable.checksum, "4800".padStart(64, "0")));
    const importerRevision = (
      await loadMailImportBucketContext(ctx.db, [emailLinkState.enum.none])
    ).importerRevision;
    await q.execute(sql`
      WITH seeded AS (
        SELECT g, gen_random_uuid() AS id, 'RUN-BN' || lpad(g::text, 5, '0') AS shortcode
        FROM generate_series(1, 1000) g
      ),
      ent AS (
        INSERT INTO "Entity" (id, kind, shortcode)
        SELECT id, ${"run"}, shortcode FROM seeded RETURNING id
      )
      INSERT INTO "Run" (id, shortcode, input, ${sql.raw(runColumns.map((c) => `"${c}"`).join(", "))})
      SELECT s.id, s.shortcode,
        jsonb_build_object('kind', 'mail_research', 'evidenceRevision', ${importerRevision}::text, 'sources',
          jsonb_build_array(jsonb_build_object(
            'orderMailId', CASE WHEN s.g = 1 THEN ${attemptedEmail!.orderMailId}::uuid ELSE gen_random_uuid() END,
            'checksum', CASE WHEN s.g = 1 THEN ${attemptedEmail!.checksum}::text ELSE md5(s.g::text) END))),
        ${sql.raw(runColumns.map((c) => `r."${c}"`).join(", "))}
      FROM seeded s JOIN ent ON ent.id = s.id JOIN "Run" r ON r.id = ${endedRun.id}::uuid
    `);
    await q.execute(sql`ANALYZE "RunOperation"`);
    await q.execute(sql`ANALYZE "Email"`);
    await q.execute(sql`ANALYZE "OrderMail"`);
    await q.execute(sql`ANALYZE "Run"`);
    await q.execute(sql`ANALYZE "Vendor"`);
    await q.execute(sql`ANALYZE "VendorAccount"`);
    await q.execute(sql`ANALYZE "ShopOrder"`);
    await q.execute(sql`ANALYZE "FinancialTransaction"`);

    const unlinkedStates = [
      emailLinkState.enum.none,
      emailLinkState.enum.suggested,
      emailLinkState.enum.dismissed,
      emailLinkState.enum.distinct,
    ] as const;

    const bucketCtx = await loadMailImportBucketContext(ctx.db, unlinkedStates);
    const accountsPlan = await q.execute<{
      "QUERY PLAN": { "Execution Time": number; Plan: PlanNode }[];
    }>(
      sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${buildUnlinkedMailAccountsSql(BACKGROUND_ACCOUNT_LIMIT_MAX, bucketCtx)}`,
    );
    const frac = await readImportOrderEmailFraction(ctx.db);

    expect(frac).toEqual({ done: 2200, total: 2500 });
    expect(bucketCtx.importerAttemptedEmailIds).toEqual([attemptedEmail!.id]);
    // Testing each Email against every Run at that revision read 1,000 Runs per
    // Email here, and passed the 20 s statement limit in production.
    const runsReadByRevision = (node: PlanNode): number =>
      (node["Index Name"] === "Run_party_evidenceRevision_idx"
        ? (node["Actual Rows"] ?? 0) * (node["Actual Loops"] ?? 0)
        : 0) +
      (node.Plans ?? []).reduce(
        (total, child) => total + runsReadByRevision(child),
        0,
      );
    expect(
      runsReadByRevision(accountsPlan.rows[0]!["QUERY PLAN"][0]!.Plan),
    ).toBeLessThan(1000);
    // Normalizing every ShopOrder for each waiting Email costs milliseconds each.
    const indexesUsed = (node: PlanNode): string[] => [
      ...(node["Index Name"] ? [node["Index Name"]] : []),
      ...(node.Plans ?? []).flatMap(indexesUsed),
    ];
    expect(indexesUsed(accountsPlan.rows[0]!["QUERY PLAN"][0]!.Plan)).toEqual(
      expect.arrayContaining([
        "ShopOrder_display_name_order_hash_idx",
        "ShopOrder_shop_order_id_order_hash_idx",
        "FinancialTransaction_amountMinor_live_idx",
      ]),
    );
    expect(
      accountsPlan.rows[0]!["QUERY PLAN"][0]!["Execution Time"],
    ).toBeLessThan(1000);
  });

  it("caches slow goal/account counts with SWR refresh, failure isolation, viewer scoping, and live runs/questions", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(DAYTIME_NOW);
    const q = getDb(ctx.db);
    vi.spyOn(readCronGateModule, "readCronGate").mockResolvedValue(
      fromPartial({
        activeSlots: {},
        activeSlotHolders: {},
        jobs: [],
        gates: [],
        quietHoursUntilMs: null,
      }),
    );

    const memberA = await seedMember(
      ctx.db,
      "cache-a",
      "Cache Member A",
      "cache-mailbox-a",
    );
    const memberB = await seedMember(
      ctx.db,
      "cache-b",
      "Cache Member B",
      "cache-mailbox-b",
    );
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Cache Store",
      orderEmailSenders: ["orders@cache-store.example"],
    });
    const accountA = await insertFieldsFixture(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: memberA.partyId,
    });
    const finAcct = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic Cache Card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: memberA.partyId,
    });

    // Seed 1 unmatched purchase charge, 1 unitemized purchase, 1 incomplete product + failed browser read for A.
    const tx1 = await seedBankTransaction(ctx.db, {
      accountId: finAcct.id,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-12-03",
      postedDate: "2026-12-03",
      merchant: "SYNTHETIC CACHE STORE",
      amount: 1800n,
    });
    const product = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Cache Mug",
    });
    const purchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      vendorAccountId: accountA.id,
      date: "2026-12-03",
    });
    await insertFieldsFixture(ctx.db, "expense", {
      purchaseId: purchase.id,
      productId: product.id,
      name: "Synthetic Cache Mug",
      cost: 1800n,
      costType: "materials",
      lineKind: "principal",
      date: "2026-12-03",
    });
    await q.insert(qualitySnapshot).values([
      {
        entityId: purchase.id,
        kind: "purchase",
        rulesVersion: storedEntryFor("purchase").rulesVersion,
        checks: { purchase_itemization: "gap" },
      },
      {
        entityId: product.id,
        kind: "product",
        rulesVersion: storedEntryFor("product").rulesVersion,
        checks: { product_image: "gap" },
      },
    ]);
    const prodRun = await insertFieldsFixture(ctx.db, "run", {
      purpose: runPurpose.enum.product_enrichment,
      trigger: runTrigger.enum.scheduled,
      status: runStatus.enum.completed,
      actorUserId: memberA.userId,
      actorName: "Cache Member A",
      actorEmail: "cache-a@example.test",
      actorLedgerPartyShortcode: memberA.partyShortcode,
      actorLedgerPartyName: "Cache Member A",
      actorLedgerPartyKind: "member",
      coordinatorModel: coordinatorModelFor("purchase_repair"),
      ledgerPartyId: memberA.partyId,
      vendorId: vendor.id,
      vendorAccountId: accountA.id,
      input: fromPartial({ productId: product.id }),
      startedAt: new Date(DAYTIME_NOW.getTime() - 20 * 60_000),
      endedAt: new Date(DAYTIME_NOW.getTime() - 19 * 60_000),
    });
    await q.insert(browserAgentCommand).values({
      runId: prodRun.id,
      ledgerPartyId: memberA.partyId,
      userId: memberA.userId,
      generation: "gen-cache-fail",
      piTaskId: "task-cache-fail",
      kind: "read",
      url: "https://cache-store.example/mug",
      expectedHost: "cache-store.example",
      status: "failed",
      errorCode: "timeout",
      errorMessage: "Timed out",
      expiresAt: new Date(DAYTIME_NOW.getTime() + 60_000),
      completedAt: new Date(DAYTIME_NOW.getTime() - 18 * 60_000),
    });

    const sourcesData = await readSourcesOverview(ctx.db, {
      shopGate: async () =>
        fromPartial({
          retryAt: null,
          upstream429Count: 0,
          localDeferralCount: 0,
        }),
      parcelAccount: async () => null,
      readProviderGates: async () => [],
    });
    const qualityData = await readQualityOverview(ctx.db);
    const makePorts = (
      party: { id: typeof memberA.partyId; shortcode: string } | null,
    ) => ({
      readSources: async () => ({
        data: {
          ...sourcesData,
          mailImportQueue: { ...sourcesData.mailImportQueue, activeRuns: 1 },
        },
        computedAt: DAYTIME_NOW.toISOString(),
      }),
      readQuality: async () => ({
        data: qualityData,
        computedAt: DAYTIME_NOW.toISOString(),
      }),
      readPulse: async () => ({
        data: null,
        computedAt: DAYTIME_NOW.toISOString(),
      }),
      readMailSearches: async () => ({
        data: [],
        computedAt: DAYTIME_NOW.toISOString(),
      }),
      resolveParty: async () => party,
    });

    // 1. Cold daytime read computes and saves all 5 slow count snapshots.
    const first = await readBackgroundOverview(
      ctx.db,
      memberA.actor,
      makePorts({ id: memberA.partyId, shortcode: memberA.partyShortcode }),
      { accountLimit: BACKGROUND_ACCOUNT_LIMIT_MAX, now: DAYTIME_NOW },
    );
    expect(first.meta.stale).toBeUndefined();
    expect(
      first.data!.goals.find((g) => g.id === "match_payments")?.progress,
    ).toMatchObject({ kind: "fraction", done: 0, total: 1 });
    expect(
      first.data!.goals.find((g) => g.id === "itemize_purchases")?.progress,
    ).toMatchObject({ kind: "fraction", done: 0, total: 1 });
    expect(
      first.data!.goals.find((g) => g.id === "research_products")?.sources[0]
        ?.accounts[0]?.measures,
    ).toMatchObject({ kind: "research", failed: 1 });
    expect(first.data!.activeNow.total).toBe(0);
    expect(first.data!.sharedLimits.openQuestions.totalCount).toBe(0);

    // 2. Mutate count rows AND live rows, then read again while cache is warm.
    // Slow loaders must NOT run; counts stay from cache; live active Run + open question appear immediately.
    await q
      .update(financialTransaction)
      .set({ deletedAt: DAYTIME_NOW })
      .where(eq(financialTransaction.id, tx1.id));
    await q
      .update(qualitySnapshot)
      .set({ checks: { purchase_itemization: "pass" } })
      .where(eq(qualitySnapshot.entityId, purchase.id));
    const liveRun = await insertFieldsFixture(ctx.db, "run", {
      purpose: runPurpose.enum.purchase_repair,
      trigger: runTrigger.enum.manual,
      status: runStatus.enum.running,
      actorUserId: memberA.userId,
      actorName: "Cache Member A",
      actorEmail: "cache-a@example.test",
      actorLedgerPartyShortcode: memberA.partyShortcode,
      actorLedgerPartyName: "Cache Member A",
      actorLedgerPartyKind: "member",
      coordinatorModel: coordinatorModelFor("purchase_repair"),
      ledgerPartyId: memberA.partyId,
      vendorId: vendor.id,
      vendorAccountId: accountA.id,
      startedAt: new Date(DAYTIME_NOW.getTime() - 10_000),
      updatedAt: DAYTIME_NOW,
    });
    await q.insert(needsYouQuestion).values({
      dedupeKey: "cache-live-question:1",
      clusterKey: "cache-live-question",
      kind: "ambiguous_purchaser",
      urgency: "missing_fact",
      status: "open",
      primaryEntity: "purchase",
      primaryEntityId: purchase.id,
      primaryShortcode: purchase.shortcode,
      prompt: "Synthetic live prompt",
      actions: [
        { id: "dismiss", label: "Dismiss", kind: "dismiss", payload: {} },
      ],
      memberPartyId: memberA.partyId,
    });

    const mailCtxSpy = vi.spyOn(
      mailImportRunModule,
      "loadMailImportBucketContext",
    );
    const paymentSpy = vi.spyOn(purchasesModule, "readPaymentMatchSummary");
    const cached = await readBackgroundOverview(
      ctx.db,
      memberA.actor,
      makePorts({ id: memberA.partyId, shortcode: memberA.partyShortcode }),
      { accountLimit: BACKGROUND_ACCOUNT_LIMIT_MAX, now: DAYTIME_NOW },
    );
    expect(mailCtxSpy).not.toHaveBeenCalled();
    expect(paymentSpy).not.toHaveBeenCalled();
    expect(cached.meta.stale).toBeUndefined();
    // Saved counts stayed at their cached values (1 unmatched charge, 0/1 itemized).
    expect(
      cached.data!.goals.find((g) => g.id === "match_payments")?.progress,
    ).toMatchObject({ kind: "fraction", done: 0, total: 1 });
    expect(
      cached.data!.goals.find((g) => g.id === "itemize_purchases")?.progress,
    ).toMatchObject({ kind: "fraction", done: 0, total: 1 });
    // Live parts updated immediately without waiting for count cache expiry.
    // The saved Sources copy still names an import that has since finished.
    expect(
      cached.data!.goals.find((g) => g.id === "import_order_email")?.state,
    ).not.toBe("running");
    expect(cached.data!.activeNow.total).toBe(1);
    expect(cached.data!.activeNow.items[0]?.runId).toBe(liveRun.shortcode);
    expect(cached.data!.sharedLimits.openQuestions.totalCount).toBe(1);
    // Live repair run overrides saved count state to running.
    expect(
      cached.data!.goals.find((g) => g.id === "itemize_purchases")?.state,
    ).toBe("running");
    mailCtxSpy.mockRestore();
    paymentSpy.mockRestore();

    // 3. Viewer scoping: delegated agent and member B never read member A's direct product/itemization snapshots,
    // while sharing household mail/payment/parcel snapshots.
    const mailSpyForB = vi.spyOn(
      mailImportRunModule,
      "loadMailImportBucketContext",
    );
    const paymentSpyForB = vi.spyOn(purchasesModule, "readPaymentMatchSummary");
    const agentView = await readBackgroundOverview(
      ctx.db,
      memberA.delegatedActor,
      makePorts({ id: memberA.partyId, shortcode: memberA.partyShortcode }),
      { accountLimit: BACKGROUND_ACCOUNT_LIMIT_MAX, now: DAYTIME_NOW },
    );
    const memberBView = await readBackgroundOverview(
      ctx.db,
      memberB.actor,
      makePorts({ id: memberB.partyId, shortcode: memberB.partyShortcode }),
      { accountLimit: BACKGROUND_ACCOUNT_LIMIT_MAX, now: DAYTIME_NOW },
    );
    // Household keys were reused without recomputing for agent or member B.
    expect(mailSpyForB).not.toHaveBeenCalled();
    expect(paymentSpyForB).not.toHaveBeenCalled();
    // Neither agent nor member B sees member A's private Chrome failure count.
    expect(
      agentView.data!.goals.find((g) => g.id === "research_products")
        ?.sources[0]?.accounts[0]?.measures,
    ).toMatchObject({ kind: "research", failed: null });
    expect(
      memberBView.data!.goals.find((g) => g.id === "research_products")
        ?.sources[0]?.accounts[0]?.measures,
    ).toMatchObject({ kind: "research", failed: null });
    mailSpyForB.mockRestore();
    paymentSpyForB.mockRestore();

    // 4. Stale read returns at once with meta.stale=true and refreshes in afterResponse (waitUntil).
    const staleAt = new Date(DAYTIME_NOW.getTime() - 10 * 60_000);
    const keysToAge = [
      MAIL_ACCOUNTS_SNAPSHOT_KEY,
      PAYMENT_MATCH_SNAPSHOT_KEY,
      ACTIVE_PARCELS_SNAPSHOT_KEY,
      ITEMIZATION_ACCOUNTS_SNAPSHOT_KEY,
      productAccountsSnapshotKey(memberA.userId, true, memberA.partyId),
    ];
    for (const key of keysToAge) {
      await q
        .update(observabilitySnapshot)
        .set({ computedAt: staleAt })
        .where(eq(observabilitySnapshot.key, key));
    }
    const waitUntilTasks: Promise<unknown>[] = [];
    const staleResp = await runWithExecutionCtx(
      { waitUntil: (task) => waitUntilTasks.push(task) },
      () =>
        readBackgroundOverview(
          ctx.db,
          memberA.actor,
          makePorts({ id: memberA.partyId, shortcode: memberA.partyShortcode }),
          { accountLimit: BACKGROUND_ACCOUNT_LIMIT_MAX, now: DAYTIME_NOW },
        ),
    );
    expect(staleResp.meta.stale).toBe(true);
    // Immediately returned old counts before waitUntil finished.
    expect(
      staleResp.data!.goals.find((g) => g.id === "match_payments")?.progress,
    ).toMatchObject({ kind: "fraction", done: 0, total: 1 });
    expect(
      staleResp.data!.goals.find((g) => g.id === "itemize_purchases")?.progress,
    ).toMatchObject({ kind: "fraction", done: 0, total: 1 });
    expect(waitUntilTasks.length).toBeGreaterThan(0);

    // Refreshes share one task, so they run in turn instead of filling the pool.
    expect(waitUntilTasks).toHaveLength(1);
    await Promise.all(waitUntilTasks);

    // Subsequent read serves the refreshed counts (0 unmatched charges, 1/1 itemized), no longer stale,
    // and itemize_purchases stays "running" (never "done") while liveRun is still active!
    const refreshed = await readBackgroundOverview(
      ctx.db,
      memberA.actor,
      makePorts({ id: memberA.partyId, shortcode: memberA.partyShortcode }),
      { accountLimit: BACKGROUND_ACCOUNT_LIMIT_MAX, now: DAYTIME_NOW },
    );
    expect(refreshed.meta.stale).toBeUndefined();
    expect(
      refreshed.data!.goals.find((g) => g.id === "match_payments")?.progress,
    ).toMatchObject({ kind: "fraction", done: 0, total: 0 });
    expect(
      refreshed.data!.goals.find((g) => g.id === "itemize_purchases")?.progress,
    ).toMatchObject({ kind: "fraction", done: 1, total: 1 });
    expect(
      refreshed.data!.goals.find((g) => g.id === "itemize_purchases")?.state,
    ).toBe("running");

    // 5. Failed background refresh keeps the last good counts intact.
    await seedBankTransaction(ctx.db, {
      accountId: finAcct.id,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-12-03",
      postedDate: "2026-12-03",
      merchant: "SYNTHETIC KEEP GOOD",
      amount: 2200n,
    });
    // Force refresh once so "last good" has 1 unmatched charge.
    const withGood = await readBackgroundOverview(
      ctx.db,
      memberA.actor,
      makePorts({ id: memberA.partyId, shortcode: memberA.partyShortcode }),
      {
        accountLimit: BACKGROUND_ACCOUNT_LIMIT_MAX,
        forceRefresh: true,
        now: DAYTIME_NOW,
      },
    );
    expect(
      withGood.data!.goals.find((g) => g.id === "match_payments")?.progress,
    ).toMatchObject({ kind: "fraction", done: 0, total: 1 });

    // Age paymentMatch snapshot, fail its background refresh, and verify last good counts remain.
    await q
      .update(observabilitySnapshot)
      .set({ computedAt: new Date(DAYTIME_NOW.getTime() - 10 * 60_000) })
      .where(eq(observabilitySnapshot.key, PAYMENT_MATCH_SNAPSHOT_KEY));
    const failingRefreshSpy = vi
      .spyOn(purchasesModule, "readPaymentMatchSummary")
      .mockRejectedValue(new Error("synthetic payment refresh failure"));
    const failedTasks: Promise<unknown>[] = [];
    const staleWithFailedRefresh = await runWithExecutionCtx(
      { waitUntil: (task) => failedTasks.push(task) },
      () =>
        readBackgroundOverview(
          ctx.db,
          memberA.actor,
          makePorts({ id: memberA.partyId, shortcode: memberA.partyShortcode }),
          { accountLimit: BACKGROUND_ACCOUNT_LIMIT_MAX, now: DAYTIME_NOW },
        ),
    );
    expect(staleWithFailedRefresh.meta.stale).toBe(true);
    expect(
      staleWithFailedRefresh.data!.goals.find((g) => g.id === "match_payments")
        ?.progress,
    ).toMatchObject({ kind: "fraction", done: 0, total: 1 });
    await Promise.all(failedTasks);

    // Still returns last good counts (0/1), never blanked or overwritten with empty.
    const afterFailedRefresh = await readBackgroundOverview(
      ctx.db,
      memberA.actor,
      makePorts({ id: memberA.partyId, shortcode: memberA.partyShortcode }),
      { accountLimit: BACKGROUND_ACCOUNT_LIMIT_MAX, now: DAYTIME_NOW },
    );
    expect(
      afterFailedRefresh.data!.goals.find((g) => g.id === "match_payments")
        ?.progress,
    ).toMatchObject({ kind: "fraction", done: 0, total: 1 });

    // A failed manual Refresh also keeps the last good counts and their age.
    const failedForce = await readBackgroundOverview(
      ctx.db,
      memberA.actor,
      makePorts({ id: memberA.partyId, shortcode: memberA.partyShortcode }),
      {
        accountLimit: BACKGROUND_ACCOUNT_LIMIT_MAX,
        forceRefresh: true,
        now: DAYTIME_NOW,
      },
    );
    expect(failedForce.meta.stale).toBe(true);
    expect(failedForce.data!.inputComputedAt.paymentMatch).toBe(
      new Date(DAYTIME_NOW.getTime() - 10 * 60_000).toISOString(),
    );
    expect(
      failedForce.data!.goals.find((g) => g.id === "match_payments")?.progress,
    ).toMatchObject({ kind: "fraction", done: 0, total: 1 });

    // 6. Cold failure must never save an empty snapshot and must not blank other inputs.
    await q
      .delete(observabilitySnapshot)
      .where(eq(observabilitySnapshot.key, PAYMENT_MATCH_SNAPSHOT_KEY));
    const coldFailed = await readBackgroundOverview(
      ctx.db,
      memberA.actor,
      makePorts({ id: memberA.partyId, shortcode: memberA.partyShortcode }),
      { accountLimit: BACKGROUND_ACCOUNT_LIMIT_MAX, now: DAYTIME_NOW },
    );
    expect(coldFailed.data!.inputComputedAt.paymentMatch).toBeNull();
    expect(
      coldFailed.data!.goals.find((g) => g.id === "match_payments")?.state,
    ).toBe("unknown");
    expect(
      coldFailed.data!.goals.find((g) => g.id === "itemize_purchases")?.state,
    ).toBe("running");
    const persistedRows = await q
      .select({ key: observabilitySnapshot.key })
      .from(observabilitySnapshot)
      .where(eq(observabilitySnapshot.key, PAYMENT_MATCH_SNAPSHOT_KEY));
    expect(persistedRows).toHaveLength(0);
    failingRefreshSpy.mockRestore();
  });
});
