import { buildActorContext } from "@cubby/schemas/context";
import { dataChecksByEntity } from "@cubby/schemas/data-quality";
import { emailLinkState } from "@cubby/schemas/email-fields";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import { mailboxClassification } from "@cubby/schemas/mailbox-research";
import { CAPTURE_PRODUCT_KIND } from "@cubby/schemas/product-capture-research";
import {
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
  mailboxCursor,
  orderMail,
  qualitySnapshot,
  run as runTable,
  shopSyncWindowReceipt,
} from "~/server/db/schema";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import { COORDINATOR_SLOT_POOL } from "~/server/machinery/cron-gate/client";

import { readBackgroundOverview } from "./background-overview";
import {
  buildOverviewRunRowsSql,
  buildUnlinkedMailAccountsSql,
  readMailboxSearches,
} from "./background-overview-inputs";
import { readHouseholdPulse } from "./household-pulse";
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
      .set({ attributedVendorId: vendorBeta.id })
      .where(eq(emailTable.id, emailA2.id));

    // Email 3: unattributed (attributedVendorId: null) on sharedSender (counts under both sibling brands as shared).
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
    expect(importMail.overlapNote).toContain("each email once");
    const mailAccounts = importMail.sources.flatMap((s) => s.accounts);
    const alphaRow = mailAccounts.find(
      (a) => a.vendorAccountId === accountAlpha.shortcode,
    );
    const betaRow = mailAccounts.find(
      (a) => a.vendorAccountId === accountBeta.shortcode,
    );
    expect(alphaRow?.state).toBe("running");
    expect(betaRow?.state).toBe("waiting");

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

    // Item 12: Shared products across accountAlpha and accountBeta flag countsShared + overlapNote.
    const researchGoal = dataA.goals.find((g) => g.id === "research_products")!;
    expect(researchGoal.overlapNote).toContain("each product once");
    expect(
      researchGoal.sources
        .flatMap((s) => s.accounts)
        .every((a) => a.countsShared),
    ).toBe(true);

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
    expect(
      degradedOverview.data!.goals.find((g) => g.id === "itemize_purchases")
        ?.state,
    ).toBe("unknown");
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
});
