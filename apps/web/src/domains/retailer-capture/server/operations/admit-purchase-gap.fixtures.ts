import {
  browserPageReference,
  type BrowserCommandObservation,
  type BrowserEvidenceRunInput,
} from "@cubby/schemas/browser-repair";
import { type ActorContext } from "@cubby/schemas/context";
import {
  parseEntityId,
  parseShortcodeFor,
  type EmailShortcode,
  type FinancialAccountId,
  type LedgerPartyId,
  type PurchaseId,
  type RunShortcode,
  type UserId,
} from "@cubby/schemas/identifiers";
import { testUserId } from "@cubby/schemas/testing";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, eq, inArray, isNotNull, or, sql, type SQL } from "drizzle-orm";
import { seedEmailLinkDecision } from "tooling/test/shared-suggestion-fixtures";
import type { withTestDb } from "tooling/test/test-setup";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { syntheticRetainedMail } from "~/domains/purchase-import/server/service/gmail/retained-mail.fixtures";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import type { Database } from "~/server/db";
import { user } from "~/server/db/auth.schema";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { insertAndReturn } from "~/server/db/helpers/crud";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  browserRepairProposal,
  email,
  expense,
  externalSource,
  financialTransaction,
  financialTransactionAllocation,
  orderMailEvent,
  purchase,
  run,
  runOperation,
} from "~/server/db/schema";

import { claimAsExtraction } from "../policy/ai-receipt-extraction";
import { resolveBrowserInstance } from "../repo/grants";
import * as writesSwitch from "../repo/itemization-switch";
import { PURCHASE_REPAIR_PICK } from "../repo/purchase-repair-priority";
import { admitPurchaseGap } from "./admit-purchase-gap";
import {
  claimNextBrowserCommand,
  enqueueBrowserCommand,
  reportBrowserCommandResult,
} from "./browser-command-lifecycle";
import { startPurchaseRepairRun } from "./browser-repair";
import type { ActiveGrant } from "./capture-endpoint";
import { itemizePurchase } from "./itemize-purchase";
import { YES } from "./itemize-purchase.fixtures";
import type { EnterRepair } from "./repair-target";

export const HOST = "store.example";
export const ORIGIN = `https://${HOST}`;
export const pageOf = (orderId: string) => `${ORIGIN}/orders/${orderId}`;
export const today = () => householdLocalDate(new Date());

type TestContext = ReturnType<typeof withTestDb>;

/** Discard synthetic attempts whose fixtures need to change after admission. */
export async function discardSyntheticAdmission(db: Database, where: SQL) {
  await withTransactionDatabase(db, async (tx) => {
    const q = repositoryQueries(tx);
    const runIds = q.select({ id: run.id }).from(run).where(where);
    await q
      .delete(browserRepairProposal)
      .where(inArray(browserRepairProposal.runId, runIds));
    await q
      .delete(runOperation)
      .where(
        and(
          eq(runOperation.kind, PURCHASE_REPAIR_PICK),
          inArray(runOperation.runId, runIds),
        ),
      );
    await q.delete(run).where(where);
  });
}

/** A member's store, its unattended repair Runs, and the pages they read.
 * Test files share one fork, so this holds no hooks and no module state: each
 * file passes the `ctx` of its own `withTestDb()` and sets its own `Env`. */
export function purchaseGapFixture(ctx: TestContext) {
  const q = () => repositoryQueries(ctx.db);
  /** The member who has the switches in hand, unless a test names another. */
  let owner: LedgerPartyId;
  const setRepairWritesSwitch = (
    db: typeof ctx.db,
    input: Parameters<typeof writesSwitch.setRepairWritesSwitch>[1],
    by = owner,
  ) => writesSwitch.setRepairWritesSwitch(db, input, by);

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
      const id = parseEntityId("sourceTransactionRecord", crypto.randomUUID());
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
      charges: tip ? [{ kind: "tip" as const, label: "Tip", amount: tip }] : [],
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
      answers: YES,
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

  return {
    q,
    setRepairWritesSwitch,
    browser,
    partnerOf,
    household,
    load,
    pastCheck,
    found,
    orderOf,
    finish,
    repairs,
    visit,
    report,
    claimNext,
    claimed,
    repairAsMember,
    itemLines,
    pay,
    receiptMail,
    readyToItemize,
    readPage,
  };
}
