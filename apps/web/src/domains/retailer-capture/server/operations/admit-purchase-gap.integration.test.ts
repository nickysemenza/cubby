import {
  browserCommandObservation,
  browserPageReference,
  type BrowserCommandObservation,
  type BrowserEvidenceRunInput,
  type PurchaseRepairRunInput,
} from "@cubby/schemas/browser-repair";
import { systemActor, type ActorContext } from "@cubby/schemas/context";
import {
  parseEntityId,
  parseShortcodeFor,
  type EmailShortcode,
  type FinancialAccountId,
  type ImageShortcode,
  type LedgerPartyId,
  type PurchaseId,
  type RunShortcode,
  type UserId,
} from "@cubby/schemas/identifiers";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import { purchaseRepairContextMcpResult } from "@cubby/schemas/purchase-agent-services";
import { testUserId } from "@cubby/schemas/testing";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import {
  createRegistry,
  Harness,
  type TaskId,
} from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { fromPartial } from "@total-typescript/shoehorn";
import { and, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import { seedEmailLinkDecision } from "tooling/test/shared-suggestion-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { purchaseFinancialMismatch } from "~/domains/financial-transaction/server/repo/financial-reconciliation";
import {
  productionImageStoragePorts,
  stageBrowserUploads,
} from "~/domains/image/server/repo/image-storage";
import {
  orderMailContentKey,
  productionOrderMailContentStorage,
  putOrderMailContent,
} from "~/domains/mail/server/repo/order-mail-content-storage";
import { answerNeedsYouQuestion } from "~/domains/needs-you/server/repo/answer-needs-you";
import { readNeedsYouQuestions } from "~/domains/needs-you/server/repo/read-needs-you";
import {
  BrowserCommandSignal,
  browserRepairExtension,
} from "~/domains/purchase-agent/server/service/browser-tools";
import { runServicesFor } from "~/domains/purchase-import/server/operations/agent-services";
import {
  mailSource,
  memberImport,
  retainedMailFixture,
} from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { authorizePurchaseAgent } from "~/domains/purchase-import/server/repo/purchase-agent-workerd.fixtures";
import { syntheticRetainedMail } from "~/domains/purchase-import/server/service/gmail/retained-mail.fixtures";
import { convergeFinancialEvidence } from "~/domains/purchase-money/server/repo/financial-convergence";
import { recordUndoneOrder } from "~/domains/purchase-money/server/repo/itemization-undo";
import { undoPurchaseItemization } from "~/domains/purchase-money/server/repo/purchase-itemization";
import {
  controlRun,
  markRunFailed,
  redispatchFundingPausedImports,
} from "~/domains/run/server/repo/run-control";
import {
  resumeAuthorizedRuns,
  pauseRunForAuthorization,
} from "~/domains/run/server/repo/run-control";
import { insertOperation } from "~/domains/run/server/repo/run-operation";
import { workQueueComposition } from "~/domains/work/server/service/work-queue-composition";
import {
  householdDateTime,
  householdLocalDate,
  shiftPlainDate,
} from "~/lib/household-date";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import * as runFeature from "~/server/ai/run-feature";
import { setCfEnv } from "~/server/cf-env";
import * as mediaStore from "~/server/clients/s3";
import { user } from "~/server/db/auth.schema";
import {
  browserAgentCommand,
  browserCompanionGrant,
  browserOrderLocator,
  browserRepairProposal,
} from "~/server/db/browser-companion-schema";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { insertAndReturn } from "~/server/db/helpers/crud";
import { notDeleted } from "~/server/db/helpers/predicates";
import { outer } from "~/server/db/helpers/related";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { vendor, vendorAccount } from "~/server/db/schema";
import {
  email,
  entityAttachment,
  expense,
  externalSource,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  image,
  orderMail,
  orderMailEvent,
  product,
  purchase,
  run,
  vendor as vendorTable,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { needsYouQuestion } from "~/server/db/tables/needs-you";
import { setDataException } from "~/server/generic/data-quality/repo/exceptions";
import { readRecordWorkQueueWith } from "~/server/generic/work-queue/repo/work-queue";
import { captureWasm } from "~/server/wasm-capture";

import { claimAsExtraction } from "../policy/ai-receipt-extraction";
import { signedInSince } from "../repo/browser-evidence";
import { resolveBrowserInstance, revokeMemberGrant } from "../repo/grants";
import * as writesSwitch from "../repo/itemization-switch";
import { reserveBrowserMedia } from "../repo/media-reservations";
import { updateMemberSettings } from "../repo/settings";
import { admitPurchaseGap } from "./admit-purchase-gap";
import { answerRepairQuestion } from "./answer-repair-question";
import {
  readBrowserCommand,
  claimNextBrowserCommand,
  enqueueBrowserCommand,
  loadActivePurchaseRepairRun,
  reportBrowserCommandResult,
} from "./browser-command-lifecycle";
import {
  loadPurchaseRepairContext,
  readBrowserRunStatusForGrant,
  saveBrowserRepairProposal,
  startPurchaseRepairRun,
} from "./browser-repair";
import type { ActiveGrant } from "./capture-endpoint";
import { itemizePurchase } from "./itemize-purchase";
import { linkProducts } from "./link-products";
import { readMemberPage } from "./member-browser";
import type { EnterRepair } from "./repair-target";
import { saveOrderPage, undoRepairWrite } from "./save-order-page";
import { saveProductCover } from "./save-product-cover";

const HOST = "store.example";
const ORIGIN = `https://${HOST}`;
const pageOf = (orderId: string) => `${ORIGIN}/orders/${orderId}`;
const today = () => householdLocalDate(new Date());
type HistoryStop = { reason?: "challenge" | "identity"; paused?: boolean };

/** Move the kernel's household clock. The harness puts it back. */
const setHouseholdClock = (iso: string) =>
  Object.assign(globalThis, {
    [Symbol.for("cubby.test.admission-clock-offset")]:
      Date.parse(iso) - Date.now(),
  });

// Every member, store, order number and page here is synthetic.
describe("a repair Run that Cubby starts by itself", () => {
  const ctx = withTestDb();
  const q = () => repositoryQueries(ctx.db);
  /** The member who has the switches in hand, unless a test names another. */
  let owner: LedgerPartyId;
  const setRepairWritesSwitch = (
    db: typeof ctx.db,
    input: Parameters<typeof writesSwitch.setRepairWritesSwitch>[1],
    by = owner,
  ) => writesSwitch.setRepairWritesSwitch(db, input, by);

  beforeEach(() =>
    setCfEnv(
      fromPartial<Env>({
        BACKGROUND_QUEUE: {
          send: async () => undefined,
          sendBatch: async () => undefined,
        },
      }),
    ),
  );
  afterEach(() => {
    setCfEnv(undefined);
    vi.restoreAllMocks();
  });

  async function browser(userId: UserId): Promise<ActiveGrant> {
    const instance = await resolveBrowserInstance(
      ctx.db,
      userId,
      crypto.randomUUID(),
      { autoRegister: true },
    );
    if (instance.kind !== "active") throw new Error("No synthetic browser");
    return {
      grantId: instance.grant.id,
      deviceLabel: instance.grant.deviceLabel,
      member: instance.member,
      memberName: instance.memberName,
    };
  }

  async function member(actor: ActorContext, vendorId: string, name: string) {
    const party = await insert(ctx.db, "ledgerParty", {
      kind: "member",
      userId: actor.userId,
      name,
    });
    const account = await insert(ctx.db, "vendorAccount", {
      ledgerPartyId: party.id,
      vendorId: parseEntityId("vendor", vendorId),
    });
    const profile = {
      vendorAccount: parseShortcodeFor("vendorAccount", account.shortcode),
      accountIdentityDigest: await sha256Hex(`${HOST}:${name}`),
      history: { origin: ORIGIN, key: await sha256Hex(`${ORIGIN}/orders`) },
    };
    return { party, account, profile, primary: await browser(actor.userId) };
  }

  /** Another member with an account at the same store and a browser. */
  async function partnerOf(home: { vendor: { id: string } }) {
    const partnerId = testUserId("synthetic-partner");
    await q().insert(user).values({
      id: partnerId,
      name: "Synthetic partner",
      email: "partner@example.test",
      updatedAt: new Date(),
    });
    return member(
      { ...ctx.actor, userId: partnerId },
      home.vendor.id,
      "Synthetic partner",
    );
  }

  async function household() {
    const { db, actor } = ctx;
    const vendor = await insert(db, "vendor", {
      name: "Synthetic store",
      website: ORIGIN,
      browserDomains: [HOST],
      orderUrlTemplate: `${ORIGIN}/orders/{orderId}`,
    });
    const home = await member(actor, vendor.id, "Synthetic member");
    owner = home.party.id;
    await setRepairWritesSwitch(db, { enabled: true, unattended: true });

    const order = (
      orderId: string,
      change: {
        daysAgo?: number;
        account?: "none";
        pinned?: boolean;
        cancelled?: boolean;
      } = {},
    ) =>
      insert(db, "purchase", {
        displayLabel: `Order ${orderId}`,
        date: shiftPlainDate(today(), -(change.daysAgo ?? 1)),
        vendorId: vendor.id,
        orderId,
        itemizationExpectation: "required",
        ...(change.account !== "none" && { vendorAccountId: home.account.id }),
        ...(change.pinned && { purchaserOverrideId: home.party.id }),
        ...(change.cancelled && { lifecycleDisposition: "cancelled" }),
      });

    /** Record a payment for each of the member's orders that lacks one. */
    async function payAll(grant = home.primary, account = home.account) {
      const orders = await q()
        .select({ id: purchase.id, orderId: purchase.orderId })
        .from(purchase)
        .where(
          and(
            isNotNull(purchase.orderId),
            or(
              eq(purchase.purchaserOverrideId, grant.member.ledgerPartyId),
              eq(purchase.vendorAccountId, account.id),
            ),
            sql`NOT EXISTS (SELECT 1 FROM ${financialTransactionAllocation}
              WHERE ${financialTransactionAllocation.purchaseId} = ${purchase.id})`,
          ),
        );
      const card = await insert(db, "financialAccount", {
        name: "Synthetic wallet",
        identity: { kind: "cash" },
        ledgerPartyId: grant.member.ledgerPartyId,
      });
      for (const { id } of orders) {
        const charge = await seedBankTransaction(db, {
          accountId: card.id,
          kind: "purchase",
          status: "posted",
          amount: 1200n,
          transactionDate: today(),
          postedDate: today(),
          merchant: vendor.name,
        });
        await q().insert(financialTransactionAllocation).values({
          transactionId: charge.id,
          purchaseId: id,
          amountMinor: 1200n,
        });
      }
      return orders.map(({ orderId }) => orderId!);
    }

    const admit = (grant = home.primary) => admitPurchaseGap(db, grant);
    return { ...home, vendor, order, payAll, admit };
  }

  const load = async (code: RunShortcode | null) => {
    if (!code) throw new Error("No Run was started");
    const [row] = await q().select().from(run).where(eq(run.shortcode, code));
    return row!;
  };
  /** A finished history check, as browsers ran them before. The newest one of
   * an order holds its key. */
  async function pastCheck(
    grant: ActiveGrant,
    profile: Awaited<ReturnType<typeof member>>["profile"],
    order: { id: string; orderId: string | null },
    outcome: Pick<
      BrowserEvidenceRunInput,
      "result" | "challengedAt" | "otherLoginAt"
    >,
  ) {
    if (!order.orderId) throw new Error("No order to check");
    const clientKey = `browser-evidence:${profile.vendorAccount}:${order.orderId}`;
    await q()
      .update(run)
      .set({ clientKey: null })
      .where(eq(run.clientKey, clientKey));
    const now = new Date();
    const status = !outcome.result
      ? ("paused_offline" as const)
      : outcome.result.kind === "refused"
        ? ("failed" as const)
        : ("completed" as const);
    await insert(ctx.db, "run", {
      actorUserId: grant.member.userId,
      ledgerPartyId: grant.member.ledgerPartyId,
      actorName: grant.memberName,
      actorEmail: "",
      purpose: "background",
      trigger: "scheduled",
      status,
      clientKey,
      endedAt: outcome.result ? now : null,
      input: {
        kind: "browser_evidence",
        version: 1,
        automatic: true,
        grantId: grant.grantId,
        approval: {
          kind: "missing_order",
          ...profile,
          orderNumber: order.orderId,
        },
        binding: await sha256Hex(order.id),
        approvedUntil: new Date(now.getTime() + 86_400_000).toISOString(),
        nextPage: 1,
        attempts: 1,
        leaseUntil: null,
        retryAfter: null,
        ...outcome,
      },
    });
  }
  const found: Parameters<typeof pastCheck>[3] = {
    result: { kind: "missing_order", orderFound: true, pagesRead: 1 },
  };
  /** The purchase a repair Run is about. */
  const orderOf = async (code: RunShortcode | null) => {
    const { purchaseShortcode } = (await load(code)).input as {
      purchaseShortcode: string;
    };
    const [row] = await q()
      .select({ id: purchase.id, orderId: purchase.orderId })
      .from(purchase)
      .where(eq(purchase.shortcode, purchaseShortcode));
    return row!;
  };
  const finish = async (
    code: RunShortcode | null,
    status: "completed" | "failed" | "cancelled" = "completed",
  ) => {
    const { id } = await load(code);
    await q()
      .update(run)
      .set({ status, endedAt: new Date() })
      .where(eq(run.id, id));
  };
  const repairs = () =>
    q().$count(
      run,
      and(eq(run.purpose, "purchase_repair"), eq(run.trigger, "scheduled")),
    );

  const visit = async (
    code: RunShortcode | null,
    url: string,
    kind: "read" | "reread" | "follow" = "read",
  ) => {
    const row = await load(code);
    return enqueueBrowserCommand(ctx.db, row.id, {
      commandId: crypto.randomUUID(),
      generation: row.dispatchEventId!,
      piTaskId: crypto.randomUUID(),
      kind,
      url,
    });
  };
  const report = (
    grant: ActiveGrant,
    command: { id: string; claimToken: string; url: string },
    page: Partial<BrowserCommandObservation>,
  ) =>
    reportBrowserCommandResult(ctx.db, grant, command.id, {
      outcome: "completed",
      claimToken: command.claimToken,
      observation: {
        url: command.url,
        finalUrl: command.url,
        origin: ORIGIN,
        title: "Order details",
        kind: "order",
        headings: [],
        text: "",
        tables: [],
        identifiers: {},
        links: [],
        images: [],
        challenge: { detected: false },
        truncated: false,
        observedAt: new Date().toISOString(),
        ...page,
      },
    });
  /** A poll by a browser whose build can leave pictures alone. */
  const claimNext = (grant: ActiveGrant) =>
    claimNextBrowserCommand(ctx.db, grant, undefined, true);
  const claimed = async (grant: ActiveGrant) => {
    const { command } = await claimNext(grant);
    if (!command) throw new Error("No command was handed out");
    return command;
  };

  it("starts one private Run for a paid order", async () => {
    const home = await household();
    const target = await home.order("SYN-1001");
    expect(await home.admit()).toBeNull();
    expect(await home.payAll()).toEqual(["SYN-1001"]);

    const started = await Promise.all([home.admit(), home.admit()]);
    expect(started.filter(Boolean)).toHaveLength(1);
    const code = started.find(Boolean)!;
    expect(await load(code)).toMatchObject({
      trigger: "scheduled",
      cause: "scheduled",
      status: "running",
      input: {
        mode: "repair",
        includedOnly: true,
        purchaseShortcode: target.shortcode,
        initialUrl: pageOf("SYN-1001"),
        targetGrantId: home.primary.grantId,
      },
    });
    expect(await home.admit()).toBeNull();
    await finish(code);
    expect(await home.admit()).toBeNull();
    expect(await repairs()).toBe(1);
  });

  it("starts once more for new money or a new start page, and for nothing else", async () => {
    const home = await household();
    const target = await home.order("SYN-1001");
    await home.payAll();
    await finish(await home.admit());
    const change = (set: Partial<typeof purchase.$inferInsert>) =>
      q().update(purchase).set(set).where(eq(purchase.id, target.id));

    await change({ displayLabel: "Renamed" });
    expect(await home.admit()).toBeNull();

    // The bank's charge arrives.
    await insert(ctx.db, "expense", {
      name: "Synthetic store",
      purchaseId: target.id,
      date: today(),
      cost: 1200n,
      lineBasis: "allocation",
      lineKind: "principal",
      costType: "materials",
      trade: "other",
    });
    await finish(await home.admit());
    expect(await home.admit()).toBeNull();

    await q()
      .insert(browserOrderLocator)
      .values({
        ledgerPartyId: home.party.id,
        vendorId: home.vendor.id,
        purchaseId: target.id,
        orderKey: "order:SYN-1001",
        verifiedAt: new Date(),
        detailUrl: `${ORIGIN}/account/orders/SYN-1001`,
      });
    const moved = await home.admit();
    expect((await load(moved)).input).toMatchObject({
      initialUrl: `${ORIGIN}/account/orders/SYN-1001`,
    });
    await finish(moved);
    expect(await home.admit()).toBeNull();
    expect(await repairs()).toBe(3);
  });

  it("hands its page to no other browser", async () => {
    const home = await household();
    await home.order("SYN-1002");
    await home.payAll();
    const second = await browser(ctx.actor.userId);
    const partner = await partnerOf(home);
    expect(await home.admit(partner.primary)).toBeNull();
    const code = await home.admit();
    expect(await visit(code, pageOf("SYN-1002"))).toMatchObject({
      status: "queued",
    });
    for (const grant of [second, partner.primary])
      expect(await claimNext(grant)).toMatchObject({ command: null });
    expect((await claimed(home.primary)).url).toBe(pageOf("SYN-1002"));
  });

  it("admits a purchase without an account only when it is the member's and paid", async () => {
    const home = await household();
    const pinned = await home.order("SYN-1001", {
      account: "none",
      pinned: true,
    });
    await home.order("SYN-1002", { account: "none" });
    expect(await home.admit()).toBeNull();
    expect(await home.payAll()).toEqual(["SYN-1001"]);
    const code = await home.admit();
    expect((await load(code)).input).toMatchObject({
      purchaseShortcode: pinned.shortcode,
    });
    await finish(code);
    expect(await home.admit()).toBeNull();
  });

  it("starts nothing for a member who did not turn it on", async () => {
    const home = await household();
    const partner = await partnerOf(home);
    await insert(ctx.db, "purchase", {
      date: today(),
      displayLabel: "Synthetic order",
      vendorId: home.vendor.id,
      vendorAccountId: partner.account.id,
      orderId: "SYN-1002",
      itemizationExpectation: "required",
    });
    await home.payAll(partner.primary, partner.account);
    const start = () => home.admit(partner.primary);
    const own = (unattended?: boolean) =>
      setRepairWritesSwitch(
        ctx.db,
        { enabled: true, ...(unattended !== undefined && { unattended }) },
        partner.party.id,
      );
    expect(await own()).toEqual({ enabled: true, unattended: false });
    expect(await start()).toBeNull();
    expect(await own(true)).toEqual({ enabled: true, unattended: true });
    const code = await start();
    expect(code).not.toBeNull();

    // The household stop stays above it, and each member keeps their own.
    await setRepairWritesSwitch(ctx.db, { enabled: false });
    expect(await visit(code, pageOf("SYN-1002"))).toMatchObject({
      status: "refused",
    });
    await own(false);
    expect(await setRepairWritesSwitch(ctx.db, { enabled: true })).toEqual({
      enabled: true,
      unattended: true,
    });
    expect(await visit(code, pageOf("SYN-1002"))).toMatchObject({
      status: "refused",
    });
  });

  it("starts nothing once the grant is gone", async () => {
    const home = await household();
    await home.order("SYN-1001");
    await home.payAll();
    await revokeMemberGrant(ctx.db, ctx.actor.userId, home.primary.grantId);
    expect(await home.admit()).toBeNull();
    expect(await repairs()).toBe(0);
  });

  it("skips purchases that no longer need their items from a page", async () => {
    const home = await household();
    const orders = [
      await home.order("SYN-1001"),
      await home.order("SYN-1002"),
      await home.order("SYN-1003"),
      await home.order("SYN-1004"),
    ] as const;
    await home.payAll();
    const [waived, cancelled, expected, listed] = orders;
    await setDataException(
      ctx.db,
      {
        entityId: waived.shortcode,
        check: "purchase_itemization",
        reason: "history_expired",
        note: "The synthetic archive expired.",
      },
      ctx.actor,
    );
    await q()
      .update(purchase)
      .set({ lifecycleDisposition: "cancelled" })
      .where(eq(purchase.id, cancelled.id));
    await q()
      .update(purchase)
      .set({ itemizationExpectation: "not_expected" })
      .where(eq(purchase.id, expected.id));
    await insert(ctx.db, "expense", {
      name: "Synthetic mug",
      purchaseId: listed.id,
      date: today(),
      cost: 1200n,
      lineBasis: "item_line",
      lineKind: "principal",
      costType: "materials",
      trade: "other",
    });
    expect(await home.admit()).toBeNull();
  });

  it("leaves a purchase alone while a member repairs it and after", async () => {
    const home = await household();
    const target = await home.order("SYN-1001");
    await home.payAll();
    const { runShortcode } = await startPurchaseRepairRun(
      ctx.db,
      { userId: ctx.actor.userId, name: "Synthetic member", email: null },
      {
        ...home.party,
        shortcode: parseShortcodeFor("ledgerParty", home.party.shortcode),
      },
      {
        purchaseShortcode: parseShortcodeFor("purchase", target.shortcode),
        mode: "investigate",
      },
    );
    expect(await home.admit()).toBeNull();
    await finish(runShortcode);
    expect(await home.admit()).toBeNull();
  });

  it("refuses a start page that is not this store's order page", async () => {
    const home = await household();
    await home.order("SYN-1001");
    await home.payAll();
    for (const orderUrlTemplate of [
      "https://elsewhere.example/orders/{orderId}",
      "javascript:open('{orderId}')",
      `${ORIGIN}/orders`,
      `${ORIGIN}/orders/latest#{orderId}`,
      `${ORIGIN}/orders/{orderId}-1`,
      null,
    ]) {
      await q()
        .update(vendorTable)
        .set({ orderUrlTemplate })
        .where(eq(vendorTable.id, home.vendor.id));
      expect([orderUrlTemplate, await home.admit()]).toEqual([
        orderUrlTemplate,
        null,
      ]);
    }
  });

  it("starts nothing when two stores claim the page's host", async () => {
    const home = await household();
    await home.order("SYN-1001");
    await home.payAll();
    const twin = await insert(ctx.db, "vendor", {
      name: "Synthetic twin store",
      website: ORIGIN,
      browserDomains: [HOST],
    });
    await insert(ctx.db, "vendorAccount", {
      ledgerPartyId: home.party.id,
      vendorId: twin.id,
    });
    expect(await home.admit()).toBeNull();
  });

  it("stops at the switch, the quiet hours and the sample limits", async () => {
    const home = await household();
    for (const n of [1, 2, 3, 4])
      await home.order(`SYN-100${n}`, { daysAgo: 5 - n });
    await home.payAll();

    await setRepairWritesSwitch(ctx.db, { enabled: true, unattended: false });
    expect(await home.admit()).toBeNull();
    await setRepairWritesSwitch(ctx.db, { enabled: false, unattended: true });
    expect(await home.admit()).toBeNull();
    await setRepairWritesSwitch(ctx.db, { enabled: true });

    for (const time of ["22:50", "23:30", "06:30"]) {
      setHouseholdClock(`2026-01-15T${time}:00-08:00`);
      expect([time, await home.admit()]).toEqual([time, null]);
    }
    setHouseholdClock("2026-01-15T12:00:00-08:00");

    const newestFirst = [];
    for (let i = 0; i < 4; i++) {
      const code = await home.admit();
      if (!code) break;
      newestFirst.push((await load(code)).input);
      await finish(code);
    }
    expect(newestFirst).toMatchObject(
      ["SYN-1004", "SYN-1003", "SYN-1002"].map((orderId) => ({
        initialUrl: pageOf(orderId),
      })),
    );
    // A new day admits the fourth, until the whole sample is spent.
    await q()
      .update(run)
      .set({ createdAt: sql`${run.createdAt} - interval '2 days'` })
      .where(eq(run.trigger, "scheduled"));
    const spend = async (total: number) => {
      const used = await repairs();
      for (let i = used; i < total; i++)
        await insert(ctx.db, "run", {
          actorUserId: ctx.actor.userId,
          actorName: "Synthetic member",
          actorEmail: "",
          actorLedgerPartyShortcode: home.party.shortcode,
          actorLedgerPartyName: home.party.name,
          actorLedgerPartyKind: "person",
          ledgerPartyId: home.party.id,
          purpose: "purchase_repair",
          coordinatorModel: coordinatorModelFor("purchase_repair"),
          trigger: "scheduled",
          status: "completed",
          clientKey: `purchase-gap:synthetic-${i}`,
          createdAt: new Date(Date.now() - 3 * 86_400_000),
        });
    };
    await spend(40);
    expect(await home.admit()).toBeNull();
    await q().delete(run).where(eq(run.clientKey, "purchase-gap:synthetic-39"));
    expect(await home.admit()).not.toBeNull();
  });

  describe("a Run no browser took a page of", () => {
    type Home = Awaited<ReturnType<typeof household>>;
    async function paidOrder(orderId = "SYN-1001") {
      const home = await household();
      const target = await home.order(orderId);
      await home.payAll();
      return { home, target };
    }
    /** The member has the order repaired, or only looked at. */
    async function asMember(
      home: Home,
      target: { shortcode: string },
      mode: "repair" | "investigate" = "repair",
      grant?: ActiveGrant,
    ) {
      const { runShortcode } = await startPurchaseRepairRun(
        ctx.db,
        { userId: ctx.actor.userId, name: "Synthetic member", email: null },
        {
          ...home.party,
          shortcode: parseShortcodeFor("ledgerParty", home.party.shortcode),
        },
        {
          purchaseShortcode: parseShortcodeFor("purchase", target.shortcode),
          mode,
          url: pageOf("SYN-1001"),
        },
        grant && { targetGrantId: grant.grantId },
      );
      return runShortcode;
    }
    /** Its page request waits out its time, and the Run ends. */
    async function lose(
      code: RunShortcode | null,
      status?: Parameters<typeof finish>[1],
    ) {
      const { id, input, dispatchEventId } = await load(code);
      const { initialUrl } = input as { initialUrl: string };
      const commandId = crypto.randomUUID();
      const asked = await enqueueBrowserCommand(ctx.db, id, {
        commandId,
        generation: dispatchEventId!,
        piTaskId: crypto.randomUUID(),
        kind: "reread",
        url: initialUrl,
      });
      expect(asked.status).toBe("queued");
      expect(
        await readBrowserCommand(ctx.db, id, {
          commandId,
          expireIfPending: true,
        }),
      ).toMatchObject({ errorCode: "browser_away" });
      await saveBrowserRepairProposal(ctx.db, id, {
        proposalId: crypto.randomUUID(),
        generation: dispatchEventId!,
        piTaskId: "report",
        proposal: { summary: "Pi's own words", findings: [] },
      });
      await finish(code, status);
    }
    const aDayPasses = () =>
      q()
        .update(run)
        .set({
          createdAt: sql`${run.createdAt} - interval '1 day'`,
          endedAt: sql`${run.endedAt} - interval '1 day'`,
        });
    const work = async (home: Home, target: { shortcode: string }) =>
      (
        await readRecordWorkQueueWith(ctx.db, await workQueueComposition(), {
          memberPartyId: home.party.id,
          memberOnly: true,
          id: target.shortcode,
        })
      ).items.find(({ key }) => key.startsWith("purchase-missing-items:"))
        ?.reason;
    const inPopup = async (home: Home, code: RunShortcode | null) =>
      (await readBrowserRunStatusForGrant(ctx.db, home.primary, code!))
        ?.summary;
    const SOON = /^Waiting for Chrome\. .* tries again by itself the next/u;
    const TOMORROW = /^Waiting for Chrome\. .* tries again by itself tomorrow/u;
    const NEVER = /^Chrome was away\. .* will not try again by itself/u;

    it("is tried again at once, once more on a later day, and then left", async () => {
      const { home, target } = await paidOrder();
      const other = await browser(ctx.actor.userId);
      const first = await asMember(home, target);
      await lose(first);
      expect(await work(home, target)).toMatch(SOON);
      expect(await inPopup(home, first)).toMatch(SOON);

      // Two browsers poll at the same time.
      const started = await Promise.all([home.admit(), home.admit(other)]);
      const [retry, ...more] = started.filter((code) => code !== null);
      expect(more).toEqual([]);
      expect(await load(retry!)).toMatchObject({
        trigger: "scheduled",
        input: { mode: "repair", includedOnly: true },
      });
      expect(await work(home, target)).not.toMatch(/tries again/u);
      const same = started[0] ? home.primary : other;
      await lose(retry!);
      expect(await home.admit(same)).toBeNull();
      expect(await work(home, target)).toMatch(TOMORROW);

      await aDayPasses();
      expect(await work(home, target)).toMatch(SOON);
      const last = await home.admit(same);
      await lose(last);
      await aDayPasses();
      expect(await home.admit(same)).toBeNull();
      expect(await work(home, target)).toMatch(NEVER);
      expect(await inPopup(home, last)).toMatch(NEVER);
    });

    it.each([
      [
        "only looked",
        async (home: Home, target: { shortcode: string }) =>
          lose(await asMember(home, target, "investigate")),
      ],
      [
        "was stopped",
        async (home: Home, target: { shortcode: string }) =>
          lose(await asMember(home, target), "cancelled"),
      ],
      [
        "asked its member something",
        async (home: Home, target: { shortcode: string }) => {
          const code = await asMember(home, target);
          await insertOperation(getDb(ctx.db), {
            runId: (await load(code)).id,
            operationId: "browser.repair_ask:synthetic",
            kind: "browser.repair_ask",
            inputFingerprint: "synthetic",
            state: "completed",
            result: {},
          });
          await lose(code);
        },
      ],
      [
        "read a page before",
        async (home: Home, target: { shortcode: string }) => {
          const code = await asMember(home, target);
          await visit(code, pageOf("SYN-1001"));
          await report(home.primary, await claimed(home.primary), {
            text: "Order SYN-1001",
          });
          await lose(code);
        },
      ],
      [
        "came after another its member started",
        async (home: Home, target: { shortcode: string }) => {
          await finish(await asMember(home, target, "investigate"));
          await lose(await asMember(home, target));
        },
      ],
    ])("is not tried again when it %s", async (_, end) => {
      const { home, target } = await paidOrder();
      await end(home, target);
      expect(await home.admit()).toBeNull();
      expect(await work(home, target)).not.toMatch(/tries again/u);
    });

    it("is tried again by the browser it was started in and no other", async () => {
      const { home, target } = await paidOrder();
      const other = await browser(ctx.actor.userId);
      await lose(await asMember(home, target, "repair", home.primary));
      expect(await home.admit(other)).toBeNull();
      expect(await work(home, target)).toMatch(SOON);
      expect(await home.admit()).not.toBeNull();
    });

    it("waits for no browser that is gone", async () => {
      const { home, target } = await paidOrder();
      await lose(await asMember(home, target, "repair", home.primary));
      await revokeMemberGrant(ctx.db, ctx.actor.userId, home.primary.grantId);
      expect(await work(home, target)).toMatch(NEVER);
    });

    it("leaves Pi's own words once the order's items are saved", async () => {
      const { home, target } = await paidOrder();
      const code = await asMember(home, target);
      await lose(code);
      expect(await inPopup(home, code)).toMatch(SOON);
      await insert(ctx.db, "expense", {
        name: "Synthetic mug",
        purchaseId: target.id,
        date: today(),
        cost: 1200n,
        lineBasis: "item_line",
        lineKind: "principal",
        costType: "materials",
        trade: "other",
      });
      expect(await inPopup(home, code)).toBe("Pi's own words");
    });

    it("starts nothing with the switch off or in the quiet hours", async () => {
      const { home, target } = await paidOrder();
      await lose(await asMember(home, target));
      await setRepairWritesSwitch(ctx.db, { enabled: true, unattended: false });
      expect(await home.admit()).toBeNull();
      expect(await work(home, target)).toMatch(NEVER);
      await setRepairWritesSwitch(ctx.db, { enabled: true, unattended: true });
      for (const time of ["22:50", "23:30", "06:30"]) {
        setHouseholdClock(`2026-01-15T${time}:00-08:00`);
        expect([time, await home.admit()]).toEqual([time, null]);
      }
      setHouseholdClock("2026-01-15T12:00:00-08:00");
      expect(await home.admit()).not.toBeNull();
    });

    it("uses one of the day's three and of the forty", async () => {
      const home = await household();
      const [older, newest] = [
        await home.order("SYN-1002", { daysAgo: 2 }),
        await home.order("SYN-1001"),
      ];
      await home.payAll();
      // The newest twice, then the older one while the newest waits.
      for (const orderId of ["SYN-1001", "SYN-1001", "SYN-1002"]) {
        const code = await home.admit();
        expect((await orderOf(code)).orderId).toBe(orderId);
        await lose(code);
      }
      expect(await home.admit()).toBeNull();
      expect(await work(home, older)).toMatch(TOMORROW);

      await aDayPasses();
      expect(await work(home, older)).toMatch(SOON);
      for (let i = 0; i < 37; i++)
        await insert(ctx.db, "run", {
          actorUserId: ctx.actor.userId,
          actorName: "Synthetic member",
          actorEmail: "",
          actorLedgerPartyShortcode: home.party.shortcode,
          actorLedgerPartyName: home.party.name,
          actorLedgerPartyKind: "person",
          ledgerPartyId: home.party.id,
          purpose: "purchase_repair",
          coordinatorModel: coordinatorModelFor("purchase_repair"),
          trigger: "scheduled",
          status: "completed",
          clientKey: `purchase-gap:synthetic-${i}`,
          createdAt: new Date(Date.now() - 3 * 86_400_000),
        });
      expect(await home.admit()).toBeNull();
      expect(await work(home, older)).toMatch(NEVER);
      expect(await work(home, newest)).toMatch(NEVER);
    });
  });

  describe("under way", () => {
    async function started() {
      const home = await household();
      await home.order("SYN-1001");
      await home.payAll();
      return { home, code: await home.admit() };
    }
    /** The same order, repaired because its member asked. */
    async function asked() {
      const home = await household();
      const target = await home.order("SYN-1001");
      const { runShortcode: code } = await startPurchaseRepairRun(
        ctx.db,
        { userId: ctx.actor.userId, name: "Synthetic member", email: null },
        {
          ...home.party,
          shortcode: parseShortcodeFor("ledgerParty", home.party.shortcode),
        },
        {
          purchaseShortcode: parseShortcodeFor("purchase", target.shortcode),
          mode: "repair",
          url: pageOf("SYN-1001"),
        },
        { targetGrantId: home.primary.grantId },
      );
      return { home, code };
    }
    /** The member has the purchase of an earlier Run looked at. */
    async function repairAsMember(
      home: Awaited<ReturnType<typeof household>>,
      code: RunShortcode | null,
      grant = home.primary,
    ) {
      const { purchaseShortcode } = (await load(code)).input as {
        purchaseShortcode: string;
      };
      return startPurchaseRepairRun(
        ctx.db,
        { userId: ctx.actor.userId, name: "Synthetic member", email: null },
        {
          ...home.party,
          shortcode: parseShortcodeFor("ledgerParty", home.party.shortcode),
        },
        {
          purchaseShortcode: parseShortcodeFor("purchase", purchaseShortcode),
          mode: "investigate",
          url: pageOf("SYN-1001"),
        },
        { targetGrantId: grant.grantId },
      );
    }
    const itemLines = () =>
      q().$count(expense, eq(expense.lineBasis, "item_line"));

    it("waits for a browser that can leave its pictures alone", async () => {
      const { home, code } = await started();
      await visit(code, pageOf("SYN-1001"));
      expect(await claimNextBrowserCommand(ctx.db, home.primary)).toEqual({
        command: null,
        pendingCount: 0,
      });
      expect(await claimed(home.primary)).toMatchObject({
        url: pageOf("SYN-1001"),
        skipImages: true,
      });
    });

    it.each(["read", "refused", "stopped", "attended"])(
      "keeps an uploaded picture only for a member's own Run: %s",
      async (state) => {
        const attended = state === "attended";
        const { home, code } = await (attended ? asked() : started());
        await visit(code, pageOf("SYN-1001"));
        const { command } = await claimNextBrowserCommand(
          ctx.db,
          home.primary,
          undefined,
          !attended,
        );
        if (!command) throw new Error("No command was handed out");
        expect(command.skipImages).toBe(attended ? undefined : true);
        const uploads = await stageBrowserUploads(
          ctx.db,
          [1, 2].map(() => ({
            contentType: "image/png" as const,
            byteLength: 68,
          })),
        );
        await reserveBrowserMedia(ctx.db, home.primary, uploads);
        const [sent, clip] = uploads;
        if (state === "stopped")
          await setRepairWritesSwitch(ctx.db, {
            enabled: true,
            unattended: false,
          });
        await report(home.primary, command, {
          text: state === "refused" ? "Another page" : "Order SYN-1001",
          images: [
            {
              ref: "i1",
              src: `${ORIGIN}/cup.png`,
              alt: "Synthetic cup",
              width: 90,
              height: 90,
              stagedMediaKey: sent!.imageId,
            },
          ],
        });
        const left = await q()
          .select({ id: image.id })
          .from(image)
          .where(
            inArray(
              image.id,
              uploads.map(({ id }) => id),
            ),
          );
        // The other one could be a member's own clip.
        expect(left.map(({ id }) => id).sort()).toEqual(
          (attended ? uploads : [clip!]).map(({ id }) => id).sort(),
        );
        const { observation } = await readBrowserCommand(
          ctx.db,
          (await load(code)).id,
          { commandId: command.id },
        );
        expect(JSON.stringify(observation)?.includes("cup.png")).toBe(attended);
      },
    );

    it("visits its order page and no other", async () => {
      const { home, code } = await started();
      const other = `${ORIGIN}/orders/SYN-2002`;
      for (const url of [
        `${ORIGIN}/`,
        `${ORIGIN}/orders`,
        other,
        "https://elsewhere.example/orders/SYN-1001",
      ])
        expect([url, await visit(code, url)]).toMatchObject([
          url,
          { status: "refused" },
        ]);
      expect(await visit(code, pageOf("SYN-1001"))).toMatchObject({
        status: "queued",
      });
      const command = await claimed(home.primary);
      expect(
        await report(home.primary, command, {
          text: "Order SYN-1001",
          links: [
            { href: other, ref: "1", label: "Another order", kind: "order" },
          ],
        }),
      ).toMatchObject({ accepted: true });
      for (const kind of ["read", "follow", "reread"] as const)
        expect([kind, await visit(code, other, kind)]).toMatchObject([
          kind,
          { status: "refused" },
        ]);
      expect(await visit(code, pageOf("SYN-1001"), "reread")).toMatchObject({
        status: "queued",
      });
    });

    it("replays no page once the order number changes", async () => {
      const { home, code } = await started();
      await visit(code, pageOf("SYN-1001"));
      await report(home.primary, await claimed(home.primary), {
        text: "Order SYN-1001",
      });
      await q()
        .update(purchase)
        .set({ orderId: "SYN-2002" })
        .where(eq(purchase.orderId, "SYN-1001"));
      expect((await visit(code, pageOf("SYN-1001"))).status).toBe("refused");
    });

    it("notes a sign-in page on another host", async () => {
      const { home, code } = await started();
      await visit(code, pageOf("SYN-1001"));
      await report(home.primary, await claimed(home.primary), {
        finalUrl: "https://auth.example/signin",
        challenge: { detected: true, reason: "login_required" },
      });
      expect((await visit(code, pageOf("SYN-1001"), "reread")).status).toBe(
        "refused",
      );
    });

    it("starts nothing at a store that asked for a sign-in", async () => {
      const { home, code } = await started();
      await visit(code, pageOf("SYN-1001"));
      await report(home.primary, await claimed(home.primary), {
        challenge: { detected: true, reason: "login_required" },
      });
      await finish(code);
      await q()
        .update(purchase)
        .set({ statedTotal: 2200n })
        .where(eq(purchase.orderId, "SYN-1001"));
      expect(await home.admit()).toBeNull();
      await home.order("SYN-1002", { daysAgo: 3 });
      expect(await home.payAll()).toEqual(["SYN-1002"]);
      expect(await home.admit()).toBeNull();
    });

    it.each([
      "/orders/SYN-1001",
      "/find?orderId=SYN-1001",
      "/%6Frders?orderId=SYN-1001",
      "/orders/SYN-1001?page=2",
    ])("drops a page with several orders at %s", async (path) => {
      const { home, code } = await started();
      await visit(code, pageOf("SYN-1001"));
      const title = "My purchases";
      const finalUrl = ORIGIN + path;
      const lines = [
        "Order #SYN-1001",
        "SYN-1001   Dec 12   $12.00   Mug",
        "SYN-2002   Dec 13   $88.00   Chair",
      ];
      const inspection = captureWasm.inspect_page_bundle({
        pageUrl: finalUrl,
        title,
        lines,
        compactText: lines.join("\n"),
        jsonLd: [],
      });
      const kind =
        inspection.kind === "order" && inspection.conflictingOrderIds
          ? "order_list"
          : browserCommandObservation.shape.kind.parse(inspection.kind);
      const result = await report(home.primary, await claimed(home.primary), {
        kind,
        title,
        finalUrl,
        text: lines.join("\n"),
      });
      const obs = (await q().select().from(browserAgentCommand))[0]
        ?.observation;
      expect([kind, result.status, !!obs]).toEqual(["order", "failed", false]);
    });

    it("does not start at an encoded history address", async () => {
      const home = await household();
      await home.order("SYN-1001");
      await home.payAll();
      await q()
        .update(vendorTable)
        .set({ orderUrlTemplate: ORIGIN + "/%6Frders?orderId={orderId}" })
        .where(eq(vendorTable.id, home.vendor.id));
      expect(await home.admit()).toBeNull();
    });

    it("drops another order's page that mentions this one", async () => {
      const { home, code } = await started();
      const url = pageOf("SYN-1001");
      await visit(code, url);
      const lines = [
        "Order #SYN-2002",
        "Mug   $88.00",
        "Buy it again from SYN-1001",
      ];
      const inspection = captureWasm.inspect_page_bundle({
        pageUrl: url,
        title: "Order details",
        lines,
        compactText: lines.join("\n"),
        jsonLd: [],
      });
      const kind =
        inspection.kind === "order" && inspection.conflictingOrderIds
          ? "order_list"
          : inspection.kind;
      const result = await report(home.primary, await claimed(home.primary), {
        kind: browserCommandObservation.shape.kind.parse(kind),
        text: lines.join("\n"),
      });
      expect([kind, inspection.orderId, result.status]).toEqual([
        "order",
        "SYN-2002",
        "failed",
      ]);
    });

    it("makes a stop wait for a page being kept, then withholds it", async () => {
      const { home, code } = await started();
      const { id } = await load(code);
      await visit(code, pageOf("SYN-1001"));
      const command = await claimed(home.primary);
      const waiting = (count: number) =>
        expect
          .poll(
            async () =>
              (
                await q().execute<{ count: number }>(
                  sql`SELECT count(*)::int AS count FROM pg_stat_activity
                    WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`,
                )
              ).rows[0]?.count,
            { timeout: 5000, interval: 20 },
          )
          .toBe(count);
      let settled: Promise<unknown> = Promise.resolve();
      await withTransactionDatabase(ctx.db, async (tx) => {
        await repositoryQueries(tx)
          .select()
          .from(browserAgentCommand)
          .for("update");
        const kept = report(home.primary, command, {
          text: "Order SYN-1001",
        });
        await waiting(1);
        const stop = setRepairWritesSwitch(ctx.db, {
          enabled: true,
          unattended: false,
        });
        await waiting(2);
        settled = Promise.all([kept, stop]);
      });
      await settled;
      expect(await q().select().from(browserAgentCommand)).toMatchObject([
        { status: "completed" },
      ]);
      expect(
        await readBrowserCommand(ctx.db, id, { commandId: command.id }),
      ).toMatchObject({ status: "cancelled", observation: null });
    });

    /** What can end under a Run after it was admitted. */
    const endings = {
      switch: () =>
        setRepairWritesSwitch(ctx.db, { enabled: true, unattended: false }),
      waiver: async () =>
        setDataException(
          ctx.db,
          {
            entityId: (await q().select().from(purchase))[0]!.shortcode,
            check: "purchase_itemization",
            reason: "history_expired",
            note: "Synthetic archive expired.",
          },
          ctx.actor,
        ),
      number: () => q().update(purchase).set({ orderId: "SYN-2002" }),
      date: () =>
        q()
          .update(purchase)
          .set({ date: shiftPlainDate(today(), -40) }),
      link: () =>
        q()
          .update(vendorTable)
          .set({ orderUrlTemplate: null })
          .where(eq(vendorTable.website, ORIGIN)),
      payment: () => q().delete(financialTransactionAllocation),
      store: async () => {
        const twin = await insert(ctx.db, "vendor", {
          name: "Synthetic twin store",
          website: ORIGIN,
          browserDomains: [HOST],
        });
        const [party] = await q().select().from(vendorAccount);
        await insert(ctx.db, "vendorAccount", {
          ledgerPartyId: party!.ledgerPartyId,
          vendorId: twin.id,
        });
      },
    };
    const changes = Object.entries<() => Promise<unknown>>(endings);

    it.each(changes)(
      "writes nothing after a change during the second reading: %s",
      async (_name, end) => {
        const { itemize } = await readyToItemize();
        const late = itemize("key", async () => {
          await end();
        });
        await expect(late).rejects.toThrow(/no longer active/);
        expect(await itemLines()).toBe(0);
      },
    );

    it.each(changes)(
      "keeps, delivers and sends no page after a change: %s",
      async (_name, end) => {
        const { home, code } = await started();
        const { id, dispatchEventId } = await load(code);
        await visit(code, pageOf("SYN-1001"));
        const page = { text: "Order SYN-1001" };
        const first = await claimed(home.primary);
        await report(home.primary, first, page);
        const read = () =>
          readBrowserCommand(ctx.db, id, { commandId: first.id });
        const { observation } = await read();
        expect(observation?.text).toBe(page.text);
        await visit(code, pageOf("SYN-1001"), "reread");
        const second = await claimed(home.primary);
        const turn = async () => {
          let sent = false;
          const { agentModelTurn, fenceDispatchOnDb } =
            await import("~/domains/purchase-import/server/operations/agent-services");
          const answer = await agentModelTurn(
            fromPartial<Env>({
              HYPERDRIVE: fromPartial({ connectionString: ctx.databaseUrl }),
            }),
            { waitUntil: () => {} },
            id,
            {
              generation: dispatchEventId!,
              request: {
                id: crypto.randomUUID(),
                page: observation?.text ?? "",
              },
            },
            async () => {
              sent = true;
              return new Response("synthetic");
            },
            (db) => fenceDispatchOnDb(db, id, "synthetic", dispatchEventId),
          );
          expect(answer.status).toBe(sent ? 200 : 403);
          return sent;
        };
        expect(await turn()).toBe(true);

        await end();
        expect(await turn()).toBe(false);
        expect(await report(home.primary, second, page)).toMatchObject({
          accepted: false,
          status: "cancelled",
        });
        expect(await read()).toMatchObject({
          status: "cancelled",
          observation: null,
        });
        // The member may still look at what was read.
        expect(
          await readMemberPage(
            ctx.db,
            id,
            dispatchEventId,
            await browserPageReference(first.id),
          ),
        ).toMatchObject({ observation: page });
      },
    );

    it("asks again right before the second reader sends the page", async () => {
      const { itemize } = await readyToItemize();
      const late = itemize("key", async (beforeSend) => {
        await beforeSend();
        await endings.switch();
        await expect(beforeSend()).rejects.toThrow(/may not continue/);
      });
      await expect(late).rejects.toThrow(/no longer active/);
    });

    const saveReport = (code: RunShortcode | null) =>
      load(code).then(async (row) =>
        saveBrowserRepairProposal(ctx.db, row.id, {
          generation: row.dispatchEventId!,
          proposalId: crypto.randomUUID(),
          piTaskId: "synthetic",
          proposal: {
            summary: "Review",
            findings: [
              {
                id: "info",
                severity: "info",
                title: "Order",
                detail: "Synthetic review",
                sourceUrl: pageOf("SYN-1001"),
                evidenceQuote: "Pine mug",
              },
            ],
          },
        }),
      );

    it("keeps a report, and none after a stop", async () => {
      const { code } = await readyToItemize();
      expect(await saveReport(code)).toMatchObject({ status: "findings_only" });
      await endings.switch();
      await expect(saveReport(code)).rejects.toThrow(/no longer active/);
      expect(await q().$count(browserRepairProposal)).toBe(1);
    });

    it("starts at a number in the query beside a known history page", async () => {
      const home = await household();
      await home.order("SYN-1001");
      await home.payAll();
      const setStore = (ordersListUrl: string | null, path: string) =>
        q()
          .update(vendorTable)
          .set({
            agentHints: {
              ordersListUrl,
              notes: [],
              pagination: null,
              orderLinkPattern: null,
            },
            orderUrlTemplate: `${ORIGIN}${path}?orderId={orderId}`,
          })
          .where(eq(vendorTable.id, home.vendor.id));
      for (const [list, path] of [
        [null, "/order-details"],
        [`${ORIGIN}/history`, "/history"],
        [`${ORIGIN}/orders`, "/orders"],
      ] as const) {
        await setStore(list, path);
        expect([list, path, await home.admit()]).toEqual([list, path, null]);
      }
      await setStore(`${ORIGIN}/orders`, "/order-details");
      const code = await home.admit();
      const start = `${ORIGIN}/order-details?orderId=SYN-1001`;
      expect((await load(code)).input).toMatchObject({ initialUrl: start });
      await visit(code, start);
      expect(
        await report(home.primary, await claimed(home.primary), {
          text: "Order SYN-1001",
        }),
      ).toMatchObject({ status: "completed" });
    });

    it.each(["paused", "needs_review", "paused_auth"] as const)(
      "gives its slot away while it is %s",
      async (status) => {
        const { home, code } = await started();
        await home.order("SYN-1002");
        await home.payAll();
        expect(await home.admit()).toBeNull();
        const { id } = await load(code);
        await q().update(run).set({ status }).where(eq(run.id, id));
        const next = await home.admit();
        expect((await load(next)).input).toMatchObject({
          initialUrl: pageOf("SYN-1002"),
        });
      },
    );

    describe("a store that asks for a sign-in or a check", () => {
      /** A history check for a second order met the store's challenge. */
      async function historyChallenge(
        home: Awaited<ReturnType<typeof household>>,
        { reason = "challenge", paused }: HistoryStop,
      ) {
        const at = new Date().toISOString();
        await pastCheck(
          home.primary,
          home.profile,
          await home.order("SYN-1002"),
          paused
            ? {
                result: null,
                [reason === "identity" ? "otherLoginAt" : "challengedAt"]: at,
              }
            : { result: { kind: "refused", reason } },
        );
      }
      const again = async (code: RunShortcode | null) => {
        await setRepairWritesSwitch(ctx.db, {
          enabled: true,
          unattended: true,
        });
        return (await visit(code, pageOf("SYN-1001"), "reread")).status;
      };

      it.each([
        {},
        { paused: true },
        { reason: "identity" },
        { reason: "identity", paused: true },
      ] satisfies HistoryStop[])(
        "is left alone after a history check: %j",
        async (change) => {
          const { home, code } = await started();
          await historyChallenge(home, change);
          expect(await again(code)).toBe("refused");
        },
      );

      it("stays closed for another person's login until a check there finds an order", async () => {
        const { home, code } = await started();
        await historyChallenge(home, { reason: "identity", paused: true });
        const order = await orderOf(code);
        await finish(code);
        const open = () =>
          q().$count(
            vendorAccount,
            signedInSince({ vendorAccountId: home.account.id }),
          );
        expect(await open()).toBe(0);
        const check = (grant: ActiveGrant) =>
          pastCheck(grant, home.profile, order, found);
        // Another browser's login says nothing about this one's.
        await check(await browser(ctx.actor.userId));
        expect(await open()).toBe(0);
        await check(home.primary);
        expect(await open()).toBe(1);
      });

      it("is left alone when it asked while Runs were off", async () => {
        const { home, code } = await started();
        await visit(code, pageOf("SYN-1001"));
        const { id, claimToken } = await claimed(home.primary);
        await endings.switch();
        await reportBrowserCommandResult(ctx.db, home.primary, id, {
          claimToken,
          outcome: "failed",
          errorCode: "captcha",
          errorMessage: "Challenge",
        });
        expect(await again(code)).toBe("refused");
      });

      it("is asked again after a later check found an order", async () => {
        const { home, code } = await started();
        await visit(code, pageOf("SYN-1001"));
        const { id, claimToken } = await claimed(home.primary);
        await reportBrowserCommandResult(ctx.db, home.primary, id, {
          claimToken,
          outcome: "failed",
          errorCode: "login_required",
          errorMessage: "Sign in",
        });
        expect(await again(code)).toBe("refused");
        await pastCheck(home.primary, home.profile, await orderOf(code), found);
        expect(await again(code)).toBe("queued");
      });
    });

    describe("a store that asked to sign in", () => {
      const reason = async (
        shortcode: string,
        memberPartyId: LedgerPartyId,
      ) => {
        const work = await readRecordWorkQueueWith(
          ctx.db,
          await workQueueComposition(),
          { memberPartyId, memberOnly: true, id: shortcode },
        );
        return work.items.find(({ key }) =>
          key.startsWith("purchase-missing-items:"),
        )?.reason;
      };
      /** The store stops a Run of Cubby's, then its member has a page read. */
      async function stopThenRead(
        page: Partial<BrowserCommandObservation>,
        change: {
          browser?: "other";
          trigger?: "scheduled";
          host?: string;
        } = {},
      ) {
        const { home, code } = await started();
        const { purchaseShortcode } = (await load(code)).input as {
          purchaseShortcode: string;
        };
        await visit(code, pageOf("SYN-1001"));
        await report(home.primary, await claimed(home.primary), {
          challenge: { detected: true, reason: "login_required" },
        });
        await finish(code);
        expect(await reason(purchaseShortcode, home.party.id)).toMatch(
          /^Needs sign-in/u,
        );
        const grant = change.browser
          ? await browser(ctx.actor.userId)
          : home.primary;
        const { runShortcode } = await repairAsMember(home, code, grant);
        await visit(runShortcode, pageOf("SYN-1001"));
        await report(grant, await claimed(grant), page);
        if (change.host)
          await q()
            .update(browserAgentCommand)
            .set({
              observation: sql`${browserAgentCommand.observation} || ${JSON.stringify(
                { finalUrl: `https://${change.host}/orders/SYN-1001` },
              )}::jsonb`,
            })
            .where(eq(browserAgentCommand.status, "completed"));
        if (change.trigger)
          await q()
            .update(run)
            .set({ trigger: change.trigger })
            .where(eq(run.shortcode, runShortcode));
        const open = await q().$count(
          vendorAccount,
          signedInSince({ vendorAccountId: home.account.id }),
        );
        const row = await reason(purchaseShortcode, home.party.id);
        return {
          open: open === 1,
          needsSignIn: !!row?.startsWith("Needs sign-in"),
        };
      }
      const order = { text: "Order SYN-1001" };

      it("is read again once its member had an order read there", async () => {
        expect(await stopThenRead(order)).toEqual({
          open: true,
          needsSignIn: false,
        });
      });

      it.each([
        ["a public page", { kind: "page" as const }, {}],
        [
          "another sign-in page",
          { challenge: { detected: true, reason: "login_required" as const } },
          {},
        ],
        ["another browser", order, { browser: "other" as const }],
        ["a Run of Cubby's own", order, { trigger: "scheduled" as const }],
        ["a page of another store", order, { host: "mystore.example" }],
      ])("stays closed after %s", async (_what, page, change) => {
        expect(await stopThenRead(page, change)).toEqual({
          open: false,
          needsSignIn: true,
        });
      });
    });

    it("leaves a store alone that stopped its member's own repair", async () => {
      const home = await household();
      const target = await home.order("SYN-1001", {
        account: "none",
        pinned: true,
      });
      const { runShortcode } = await startPurchaseRepairRun(
        ctx.db,
        { userId: ctx.actor.userId, name: "Synthetic member", email: null },
        {
          ...home.party,
          shortcode: parseShortcodeFor("ledgerParty", home.party.shortcode),
        },
        {
          purchaseShortcode: parseShortcodeFor("purchase", target.shortcode),
          mode: "repair",
          url: pageOf("SYN-1001"),
        },
        { targetGrantId: home.primary.grantId },
      );
      await visit(runShortcode, pageOf("SYN-1001"));
      const { id, claimToken, target: about } = await claimed(home.primary);
      expect(about).toEqual({
        kind: "purchase",
        shortcode: target.shortcode,
        label: "Order SYN-1001",
      });
      await reportBrowserCommandResult(ctx.db, home.primary, id, {
        claimToken,
        outcome: "failed",
        errorCode: "login_required",
        errorMessage: "Sign in",
      });
      expect(
        await q().$count(
          vendorAccount,
          signedInSince({ vendorAccountId: home.account.id }),
        ),
      ).toBe(0);
    });

    it("stops only the store that asked, when two stores share its host", async () => {
      const home = await household();
      const open = async (name: string) => {
        const store = await insert(ctx.db, "vendor", {
          name,
          website: `${ORIGIN}/${name}`,
        });
        return insert(ctx.db, "vendorAccount", {
          vendorId: store.id,
          ledgerPartyId: home.party.id,
        });
      };
      const pine = await open("pine");
      const oak = await open("oak");
      await q()
        .update(vendor)
        .set({ website: null, browserDomains: [] })
        .where(eq(vendor.id, home.vendor.id));
      const { runShortcode } = await startPurchaseRepairRun(
        ctx.db,
        { userId: ctx.actor.userId, name: "Synthetic member", email: null },
        {
          ...home.party,
          shortcode: parseShortcodeFor("ledgerParty", home.party.shortcode),
        },
        {
          vendorAccountShortcode: parseShortcodeFor(
            "vendorAccount",
            pine.shortcode,
          ),
          mode: "repair",
          url: `${ORIGIN}/pine/orders`,
        },
        { targetGrantId: home.primary.grantId },
      );
      await visit(runShortcode, `${ORIGIN}/pine/orders`);
      const { id, claimToken, target } = await claimed(home.primary);
      expect(target).toEqual({
        kind: "vendor_account",
        shortcode: pine.shortcode,
        label: "pine",
      });
      await reportBrowserCommandResult(ctx.db, home.primary, id, {
        claimToken,
        outcome: "failed",
        errorCode: "login_required",
        errorMessage: "Sign in",
      });
      const signedIn = (account: { id: string }) =>
        q().$count(
          vendorAccount,
          signedInSince({ vendorAccountId: account.id }),
        );
      expect(await signedIn(pine)).toBe(0);
      expect(await signedIn(oak)).toBeGreaterThan(0);
    });

    it("sends nothing once the member blocks the store", async () => {
      const { home, code } = await started();
      const { id } = await load(code);
      await updateMemberSettings(ctx.db, home.primary.member, {
        deniedDomains: [HOST],
      });
      expect(await loadActivePurchaseRepairRun(ctx.db, id)).toBeNull();
      await finish(code);
      await updateMemberSettings(ctx.db, home.primary.member, {
        deniedDomains: [],
      });
      expect(await loadActivePurchaseRepairRun(ctx.db, id)).not.toBeNull();
    });

    it("shows its member the page after it ended, and no blocked store", async () => {
      const { home, code } = await started();
      const { id, dispatchEventId } = await load(code);
      await visit(code, pageOf("SYN-1001"));
      const command = await claimed(home.primary);
      await report(home.primary, command, { text: "Order SYN-1001" });
      await endings.switch();
      await markRunFailed(ctx.db, {
        runId: id,
        dispatchEventId,
        failureCode: "agent_transient",
      });
      const page = async () =>
        readMemberPage(
          ctx.db,
          id,
          dispatchEventId,
          await browserPageReference(command.id),
        );
      expect((await page()).observation?.text).toBe("Order SYN-1001");
      expect(
        (await readBrowserCommand(ctx.db, id, { commandId: command.id }))
          .observation,
      ).toBeNull();
      await updateMemberSettings(ctx.db, home.primary.member, {
        deniedDomains: [HOST],
      });
      expect((await page()).observation).toBeNull();
    });

    it("notes no sign-in on a page a member's own Run had cancelled", async () => {
      const { home, code } = await asked();
      await visit(code, pageOf("SYN-1001"));
      const { id, claimToken } = await claimed(home.primary);
      await finish(code);
      await reportBrowserCommandResult(ctx.db, home.primary, id, {
        claimToken,
        outcome: "failed",
        errorCode: "captcha",
        errorMessage: "Challenge",
      });
      expect(await q().select().from(browserAgentCommand)).toMatchObject([
        { status: "cancelled", errorCode: null },
      ]);
    });

    it("may close its turn after its own items, until they are undone", async () => {
      const { target, code, itemize } = await readyToItemize();
      const { id } = await load(code);
      const receipt = await itemize();
      if (receipt.status !== "applied") throw new Error("Not applied");
      expect(await loadActivePurchaseRepairRun(ctx.db, id)).not.toBeNull();
      expect(await itemize()).toMatchObject({ ...receipt, replayed: true });

      // A stop holds here too, and leaves the undo alone.
      await endings.switch();
      expect(await loadActivePurchaseRepairRun(ctx.db, id)).toBeNull();
      const undo = () =>
        undoPurchaseItemization(
          ctx.db,
          { ...ctx.actor, writeSource: "repair_undo" },
          { purchaseId: target.id, receiptRef: receipt.receiptRef },
        );
      await undo();
      await setRepairWritesSwitch(ctx.db, { enabled: true, unattended: true });
      expect(await loadActivePurchaseRepairRun(ctx.db, id)).toBeNull();
    });

    it("may not go on when someone else listed the items", async () => {
      const { target, code } = await readyToItemize();
      await q()
        .update(expense)
        .set({ lineBasis: "item_line" })
        .where(eq(expense.purchaseId, target.id));
      const { id } = await load(code);
      expect(await loadActivePurchaseRepairRun(ctx.db, id)).toBeNull();
    });

    it("delivers no page once the order number changes", async () => {
      const { home, code } = await started();
      const row = await load(code);
      await visit(code, pageOf("SYN-1001"));
      const cmd = await claimed(home.primary);
      await report(home.primary, cmd, { text: "Order SYN-1001" });
      await q()
        .update(purchase)
        .set({ orderId: "SYN-2002" })
        .where(eq(purchase.orderId, "SYN-1001"));
      const result = await readBrowserCommand(ctx.db, row.id, {
        commandId: cmd.id,
      });
      expect(result.status).not.toEqual("completed");
    });

    it("drops a page still being read when a member stops it", async () => {
      const { home, code } = await started();
      await visit(code, pageOf("SYN-1001"));
      const cmd = await claimed(home.primary);
      await setRepairWritesSwitch(ctx.db, { enabled: true, unattended: false });
      await report(home.primary, cmd, { text: "Order SYN-1001" });
      expect(
        (await q().select().from(browserAgentCommand))[0]?.observation,
      ).toBeNull();
    });

    it("withholds a page it already has after a stop", async () => {
      const { home, code } = await started();
      await visit(code, pageOf("SYN-1001"));
      await report(home.primary, await claimed(home.primary), {
        text: "Order SYN-1001",
      });
      await setRepairWritesSwitch(ctx.db, { enabled: true, unattended: false });
      expect((await visit(code, pageOf("SYN-1001"))).status).toBe("refused");
    });

    it("drops an order history that links to no order", async () => {
      const { home, code } = await started();
      await visit(code, pageOf("SYN-1001"));
      const title = "My purchases";
      const finalUrl = ORIGIN + "/orders";
      const lines = [
        "SYN-1001   Dec 12   $12.00   Mug",
        "SYN-2002   Dec 13   $88.00   Chair",
      ];
      const inspection = captureWasm.inspect_page_bundle({
        pageUrl: finalUrl,
        title,
        lines,
        compactText: lines.join("\n"),
        jsonLd: [],
      });
      const kind =
        inspection.kind === "order" && inspection.conflictingOrderIds
          ? "order_list"
          : browserCommandObservation.shape.kind.parse(inspection.kind);
      await report(home.primary, await claimed(home.primary), {
        kind,
        title,
        finalUrl,
        text: lines.join("\n"),
      });
      expect(
        (await q().select().from(browserAgentCommand))[0]?.observation,
      ).toBeNull();
    });

    it("drops a page about a split of the order", async () => {
      const { home, code } = await started();
      await visit(code, pageOf("SYN-1001"));
      await report(home.primary, await claimed(home.primary), {
        text: "Order SYN-1001-2",
      });
      expect(
        (await q().select().from(browserAgentCommand))[0]?.observation,
      ).toBeNull();
    });

    it("visits nothing once the grant is gone", async () => {
      const { home, code } = await started();
      await revokeMemberGrant(ctx.db, ctx.actor.userId, home.primary.grantId);
      expect((await visit(code, pageOf("SYN-1001"))).status).toBe("refused");
    });

    it("stops when the order number changes", async () => {
      const { home, code } = await started();
      await visit(code, pageOf("SYN-1001"));
      await q()
        .update(purchase)
        .set({ orderId: "SYN-2002" })
        .where(eq(purchase.orderId, "SYN-1001"));
      expect((await claimNext(home.primary)).command).toBeNull();
    });

    it("stays unattended through resume, redispatch and funding", async () => {
      const { code } = await started();
      const original = await load(code);
      const control = (
        action: "pause" | "resume" | "retry_dispatch" | "retry",
      ) => controlRun(ctx.db, ctx.actor, { runPublicId: code!, action });
      const host = runServicesFor(
        fromPartial<Env>({
          HYPERDRIVE: fromPartial({ connectionString: ctx.databaseUrl }),
        }),
        { waitUntil: () => {} },
        original.id,
      );
      let last = original.dispatchEventId!;
      const check = async () => {
        const row = await load(code);
        expect(row.trigger).toBe("scheduled");
        expect(row.dispatchEventId).not.toBe(last);
        expect(await host.canDispatchCoordinator(last)).toBe(false);
        await expect(host.admitInference("paid")).rejects.toThrow(
          /only allows included/,
        );
        last = row.dispatchEventId!;
        expect(await host.canDispatchCoordinator(last)).toBe(true);
        expect(await host.loadScope()).toMatchObject({
          unattended: true,
          includedOnly: true,
          generation: last,
        });
      };
      await control("retry_dispatch");
      await check();
      await pauseRunForAuthorization(ctx.db, original.id);
      await resumeAuthorizedRuns(ctx.db, ctx.actor.userId);
      await check();
      await control("pause");
      await control("resume");
      await check();
      await q()
        .update(run)
        .set({
          status: "needs_review",
          failureCode: "execution_limit",
          updatedAt: new Date(Date.now() - 5000),
        })
        .where(eq(run.id, original.id));
      expect(
        await redispatchFundingPausedImports(ctx.db, new Date(), {
          includedAvailable: false,
        }),
      ).toBe(0);
      expect(
        await redispatchFundingPausedImports(ctx.db, new Date(), {
          includedAvailable: true,
        }),
      ).toBe(1);
      await check();
      await q()
        .update(run)
        .set({ status: "failed" })
        .where(eq(run.id, original.id));
      await expect(control("retry")).rejects.toThrow(/targets|retry/);
      expect(await repairs()).toBe(1);
    });

    it("does not open the history through a template with a fragment", async () => {
      const home = await household();
      await home.order("SYN-1001");
      await home.payAll();
      await q()
        .update(vendorTable)
        .set({ orderUrlTemplate: ORIGIN + "/orders#{orderId}" })
        .where(eq(vendorTable.id, home.vendor.id));
      expect(await home.admit()).toBeNull();
    });

    it.each([3, 40])(
      "gives the last of %s starts to one of two members",
      async (cap) => {
        const home = await household();
        await home.order("SYN-1001");
        await home.payAll();
        const partner = await partnerOf(home);
        await setRepairWritesSwitch(
          ctx.db,
          { enabled: true, unattended: true },
          partner.party.id,
        );
        await insert(ctx.db, "purchase", {
          date: today(),
          displayLabel: "Synthetic order",
          vendorId: home.vendor.id,
          vendorAccountId: partner.account.id,
          orderId: "SYN-1002",
          itemizationExpectation: "required",
        });
        expect(await home.payAll(partner.primary, partner.account)).toContain(
          "SYN-1002",
        );
        for (let i = 0; i < cap - 1; i++)
          await insert(ctx.db, "run", {
            actorUserId: ctx.actor.userId,
            actorName: "Synthetic",
            actorEmail: "",
            actorLedgerPartyShortcode: home.party.shortcode,
            actorLedgerPartyName: home.party.name,
            actorLedgerPartyKind: "person",
            ledgerPartyId: home.party.id,
            purpose: "purchase_repair",
            coordinatorModel: coordinatorModelFor("purchase_repair"),
            trigger: "scheduled",
            status: "completed",
            clientKey: "purchase-gap:other-" + i,
            createdAt: new Date(Date.now() - (cap === 3 ? 0 : 3 * 86400000)),
          });
        const results = await Promise.all([
          home.admit(),
          home.admit(partner.primary),
        ]);
        expect(results.filter(Boolean)).toHaveLength(1);
        expect(await repairs()).toBe(cap);
      },
    );

    it("does not ask a store again after a sign-in page", async () => {
      const { home, code } = await started();
      await visit(code, pageOf("SYN-1001"));
      await report(home.primary, await claimed(home.primary), {
        challenge: { detected: true, reason: "login_required" },
      });
      expect(await visit(code, pageOf("SYN-1001"), "reread")).toMatchObject({
        status: "refused",
      });
    });

    it("is left alone when a member starts their own repair", async () => {
      const { home, code } = await started();
      const row = await load(code);
      const purchaseShortcode = parseShortcodeFor(
        "purchase",
        (await q().select().from(purchase))[0]!.shortcode,
      );
      const manual = await startPurchaseRepairRun(
        ctx.db,
        { userId: ctx.actor.userId, name: "Synthetic member", email: null },
        {
          ...home.party,
          shortcode: parseShortcodeFor("ledgerParty", home.party.shortcode),
        },
        { purchaseShortcode, mode: "repair" },
      );
      expect(manual.runShortcode).not.toBe(code);
      expect(await load(code)).toMatchObject({
        trigger: "scheduled",
        dispatchEventId: row.dispatchEventId,
        input: { includedOnly: true },
      });
    });

    /** The order's tip as a second bank charge, on a purchase of its own. */
    async function chargedApart(
      { party, vendor }: Awaited<ReturnType<typeof household>>,
      target: { id: PurchaseId },
      charge: typeof financialTransaction.$inferSelect,
      tip: number,
    ) {
      const amount = moneyToMinor(tip);
      const { accountId } = charge;
      const day = charge.transactionDate!;
      const second = await seedBankTransaction(ctx.db, {
        accountId,
        kind: "purchase",
        status: "posted",
        amount,
        transactionDate: day,
        postedDate: day,
        merchant: vendor.name,
      });
      const { id: purchaseId } = await insert(ctx.db, "purchase", {
        date: day,
        vendorId: vendor.id,
        purchaserOverrideId: party.id,
      });
      await insert(ctx.db, "expense", {
        purchaseId,
        name: vendor.name,
        cost: amount,
        date: day,
        lineBasis: "allocation",
        lineKind: "principal",
        costType: "materials",
        trade: "other",
        economicRole: "vendor",
        bookingTransactionCode: second.shortcode,
      });
      await q()
        .insert(financialTransactionAllocation)
        .values({ transactionId: second.id, purchaseId, amountMinor: amount });
      await q()
        .update(purchase)
        .set({ statedTotal: null, purchaserOverrideId: party.id })
        .where(eq(purchase.id, target.id));
      await q()
        .update(expense)
        .set({ bookingTransactionCode: charge.shortcode })
        .where(eq(expense.purchaseId, target.id));
      // The bank's own records say these are two charges.
      await q()
        .insert(externalSource)
        .values({ slug: "monarch", label: "Monarch" })
        .onConflictDoNothing();
      const batch = await insert(ctx.db, "transactionImport", {
        source: "monarch",
        label: "Synthetic import",
        fingerprint: crypto.randomUUID(),
      });
      for (const accepted of [charge, second]) {
        const id = parseEntityId(
          "sourceTransactionRecord",
          crypto.randomUUID(),
        );
        await insert(ctx.db, "sourceTransactionRecord", {
          id,
          eventId: id,
          source: "monarch",
          batchId: batch.id,
          identityScope: `monarch:${accountId}`,
          identityKind: "provider",
          providerIdentity: id,
          providerTransactionId: id,
          accountId,
          accountDescriptor: "Synthetic card",
          statementDate: day,
          amount: accepted.amount,
          providerAmount: accepted.amount,
          rawDescription: vendor.name,
          providerStatus: "posted",
          factFingerprint: id,
          acceptedTransactionId: accepted.id,
        });
      }
    }

    /** Its bank placeholder, paid in full by its member's own card. */
    async function pay(
      home: Awaited<ReturnType<typeof household>>,
      target: { id: PurchaseId; date: string | null },
      day = target.date!,
      known?: { id: FinancialAccountId },
    ) {
      const card =
        known ??
        (await insert(ctx.db, "financialAccount", {
          name: "Synthetic card",
          identity: { kind: "cash" },
          ledgerPartyId: home.party.id,
          cardNumbers: [
            {
              last4: "4242",
              kind: "primary",
              validFrom: null,
              validTo: null,
              note: null,
            },
          ],
        }));
      const charge = await seedBankTransaction(ctx.db, {
        accountId: card.id,
        kind: "purchase",
        status: "posted",
        amount: 2000n,
        transactionDate: day,
        postedDate: day,
        merchant: home.vendor.name,
      });
      await q()
        .update(purchase)
        .set({ statedTotal: 2000n })
        .where(eq(purchase.id, target.id));
      await insert(ctx.db, "expense", {
        purchaseId: target.id,
        name: home.vendor.name,
        cost: 2000n,
        date: day,
        lineBasis: "allocation",
        lineKind: "principal",
        costType: "materials",
        trade: "other",
        economicRole: "vendor",
      });
      await q().insert(financialTransactionAllocation).values({
        transactionId: charge.id,
        purchaseId: target.id,
        amountMinor: 2000n,
      });
      return { card, charge };
    }

    /** A mail of the member's that its store is proven to have sent. */
    async function receiptMail(
      home: Awaited<ReturnType<typeof household>>,
      purchaseId: PurchaseId,
      text: string,
      linked = true,
    ) {
      const checksum = "a".repeat(64);
      const mail = await syntheticRetainedMail(ctx.db, {
        ledgerPartyId: home.party.id,
        vendorId: home.vendor.id,
        mailboxId: "synthetic-mailbox",
        messageId: "synthetic-order",
        sender: `orders@${HOST}`,
        subject: "Your order",
        receivedAt: new Date(),
        rawChecksum: checksum,
        content: {
          bodyText: text,
          bodyHtml: null,
          snippet: null,
          headers: {
            from: `orders@${HOST}`,
            "authentication-results": `mx.google.com; dmarc=pass header.from=${HOST}`,
          },
        },
      });
      const [stored] = await q()
        .update(email)
        .set({
          classification: "related",
          status: "completed",
          orderKeys: ["SYN-1001"],
          mailKeysChecksum: checksum,
        })
        .where(eq(email.id, mail.emailId))
        .returning({ shortcode: email.shortcode });
      if (!linked) return parseShortcodeFor("email", stored!.shortcode);
      const event = await insertAndReturn(ctx.db, orderMailEvent, {
        orderMailId: mail.id,
        event: "placed",
        orderId: null,
        sourceKey: "synthetic-order",
      });
      await seedEmailLinkDecision(ctx.db, {
        eventId: event.id,
        purchaseId,
        decision: "linked",
        evidenceChecksum: checksum,
        decidedByUserId: ctx.actor.userId,
        proposedBy: "member",
      });
      return parseShortcodeFor("email", stored!.shortcode);
    }

    /** A Run that has read its page, up to the write. */
    async function readyToItemize({
      ending = "4242",
      /** Charged apart from the rest of the order. */
      tip = 0,
      printed = `Visa${ending && ` ending in ${ending}`} $${20 + tip}.00`,
      /** Days from the order to the date Cubby recorded. */
      lag = 0,
      ...change
    }: {
      ending?: string;
      tip?: number;
      printed?: string;
      lag?: number;
      account?: "none";
      pinned?: boolean;
    } = {}) {
      const home = await household();
      const target = await home.order("SYN-1001", change);
      const day = shiftPlainDate(target.date!, -lag);
      const { card, charge } = await pay(home, target, day);
      if (tip) await chargedApart(home, target, charge, tip);
      const read = await readPage(home, target, day, { ending, tip, printed });
      return { home, target, charge, card, ...read };
    }

    /** Start the Run of an order, read its page, and get ready to save it. */
    async function readPage(
      home: Awaited<ReturnType<typeof household>>,
      target: { id: PurchaseId; shortcode: string },
      /** The order's day as its page prints it. */
      day: string,
      {
        ending,
        tip,
        printed,
        orderId = "SYN-1001",
      }: { ending: string; tip: number; printed: string; orderId?: string },
    ) {
      const code = await home.admit();
      const active = await load(code);
      await visit(code, pageOf(orderId));
      const command = await claimed(home.primary);
      const text = `Order ${orderId}
Order placed ${day}
Pine mug
Qty: 1
$12.00
Oak tray
Qty: 1
$8.00
${tip ? `Tip $${tip}.00\n` : ""}Grand total $${20 + tip}.00
Payment method
${printed}`;
      await report(home.primary, command, { text });
      const claim = {
        orderId,
        orderedAt: day,
        currency: "USD",
        total: 20 + tip,
        subtotal: null,
        lines: [
          { title: "Pine mug", amount: 12 },
          { title: "Oak tray", amount: 8 },
        ].map((line) => ({
          ...line,
          quantity: 1,
          unit: null,
          unitPrice: null,
        })),
        charges: tip
          ? [{ kind: "tip" as const, label: "Tip", amount: tip }]
          : [],
        payments: [
          {
            tender: "card" as const,
            label: ending ? `Visa ending in ${ending}` : "Visa",
            amount: 20 + tip,
            cardLastFour: ending || null,
          },
        ],
        refunds: [],
        tenderNotes: [],
        tender: "single_payment" as const,
        confidence: "high" as const,
        warnings: [],
      };
      const pageRef = await browserPageReference(command.id);
      const enter: EnterRepair = (db, work) =>
        withTransactionDatabase(db, (tx) =>
          work(tx, { runId: active.id, generation: active.dispatchEventId! }),
        );
      const itemize = (
        requestKey = "first",
        during: (beforeSend: () => Promise<void>) => Promise<void> = async () =>
          undefined,
        /** A receipt mail to cite instead of the page. */
        emailShortcode?: EmailShortcode,
      ) =>
        itemizePurchase(
          ctx.db,
          { ...ctx.actor, writeSource: "pi_repair" },
          enter,
          {
            requestKey,
            purchaseShortcode: parseShortcodeFor("purchase", target.shortcode),
            ...(emailShortcode ? { emailShortcode } : { pageRef }),
            order: claim,
          },
          {
            read: async (_page, { beforeSend }) => (
              await during(beforeSend),
              {
                order: claimAsExtraction(claim),
                model: "synthetic-reader",
              }
            ),
          },
        );
      return { code, itemize, enter, pageRef, text };
    }

    describe("an order its store confirmed by mail, before any payment", () => {
      const NOON = 12 * 3_600_000;
      const provenBy = (domain: string) =>
        `mx.google.com; dmarc=pass header.from=${domain}`;
      type Home = Awaited<ReturnType<typeof household>>;
      type MailShape = {
        key?: string;
        owner?: LedgerPartyId;
        /** The address's part after the @. */
        from?: string;
        /** After the start of yesterday, for the household. */
        cameAfter?: number;
        total?: number;
        orderedAt?: string | null;
        authentication?: string | null;
        subject?: string;
        event?: "confirmation" | "cancelled";
      };
      type Refusal = [
        what: string,
        shape: MailShape,
        change?: (order: Awaited<ReturnType<typeof booked>>) => Promise<void>,
      ];
      const yesterday = () => shiftPlainDate(today(), -1);

      /** Import one mail about the order, as Pi would. */
      async function mailed(home: Home, shape: MailShape = {}) {
        const { key = "a", total = 20, event = "confirmation" } = shape;
        const received = new Date(
          householdDateTime(yesterday()).getTime() + (shape.cameAfter ?? NOON),
        );
        const { from = HOST, authentication = provenBy(from) } = shape;
        // The store wrote to the member's own address, so the order is theirs.
        const [{ to } = { to: "" }] = await q()
          .select({ to: user.email })
          .from(user)
          .where(eq(user.id, home.primary.member.userId));
        const mail = await retainedMailFixture(ctx.db, {
          ledgerPartyId: shape.owner ?? home.party.id,
          messageId: `synthetic-confirmation-${key}`,
          checksum: key.repeat(64),
          sender: `orders@${from}`,
          subject: shape.subject ?? "Your order SYN-1001",
          receivedAt: received,
          content: {
            snippet: null,
            bodyText: `Order SYN-1001\nTotal $${total}.00`,
            bodyHtml: null,
            headers: {
              from: `orders@${from}`,
              to,
              ...(authentication && {
                "authentication-results": authentication,
              }),
            },
          },
        });
        const { committed } = await memberImport(ctx.db, ctx.actor, {
          key: `mail-${key}`,
          orders: [
            {
              stableOrderId: `mail-${key}`,
              vendorId: parseShortcodeFor("vendor", home.vendor.shortcode),
              source: mailSource(mail),
              extraction: {
                ...(event === "cancelled"
                  ? { status: "ready" }
                  : {
                      status: "needs_review",
                      reason: "open_total",
                      detail: "Synthetic items leave part of the total open.",
                    }),
                candidate: {
                  orderId: "SYN-1001",
                  orderedAt: shape.orderedAt ?? null,
                  merchant: "Synthetic store",
                  currency: "USD",
                  printedGrandTotal: total,
                  sourceEvent: event,
                  lines: [
                    { title: "Pine mug", amount: 12, lineKind: "principal" },
                    {
                      title: "Oak tray",
                      amount: event === "cancelled" ? total - 12 : 6,
                      lineKind: "principal",
                    },
                  ],
                  payments: [],
                },
              },
            },
          ],
        });
        return { mail, committed };
      }

      async function booked(shape: MailShape = {}) {
        const home = await household();
        const { committed, mail } = await mailed(home, shape);
        const [target] = await q()
          .update(purchase)
          .set({ itemizationExpectation: "required" })
          .where(eq(purchase.shortcode, committed.items[0]!.purchaseId!))
          .returning();
        return { home, target: target!, mail };
      }

      /** Its Run, with the page read. */
      async function read({
        day,
        printed = "Visa ending in 4242",
        ending = "4242",
        ...shape
      }: MailShape & {
        day?: string;
        printed?: string;
        ending?: string;
      } = {}) {
        const order = await booked(shape);
        const page = await readPage(
          order.home,
          order.target,
          day ?? order.target.date!,
          { ending, tip: 0, printed },
        );
        return { ...order, ...page };
      }

      /** The bank's charge, matched as its feed matches it. */
      async function charged(home: Home, amount: number) {
        const card = await insert(ctx.db, "financialAccount", {
          name: "Synthetic card",
          identity: { kind: "cash" },
          ledgerPartyId: home.party.id,
          cardNumbers: [
            {
              last4: "4242",
              kind: "primary",
              validFrom: null,
              validTo: null,
              note: null,
            },
          ],
        });
        const charge = await seedBankTransaction(ctx.db, {
          accountId: card.id,
          kind: "purchase",
          status: "posted",
          amount: moneyToMinor(amount),
          transactionDate: today(),
          postedDate: today(),
          merchant: home.vendor.name,
        });
        const outcome = await convergeFinancialEvidence(
          ctx.db,
          {
            transactionId: parseShortcodeFor(
              "financialTransaction",
              charge.shortcode,
            ),
          },
          systemActor(),
        );
        return { charge, outcome };
      }
      const linesOf = async (id: PurchaseId) =>
        (
          await q()
            .select({ basis: expense.lineBasis, cost: expense.cost })
            .from(expense)
            .where(and(eq(expense.purchaseId, id), notDeleted(expense)))
            .orderBy(expense.cost)
        ).map(({ basis, cost }) => [basis, cost]);
      const ITEMS = [
        ["item_line", 800n],
        ["item_line", 1200n],
      ];
      const TOTAL = [["allocation", 2000n]];
      const paidFor = async (id: PurchaseId) =>
        (
          await q()
            .select({ amount: financialTransactionAllocation.amountMinor })
            .from(financialTransactionAllocation)
            .where(
              and(
                eq(financialTransactionAllocation.purchaseId, id),
                notDeleted(financialTransactionAllocation),
              ),
            )
        ).map(({ amount }) => amount);

      it.each([
        ["prints its card", {}],
        ["prints no card", { printed: "Visa $20.00", ending: "" }],
      ])(
        "saves its items and page when that %s, and undoes both after the charge",
        async (_what, change) => {
          const ready = await read(change);
          const { home, target } = ready;
          expect(await linesOf(target.id)).toEqual(TOTAL);
          const receipt = await ready.itemize();
          if (receipt.status !== "applied")
            throw new Error(JSON.stringify(receipt));
          const page = await saveOrderPage(
            ctx.db,
            { ...ctx.actor, writeSource: "pi_repair" },
            ready.enter,
            {
              requestKey: "page",
              purchaseShortcode: parseShortcodeFor(
                "purchase",
                target.shortcode,
              ),
              pageRef: ready.pageRef,
              orderId: "SYN-1001",
            },
          );
          if (page.status !== "applied") throw new Error(JSON.stringify(page));
          expect(await linesOf(target.id)).toEqual(ITEMS);

          await charged(home, 20);
          expect(await paidFor(target.id)).toEqual([2000n]);
          expect(await linesOf(target.id)).toEqual(ITEMS);

          for (const { receiptRef } of [page, receipt])
            await undoRepairWrite(
              ctx.db,
              { ...ctx.actor, writeSource: "repair_undo" },
              home.party.id,
              {
                purchaseShortcode: parseShortcodeFor(
                  "purchase",
                  target.shortcode,
                ),
                receiptRef,
              },
            );
          expect(await linesOf(target.id)).toEqual(TOTAL);
          expect(await paidFor(target.id)).toEqual([2000n]);
          await finish(ready.code);
          expect(await home.admit()).toBeNull();
        },
      );

      it.each<Refusal>([
        ["no result about its sender", { authentication: null }],
        [
          "a failed one",
          { authentication: provenBy(HOST).replace("=pass", "=fail") },
        ],
        ["an ordering platform's mail", { from: "toasttab.com" }],
        [
          "a forwarded copy",
          {},
          async ({ mail }) => {
            const contentObjectKey = orderMailContentKey(
              mail.id,
              crypto.randomUUID(),
            );
            await putOrderMailContent(
              productionOrderMailContentStorage,
              contentObjectKey,
              {
                ...mail.content,
                bodyText: `---------- Forwarded message ----------\n${mail.content.bodyText}`,
              },
            );
            await q()
              .update(orderMail)
              .set({ contentObjectKey })
              .where(eq(orderMail.id, mail.id));
          },
        ],
        [
          "another printed day than the recorded one",
          {},
          async ({ target }) => {
            await q()
              .update(purchase)
              .set({ date: shiftPlainDate(target.date!, -1) })
              .where(eq(purchase.id, target.id));
          },
        ],
        [
          "another total than the recorded one",
          {},
          async ({ target }) => {
            await q()
              .update(purchase)
              .set({ statedTotal: 2100n })
              .where(eq(purchase.id, target.id));
          },
        ],
        [
          "a second confirmation of its number",
          {},
          async ({ home }) => {
            await mailed(home, { key: "b" });
          },
        ],
        [
          "a cancellation",
          {},
          async ({ home }) => {
            await mailed(home, { key: "c", event: "cancelled" });
          },
        ],
        [
          "an original that cannot be read",
          {},
          async ({ mail }) => {
            await q()
              .update(orderMail)
              .set({ contentObjectKey: "order-mail-content/gone/gone.json.gz" })
              .where(eq(orderMail.id, mail.id));
          },
        ],
      ])("starts nothing on %s", async (_what, shape, change) => {
        const order = await booked(shape);
        await change?.(order);
        expect(await order.home.admit()).toBeNull();
        expect(await repairs()).toBe(0);
      });

      it("starts nothing on a mail in another member's mailbox", async () => {
        const { home, target, mail } = await booked();
        const partner = await partnerOf(home);
        await q()
          .update(email)
          .set({ ledgerPartyId: partner.party.id })
          .where(eq(email.id, mail.emailId));
        await q()
          .update(orderMail)
          .set({ ledgerPartyId: partner.party.id })
          .where(eq(orderMail.id, mail.id));
        expect(await home.admit()).toBeNull();
        expect(await home.admit(partner.primary)).toBeNull();
        expect(await linesOf(target.id)).toEqual(TOTAL);
      });

      it.each([
        ["another day", { day: shiftPlainDate(today(), -2) }],
        [
          "the evening before a mail that came after midnight",
          { cameAfter: 5 * 60_000, day: shiftPlainDate(today(), -2) },
        ],
        [
          "the day it came, when the mail prints another",
          {
            orderedAt: shiftPlainDate(today(), -2),
            day: shiftPlainDate(today(), -1),
          },
        ],
        [
          "a second total",
          { printed: "Visa ending in 4242\nAmount charged $25.00" },
        ],
      ])("saves nothing from a page that prints %s", async (_what, change) => {
        const { target, itemize } = await read(change);
        expect(await itemize()).toMatchObject({
          status: "refused",
          reason: "needs_member",
        });
        expect(await linesOf(target.id)).toEqual(TOTAL);
      });

      it("takes the day the mail prints over the day it came", async () => {
        const day = shiftPlainDate(today(), -2);
        const { target, itemize } = await read({ orderedAt: day, day });
        expect(await itemize()).toMatchObject({ status: "applied" });
        expect(await linesOf(target.id)).toEqual(ITEMS);
      });

      it("saves the items when the exact charge comes while the page is read", async () => {
        const { home, target, itemize } = await read();
        expect(
          await itemize("first", async () => {
            await charged(home, 20);
          }),
        ).toMatchObject({ status: "applied" });
        expect(await paidFor(target.id)).toEqual([2000n]);
        expect(await linesOf(target.id)).toEqual(ITEMS);
      });

      it.each([
        ["a second confirmation", { key: "b" }],
        ["a cancellation", { key: "c", event: "cancelled" }],
      ] satisfies [string, MailShape][])(
        "stops when %s comes while the page is read",
        async (_what, shape) => {
          const { home, target, itemize } = await read();
          await expect(
            itemize("first", async () => {
              await mailed(home, shape);
            }),
          ).rejects.toThrow(/no longer active/);
          expect(
            (await linesOf(target.id)).some(([basis]) => basis === "item_line"),
          ).toBe(false);
        },
      );

      it("keeps the items when another amount is charged later", async () => {
        const { home, target, itemize } = await read();
        expect(await itemize()).toMatchObject({ status: "applied" });
        const { charge } = await charged(home, 23);
        expect(await linesOf(target.id)).toEqual(ITEMS);
        expect(await paidFor(target.id)).toEqual([]);
        // The bank booked it on a purchase of its own. Linked to the order, it
        // shows as a settlement mismatch there.
        const mismatch = async () =>
          (
            await q()
              .select({
                is: sql<boolean>`${purchaseFinancialMismatch(sql`${outer(purchase.id)}`)}`,
              })
              .from(purchase)
              .where(eq(purchase.id, target.id))
          )[0]!.is;
        expect(await mismatch()).toBe(false);
        await q()
          .update(financialTransactionAllocation)
          .set({ purchaseId: target.id })
          .where(eq(financialTransactionAllocation.transactionId, charge.id));
        expect(await mismatch()).toBe(true);
      });

      it("tries again on the payment after the page did not fit the mail", async () => {
        const { home, code, itemize } = await read({
          day: shiftPlainDate(today(), -2),
        });
        expect(await itemize()).toMatchObject({ status: "refused" });
        await finish(code);
        expect(await home.admit()).toBeNull();
        await charged(home, 20);
        expect(await home.admit()).not.toBeNull();
      });
    });

    describe("a login nothing has proven", () => {
      const lines = () =>
        q().$count(expense, eq(expense.lineBasis, "item_line"));
      const saveFrom = (
        { target, enter, pageRef }: Awaited<ReturnType<typeof readyToItemize>>,
        page = pageRef,
      ) =>
        saveOrderPage(
          ctx.db,
          { ...ctx.actor, writeSource: "pi_repair" },
          enter,
          {
            requestKey: page,
            purchaseShortcode: parseShortcodeFor("purchase", target.shortcode),
            pageRef: page,
            orderId: "SYN-1001",
          },
        );

      it("saves nothing before the order page matches the payment in full", async () => {
        const ready = await readyToItemize();
        const { code, itemize } = ready;
        const { input } = await load(code);
        expect(input).toMatchObject({ admission: { orderNumber: "SYN-1001" } });
        const save = () => saveFrom(ready);
        await expect(save()).rejects.toThrow(/Itemize this purchase first/);
        expect(await itemize()).toMatchObject({ status: "applied" });
        expect(await save()).toMatchObject({ status: "applied" });
      });

      it("does not take a receipt mail as proof of whose login it is", async () => {
        const ready = await readyToItemize();
        const { home, target, text, itemize } = ready;
        const cited = await receiptMail(home, target.id, text);
        expect(await itemize("first", undefined, cited)).toMatchObject({
          status: "applied",
        });
        await expect(saveFrom(ready)).rejects.toThrow(
          /Itemize this purchase first/,
        );
      });

      it("takes no receipt mail that nothing links, though it carries the number", async () => {
        const ready = await readyToItemize();
        const { home, target, text, itemize } = ready;
        const cited = await receiptMail(home, target.id, text, false);
        const asked = () => itemize("first", undefined, cited);
        expect(await asked()).toMatchObject({ reason: "wrong_store" });
        // The same mail serves a Run the member started.
        await q().update(run).set({ trigger: "manual" });
        expect(await asked()).toMatchObject({ status: "applied" });
      });

      it.each([
        ["no printed card", { ending: "" }],
        ["unknown card", {}],
        ["another day", {}],
        ["a card only the readers give", { printed: "Visa $20.00" }],
        [
          "digits that are no card's",
          { printed: "Visa $20.00\nContact phone ending in 4242" },
        ],
        [
          "digits under another label",
          { printed: "Visa $20.00\nContact phone\n•••• 4242" },
        ],
        [
          "a card from a list of them",
          { printed: "Visa $20.00\nYour cards\nVisa ending in 4242" },
        ],
        [
          "two different totals",
          { printed: "Visa ending in 4242\nAmount charged $25.00" },
        ],
        [
          "a card saved for later",
          { printed: "Visa $20.00\nSaved cards\nVisa ending in 4242" },
        ],
        [
          "two cards of the account",
          { printed: "Visa ending in 4242 $20.00\nVisa ending in 4343" },
        ],
        ["an order from long before the recorded date", { lag: 8 }],
        ["an order after the recorded date", { lag: -1 }],
      ] as const)("changes nothing for %s", async (gap, change) => {
        const { itemize, charge, card } = await readyToItemize({
          ...change,
        });
        if (gap === "two cards of the account")
          await q()
            .update(financialAccount)
            .set({
              cardNumbers: ["4242", "4343"].map((last4) => ({
                last4,
                kind: "unknown" as const,
                validFrom: null,
                validTo: null,
                note: null,
              })),
            })
            .where(eq(financialAccount.id, card.id));
        if (gap === "unknown card")
          await q().update(financialAccount).set({ cardNumbers: [] });
        if (gap === "another day")
          await q()
            .update(financialTransaction)
            .set({ transactionDate: shiftPlainDate(today(), -25) })
            .where(eq(financialTransaction.id, charge.id));
        expect(await itemize()).toMatchObject({
          status: "refused",
          reason: "needs_member",
          field: "payments",
        });
        expect(await lines()).toBe(0);
      });

      it("joins no tip charged apart", async () => {
        const { itemize } = await readyToItemize({ tip: 2 });
        expect(await itemize()).toMatchObject({
          status: "refused",
          reason: "needs_member",
          field: "payments",
        });
        expect(await lines()).toBe(0);
        expect(await q().$count(purchase, notDeleted(purchase))).toBe(2);
      });

      it("goes on after the bank's later date gave way to the order's", async () => {
        const ready = await readyToItemize({ lag: 3 });
        expect(await ready.itemize()).toMatchObject({ status: "applied" });
        expect(await saveFrom(ready)).toMatchObject({ status: "applied" });
      });

      it("stops once the recorded date changes", async () => {
        const { target, itemize } = await readyToItemize();
        await q()
          .update(purchase)
          .set({ date: shiftPlainDate(target.date!, 1) })
          .where(eq(purchase.id, target.id));
        await expect(itemize()).rejects.toThrow(/no longer active/);
      });

      it.each(["own", "shared", "lent"] as const)(
        "names the store account only on a card nobody else uses: %s",
        async (use) => {
          const ready = await readyToItemize({
            account: "none",
            pinned: true,
          });
          const { home, target, card } = ready;
          const partner = await partnerOf(home);
          const everyone = await insert(ctx.db, "ledgerParty", {
            kind: "household",
            name: "Synthetic household",
          });
          await q()
            .update(financialAccount)
            .set({
              identity: { kind: "credit_card", network: "visa" },
              // One lent out is still its member's, and no less used by others.
              ledgerPartyId: use === "lent" ? home.party.id : everyone.id,
              primaryCardholderId: home.party.id,
              authorizedUsers:
                use === "own"
                  ? []
                  : [
                      {
                        ledgerPartyId: parseShortcodeFor(
                          "ledgerParty",
                          partner.party.shortcode,
                        ),
                        validFrom: null,
                        validTo: null,
                      },
                    ],
            })
            .where(eq(financialAccount.id, card.id));
          expect(await ready.itemize()).toMatchObject({ status: "applied" });
          expect(await lines()).toBe(2);
          expect(await saveFrom(ready)).toMatchObject({ status: "applied" });
          const [row] = await q()
            .select({ account: purchase.vendorAccountId })
            .from(purchase)
            .where(eq(purchase.id, target.id));
          expect(row?.account).toBe(use === "own" ? home.account.id : null);
        },
      );

      it.each([
        ["the same payment", (text: string) => text, "applied"],
        [
          "another total",
          (text: string) =>
            text.replaceAll("$20.00", "$25.00").replace("$8.00", "$13.00"),
          "refused",
        ],
        [
          "another card",
          (text: string) => text.replace("4242", "4343"),
          "refused",
        ],
        [
          "no card",
          (text: string) => text.replace(" ending in 4242", ""),
          "refused",
        ],
        [
          "no clear total",
          (text: string) =>
            text
              .replace(
                "Grand total $20.00",
                "Subtotal $20.00\nShipping $5.00\nAmount charged $25.00",
              )
              .replace("4242 $20.00", "4242 $25.00"),
          "refused",
        ],
      ])(
        "reads the order page again with %s",
        async (_what, change, status) => {
          const ready = await readyToItemize();
          const { home, code } = ready;
          expect(await ready.itemize()).toMatchObject({ status: "applied" });
          await visit(code, pageOf("SYN-1001"), "reread");
          const command = await claimed(home.primary);
          await report(home.primary, command, { text: change(ready.text) });
          expect(
            await saveFrom(ready, await browserPageReference(command.id)),
          ).toMatchObject({ status });
          // Nor does the first page stand once a later one contradicts it.
          expect(await saveFrom(ready)).toMatchObject({ status });
        },
      );

      it.each(["before", "during"] as const)(
        "books nothing after another read shows another card: %s the second reading",
        async (when) => {
          const { home, code, text, itemize } = await readyToItemize({});
          const reread = async () => {
            await visit(code, pageOf("SYN-1001"), "reread");
            await report(home.primary, await claimed(home.primary), {
              text: text.replace("4242", "4343"),
            });
          };
          if (when === "before") await reread();
          expect(
            await itemize("first", when === "during" ? reread : undefined),
          ).toMatchObject({ status: "refused", field: "payments" });
          expect(await lines()).toBe(0);
        },
      );

      describe("a stop of the store account", () => {
        /** A browser that is gone by now met a stop there, a day ago unless
         * the test says when. */
        async function stoppedBefore(
          { home }: { home: Awaited<ReturnType<typeof household>> },
          change: { login?: "other"; at?: Date; grant?: ActiveGrant } = {},
        ) {
          const met = change.grant ?? (await browser(ctx.actor.userId));
          const at = change.at ?? new Date(Date.now() - 86_400_000);
          const reason = change.login ? "identity" : "challenge";
          const check = await insert(ctx.db, "run", {
            actorUserId: ctx.actor.userId,
            ledgerPartyId: home.party.id,
            actorName: "Synthetic member",
            actorEmail: "",
            purpose: "background",
            status: "failed",
            trigger: "scheduled",
          });
          const input = {
            kind: "browser_evidence",
            grantId: met.grantId,
            approval: { vendorAccount: home.profile.vendorAccount },
            result: { kind: "refused", reason },
            [change.login ? "otherLoginAt" : "challengedAt"]: at.toISOString(),
          };
          await q()
            .update(run)
            .set({ endedAt: at, input: sql`${JSON.stringify(input)}::jsonb` })
            .where(eq(run.id, check.id));
          if (change.grant) return;
          await q()
            .update(browserCompanionGrant)
            .set({ revokedAt: new Date() })
            .where(eq(browserCompanionGrant.id, met.grantId));
        }
        const ended = ({ account }: Awaited<ReturnType<typeof household>>) =>
          q().$count(
            vendorAccount,
            signedInSince({ vendorAccountId: account.id }),
          );

        it.each([
          ["of another login", { login: "other" as const }],
          ["by a browser that is gone", {}],
        ])(
          "%s ends once its member starts a Run there",
          async (_what, stop) => {
            const home = await household();
            await home.order("SYN-1001");
            await home.payAll();
            const code = await home.admit();
            await finish(code);
            await finish((await repairAsMember(home, code)).runShortcode);
            // The check, and the member's own earlier Run, came before the stop.
            const before = new Date(Date.now() - 2 * 86_400_000);
            await q().update(run).set({ createdAt: before, endedAt: before });
            await stoppedBefore({ home }, stop);
            expect(await ended(home)).toBe(0);
            const { runShortcode } = await repairAsMember(home, code);
            expect(await ended(home)).toBe(1);
            const own = eq(run.shortcode, runShortcode);
            await q().update(run).set({ trigger: "scheduled" }).where(own);
            expect(await ended(home)).toBe(0);
            // One about a product opens nobody's orders.
            await q()
              .update(run)
              .set({
                trigger: "manual",
                input: sql`${run.input} || '{"productId":"any"}'::jsonb`,
              })
              .where(own);
            expect(await ended(home)).toBe(0);
          },
        );
      });

      it("keeps the proof to the dispatch that gave it", async () => {
        const ready = await readyToItemize();
        const { code } = ready;
        expect(await ready.itemize()).toMatchObject({ status: "applied" });
        const { id } = await load(code);
        const generation = crypto.randomUUID();
        await q()
          .update(run)
          .set({ dispatchEventId: generation })
          .where(eq(run.id, id));
        // It could use nothing the page says, so the page is not read again.
        expect(await visit(code, pageOf("SYN-1001"))).toMatchObject({
          status: "refused",
        });
        await expect(
          saveFrom({
            ...ready,
            enter: (db, work) =>
              withTransactionDatabase(db, (tx) =>
                work(tx, { runId: id, generation }),
              ),
          }),
        ).rejects.toThrow(/Itemize this purchase first/);
      });
    });

    it("asks only what its member has to decide", async () => {
      const { home, target, pageRef, enter, itemize } = await readyToItemize();
      expect(await itemize()).toMatchObject({ status: "applied" });
      const save = () =>
        saveOrderPage(
          ctx.db,
          { ...ctx.actor, writeSource: "pi_repair" },
          enter,
          {
            requestKey: "page",
            purchaseShortcode: parseShortcodeFor("purchase", target.shortcode),
            pageRef,
            orderId: "SYN-1001",
          },
        );
      const questions = async () =>
        (
          await readNeedsYouQuestions(ctx.db, {
            memberPartyId: home.party.id,
          })
        ).items;
      const saved = {
        ledgerPartyId: home.party.id,
        vendorId: home.vendor.id,
        purchaseId: target.id,
        orderKey: "order:SYN-1001",
        verifiedAt: new Date(),
        detailUrl: `${ORIGIN}/account/orders/SYN-1001`,
      };
      await q().insert(browserOrderLocator).values(saved);
      expect(await save()).toMatchObject({ reason: "needs_choice" });
      const [asked] = await questions();
      const [part] = (asked && "parts" in asked && asked.parts) || [];
      expect(part).toMatchObject({ title: "Order SYN-1001" });
      expect(await q().select().from(browserOrderLocator)).toMatchObject([
        saved,
      ]);

      // A stop also keeps it from asking, but not its member from answering.
      await setRepairWritesSwitch(ctx.db, { enabled: true, unattended: false });
      await expect(save()).rejects.toThrow(/no longer active/);
      const yes = part!.choices[0]!.id;
      await answerNeedsYouQuestion(
        ctx.db,
        ctx.actor,
        { questionId: asked!.id, actionId: yes },
        {
          memberPartyId: home.party.id,
          answer: (tx, row) => answerRepairQuestion(tx, ctx.actor, row, [yes]),
        },
      );
      expect(await questions()).toEqual([]);
      expect(await q().select().from(browserOrderLocator)).toMatchObject([
        {
          ...saved,
          verifiedAt: expect.any(Date),
          detailUrl: pageOf("SYN-1001"),
        },
      ]);
    });

    it("links its items from its order page", async () => {
      const ready = await readyToItemize();
      const { home, target, code, enter } = ready;
      const actor = { ...ctx.actor, writeSource: "pi_repair" as const };
      const purchaseShortcode = parseShortcodeFor("purchase", target.shortcode);
      const itemized = await ready.itemize();
      if (itemized.status !== "applied") throw new Error("Not itemized");
      const link = async (pageRef: string) => {
        const { lines } = await linkProducts(ctx.db, actor, enter, {
          requestKey: pageRef,
          purchaseShortcode,
          pageRef,
          lines: itemized.expenseShortcodes.map((expenseShortcode) => ({
            expenseShortcode,
            choices: [{ create: {} }],
          })),
        });
        return lines;
      };
      // That page came without links, which says nothing about its items.
      expect(await link(ready.pageRef)).toMatchObject(
        [1, 2].map(() => ({ status: "refused", reason: "page_unusable" })),
      );
      expect(await q().$count(needsYouQuestion)).toBe(0);

      const listing = (name: string) =>
        `${ORIGIN}/products/${name.replaceAll(" ", "-")}`;
      const readAgain = async () => {
        await visit(code, pageOf("SYN-1001"), "reread");
        const command = await claimed(home.primary);
        expect(command.skipImages).toBe(true);
        await report(home.primary, command, {
          text: ready.text,
          links: ["Pine mug", "Oak tray", "Pine mug rack"].map((label, i) => ({
            ref: `l${i}`,
            label,
            href: listing(label),
            kind: "other",
          })),
        });
        return command.id;
      };
      const stored = async (id: string) => {
        const [row] = await q()
          .select()
          .from(browserAgentCommand)
          .where(eq(browserAgentCommand.id, id));
        return row!.observation!;
      };
      const again = await readAgain();
      expect((await stored(again)).links.map(({ label }) => label)).toEqual([
        "Pine mug",
        "Oak tray",
      ]);
      const linked = await link(await browserPageReference(again));
      // Lines come back by id, in no set order.
      const [named] = await q()
        .select({ code: expense.shortcode })
        .from(expense)
        .where(eq(expense.name, "Pine mug"));
      const mug = linked.find((line) => line.expenseShortcode === named?.code);
      if (mug?.status !== "applied") throw new Error(JSON.stringify(linked));

      const undo = (receiptRef: string) =>
        undoRepairWrite(ctx.db, ctx.actor, home.party.id, {
          purchaseShortcode,
          receiptRef,
        });
      await undo(mug.receiptRef);
      const [line] = await q()
        .select({ productId: expense.productId })
        .from(expense)
        .where(eq(expense.shortcode, mug.expenseShortcode));
      expect(line).toEqual({ productId: null });
    });

    describe("the photo of an item it saved", () => {
      const MUG = `${ORIGIN}/products/pine-mug`;
      const TRAY = `${ORIGIN}/products/oak-tray`;
      const LINKS = [
        ["Pine mug", MUG],
        ["Oak tray", TRAY],
      ] as const;
      type Links = readonly (readonly [label: string, href: string])[];

      /** Read its order page again, now that its items are saved. */
      async function readAgain(
        {
          home,
          code,
          text,
        }: Pick<
          Awaited<ReturnType<typeof readyToItemize>>,
          "home" | "code" | "text"
        >,
        links: Links = LINKS,
        orderId = "SYN-1001",
      ) {
        await visit(code, pageOf(orderId), "reread");
        const command = await claimed(home.primary);
        await report(home.primary, command, {
          text,
          links: links.map(([label, href], i) => ({
            ref: `l${i}`,
            label,
            href,
            kind: "other",
          })),
        });
        return browserPageReference(command.id);
      }
      /** Give each saved item a Product without a photo. */
      async function stock() {
        for (const [name] of LINKS) {
          const { id } = await insert(ctx.db, "product", { name });
          await q()
            .update(expense)
            .set({ productId: parseEntityId("product", id) })
            .where(eq(expense.name, name));
        }
      }
      /** A Run whose items are saved, each with a Product. */
      async function savedItems(links?: Links) {
        const ready = await readyToItemize();
        expect(await ready.itemize()).toMatchObject({ status: "applied" });
        await stock();
        return { ...ready, orderPageRef: await readAgain(ready, links) };
      }
      const photo = (stagedMediaKey: ImageShortcode) => ({
        ref: "i1",
        src: `${MUG}.png`,
        alt: "Pine mug",
        width: 24,
        height: 24,
        stagedMediaKey,
      });
      async function stage({ primary }: { primary: ActiveGrant }) {
        const uploads = await stageBrowserUploads(ctx.db, [
          { contentType: "image/png", byteLength: 67 },
        ]);
        await reserveBrowserMedia(ctx.db, primary, uploads);
        return uploads[0]!;
      }
      const isStaged = async ({ id }: { id: string }) =>
        (await q().$count(image, sql`${image.id} = ${id}`)) === 1;

      it("comes from the listing its order page links, and can be undone", async () => {
        const png = Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGMIAAAAUgBR9yHZtwAAAABJRU5ErkJggg==",
          "base64",
        );
        const get = async () => new Response(new Uint8Array(png));
        const storage = productionImageStoragePorts.objectStorage;
        vi.spyOn(mediaStore, "getS3ObjectRange").mockImplementation(get);
        vi.spyOn(storage, "getObject").mockImplementation(get);
        vi.spyOn(storage, "upload").mockResolvedValue(undefined);
        vi.spyOn(storage, "deleteObject").mockResolvedValue(undefined);
        vi.spyOn(runFeature, "runStructuredFeature").mockResolvedValue({
          verdict: "product_photo",
        });
        const { home, target, code, enter, orderPageRef } = await savedItems();
        expect(await visit(code, MUG, "follow")).toMatchObject({
          status: "queued",
        });
        const command = await claimed(home.primary);
        expect(command).toMatchObject({ url: MUG });
        expect(command.skipImages).toBeUndefined();
        const sent = await stage(home);
        await report(home.primary, command, {
          kind: "page",
          title: "Pine mug",
          text: "Deliver to a synthetic address",
          links: [{ ref: "l1", label: "More", href: TRAY, kind: "other" }],
          images: [photo(sent.imageId)],
          truncated: true,
        });
        expect(await isStaged(sent)).toBe(true);
        const { id } = await load(code);
        const read = async (forMember = false) =>
          (
            await readBrowserCommand(
              ctx.db,
              id,
              { commandId: command.id },
              forMember,
            )
          ).observation;
        expect(await read()).toMatchObject({
          title: "Pine mug",
          text: "",
          links: [],
          images: [{ stagedMediaKey: sent.imageId }],
        });

        const lines = () =>
          q()
            .select({ id: expense.id, cost: expense.cost })
            .from(expense)
            .where(notDeleted(expense))
            .orderBy(expense.id);
        const before = await lines();
        const [mug] = await q()
          .select({ code: product.shortcode, id: product.id })
          .from(product)
          .where(eq(product.name, "Pine mug"));
        const covers = () =>
          q().$count(
            entityAttachment,
            and(
              eq(entityAttachment.entityId, mug!.id),
              notDeleted(entityAttachment),
            ),
          );
        const purchaseShortcode = parseShortcodeFor(
          "purchase",
          target.shortcode,
        );
        const result = await saveProductCover(
          ctx.db,
          { ...ctx.actor, writeSource: "pi_repair" },
          enter,
          {
            requestKey: "cover",
            purchaseShortcode,
            productShortcode: parseShortcodeFor("product", mug!.code),
            pageRef: await browserPageReference(command.id),
            orderPageRef,
            coverKey: sent.imageId,
          },
        );
        if (result.status !== "applied") throw new Error(result.detail);
        expect(await covers()).toBe(1);
        // The page stays readable for its member, also once the Run is over.
        await finish(code);
        expect(await read(true)).toMatchObject({ title: "Pine mug" });

        await undoRepairWrite(ctx.db, ctx.actor, home.party.id, {
          purchaseShortcode,
          receiptRef: result.receiptRef,
        });
        expect(await covers()).toBe(0);
        expect(await lines()).toEqual(before);
      });

      it("waits until its items are saved and its order page links them", async () => {
        const ready = await readyToItemize();
        const open = () => visit(ready.code, MUG, "follow");
        expect(await open()).toMatchObject({ status: "refused" });
        await ready.itemize();
        expect(await open()).toMatchObject({ status: "refused" });
        await readAgain(ready);
        // No Product yet, so none lacks a photo.
        expect(await open()).toMatchObject({ status: "refused" });
        await stock();
        expect(await open()).toMatchObject({ status: "queued" });
      });

      const MARKET = "https://market.store.example/products/pine-mug";
      it.each<[string, string, Links]>([
        ["another store's page", MARKET, [["Pine mug", MARKET]]],
        [
          "a page on no known store",
          "https://elsewhere.example/pine-mug",
          [["Pine mug", "https://elsewhere.example/pine-mug"]],
        ],
        [
          "one of two listings for a title",
          MUG,
          [...LINKS, ["Pine mug", `${MUG}-2`]],
        ],
        [
          "a listing two items share",
          MUG,
          [
            ["Pine mug", MUG],
            ["Oak tray", MUG],
          ],
        ],
        [
          "another item's link",
          `${MUG}-rack`,
          [["Pine mug rack", `${MUG}-rack`]],
        ],
        ["a page nothing links", `${ORIGIN}/products/other`, LINKS],
      ])("is never looked for on %s", async (_name, url, links) => {
        await insert(ctx.db, "vendor", {
          name: "Synthetic market",
          website: new URL(MARKET).origin,
          browserDomains: [new URL(MARKET).hostname],
        });
        const { code } = await savedItems(links);
        for (const kind of ["read", "follow", "reread"] as const)
          expect([kind, await visit(code, url, kind)]).toMatchObject([
            kind,
            { status: "refused" },
          ]);
      });

      it("is not looked for when the Product has one", async () => {
        const { home, code } = await savedItems();
        const queued = await visit(code, MUG, "follow");
        expect(queued).toMatchObject({ status: "queued" });
        const [mug] = await q()
          .select({ id: product.id })
          .from(product)
          .where(eq(product.name, "Pine mug"));
        const cover = await insert(ctx.db, "image", {
          key: "synthetic/cover.png",
          filename: "cover.png",
          size: 67,
          contentType: "image/png",
          sha256: await sha256Hex("cover"),
          status: "UPLOADED",
        });
        await q()
          .insert(entityAttachment)
          .values({
            entityKind: "product",
            entityId: mug!.id,
            imageId: parseEntityId("image", cover.id),
            purpose: "item",
          });
        // Also when the photo came after the page was asked for.
        expect((await claimNext(home.primary)).command).toBeNull();
        expect(await visit(code, MUG, "follow")).toMatchObject({
          status: "refused",
        });
        expect(await visit(code, TRAY, "follow")).toMatchObject({
          status: "queued",
        });
      });

      it.each<[string, Partial<BrowserCommandObservation>]>([
        ["led elsewhere", { finalUrl: `${ORIGIN}/products` }],
        ["is an order", { kind: "order" }],
        [
          "asks for a sign-in",
          { challenge: { detected: true, reason: "login_required" } },
        ],
      ])(
        "is given up for good when its page %s, and the items stay",
        async (_name, page) => {
          const { home, code } = await savedItems();
          const before = await itemLines();
          await visit(code, MUG, "follow");
          const command = await claimed(home.primary);
          const sent = await stage(home);
          expect(
            await report(home.primary, command, {
              kind: "product",
              images: [photo(sent.imageId)],
              ...page,
            }),
          ).toMatchObject({ status: "failed" });
          expect(await isStaged(sent)).toBe(false);
          expect(await visit(code, MUG, "follow")).toMatchObject({
            status: "refused",
          });
          expect(await load(code)).toMatchObject({ status: "running" });
          expect(await itemLines()).toBe(before);
          await finish(code);
          expect(await home.admit()).toBeNull();
        },
      );

      /** A page the Run opens asks for a sign-in. Then a second order is paid. */
      async function askedToSignIn(url: string, kind: "follow" | "reread") {
        const { home, code, card } = await savedItems();
        await visit(code, url, kind);
        await report(home.primary, await claimed(home.primary), {
          challenge: { detected: true, reason: "login_required" },
        });
        // It opens no second listing either way.
        expect(await visit(code, TRAY, "follow")).toMatchObject({
          status: "refused",
        });
        const reread = await visit(code, pageOf("SYN-1001"), "reread");
        await finish(code);
        const next = await home.order("SYN-1002", { daysAgo: 2 });
        await pay(home, next, next.date!, card);
        const work = await readRecordWorkQueueWith(
          ctx.db,
          await workQueueComposition(),
          {
            memberPartyId: home.party.id,
            memberOnly: true,
            id: next.shortcode,
          },
        );
        const item = work.items.find(({ key }) =>
          key.startsWith("purchase-missing-items:"),
        );
        return {
          home,
          next,
          reread: reread.status,
          needsSignIn: item?.reason.startsWith("Needs sign-in"),
        };
      }

      it("stops no order when its listing asks for a sign-in, only listings", async () => {
        const { home, next, ...after } = await askedToSignIn(MUG, "follow");
        expect(after).toEqual({ reread: "queued", needsSignIn: false });
        const orderId = "SYN-1002";
        const second = await readPage(home, next, next.date!, {
          ending: "4242",
          tip: 0,
          printed: "Visa ending in 4242 $20.00",
          orderId,
        });
        expect(await second.itemize()).toMatchObject({ status: "applied" });
        await stock();
        await readAgain({ ...second, home }, LINKS, orderId);
        const open = async () =>
          (await visit(second.code, MUG, "follow")).status;
        expect(await open()).toBe("refused");
        // What ends a stop for orders ends this one.
        const order = await orderOf(second.code);
        await pastCheck(home.primary, home.profile, order, found);
        expect(await open()).toBe("queued");
      });

      it("stops with the orders when an order page asks for a sign-in", async () => {
        const { home, reread, needsSignIn } = await askedToSignIn(
          pageOf("SYN-1001"),
          "reread",
        );
        expect({ reread, needsSignIn }).toEqual({
          reread: "refused",
          needsSignIn: true,
        });
        expect(await home.admit()).toBeNull();
      });

      it("takes no more than three listings", async () => {
        const { home, code } = await savedItems();
        await visit(code, TRAY, "follow");
        const { id } = await claimed(home.primary);
        const [asked] = await q()
          .select()
          .from(browserAgentCommand)
          .where(eq(browserAgentCommand.id, id));
        const others = [1, 2].map((at) => ({
          ...asked!,
          id: crypto.randomUUID(),
          url: `${TRAY}-${at}`,
          status: "failed" as const,
        }));
        await q().insert(browserAgentCommand).values(others[0]!);
        const third = await visit(code, MUG, "follow");
        expect(third).toMatchObject({ status: "queued" });
        await q()
          .update(browserAgentCommand)
          .set({ url: others[1]!.url, status: "failed" })
          .where(eq(browserAgentCommand.url, MUG));
        expect(await visit(code, MUG, "follow")).toMatchObject({
          status: "refused",
          reason: expect.stringContaining("at most 3 listings"),
        });
      });
    });

    it("itemizes its own purchase unless stopped, and never after an undo", async () => {
      const { home, target, code, itemize } = await readyToItemize();
      await setRepairWritesSwitch(ctx.db, { enabled: true, unattended: false });
      await expect(itemize()).rejects.toThrow(/no longer active/);
      // The other flag alone brings it back: each keeps its own value.
      await setRepairWritesSwitch(ctx.db, { enabled: true, unattended: true });
      await setRepairWritesSwitch(ctx.db, { enabled: true });
      const receipt = await itemize();
      if (receipt.status !== "applied")
        throw new Error(JSON.stringify(receipt));
      expect(receipt.expenseShortcodes).toHaveLength(2);
      await finish(code);
      expect(await home.admit()).toBeNull();

      await undoPurchaseItemization(
        ctx.db,
        { ...ctx.actor, writeSource: "repair_undo" },
        { purchaseId: target.id, receiptRef: receipt.receiptRef },
      );
      // Even new evidence does not reopen what a member took back.
      await q()
        .update(purchase)
        .set({ statedTotal: 2100n })
        .where(eq(purchase.id, target.id));
      expect(await home.admit()).toBeNull();
      expect(await repairs()).toBe(1);
    });

    it.each(["this purchase", "another purchase"])(
      "never itemizes again an order a member took back from %s, with no copy held",
      async (where) => {
        const { home, target, itemize } = await readyToItemize();
        if (where === "this purchase") {
          const first = await itemize("earlier");
          if (first.status !== "applied") throw Error("fixture");
          await undoPurchaseItemization(
            ctx.db,
            { ...ctx.actor, writeSource: "repair_undo" },
            { purchaseId: target.id, receiptRef: first.receiptRef },
          );
        } else {
          const undone = await home.order("SYN-9009");
          await recordUndoneOrder(
            ctx.db,
            ctx.actor,
            { orderId: "SYN-1001" },
            {
              purchaseId: undone.id,
              receiptRef: "synthetic",
              vendorId: home.vendor.id,
              ledgerPartyId: home.party.id,
              totalMinor: 2000,
              date: target.date,
            },
          );
        }
        const decisions = await q().select().from(decision);
        const outcome = await itemize("later").catch((error: Error) => ({
          status: "refused",
          detail: error.message,
        }));
        expect(outcome).toMatchObject({
          status: "refused",
          detail: expect.stringMatching(/a member took back|no longer active/),
        });
        expect(await q().select().from(decision)).toEqual(decisions);
        expect(
          await q().$count(
            expense,
            and(eq(expense.lineBasis, "item_line"), notDeleted(expense)),
          ),
        ).toBe(0);
      },
    );

    it.each([
      "waived",
      "cancelled",
      "revoked",
      "not_expected",
      "undo",
      "account",
      "number",
    ])(
      "writes nothing once the purchase is no longer the one: %s",
      async (why) => {
        const { home, target, itemize } = await readyToItemize();
        if (why === "waived")
          await setDataException(
            ctx.db,
            {
              entityId: target.shortcode,
              check: "purchase_itemization",
              reason: "history_expired",
              note: "Synthetic archive expired.",
            },
            ctx.actor,
          );
        if (why === "cancelled")
          await q()
            .update(purchase)
            .set({ lifecycleDisposition: "cancelled" })
            .where(eq(purchase.id, target.id));
        if (why === "not_expected")
          await q()
            .update(purchase)
            .set({ itemizationExpectation: "not_expected" })
            .where(eq(purchase.id, target.id));
        if (why === "revoked")
          await revokeMemberGrant(
            ctx.db,
            ctx.actor.userId,
            home.primary.grantId,
          );

        if (why === "undo") {
          const first = await itemize("earlier");
          if (first.status !== "applied") throw Error("fixture");
          await undoPurchaseItemization(
            ctx.db,
            { ...ctx.actor, writeSource: "repair_undo" },
            { purchaseId: target.id, receiptRef: first.receiptRef },
          );
        }
        if (why === "account") {
          await q()
            .update(vendorAccount)
            .set({ deletedAt: new Date() })
            .where(eq(vendorAccount.id, home.account.id));
          const replacement = await insert(ctx.db, "vendorAccount", {
            ledgerPartyId: home.party.id,
            vendorId: home.vendor.id,
          });
          await q()
            .update(purchase)
            .set({ vendorAccountId: replacement.id })
            .where(eq(purchase.id, target.id));
        }
        if (why === "number")
          await q()
            .update(purchase)
            .set({ orderId: "SYN-2002" })
            .where(eq(purchase.id, target.id));
        await expect(itemize()).rejects.toThrow(/no longer active|purchase/i);
      },
    );

    it.each([
      ["an order list", { text: "Order SYN-1001\nSYN-2002" }, "order_list"],
      ["another page", { text: "Welcome back" }, "other_page"],
      [
        "a sign-in page",
        { challenge: { detected: true, reason: "login_required" as const } },
        "login_required",
      ],
    ])("keeps nothing from %s", async (_name, page, errorCode) => {
      const { home, code } = await started();
      await visit(code, pageOf("SYN-1001"));
      await report(home.primary, await claimed(home.primary), page);
      const [stored] = await q().select().from(browserAgentCommand);
      expect(stored).toMatchObject({
        status: "failed",
        errorCode,
        observation: null,
      });
    });

    describe("searching an order history", () => {
      const LIST = `${ORIGIN}/orders`;
      const KNOWN = "SYN-0500";
      /** An order from before any day the purchases here can be of. */
      const OLD = "SYN-0400";
      const provingText = () => `Order ${KNOWN}
Order placed ${shiftPlainDate(today(), -5)}
Grand total $45.00
Payment method
Visa ending in 4242 $45.00`;
      /** A purchase the bank recorded, with no order number. */
      async function unnumbered(
        home: Awaited<ReturnType<typeof household>>,
        amount = 2000n,
        daysAgo = 1,
        itemized?: { orderId: string },
      ) {
        const day = shiftPlainDate(today(), -daysAgo);
        const bought = await insert(ctx.db, "purchase", {
          displayLabel: "Synthetic store",
          date: day,
          vendorId: home.vendor.id,
          vendorAccountId: home.account.id,
          itemizationExpectation: "required",
          statedTotal: amount,
          ...itemized,
        });
        const [known] = await q().select().from(financialAccount).limit(1);
        const card =
          known ??
          (await insert(ctx.db, "financialAccount", {
            name: "Synthetic card",
            identity: { kind: "cash" },
            ledgerPartyId: home.party.id,
            cardNumbers: [
              {
                last4: "4242",
                kind: "primary",
                validFrom: null,
                validTo: null,
                note: null,
              },
            ],
          }));
        const charge = await seedBankTransaction(ctx.db, {
          accountId: card.id,
          kind: "purchase",
          status: "posted",
          amount,
          transactionDate: day,
          postedDate: day,
          merchant: home.vendor.name,
        });
        await insert(ctx.db, "expense", {
          purchaseId: bought.id,
          name: home.vendor.name,
          cost: amount,
          date: day,
          lineBasis: itemized ? "item_line" : "allocation",
          lineKind: "principal",
          costType: "materials",
          trade: "other",
          economicRole: "vendor",
        });
        await q().insert(financialTransactionAllocation).values({
          transactionId: charge.id,
          purchaseId: bought.id,
          amountMinor: amount,
        });
        return parseShortcodeFor("purchase", bought.shortcode);
      }
      /** An itemized order whose saved page proved the login before. */
      async function knownOrder(home: Awaited<ReturnType<typeof household>>) {
        const known = await unnumbered(home, 4500n, 5, { orderId: KNOWN });
        const [row] = await q()
          .select({ id: purchase.id })
          .from(purchase)
          .where(eq(purchase.shortcode, known));
        const url = pageOf(KNOWN);
        await q()
          .insert(browserOrderLocator)
          .values({
            ledgerPartyId: home.party.id,
            vendorId: home.vendor.id,
            purchaseId: row!.id,
            orderKey: `order:${KNOWN}`,
            verifiedAt: new Date(),
            detailUrl: url,
          });
        const earlier = await insert(ctx.db, "run", {
          actorUserId: ctx.actor.userId,
          actorName: "Synthetic member",
          actorEmail: "",
          actorLedgerPartyShortcode: home.party.shortcode,
          actorLedgerPartyName: home.party.name,
          actorLedgerPartyKind: "person",
          ledgerPartyId: home.party.id,
          purpose: "purchase_repair",
          coordinatorModel: coordinatorModelFor("purchase_repair"),
          trigger: "manual",
          status: "completed",
        });
        await q()
          .insert(browserAgentCommand)
          .values({
            runId: earlier.id,
            ledgerPartyId: home.party.id,
            userId: ctx.actor.userId,
            generation: "earlier",
            piTaskId: "earlier",
            kind: "read",
            url,
            expectedHost: HOST,
            status: "completed",
            expiresAt: new Date(),
            completedAt: new Date(),
            observation: browserCommandObservation.parse({
              url,
              finalUrl: url,
              origin: ORIGIN,
              title: "Order details",
              kind: "order",
              headings: [],
              text: provingText(),
              tables: [],
              identifiers: {},
              links: [],
              images: [],
              challenge: { detected: false },
              truncated: false,
              observedAt: new Date().toISOString(),
            }),
          });
      }
      async function searching(proven = true) {
        const home = await household();
        await authorizePurchaseAgent(ctx.db, ctx.actor.userId);
        if (proven) await knownOrder(home);
        await home.order(OLD, { daysAgo: 20 });
        await q()
          .update(vendorTable)
          .set({
            agentHints: {
              ordersListUrl: LIST,
              pagination: null,
              orderLinkPattern: null,
              notes: [],
            },
          })
          .where(eq(vendorTable.id, home.vendor.id));
        const bought = await unnumbered(home);
        return { home, bought, code: await home.admit() };
      }
      /** The browser reads the page of the known order. */
      async function readKnown(
        grant: ActiveGrant,
        code: RunShortcode | null,
        page: Partial<BrowserCommandObservation> = {},
      ) {
        await visit(code, pageOf(KNOWN));
        const command = await claimed(grant);
        await report(grant, command, { text: provingText(), ...page });
        const [stored] = await q()
          .select()
          .from(browserAgentCommand)
          .where(eq(browserAgentCommand.id, command.id));
        return stored!;
      }
      /** The browser reads a page of the history that lists these orders. */
      async function readList(
        grant: ActiveGrant,
        code: RunShortcode | null,
        orders: string[],
        url = LIST,
        address = pageOf,
        change: (
          page: Pick<BrowserCommandObservation, "text" | "links">,
        ) => Partial<BrowserCommandObservation> = (page) => page,
      ) {
        if (url === LIST) await readKnown(grant, code);
        await visit(code, url, url === LIST ? "read" : "follow");
        const next = `?page=${Number(new URL(url).searchParams.get("page") ?? 1) + 1}`;
        const command = await claimed(grant);
        expect(command.skipImages).toBe(true);
        const shown = {
          text: orders
            .map((id) => `Order ${id}\n$${id === "SYN-1001" ? 20 : 99}.00`)
            .join("\n"),
          links: [
            ...orders.map((id) => ({
              ref: id,
              label: id,
              href: address(id),
              kind: "order" as const,
            })),
            ...[next, `${next}&variant=old`, "/../account"].map((to, i) => ({
              ref: `n${i}`,
              label: "Next",
              href: to.startsWith("?") ? LIST + to : `${ORIGIN}/account`,
              kind: "other" as const,
            })),
          ],
        };
        await report(grant, command, {
          kind: "order_list",
          title: "Your orders",
          visibleOrders: orders.map((orderId) => ({
            orderId,
            linkRef: orderId,
          })),
          ...shown,
          ...change(shown),
          images: [
            {
              ref: "i1",
              src: `${ORIGIN}/cup.png`,
              alt: "Cup",
              width: 9,
              height: 9,
            },
          ],
        });
        const [stored] = await q()
          .select()
          .from(browserAgentCommand)
          .where(eq(browserAgentCommand.id, command.id));
        return stored!;
      }
      const host = (id: Parameters<typeof runServicesFor>[2]) =>
        runServicesFor(
          fromPartial<Env>({
            HYPERDRIVE: fromPartial({ connectionString: ctx.databaseUrl }),
          }),
          { waitUntil: () => {} },
          id,
        );
      const lead = (
        code: RunShortcode | null,
        leads: { purchaseShortcode: string; orderId: string }[],
      ) =>
        load(code).then((row) =>
          host(row.id).saveBrowserRepairProposal({
            generation: row.dispatchEventId!,
            proposalId: crypto.randomUUID(),
            piTaskId: "synthetic",
            proposal: {
              summary: "Searched",
              findings: [],
              leads: leads.map((one) => ({
                ...one,
                purchaseShortcode: parseShortcodeFor(
                  "purchase",
                  one.purchaseShortcode,
                ),
              })),
            },
          }),
        );
      const savedLeads = async () =>
        (await q().select().from(browserRepairProposal)).map(({ proposal }) =>
          proposal.leads?.map(({ orderId }) => orderId),
        );
      /** The next day, as a history is searched once a day. */
      const nextDay = (days = 1) =>
        q()
          .update(run)
          .set({
            createdAt: sql`${run.createdAt} - ${days}::int * interval '1 day'`,
            // The key of a search names its day.
            clientKey: sql`${run.clientKey} ||
              CASE WHEN ${run.input}->'search' IS NULL THEN '' ELSE '-earlier' END`,
          })
          .where(eq(run.trigger, "scheduled"));

      /** The member starts a Run at the account. */
      const startOwn = (
        home: Awaited<ReturnType<typeof household>>,
        mode: "investigate" | "repair" = "investigate",
      ) =>
        startPurchaseRepairRun(
          ctx.db,
          { userId: ctx.actor.userId, name: "Synthetic member", email: null },
          {
            ...home.party,
            shortcode: parseShortcodeFor("ledgerParty", home.party.shortcode),
          },
          {
            vendorAccountShortcode: parseShortcodeFor(
              "vendorAccount",
              home.account.shortcode,
            ),
            mode,
          },
        );

      it("reads the history's own pages, and starts a repair on the order it found", async () => {
        const { home, bought, code } = await searching();
        const { input } = await load(code);
        expect(input).toMatchObject({
          targetKind: "vendor_account",
          mode: "investigate",
          includedOnly: true,
          initialUrl: pageOf(KNOWN),
          search: {
            history: LIST,
            wanted: [{ purchaseShortcode: bought, total: 20, cards: ["4242"] }],
          },
        });
        const refused = { status: "refused" };
        // The login has to be proved before any page of the history.
        expect(await visit(code, LIST)).toMatchObject(refused);
        expect(await visit(code, `${LIST}?page=2`, "follow")).toMatchObject(
          refused,
        );
        const stored = await readList(home.primary, code, ["SYN-1001"]);
        expect(stored.observation).toMatchObject({ images: [] });
        expect(stored.observation?.links.map(({ href }) => href)).toEqual([
          pageOf("SYN-1001"),
          `${LIST}?page=2`,
        ]);
        for (const url of [
          pageOf("SYN-1001"),
          `${ORIGIN}/`,
          `${LIST}?page=3`,
          `${LIST}?page=2&variant=old`,
        ])
          for (const kind of ["read", "follow"] as const)
            expect([url, kind, await visit(code, url, kind)]).toMatchObject([
              url,
              kind,
              refused,
            ]);
        await readList(home.primary, code, ["SYN-0900", OLD], `${LIST}?page=2`);

        await lead(code, [
          { purchaseShortcode: bought, orderId: "SYN-1001" },
          // Neither a made-up order nor another purchase is kept.
          { purchaseShortcode: bought, orderId: "SYN-7777" },
          { purchaseShortcode: "PUR-ZZZZ", orderId: "SYN-0900" },
        ]);
        expect(await savedLeads()).toEqual([["SYN-1001"]]);
        await finish(code);
        // A lead is no number: only the order's own page can prove it.
        const [row] = await q()
          .select({ orderId: purchase.orderId })
          .from(purchase)
          .where(eq(purchase.shortcode, bought));
        expect(row?.orderId).toBeNull();
        const repair = await load(await home.admit());
        expect(repair.input).toMatchObject({
          purchaseShortcode: bought,
          initialUrl: pageOf("SYN-1001"),
          admission: { orderNumber: "SYN-1001" },
        });
      });

      it("opens five pages of a history at most", async () => {
        const { home, code } = await searching();
        const page = (n: number) => (n === 1 ? LIST : `${LIST}?page=${n}`);
        for (const n of [1, 2, 3, 4, 5])
          expect(
            await readList(home.primary, code, [`SYN-010${n}`], page(n)),
          ).toMatchObject({ status: "completed" });
        expect(await visit(code, page(6), "follow")).toMatchObject({
          status: "refused",
          reason: expect.stringContaining("limit (6)"),
        });
      });

      it("searches a history once a day, and again only for new facts", async () => {
        const { home, bought, code } = await searching();
        await readList(home.primary, code, ["SYN-1001"]);
        await finish(code);
        expect(await home.admit()).toBeNull();
        await nextDay();
        expect(await home.admit()).toBeNull();

        const later = await unnumbered(home, 3500n);
        const next = await home.admit();
        const { input } = await load(next);
        expect(input).toMatchObject({
          search: { wanted: [{ purchaseShortcode: later, total: 35 }] },
        });
        expect(JSON.stringify(input)).not.toContain(bought);
        await finish(next);
        await unnumbered(home, 4500n);
        expect(await home.admit()).toBeNull();
      });

      it.each(["two orders for one purchase", "one order for two"])(
        "starts nothing on %s",
        async (what) => {
          const { home, bought, code } = await searching();
          await readList(home.primary, code, ["SYN-1001", "SYN-1002", OLD]);
          if (what === "one order for two") {
            const row = await load(code);
            const other = await unnumbered(home, 2000n);
            const input = row.input as PurchaseRepairRunInput;
            if (input.targetKind !== "vendor_account" || !input.search)
              throw new Error("Not a search");
            await q()
              .update(run)
              .set({
                input: {
                  ...input,
                  search: {
                    ...input.search,
                    wanted: [
                      ...input.search.wanted,
                      { ...input.search.wanted[0]!, purchaseShortcode: other },
                    ],
                  },
                },
              })
              .where(eq(run.id, row.id));
            await lead(code, [
              { purchaseShortcode: bought, orderId: "SYN-1001" },
              { purchaseShortcode: other, orderId: "SYN-1001" },
            ]);
          } else
            await lead(code, [
              { purchaseShortcode: bought, orderId: "SYN-1001" },
              { purchaseShortcode: bought, orderId: "SYN-1002" },
            ]);
          expect((await savedLeads())[0]).toHaveLength(2);
          await finish(code);
          expect(await home.admit()).toBeNull();
        },
      );

      it("ends at an order of another member's account, and saves no lead", async () => {
        const { home, bought, code } = await searching();
        const partner = await partnerOf(home);
        await insert(ctx.db, "purchase", {
          date: today(),
          displayLabel: "Synthetic order",
          vendorId: home.vendor.id,
          vendorAccountId: partner.account.id,
          orderId: "SYN-2002",
          itemizationExpectation: "required",
        });
        await readList(home.primary, code, ["SYN-1001"]);
        const seen = await readList(
          home.primary,
          code,
          ["SYN-2002"],
          `${LIST}?page=2`,
        );
        expect(seen).toMatchObject({
          status: "failed",
          errorCode: "other_login",
          observation: null,
        });
        expect(await visit(code, LIST, "reread")).toMatchObject({
          status: "refused",
        });
        await lead(code, [{ purchaseShortcode: bought, orderId: "SYN-1001" }]);
        expect(await savedLeads()).toEqual([[]]);
        await finish(code);

        // Nothing is searched there while the browser may have that login. A
        // repair still proves itself, as it does without any search.
        await nextDay();
        await unnumbered(home, 3500n);
        expect(await home.admit()).toBeNull();
        const numbered = await unnumbered(home, 2500n);
        await q()
          .update(purchase)
          .set({ orderId: "SYN-1003" })
          .where(eq(purchase.shortcode, numbered));
        const repair = await home.admit();
        expect((await load(repair)).input).toMatchObject({
          purchaseShortcode: numbered,
        });
        await finish(repair);
        expect(await home.admit()).toBeNull();
        await nextDay(30);
        expect((await load(await home.admit())).input).toHaveProperty("search");
      });

      it("drops what it found before it met another member's login", async () => {
        const { home, bought, code } = await searching();
        const partner = await partnerOf(home);
        await insert(ctx.db, "purchase", {
          date: today(),
          displayLabel: "Synthetic order",
          vendorId: home.vendor.id,
          vendorAccountId: partner.account.id,
          orderId: "SYN-2002",
          itemizationExpectation: "required",
        });
        await readList(home.primary, code, ["SYN-1001", OLD]);
        await lead(code, [{ purchaseShortcode: bought, orderId: "SYN-1001" }]);
        await finish(code);
        const total = (statedTotal: bigint) =>
          q()
            .update(purchase)
            .set({ statedTotal })
            .where(eq(purchase.shortcode, bought));
        // The lead waits while the purchase has another total.
        await total(2100n);
        await nextDay();
        const next = await home.admit();
        await readList(home.primary, next, ["SYN-2002"]);
        await finish(next);
        await total(2000n);
        expect(await home.admit()).toBeNull();
        await q()
          .update(browserAgentCommand)
          .set({ errorCode: null })
          .where(eq(browserAgentCommand.errorCode, "other_login"));
        expect((await load(await home.admit())).input).toMatchObject({
          initialUrl: pageOf("SYN-1001"),
        });
      });

      it("starts nothing on a number a list shows, without a payment", async () => {
        const { home, code } = await searching();
        await home.order("SYN-1003");
        await readList(home.primary, code, ["SYN-1003", OLD]);
        await finish(code);
        expect(await home.admit()).toBeNull();
      });

      const more = (...pages: number[]) =>
        pages.map((n) => ({
          ref: `m${n}`,
          label: `${n}`,
          href: `${LIST}?page=${n}`,
          kind: "other" as const,
        }));
      type Change = NonNullable<Parameters<typeof readList>[5]>;
      const linking =
        (...pages: number[]): Change =>
        (page) => ({
          links: [
            ...page.links.filter(({ kind }) => kind === "order"),
            ...more(...pages),
          ],
        });
      const pricing =
        (from: string, to: string): Change =>
        (page) => ({ text: page.text.replaceAll(from, to) });
      const FOUND = "SYN-1001";
      it.each<[string, boolean, string[], number[], Change?]>([
        ["reaches an older order", true, [FOUND, OLD], []],
        ["reaches one on its second page", true, [FOUND], [2]],
        ["has no further page", false, [FOUND], [], linking()],
        ["ends before the purchase's dates", false, [FOUND], []],
        ["shows an older order only above it", false, [OLD, FOUND], []],
        ["is cut off", false, [FOUND, OLD], [], () => ({ truncated: true })],
        ["had a page left out", false, [FOUND], [3], linking(2, 3)],
        // Page 1 is the second page of a list that counts from 0.
        ["had its page 1 left out", false, [FOUND], [2], linking(1, 2)],
        [
          "links back to its start as page 1",
          true,
          [FOUND],
          [2],
          // Only the second page links to a third.
          ({ links }) =>
            links.some(({ href }) => href === `${LIST}?page=3`)
              ? { links: [...links, ...more(1)] }
              : {},
        ],
        ["had every page read", true, [FOUND], [1, 2], linking(1, 2)],
        [
          "prints the total again",
          false,
          [FOUND, "SYN-1002", OLD],
          [],
          pricing("99", "20"),
        ],
        [
          "prints the total again on another page",
          false,
          [FOUND],
          [2],
          pricing("99", "20"),
        ],
        [
          "does not print the total",
          false,
          [FOUND, OLD],
          [],
          pricing("20", "21"),
        ],
        [
          "has the same total in a table",
          true,
          [FOUND, OLD],
          [],
          () => ({ tables: [{ rows: [[FOUND, "$20.00"]] }] }),
        ],
      ])(
        "takes a lead only from a list that settles it: it %s",
        async (_name, kept, orders, pages, change) => {
          const { home, bought, code } = await searching();
          await readList(home.primary, code, orders, LIST, pageOf, change);
          for (const n of pages)
            await readList(
              home.primary,
              code,
              n === 1 ? orders : [OLD],
              `${LIST}?page=${n}`,
              pageOf,
              change,
            );
          await lead(code, [{ purchaseShortcode: bought, orderId: FOUND }]);
          expect(await savedLeads()).toEqual([kept ? [FOUND] : []]);
        },
      );

      it("drops an order that may be another purchase's from before the list", async () => {
        const { home, bought, code } = await searching();
        await q().delete(run).where(eq(run.shortcode, code!));
        // The list reaches back 20 days, and this one may be of 27 days ago.
        const early = await unnumbered(home, 2000n, 20);
        const both = await home.admit();
        await readList(home.primary, both, ["SYN-1001", OLD]);
        await lead(both, [
          { purchaseShortcode: bought, orderId: "SYN-1001" },
          { purchaseShortcode: early, orderId: "SYN-1001" },
        ]);
        expect(await savedLeads()).toEqual([[]]);
      });

      /** Pay the purchase with a card held by one member and lent to others. */
      async function payWith(
        home: Awaited<ReturnType<typeof household>>,
        bought: string,
        whose: "shared" | "another member's",
      ) {
        const partner = await partnerOf(home);
        const everyone = await insert(ctx.db, "ledgerParty", {
          kind: "household",
          name: "Synthetic household",
        });
        const card = await insert(ctx.db, "financialAccount", {
          name: "Synthetic second card",
          identity: { kind: "credit_card", network: "visa" },
          ledgerPartyId: everyone.id,
          primaryCardholderId: partner.party.id,
          authorizedUsers:
            whose === "shared"
              ? [
                  {
                    ledgerPartyId: parseShortcodeFor(
                      "ledgerParty",
                      home.party.shortcode,
                    ),
                    validFrom: null,
                    validTo: null,
                  },
                ]
              : [],
          cardNumbers: [
            {
              last4: "5555",
              kind: "primary",
              validFrom: null,
              validTo: null,
              note: null,
            },
          ],
        });
        await q().execute(sql`UPDATE ${financialTransaction} t
          SET "accountId" = ${card.id} FROM ${financialTransactionAllocation} a, ${purchase} p
          WHERE a."transactionId" = t.id AND p.id = a."purchaseId" AND p.shortcode = ${bought}`);
        return { card, partner };
      }
      /** The repair of a lead reads the order's page and saves its items. */
      async function fill(
        home: Awaited<ReturnType<typeof household>>,
        bought: string,
        from: "its page" | "a mail" = "its page",
      ) {
        const code = await home.admit();
        const active = await load(code);
        await visit(code, pageOf("SYN-1001"));
        const command = await claimed(home.primary);
        const day = shiftPlainDate(today(), -1);
        const text = `Order SYN-1001
Order placed ${day}
Pine mug
Qty: 1
$20.00
Grand total $20.00
Payment method
Visa ending in 5555 $20.00`;
        await report(home.primary, command, { text });
        const order = {
          orderId: "SYN-1001",
          orderedAt: day,
          currency: "USD",
          total: 20,
          subtotal: null,
          lines: [
            {
              title: "Pine mug",
              amount: 20,
              quantity: 1,
              unit: null,
              unitPrice: null,
            },
          ],
          charges: [],
          payments: [
            {
              tender: "card" as const,
              label: "Visa ending in 5555",
              amount: 20,
              cardLastFour: "5555",
            },
          ],
          refunds: [],
          tenderNotes: [],
          tender: "single_payment" as const,
          confidence: "high" as const,
          warnings: [],
        };
        const result = await itemizePurchase(
          ctx.db,
          { ...ctx.actor, writeSource: "pi_repair" },
          (db, work) =>
            withTransactionDatabase(db, (tx) =>
              work(tx, {
                runId: active.id,
                generation: active.dispatchEventId!,
              }),
            ),
          {
            requestKey: "first",
            purchaseShortcode: parseShortcodeFor("purchase", bought),
            ...(from === "a mail"
              ? {
                  emailShortcode: await receiptMail(
                    home,
                    (
                      await q()
                        .select({ id: purchase.id })
                        .from(purchase)
                        .where(eq(purchase.shortcode, bought))
                    )[0]!.id,
                    text,
                  ),
                }
              : { pageRef: await browserPageReference(command.id) }),
            order,
          },
          {
            read: async () => ({
              order: claimAsExtraction(order),
              model: "synthetic-reader",
            }),
          },
        );
        const [row] = await q()
          .select({ orderId: purchase.orderId })
          .from(purchase)
          .where(eq(purchase.shortcode, bought));
        return { result, orderId: row?.orderId };
      }

      it.each(["shared", "another member's"] as const)(
        "fills a purchase it found an order for on this card: %s",
        async (whose) => {
          const { home, bought, code } = await searching();
          await readList(home.primary, code, ["SYN-1001", OLD]);
          await lead(code, [
            { purchaseShortcode: bought, orderId: "SYN-1001" },
          ]);
          await finish(code);
          // Whose card it is may be learned after the search.
          await payWith(home, bought, whose);
          expect(await fill(home, bought)).toMatchObject(
            whose === "shared"
              ? { result: { status: "applied" }, orderId: "SYN-1001" }
              : {
                  result: { status: "refused", reason: "needs_member" },
                  orderId: null,
                },
          );
        },
      );

      it("fills a purchase it found an order for from no mail", async () => {
        const { home, bought, code } = await searching();
        await readList(home.primary, code, ["SYN-1001", OLD]);
        await lead(code, [{ purchaseShortcode: bought, orderId: "SYN-1001" }]);
        await finish(code);
        await payWith(home, bought, "shared");
        expect(await fill(home, bought, "a mail")).toMatchObject({
          result: { status: "refused", reason: "needs_member" },
          orderId: null,
        });
      });

      it("searches for no purchase that another member paid or made", async () => {
        const { home, bought, code } = await searching();
        const again = () => q().delete(run).where(eq(run.trigger, "scheduled"));
        await again();
        const { card, partner } = await payWith(
          home,
          bought,
          "another member's",
        );
        expect(await home.admit()).toBeNull();
        const pin = (purchaserOverrideId: LedgerPartyId | null) =>
          q()
            .update(purchase)
            .set({ purchaserOverrideId })
            .where(eq(purchase.shortcode, bought));
        await q()
          .update(financialAccount)
          .set({ primaryCardholderId: home.party.id })
          .where(eq(financialAccount.id, card.id));
        await pin(partner.party.id);
        expect(await home.admit()).toBeNull();
        await pin(null);
        const dated = (day: string | null) =>
          q()
            .update(financialTransaction)
            .set({ status: "pending", transactionDate: day, postedDate: null })
            .where(eq(financialTransaction.accountId, card.id));
        await dated(null);
        expect(await home.admit()).toBeNull();
        await dated(shiftPlainDate(today(), -1));
        expect((await load(await home.admit())).input).toHaveProperty("search");
        expect(code).not.toBeNull();
      });

      it("searches no store its member blocked", async () => {
        const { home, code } = await searching();
        const block = (deniedDomains: string[]) =>
          updateMemberSettings(ctx.db, home.primary.member, { deniedDomains });
        await block([HOST]);
        // One that had started opens nothing, not even its first page.
        expect(await visit(code, pageOf(KNOWN))).toMatchObject({
          status: "refused",
        });
        await q().delete(run).where(eq(run.shortcode, code!));
        expect(await home.admit()).toBeNull();
        await block([]);
        expect(await home.admit()).not.toBeNull();
      });

      it("gives way to its member's own Run at the account", async () => {
        const { home, code } = await searching();
        await visit(code, pageOf(KNOWN));
        const open = await claimed(home.primary);
        const own = await startOwn(home);
        expect(await load(own.runShortcode)).toMatchObject({
          status: "running",
          trigger: "manual",
        });
        expect(await load(code)).toMatchObject({ status: "cancelled" });
        await report(home.primary, open, { text: provingText() }).catch(
          () => undefined,
        );
        const [late] = await q()
          .select()
          .from(browserAgentCommand)
          .where(eq(browserAgentCommand.id, open.id));
        expect(late?.observation).toBeNull();
        // Only a search gives way.
        await expect(startOwn(home, "repair")).rejects.toThrow(
          /Another Run is active/u,
        );
      });

      it("searches nothing without a saved history", async () => {
        const home = await household();
        await knownOrder(home);
        await unnumbered(home);
        expect(await home.admit()).toBeNull();
      });

      it("searches nothing without a known order whose page proves the login", async () => {
        const { home, code } = await searching(false);
        expect(code).toBeNull();
        await knownOrder(home);
        await q()
          .update(purchase)
          .set({ orderId: "SYN-0501" })
          .where(eq(purchase.orderId, KNOWN));
        expect(await home.admit()).toBeNull();
        await q()
          .update(purchase)
          .set({ orderId: KNOWN })
          .where(eq(purchase.orderId, "SYN-0501"));
        expect(await home.admit()).not.toBeNull();
      });

      it.each([
        ["another card", { text: provingText().replaceAll("4242", "1111") }],
        ["no card", { text: provingText().replaceAll(" ending in 4242", "") }],
        ["another total", { text: provingText().replaceAll("45.00", "25.00") }],
        [
          "another day",
          {
            text: provingText().replace(
              shiftPlainDate(today(), -5),
              shiftPlainDate(today(), -30),
            ),
          },
        ],
        [
          "another order",
          { text: provingText().replaceAll(KNOWN, "SYN-9999") },
        ],
        ["a list of orders", { kind: "order_list" as const }],
      ])(
        "reads no order history when the known order shows %s",
        async (_name, page) => {
          const { home, code } = await searching();
          expect(await readKnown(home.primary, code, page)).toMatchObject({
            status: "failed",
            errorCode: "login_unproven",
            observation: null,
          });
          expect(await visit(code, LIST)).toMatchObject({ status: "refused" });
          await finish(code);
          // It stops nothing else.
          expect(await home.admit()).toBeNull();
          const numbered = await unnumbered(home, 3500n);
          await q()
            .update(purchase)
            .set({ orderId: "SYN-1003" })
            .where(eq(purchase.shortcode, numbered));
          const repair = await home.admit();
          expect((await load(repair)).input).toMatchObject({
            purchaseShortcode: numbered,
          });
          await finish(repair);
          await nextDay();
          expect(await home.admit()).toBeNull();
        },
      );

      it("reads no order history when another member uses the known order's card", async () => {
        const { home, code } = await searching();
        const partner = await partnerOf(home);
        await q()
          .update(financialAccount)
          .set({
            authorizedUsers: [
              {
                ledgerPartyId: parseShortcodeFor(
                  "ledgerParty",
                  partner.party.shortcode,
                ),
                validFrom: null,
                validTo: null,
              },
            ],
          });
        expect(await readKnown(home.primary, code)).toMatchObject({
          status: "failed",
          errorCode: "login_unproven",
        });
      });

      it.each([
        ["did not reach its list", "30 days"],
        ["did not reach its list", "its member starts a Run there"],
        ["failed", "30 days"],
        ["failed", "its member starts a Run there"],
        ["cancelled", "its member starts a Run there"],
        ["found nothing", "its member starts a Run there"],
      ])(
        "searches an account again, where a search %s, after %s",
        async (ended, what) => {
          const { home, bought, code } = await searching();
          if (ended === "did not reach its list")
            await readKnown(home.primary, code, { text: "Your account" });
          else await readList(home.primary, code, ["SYN-0900", OLD]);
          await finish(
            code,
            ended === "failed" || ended === "cancelled" ? ended : undefined,
          );
          await nextDay(29);
          // One that found nothing says nothing of a purchase it did not have.
          if (ended !== "found nothing") await unnumbered(home, 3500n);
          expect(await home.admit()).toBeNull();
          if (what === "30 days") await nextDay(2);
          else await finish((await startOwn(home)).runShortcode);
          expect((await load(await home.admit())).input).toMatchObject({
            search: {
              wanted: expect.arrayContaining([
                expect.objectContaining({ purchaseShortcode: bought }),
              ]),
            },
          });
        },
      );

      it("reads no order history after a sign-in page, and says so", async () => {
        const { home, code } = await searching();
        expect(
          await readKnown(home.primary, code, {
            challenge: { detected: true, reason: "login_required" },
          }),
        ).toMatchObject({ errorCode: "login_required", observation: null });
        expect(await visit(code, LIST)).toMatchObject({ status: "refused" });
      });

      it("drops a lead when the payment or date changes, or a newer search finds none", async () => {
        const { home, bought, code } = await searching();
        const change = (set: Partial<typeof purchase.$inferInsert>) =>
          q().update(purchase).set(set).where(eq(purchase.shortcode, bought));
        await readList(home.primary, code, ["SYN-1001", OLD]);
        await lead(code, [{ purchaseShortcode: bought, orderId: "SYN-1001" }]);
        await finish(code);
        await change({ statedTotal: 2100n });
        expect(await home.admit()).toBeNull();
        await change({ statedTotal: 2000n, date: shiftPlainDate(today(), -2) });
        expect(await home.admit()).toBeNull();
        await nextDay();
        const again = await home.admit();
        expect((await load(again)).input).toHaveProperty("search");
        await lead(again, []);
        await finish(again);
        await change({ date: shiftPlainDate(today(), -1) });
        expect(await home.admit()).toBeNull();
        // Without the newer search the first lead would hold again.
        await q().delete(run).where(eq(run.shortcode, again!));
        expect((await load(await home.admit())).input).toMatchObject({
          initialUrl: pageOf("SYN-1001"),
        });
      });

      it("starts nothing on one order found for two purchases by two addresses", async () => {
        const { home, bought, code } = await searching();
        await readList(home.primary, code, ["SYN-1001", OLD]);
        await lead(code, [{ purchaseShortcode: bought, orderId: "SYN-1001" }]);
        await finish(code);
        // The repair of the first purchase fails.
        await finish(await home.admit());
        await nextDay();
        const other = await unnumbered(home, 2000n);
        const next = await home.admit();
        await readList(
          home.primary,
          next,
          ["SYN-1001", OLD],
          LIST,
          (id) => `${ORIGIN}/account/orders/${id}`,
        );
        await lead(next, [{ purchaseShortcode: other, orderId: "SYN-1001" }]);
        expect(await savedLeads()).toEqual([["SYN-1001"], ["SYN-1001"]]);
        await finish(next);
        expect(await home.admit()).toBeNull();
      });

      it("searches for the purchases after the first 50 the next day", async () => {
        const { home, bought, code } = await searching();
        await q().delete(run).where(eq(run.shortcode, code!));
        for (let i = 0; i < 50; i++)
          await unnumbered(home, 3000n + BigInt(i), 0);
        const wanted = async (from: RunShortcode | null) => {
          const input = (await load(from)).input as PurchaseRepairRunInput;
          if (input.targetKind !== "vendor_account") throw new Error("Wrong");
          return input.search?.wanted.map((one) => one.purchaseShortcode);
        };
        const newest = await home.admit();
        expect(await wanted(newest)).toHaveLength(50);
        expect(await wanted(newest)).not.toContain(bought);
        await readList(home.primary, newest, ["SYN-1001"]);
        await finish(newest);
        await nextDay();
        expect(await wanted(await home.admit())).toEqual([bought]);
      });

      it("brings a lead from the store's list to a repair through Pi's own tools", async () => {
        const { home, bought, code } = await searching();
        const { id, dispatchEventId } = await load(code);
        const faux = fauxProvider();
        const models = createModels();
        models.setProvider(faux.provider);
        const registry = createRegistry();
        const services = host(id);
        registry.install(
          browserRepairExtension({
            unattended: true,
            services: () => services,
            generationFor: async () => dispatchEventId!,
            loadContext: async () =>
              purchaseRepairContextMcpResult.parse(
                await loadPurchaseRepairContext(ctx.db, id),
              ),
          }),
        );
        const results: string[] = [];
        const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
          fauxAssistantMessage(fauxToolCall(name, args), {
            stopReason: "toolUse",
          });
        type Turn = { messages: readonly unknown[] };
        const after =
          (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
          (request: Turn) => {
            results.push(JSON.stringify(request.messages.at(-1)));
            return call(name, args);
          };
        faux.setResponses([
          () => call("inspect_target_purchase", {}),
          after("browser_read", { reason: "Prove the login" }),
          after("browser_read", { url: LIST, reason: "Read the history" }),
          after("propose_purchase_repair", {
            summary: "One order fits",
            findings: [],
            leads: [{ purchaseShortcode: bought, orderId: "SYN-1001" }],
          }),
        ]);
        const pi = await Harness.open(
          new MemoryStorage(),
          { models, registry },
          BACKGROUND_CONTEXT,
        );
        try {
          const root = await pi.root(BACKGROUND_CONTEXT);
          await root.configure(
            {
              model: {
                provider: faux.provider.id,
                modelId: faux.getModel().id,
              },
            },
            BACKGROUND_CONTEXT,
          );
          const submitted = await root.submit(
            { type: "input", content: "Search" },
            BACKGROUND_CONTEXT,
          );
          const pages = {
            [pageOf(KNOWN)]: { text: provingText() },
            [LIST]: {
              kind: "order_list" as const,
              text: `Order SYN-1001\n$20.00\nOrder ${OLD}\n$99.00`,
              visibleOrders: ["SYN-1001", OLD].map((orderId) => ({
                orderId,
                linkRef: orderId,
              })),
              links: ["SYN-1001", OLD].map((id) => ({
                ref: id,
                label: id,
                href: pageOf(id),
                kind: "order" as const,
              })),
            },
          };
          for (const [url, page] of Object.entries(pages)) {
            const command = await vi.waitFor(
              async () => claimed(home.primary),
              { timeout: 3_000, interval: 20 },
            );
            expect(command.url).toBe(url);
            await report(home.primary, command, page);
            const [row] = await q()
              .select({ piTaskId: browserAgentCommand.piTaskId })
              .from(browserAgentCommand)
              .where(eq(browserAgentCommand.id, command.id));
            await pi.commit(
              (tx) =>
                tx.signal(
                  Number(row!.piTaskId) as TaskId,
                  BrowserCommandSignal,
                  command.id,
                  { commandId: command.id, status: "completed" },
                ),
              BACKGROUND_CONTEXT,
            );
          }
          expect((await submitted.wait(BACKGROUND_CONTEXT)).status).toBe(
            "done",
          );
        } finally {
          await pi.close(BACKGROUND_CONTEXT);
        }
        expect(results[0]).toContain(bought);
        expect(results[0]).toContain(LIST);
        expect(results[2]).toContain("SYN-1001");
        expect(await savedLeads()).toEqual([["SYN-1001"]]);
        await finish(code);
        expect((await load(await home.admit())).input).toMatchObject({
          purchaseShortcode: bought,
          initialUrl: pageOf("SYN-1001"),
          admission: { orderNumber: "SYN-1001" },
        });
      });
    });

    it("stops at quiet hours and at the switch", async () => {
      const { home, code } = await started();
      setHouseholdClock("2026-01-15T22:59:00-08:00");
      expect(await visit(code, pageOf("SYN-1001"))).toMatchObject({
        status: "queued",
      });
      setHouseholdClock("2026-01-15T23:01:00-08:00");
      const idle = { command: null };
      expect(await claimNext(home.primary)).toMatchObject(idle);
      expect(await visit(code, pageOf("SYN-1001"), "reread")).toMatchObject({
        status: "refused",
      });

      setHouseholdClock("2026-01-16T12:00:00-08:00");
      await setRepairWritesSwitch(ctx.db, { enabled: true, unattended: false });
      expect(await claimNext(home.primary)).toMatchObject(idle);
      expect(await q().select().from(browserAgentCommand)).toMatchObject([
        { status: "cancelled" },
      ]);
      expect(await visit(code, pageOf("SYN-1001"))).toMatchObject({
        status: "refused",
      });
    });
  });
});
