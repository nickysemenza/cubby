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
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import {
  buildMailImportBucketSendersSql,
  loadMailImportBucketContext,
} from "~/domains/purchase-import/server/repo/mail-import-run";
import { setHistoricalMailImport } from "~/domains/purchase-import/server/repo/mail-import-settings";
import * as readCronGateModule from "~/domains/work/server/repo/read-cron-gate";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { account, user } from "~/server/db/auth.schema";
import { browserAgentCommand } from "~/server/db/browser-companion-schema";
import { getDb } from "~/server/db/helpers/core";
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
} from "~/server/db/schema";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import { COORDINATOR_SLOT_POOL } from "~/server/machinery/cron-gate/client";
import { executeBackgroundJobV4 } from "~/server/workflows/background-tasks/dispatch-v4";

import { readBackgroundOverview } from "./background-overview";
import {
  buildItemizationAccountsSql,
  buildOverviewRunRowsSql,
  buildProductAccountsSql,
  buildUnlinkedMailAccountsSql,
  readMailboxSearches,
} from "./background-overview-inputs";
import {
  recordDailyGoalProgress,
  upsertDailyGoalProgress,
} from "./goal-progress-day";
import { readHouseholdPulse } from "./household-pulse";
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
});

async function seedMember(
  db: ReturnType<typeof withTestDb>["db"],
  tag: string,
  name: string,
  mailboxId: string,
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
    const redirectRun = await insertFieldsFixture(ctx.db, "run", {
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

    // Direct owner sees browser_read_failed, redirectOrigin, and browser_evidence Run details.
    expect(
      dataA.recentEvents.some(
        (e) =>
          e.kind === "browser_read_failed" &&
          e.runId === redirectRun.shortcode &&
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
    expect(
      emailNodes.some(
        (n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "Email",
      ),
    ).toBe(false);
    expect(
      emailNodes.some(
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

    // --- FINISHED statuses: excluded from all buckets; acctFinishedOnly gets NO row ---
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

    // Account with only finished emails gets no row.
    expect(
      mainSource.accounts.some(
        (a) => a.vendorAccountId === acctFinishedOnly.shortcode,
      ),
    ).toBe(false);

    // Tried-only member must NOT show "Queued" (neither member nor account row).
    const triedSource = importGoal.sources.find(
      (s) => s.memberShortcode === memberTriedOnly.partyShortcode,
    )!;
    expect(triedSource.state).toBe("done");
    expect(triedSource.stateLabel).not.toBe("Queued");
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
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(DAYTIME_NOW);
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
      sql`EXPLAIN (FORMAT JSON) ${buildItemizationAccountsSql(10, memberA.userId)}`,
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
});
