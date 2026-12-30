import {
  browserPageReference,
  type BrowserCommandObservation,
  type PurchaseRepairMode,
} from "@cubby/schemas/browser-repair";
import { systemActor, type ActorContext } from "@cubby/schemas/context";
import {
  parseEntityId,
  parseShortcodeFor,
  type EntityId,
  type LedgerPartyId,
  type PurchaseId,
  type RunId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import type {
  ItemizePurchaseRequest,
  ItemizePurchaseResult,
} from "@cubby/schemas/purchase-itemization";
import type {
  LinkProductsRequest,
  LinkProductsResult,
  SaveOrderPageRequest,
} from "@cubby/schemas/repair-writes";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, asc, eq, sql } from "drizzle-orm";
import { seedEmailLinkDecision } from "tooling/test/shared-suggestion-fixtures";
import type { withTestDb } from "tooling/test/test-setup";
import { expect, vi } from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { createPurchaseEventRecords } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import type { CurrentParty } from "~/domains/ledger-party/server/repo/current-member-party";
import { resolveProductIdentifierSource } from "~/domains/product/server/repo/product-identifier-source";
import { ingestRetailerCapture } from "~/domains/purchase-import/server/operations/ingest-retailer-capture";
import { syntheticRetainedMail } from "~/domains/purchase-import/server/service/gmail/retained-mail.fixtures";
import { undoPurchaseItemization } from "~/domains/purchase-money/server/repo/purchase-itemization";
import { settleOrderEvidence } from "~/domains/purchase-money/server/repo/settle-order-evidence";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import type { Database } from "~/server/db";
import {
  browserAgentCommand,
  browserCompanionGrant,
  browserProductEvidence,
} from "~/server/db/browser-companion-schema";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  entityExternalId,
  expense,
  externalSource,
  financialTransaction,
  financialTransactionAllocation,
  orderMailEvent,
  product,
  purchase,
  sourceOrderObservation,
  vendor as vendorTable,
  vendorAccount,
  email,
} from "~/server/db/schema";
import { liveAliasSql } from "~/server/lib/live-row";

import { captureInputFromExtraction } from "../policy/ai-receipt-extraction";
import { claimAsExtraction } from "../policy/ai-receipt-extraction";
import type { checkSameItems } from "../policy/printed-order";
import { resolveBrowserInstance } from "../repo/grants";
import * as writesSwitch from "../repo/itemization-switch";
import { itemizePurchase, type OrderReader } from "./itemize-purchase";
import { linkProducts } from "./link-products";
import { saveOrderPage, undoRepairWrite } from "./save-order-page";

export const HOST = "store.example";
export const DAY = "2026-02-03";
export const ORDER = "TEST-1001";

export const pageText = (total = "20.00") => `Order details
Order # ${ORDER}
Order placed February 3, 2026
Pine mug
Qty: 2
$12.00
Oak tray
Qty: 1
$8.00
Grand total $${total}
Payment method
Visa ending in 4242 $${total}`;

/** A page that calls the order's number a transaction's, as Chrome keeps it. */
export const transactionPage = (
  path = `/purchases/${ORDER}`,
  printed = ORDER,
) => ({
  kind: "page" as const,
  url: `https://${HOST}${path}`,
  finalUrl: `https://${HOST}${path}`,
  title: "Purchase details",
  headings: ["Purchase details"],
  text: pageText()
    .replace(`Order # ${ORDER}`, `Transaction number\n${printed}`)
    .replace("Order placed", "Purchase date"),
});

/** A model's answer on which item of one reading is which of the other. */
export type ItemPairs = Awaited<
  ReturnType<Parameters<typeof checkSameItems>[3]>
>;
export type BankStatus = typeof financialTransaction.$inferInsert.status;
export type Claim = ItemizePurchaseRequest["order"];
/** What an honest reader answers about one whole paid order. */
export const YES = {
  isReceipt: "yes",
  stands: "yes",
  listsEveryItem: "yes",
} as const;
export const claim: Claim = {
  orderId: ORDER,
  orderedAt: DAY,
  currency: "USD",
  total: 20,
  subtotal: null,
  lines: [
    {
      title: "Pine mug",
      quantity: 2,
      unit: null,
      unitPrice: null,
      amount: 12,
    },
    { title: "Oak tray", quantity: 1, unit: null, unitPrice: null, amount: 8 },
  ],
  charges: [],
  payments: [
    {
      tender: "card",
      label: "Visa ending in 4242",
      amount: 20,
      cardLastFour: "4242",
    },
  ],
  refunds: [],
  tenderNotes: [],
  tender: "single_payment",
  confidence: "high",
  warnings: [],
  answers: YES,
};

/** The clip extraction of an honest reader, which may leave fields null. */
export type Reading = Partial<
  ReturnType<typeof claimAsExtraction> & Pick<Claim, "answers">
>;
export const readingOf = (change: Reading = {}) => ({
  order: { ...claimAsExtraction(claim), ...change },
  model: "synthetic-reader",
});

type TestContext = ReturnType<typeof withTestDb>;

/** The member as a signed-in request knows them. */
export const partyOf = ({
  party,
}: {
  party: { id: LedgerPartyId; shortcode: string; name: string };
}): CurrentParty => ({
  id: party.id,
  shortcode: parseShortcodeFor("ledgerParty", party.shortcode),
  name: party.name,
});

/** What every itemization test sets up and reads back. Test files share one fork,
 * so this holds no hooks: each file passes the `ctx` of its own `withTestDb()`. */
export function itemizePurchaseFixture(ctx: TestContext) {
  const setRepairWritesSwitch = (
    db: typeof ctx.db,
    input: Parameters<typeof writesSwitch.setRepairWritesSwitch>[1],
  ) =>
    writesSwitch.setRepairWritesSwitch(
      db,
      input,
      parseEntityId("ledgerParty", crypto.randomUUID()),
    );
  const q = () => repositoryQueries(ctx.db);

  async function household() {
    const { db, actor } = ctx;
    const party = await insert(db, "ledgerParty", {
      kind: "member",
      userId: actor.userId,
      name: "Synthetic member",
    });
    const vendor = await insert(db, "vendor", {
      name: "Synthetic ceramics",
      website: `https://${HOST}`,
    });
    const other = await insert(db, "vendor", {
      name: "Other synthetic store",
      website: "https://other.example",
    });
    for (const { id } of [vendor, other])
      await insert(db, "vendorAccount", {
        ledgerPartyId: party.id,
        vendorId: id,
      });
    const card = await insert(db, "financialAccount", {
      name: "Synthetic card",
      identity: { kind: "cash" },
      ledgerPartyId: party.id,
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
    await resolveBrowserInstance(db, actor.userId, crypto.randomUUID(), {
      autoRegister: true,
    });
    return { party, vendor, card };
  }
  type Household = Awaited<ReturnType<typeof household>>;

  /** A posted card charge booked as one unexplained line. */
  async function bankPurchase(
    { party, vendor, card }: Household,
    options: {
      orderId?: string;
      date?: string;
      paidOn?: string;
      amount?: number;
      status?: BankStatus;
    } = {},
  ) {
    const date = options.date ?? DAY;
    const paidOn = options.paidOn ?? date;
    const cents = moneyToMinor(options.amount ?? 20);
    const system = systemActor();
    const [target] = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        {
          vendorId: vendor.id,
          date,
          statedTotal: cents,
          purchaserOverrideId: party.id,
          ...(options.orderId ? { orderId: options.orderId } : {}),
        },
      ],
      system,
    );
    const charge = await seedBankTransaction(ctx.db, {
      accountId: card.id,
      kind: "purchase",
      status: options.status ?? "posted",
      amount: cents,
      transactionDate: paidOn,
      postedDate: paidOn,
      merchant: vendor.name,
    });
    await createPurchaseEventRecords(
      ctx.db,
      "expense",
      [
        {
          purchaseId: target!.id,
          name: vendor.name,
          cost: cents,
          date,
          lineBasis: "allocation",
          lineKind: "principal",
          costType: "materials",
          trade: "other",
          economicRole: "vendor",
          bookingTransactionCode: charge.shortcode,
        },
      ],
      system,
    );
    await q().insert(financialTransactionAllocation).values({
      transactionId: charge.id,
      purchaseId: target!.id,
      amountMinor: cents,
    });
    return target!;
  }

  /** One bank charge on a Purchase of its own, as its import leaves it. */
  async function chargedPart(
    home: Household,
    amount: number,
    {
      category,
      status = "posted",
      ...options
    }: {
      category?: EntityId<"spendingCategory">;
      status?: "posted" | "observed";
      date?: string;
      orderId?: string;
    } = {},
  ) {
    const part = await bankPurchase(home, { amount, ...options });
    await q()
      .update(purchase)
      .set({ statedTotal: null, spendingCategoryId: category ?? null })
      .where(eq(purchase.id, part.id));
    const [link] = await q()
      .select({ id: financialTransactionAllocation.transactionId })
      .from(financialTransactionAllocation)
      .where(eq(financialTransactionAllocation.purchaseId, part.id));
    await verifiedByBank(home, link!.id, { amount, status, ...options });
    return { ...part, transactionId: link!.id };
  }
  /** Give a charge the bank record that proves it is a charge of its own. */
  async function verifiedByBank(
    { card }: Household,
    transactionId: EntityId<"financialTransaction">,
    {
      amount,
      status = "posted",
      date = DAY,
    }: { amount: number; status?: "posted" | "observed"; date?: string },
  ) {
    await q()
      .insert(externalSource)
      .values({ slug: "monarch", label: "Monarch" })
      .onConflictDoNothing();
    const batch = await insert(ctx.db, "transactionImport", {
      source: "monarch",
      label: "Synthetic import",
      fingerprint: crypto.randomUUID(),
    });
    const id = parseEntityId("sourceTransactionRecord", crypto.randomUUID());
    await insert(ctx.db, "sourceTransactionRecord", {
      id,
      eventId: id,
      source: "monarch",
      batchId: batch.id,
      identityScope: `monarch:${card.id}`,
      identityKind: "provider",
      providerIdentity: id,
      providerTransactionId: id,
      accountId: card.id,
      accountDescriptor: "Synthetic card",
      statementDate: date,
      amount: moneyToMinor(amount),
      providerAmount: moneyToMinor(amount),
      rawDescription: "Synthetic ceramics",
      providerStatus: status === "observed" ? null : status,
      factFingerprint: id,
      acceptedTransactionId: transactionId,
    });
    if (status === "observed")
      await q()
        .update(financialTransaction)
        .set({ status })
        .where(eq(financialTransaction.id, transactionId));
  }
  /** An active repair Run that already read one page. */
  async function repairRun(
    { party }: Household,
    target: { id: PurchaseId; shortcode: string },
    options: {
      /** Added to the page's address. */
      query?: string;
      mode?: PurchaseRepairMode;
      page?: Partial<BrowserCommandObservation>;
      host?: string;
      /** What the second reader sees on the page, where it is not `claim`. */
      reading?: Reading;
      /** How a model pairs the items' names. In order, where it is not said. */
      pairs?: ItemPairs;
    } = {},
  ) {
    const reads: Parameters<OrderReader>[0][] = [];
    const askedPairs: [claimed: string[], read: string[]][] = [];
    const generation = crypto.randomUUID();
    const url = `https://${options.host ?? HOST}/orders/1001${options.query ?? ""}`;
    const active = await insert(ctx.db, "run", {
      purpose: "purchase_repair",
      status: "running",
      trigger: "manual",
      agentSessionId: crypto.randomUUID(),
      actorName: party.name,
      actorEmail: "member@example.test",
      actorLedgerPartyShortcode: party.shortcode,
      actorLedgerPartyName: party.name,
      actorLedgerPartyKind: party.kind,
      actorUserId: ctx.actor.userId,
      ledgerPartyId: party.id,
      dispatchEventId: generation,
      coordinatorModel: "synthetic-pi",
      input: {
        kind: "purchase_repair",
        mode: options.mode ?? "repair",
        purchaseId: target.id,
        purchaseShortcode: parseShortcodeFor("purchase", target.shortcode),
        initialUrl: url,
        allowedOrigins: [HOST, "other.example"],
      },
    });
    const [grant] = await q()
      .select({ id: browserCompanionGrant.id })
      .from(browserCompanionGrant);
    const [command] = await q()
      .insert(browserAgentCommand)
      .values({
        runId: active.id,
        ledgerPartyId: party.id,
        userId: ctx.actor.userId,
        targetGrantId: grant!.id,
        generation,
        piTaskId: "read",
        kind: "read",
        url,
        expectedHost: options.host ?? HOST,
        status: "completed",
        expiresAt: new Date(Date.now() + 60_000),
        completedAt: new Date(),
        observation: {
          url,
          finalUrl: url,
          origin: new URL(url).origin,
          title: "Order details",
          kind: "order",
          headings: ["Order details"],
          text: pageText(),
          tables: [],
          identifiers: {},
          links: [],
          images: [],
          challenge: { detected: false },
          truncated: false,
          observedAt: new Date().toISOString(),
          ...options.page,
        },
      })
      .returning({ id: browserAgentCommand.id });
    const request = {
      requestKey: "first",
      purchaseShortcode: parseShortcodeFor("purchase", target.shortcode),
      pageRef: await browserPageReference(command!.id),
      order: claim,
    } satisfies ItemizePurchaseRequest;
    const itemize = (
      change: Partial<ItemizePurchaseRequest> = {},
      override: { generation?: string; actor?: ActorContext } = {},
      deps?: Parameters<typeof itemizePurchase>[4],
    ) =>
      itemizePurchase(
        ctx.db,
        { ...(override.actor ?? ctx.actor), writeSource: "pi_repair" },
        (db, work) =>
          withTransactionDatabase(db, (tx) =>
            work(tx, {
              runId: active.id,
              generation: override.generation ?? generation,
            }),
          ),
        {
          ...request,
          ...change,
        },
        {
          read: async (page) => {
            reads.push(page);
            return readingOf(options.reading);
          },
          pair: async (claimed, read) => {
            askedPairs.push([claimed, read]);
            return (
              options.pairs ??
              claimed.map((_, at) => ({ a: at + 1, b: at + 1 }))
            );
          },
          ...deps,
        },
      );
    const savePage = (
      change: Partial<SaveOrderPageRequest> = {},
      override: { generation?: string; actor?: ActorContext } = {},
    ) =>
      saveOrderPage(
        ctx.db,
        { ...(override.actor ?? ctx.actor), writeSource: "pi_repair" },
        (db, work) =>
          withTransactionDatabase(db, (tx) =>
            work(tx, {
              runId: active.id,
              generation: override.generation ?? generation,
            }),
          ),
        {
          requestKey: "page",
          purchaseShortcode: request.purchaseShortcode,
          pageRef: request.pageRef,
          orderId: ORDER,
          ...change,
        },
      );
    /** Link lines from the page that was read. */
    const link = (lines: LinkProductsRequest["lines"], requestKey = "link") =>
      linkProducts(
        ctx.db,
        { ...ctx.actor, writeSource: "pi_repair" },
        (db, work) =>
          withTransactionDatabase(db, (tx) =>
            work(tx, { runId: active.id, generation }),
          ),
        {
          requestKey,
          purchaseShortcode: request.purchaseShortcode,
          pageRef: request.pageRef,
          lines,
        },
      );
    return { run: active, itemize, reads, askedPairs, savePage, link };
  }

  const rowsOf = async (query: ReturnType<typeof sql>) =>
    (await q().execute<{ row: unknown }>(query)).rows.map(({ row }) => row);

  /** Everything the write may touch, without bookkeeping timestamps. */
  async function stateOf(purchaseId?: PurchaseId) {
    const only = purchaseId ? sql`WHERE t."purchaseId" = ${purchaseId}` : sql``;
    return {
      purchases: await rowsOf(
        sql`SELECT to_jsonb(t) - 'updatedAt' AS row FROM "Purchase" t ${purchaseId ? sql`WHERE t.id = ${purchaseId}` : sql``} ORDER BY t.id`,
      ),
      expenses: await rowsOf(
        sql`SELECT to_jsonb(t) - 'updatedAt' AS row FROM "Expense" t ${purchaseId ? sql`${only} AND ${liveAliasSql("t")}` : sql``} ORDER BY t.id`,
      ),
      allocations: await rowsOf(
        sql`SELECT to_jsonb(t) - 'updatedAt' AS row FROM "FinancialTransactionAllocation" t ${only} ORDER BY t.id`,
      ),
      attributions: await rowsOf(
        sql`SELECT to_jsonb(t) - 'updatedAt' AS row FROM "ExpenseAttribution" t WHERE ${liveAliasSql("t")} ORDER BY t.id`,
      ),
    };
  }
  const evidence = async () => {
    const [observationRows, auditRows, decisionRows, state] = await Promise.all(
      [
        rowsOf(
          sql`SELECT to_jsonb(t) - 'updatedAt' AS row FROM "SourceOrderObservation" t ORDER BY t.id`,
        ),
        rowsOf(sql`SELECT to_jsonb(t) AS row FROM "AuditLog" t ORDER BY t.id`),
        rowsOf(sql`SELECT to_jsonb(t) AS row FROM "Decision" t ORDER BY t.id`),
        stateOf(),
      ],
    );
    return {
      observations: observationRows.length,
      audits: auditRows.length,
      decisions: decisionRows.length,
      observationRows,
      auditRows,
      decisionRows,
      ...state,
    };
  };

  const lines = async (purchaseId: PurchaseId) =>
    (
      await q()
        .select({
          shortcode: expense.shortcode,
          name: expense.name,
          cost: expense.cost,
          quantity: expense.productQuantity,
          basis: expense.lineBasis,
        })
        .from(expense)
        .where(and(eq(expense.purchaseId, purchaseId), notDeleted(expense)))
        .orderBy(asc(expense.name))
    ).map((line) => ({
      ...line,
      shortcode: parseShortcodeFor("expense", line.shortcode),
    }));
  const ITEMS = [
    { name: "Oak tray", cost: 800n, basis: "item_line" },
    { name: "Pine mug", cost: 1200n, basis: "item_line" },
  ];
  const undo = (purchaseId: PurchaseId, receiptRef: string) =>
    undoPurchaseItemization(
      ctx.db,
      { ...ctx.actor, writeSource: "repair_undo" },
      { purchaseId, receiptRef },
    );
  /** What the member's own undo does, whichever change the receipt names. */
  const undoWrite = async (
    { party }: Household,
    purchaseId: PurchaseId,
    receiptRef: string,
  ) => {
    const [target] = await q()
      .select({ purchaseShortcode: purchase.shortcode })
      .from(purchase)
      .where(eq(purchase.id, purchaseId));
    return undoRepairWrite(
      ctx.db,
      { ...ctx.actor, writeSource: "repair_undo" },
      party.id,
      { ...target!, receiptRef },
    );
  };
  /** What a sweep does with the one stored order observation. */
  const reconcileObservation = () =>
    withTransactionDatabase(ctx.db, async (tx) => {
      const [stored] = await repositoryQueries(tx)
        .select()
        .from(sourceOrderObservation);
      return settleOrderEvidence(tx, [stored!], { actor: systemActor() });
    });
  const applied = (result: Awaited<ReturnType<typeof itemizePurchase>>) => {
    if (result.status !== "applied") throw new Error(JSON.stringify(result));
    return result;
  };

  /** What the whole household has booked, not only the target. */
  const booked = async () => ({
    purchases: await q().$count(purchase, notDeleted(purchase)),
    expenses: await q().$count(expense, notDeleted(expense)),
  });
  /** The same order from a source of its own, settled as every import is. */
  const importOrder = async (
    { party, vendor }: Household,
    order: Reading,
    externalKey: string = crypto.randomUUID(),
    sourceKind?: "vendor_export",
  ) =>
    withTransactionDatabase(ctx.db, async (tx) => {
      const [account] = await repositoryQueries(tx)
        .select()
        .from(vendorAccount)
        .where(eq(vendorAccount.vendorId, vendor.id));
      const known = await repositoryQueries(tx)
        .select({ id: sourceOrderObservation.id })
        .from(sourceOrderObservation);
      await ingestRetailerCapture(
        tx,
        ctx.actor,
        party.id,
        captureInputFromExtraction(
          { ...claimAsExtraction(claim), ...order },
          {
            vendorShortcode: parseShortcodeFor("vendor", vendor.shortcode),
            vendorName: vendor.name,
            vendorAccountShortcode: parseShortcodeFor(
              "vendorAccount",
              account!.shortcode,
            ),
            externalKey,
          },
        ),
      );
      const added = (
        await repositoryQueries(tx).select().from(sourceOrderObservation)
      )
        .filter((row) => !known.some(({ id }) => id === row.id))
        .map((row) => ({ ...row, sourceKind: sourceKind ?? row.sourceKind }));
      expect(added).toHaveLength(1);
      if (sourceKind)
        await repositoryQueries(tx)
          .update(sourceOrderObservation)
          .set({ sourceKind })
          .where(eq(sourceOrderObservation.id, added[0]!.id));
      return settleOrderEvidence(tx, added, { actor: systemActor() });
    });
  const emptyPurchase = async ({ party, vendor }: Household) =>
    (
      await createPurchaseEventRecords(
        ctx.db,
        "purchase",
        [
          {
            vendorId: vendor.id,
            date: DAY,
            orderId: ORDER,
            purchaserOverrideId: party.id,
          },
        ],
        systemActor(),
      )
    )[0]!;

  /** Assert the attempt leaves captured financial and evidence state unchanged, then return its refusal reason or status. */
  async function refusal(attempt: () => Promise<ItemizePurchaseResult>) {
    const before = await evidence();
    const result = await attempt();
    expect(await evidence()).toEqual(before);
    return result.status === "refused" ? result.reason : result.status;
  }

  /** Wait until another connection waits for a lock this one holds. */
  const untilBlocked = (tx: Database) =>
    vi.waitFor(
      async () => {
        const { rows } = await repositoryQueries(tx).execute<{
          blocked: number;
        }>(
          sql`SELECT count(*)::int AS blocked FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`,
        );
        expect(rows[0]!.blocked).toBeGreaterThan(0);
      },
      { timeout: 1_500, interval: 20 },
    );

  return {
    setRepairWritesSwitch,
    q,
    household,
    bankPurchase,
    chargedPart,
    repairRun,
    stateOf,
    evidence,
    lines,
    ITEMS,
    undo,
    undoWrite,
    reconcileObservation,
    applied,
    booked,
    importOrder,
    emptyPurchase,
    refusal,
    untilBlocked,
  };
}

export type Household = Awaited<
  ReturnType<ReturnType<typeof itemizePurchaseFixture>["household"]>
>;

export type MailShape = {
  text?: string;
  html?: string;
  subject?: string;
  sender?: string;
  headers?: Record<string, string>;
  ledgerPartyId?: Household["party"]["id"];
  linked?: boolean;
  decision?: "linked" | "dismissed" | "distinct";
  stored?: Partial<typeof email.$inferInsert>;
  /** Tells several mails apart. */
  mark?: string;
  receivedAt?: Date | null;
};
/** A mail nothing links, with the order's number. */
export const UNLINKED = {
  linked: false,
  stored: { orderKeys: [ORDER], mailKeysChecksum: "a".repeat(64) },
} satisfies MailShape;

/** Shared by the files that split "from its receipt mail". */
export function receiptMailFixture(ctx: TestContext) {
  const { q } = itemizePurchaseFixture(ctx);

  const PROVEN = "mx.google.com; dmarc=pass header.from=store.example";
  const receive = async (
    home: Household,
    target: { id: PurchaseId },
    shape: MailShape = {},
  ) => {
    const mark = shape.mark ?? "a";
    const sender =
      shape.sender ?? "Synthetic store <orders@mail.store.example>";
    const mail = await syntheticRetainedMail(ctx.db, {
      ledgerPartyId: shape.ledgerPartyId ?? home.party.id,
      vendorId: home.vendor.id,
      mailboxId: "synthetic-mailbox",
      messageId: `synthetic-${mark}`,
      sender,
      subject: shape.subject ?? "Your order",
      receivedAt:
        shape.receivedAt === undefined
          ? new Date(`${DAY}T20:00:00Z`)
          : shape.receivedAt,
      rawChecksum: mark.repeat(64),
      content: {
        bodyText: shape.html ? null : (shape.text ?? pageText()),
        bodyHtml: shape.html ?? null,
        snippet: null,
        headers: {
          from: sender,
          ...(shape.headers ?? { "authentication-results": PROVEN }),
        },
      },
    });
    const [stored] = await q()
      .update(email)
      .set({
        classification: "related",
        status: "completed",
        ...shape.stored,
      })
      .where(eq(email.id, mail.emailId))
      .returning({ shortcode: email.shortcode });
    if (shape.linked ?? true) {
      const [event] = await q()
        .insert(orderMailEvent)
        .values({
          orderMailId: mail.id,
          event: "placed",
          orderId: null,
          sourceKey: `synthetic-${mark}`,
        })
        .returning({ id: orderMailEvent.id });
      await seedEmailLinkDecision(ctx.db, {
        eventId: event!.id,
        purchaseId: target.id,
        decision: shape.decision ?? "linked",
        evidenceChecksum: mark.repeat(64),
        decidedByUserId: ctx.actor.userId,
        proposedBy: "member",
      });
    }
    return {
      ...mail,
      cite: {
        pageRef: undefined,
        emailShortcode: parseShortcodeFor("email", stored!.shortcode),
      },
    };
  };

  return { PROVEN, receive };
}

/** Shared by the files that split "linking items to Products". */
export function productLinkFixture(ctx: TestContext) {
  const { q, household, repairRun } = itemizePurchaseFixture(ctx);

  const productCode = (row: { shortcode: string }) =>
    parseShortcodeFor("product", row.shortcode);
  const LISTING = `https://${HOST}/items/pine-mug`;
  const listed = (href = LISTING, label = "Pine mug", ref = "link_1") => ({
    ref,
    href,
    label,
    // What Chrome reports for an item on most order pages.
    kind: "other" as const,
  });
  /** An order page with these item lines below its header. */
  const orderPage = (
    items: string,
    rest: Partial<BrowserCommandObservation> = {},
    orderId = ORDER,
  ) => ({
    text: `Order details\nOrder # ${orderId}\nOrder placed February 3, 2026\n${items}`,
    ...rest,
  });

  const GOODS = [
    ["Pine mug", "MUG-1", LISTING],
    ["Oak tray", "TRAY-1", `https://${HOST}/items/oak-tray`],
    ["Cedar bowl", "BOWL-1", `https://${HOST}/items/cedar-bowl`],
  ] as const;
  /** The page of an order with these items, each with its code. */
  const goodsOf = (names: readonly string[]) => {
    const items = GOODS.filter(([name]) => names.includes(name));
    return {
      tables: [
        {
          rows: [
            ["Item", "Code"],
            ...items.map(([name, code]) => [name, `SKU ${code}`]),
          ],
        },
      ],
      links: items.map(([name, , href], at) => listed(href, name, `l${at}`)),
    };
  };
  const goods = goodsOf(["Pine mug", "Oak tray"]);
  /** A purchase whose items are booked, and a Run that read their page. */
  async function itemized(
    names = ["Pine mug"],
    options: {
      home?: Household;
      host?: string;
      page?: Partial<BrowserCommandObservation>;
      orderId?: string;
    } = {},
  ) {
    const { orderId = ORDER } = options;
    const home = options.home ?? (await household());
    const [target] = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        {
          vendorId: home.vendor.id,
          orderId,
          date: DAY,
          statedTotal: 500n * BigInt(names.length),
          purchaserOverrideId: home.party.id,
        },
      ],
      systemActor(),
    );
    const items = await createPurchaseEventRecords(
      ctx.db,
      "expense",
      names.map((name) => ({
        purchaseId: target!.id,
        name,
        cost: 500n,
        date: DAY,
        lineBasis: "item_line" as const,
        lineKind: "principal" as const,
        costType: "materials" as const,
        trade: "other" as const,
        economicRole: "vendor" as const,
      })),
      systemActor(),
    );
    const codes = items.map((item) =>
      parseShortcodeFor("expense", item.shortcode),
    );
    const repair = await repairRun(home, target!, {
      page: options.page ?? orderPage("", goodsOf(names), orderId),
      host: options.host,
    });
    return { home, target: target!, codes, code: codes[0]!, ...repair };
  }
  /** A catalog Product, with a SKU at the store, a barcode, or a listing
   * the member's browser saw. */
  async function stocked(
    { vendor, party }: Household,
    name: string,
    ids: { sku?: string; gtin?: string; seen?: string } = {},
  ) {
    const item = await insert(ctx.db, "product", { name });
    await q()
      .insert(externalSource)
      .values({ slug: "gtin", label: "GTIN" })
      .onConflictDoNothing();
    const issuer = await resolveProductIdentifierSource(ctx.db, {
      vendorId: vendor.id,
    });
    if (ids.gtin || ids.sku)
      await q()
        .insert(entityExternalId)
        .values({
          entityKind: "product",
          entityId: item.id,
          source: ids.gtin ? "gtin" : issuer,
          kind: ids.gtin ? "gtin_14" : "retailer_sku",
          externalId: ids.gtin ?? ids.sku!,
          isPrimary: true,
        });
    if (ids.seen)
      await q().insert(browserProductEvidence).values({
        ledgerPartyId: party.id,
        vendorId: vendor.id,
        productId: item.id,
        url: ids.seen,
      });
    return productCode(item);
  }
  /** Another store, or one that shares its orders with the household's. */
  const storeBeside = async ({ vendor }: Household, sibling = false) => {
    if (sibling)
      await q()
        .update(vendorTable)
        .set({ browserDomains: ["amazon.com"] })
        .where(eq(vendorTable.id, vendor.id));
    return insert(ctx.db, "vendor", {
      name: "Synthetic outlet",
      website: `https://${sibling ? "wholefoodsmarket.com" : "outlet.example"}`,
    });
  };
  /** Keep an address on a Product: as seen or sold at a store, or by nobody
   * in particular. */
  const keepAddress = async (
    { party }: Household,
    code: string,
    url: string,
    at: { seen?: VendorId; sold?: VendorId } = {},
  ) => {
    const [item] = await q()
      .select({ id: product.id })
      .from(product)
      .where(eq(product.shortcode, code));
    const productId = item!.id;
    if (at.seen)
      await q().insert(browserProductEvidence).values({
        ledgerPartyId: party.id,
        vendorId: at.seen,
        productId,
        url,
      });
    else
      await q()
        .insert(entityExternalId)
        .values({
          entityKind: "product",
          entityId: productId,
          source: at.sold
            ? await resolveProductIdentifierSource(ctx.db, {
                vendorId: at.sold,
              })
            : "gtin",
          kind: at.sold ? "retailer_sku" : "gtin_14",
          externalId: at.sold ? "OUT-1" : "00036000291452",
          url,
          isPrimary: true,
        });
  };
  const reasons = ({ lines: found }: LinkProductsResult) =>
    found.map((line) => (line.status === "applied" ? "applied" : line.reason));
  const linked = ({ lines: [line] }: LinkProductsResult) => {
    if (line?.status !== "applied") throw new Error(JSON.stringify(line));
    return line;
  };
  const newMug = { create: {} };
  /** One item's row and its link, as the order page prints them. */
  const mugRow = (cell: string, href = LISTING, label = "Pine mug") => ({
    page: orderPage("", {
      tables: [{ rows: [[label, cell]] }],
      links: [listed(href, label)],
    }),
  });
  /** The Run opens the order page once more and sees something else. */
  const readAgain = async (
    { id }: { id: RunId },
    seen: Partial<BrowserCommandObservation>,
  ) => {
    const [read] = await q()
      .select()
      .from(browserAgentCommand)
      .where(eq(browserAgentCommand.runId, id));
    await q()
      .insert(browserAgentCommand)
      .values({
        ...read!,
        id: crypto.randomUUID(),
        piTaskId: "second",
        observation: { ...read!.observation!, ...seen },
      });
  };

  return {
    LISTING,
    listed,
    orderPage,
    GOODS,
    goodsOf,
    goods,
    itemized,
    stocked,
    storeBeside,
    keepAddress,
    reasons,
    linked,
    newMug,
    mugRow,
    readAgain,
  };
}

export type Item = Awaited<
  ReturnType<ReturnType<typeof productLinkFixture>["itemized"]>
>;
