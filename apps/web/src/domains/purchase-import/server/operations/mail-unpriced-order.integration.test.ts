/** A mail names an order but not what it cost. The order starts from the mail,
 * stays one Purchase, and does not come back once a member deleted it. */
import type { ActorContext } from "@cubby/schemas/context";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import type { MailResolveInput } from "@cubby/schemas/mailbox-research";
import { mailResearchRunInput } from "@cubby/schemas/run-fields";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { eq, isNull } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { decideEmailPurchase } from "~/domains/email/server/repo/email-purchase-decision";
import {
  readEmailPurchaseEvidence,
  readEmailPurchaseLinks,
} from "~/domains/email/server/repo/email-purchase-links";
import { reconcileEmail } from "~/domains/email/server/repo/reconcile-email";
import { updateExpense } from "~/domains/expense/server/repo/crud";
import { convergeFinanceDuplicatesPage } from "~/domains/financial-transaction/server/operations/converge-finance-duplicates";
import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { createPurchaseEventRecords } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import {
  readLiveDuplicateFold,
  undoDuplicateFold,
} from "~/domains/purchase-money/server/repo/duplicate-fold";
import { reconcilePurchaseOrder } from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import {
  deletePurchases,
  mergePurchases,
} from "~/domains/purchase/server/repo/purchase";
import {
  convergeShipmentsPage,
  recordShipmentEvidence,
} from "~/domains/shipment/server/repo/evidence";
import type { DecisionPort } from "~/server/ai/decision-model";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  email as emailTable,
  expense,
  needsYouQuestion,
  purchase,
  shipment,
} from "~/server/db/schema";

import { resolveMail } from "./mail-tool";
import {
  bookedChargeFixture,
  mailSource,
  memberImport,
  memberImportWorld,
  retainedMailFixture,
} from "./order-import.fixtures";

const FROM = "orders@shop.example";
const PROVED = "mx.google.com; dmarc=pass header.from=shop.example";

const recipient = vi.fn<DecisionPort>(async () => ({
  answers: {
    selection: {
      type: "choice",
      choice: "c0",
      confidence: 0.97,
      probabilities: { c0: 0.97, c1: 0.01, c2: 0.01 },
    },
  },
}));

describe("a mail that names an order without its total", () => {
  const ctx = withTestDb();

  async function world(seller?: Parameters<typeof memberImportWorld>[2]) {
    const { party, vendor } = await memberImportWorld(
      ctx.db,
      ctx.actor,
      seller,
    );
    let sent = 0;
    /** Pi read this mail and found too little to import. */
    const arrive = async (
      subject: string,
      bodyText: string,
      proof: string = PROVED,
      prepare?: (
        mail: Awaited<ReturnType<typeof retainedMailFixture>>,
        pi: ActorContext,
      ) => Promise<unknown>,
    ) => {
      const mail = await retainedMailFixture(ctx.db, {
        ledgerPartyId: party.id,
        messageId: `synthetic-${++sent}`,
        subject,
        checksum: await sha256Hex(`${sent}${subject}${bodyText}`),
        content: {
          snippet: null,
          bodyText,
          bodyHtml: null,
          headers: {
            from: FROM,
            to: "member@example.test",
            "authentication-results": proof,
          },
        },
      });
      return read(mail, prepare);
    };
    /** Give the mail to a running import. */
    const admit = async (
      mail: Awaited<ReturnType<typeof retainedMailFixture>>,
    ) => {
      const run = await insertWithShortcode(ctx.db, "run", {
        purpose: "mail_import",
        coordinatorModel: coordinatorModelFor("mail_import"),
        status: "running",
        trigger: "discovery",
        ledgerPartyId: party.id,
        actorUserId: ctx.actor.userId,
        actorName: party.name,
        actorEmail: "synthetic@example.test",
        actorLedgerPartyShortcode: party.shortcode,
        actorLedgerPartyName: party.name,
        actorLedgerPartyKind: "member",
        input: mailResearchRunInput.parse({
          kind: "mail_research",
          sources: [{ orderMailId: mail.id, checksum: mail.rawChecksum }],
        }),
      });
      await getDb(ctx.db)
        .update(emailTable)
        .set({
          runId: run.id,
          status: "researching",
          classificationStage: "decision",
        })
        .where(eq(emailTable.orderMailId, mail.id));
      return run.id;
    };
    const read = async (
      mail: Awaited<ReturnType<typeof retainedMailFixture>>,
      prepare?: Parameters<typeof arrive>[3],
      /** Pi links the mail to this Purchase instead of leaving it open. */
      linkTo?: string,
    ) => {
      const pi: ActorContext = { ...ctx.actor, runId: await admit(mail) };
      await prepare?.(mail, pi);
      const out = await resolveMail(
        ctx.db,
        {
          mailboxId: mail.mailboxId,
          messageId: mail.messageId,
          checksum: mail.rawChecksum,
          disposition: linkTo
            ? {
                kind: "linked",
                purchaseIds: [parseShortcodeFor("purchase", linkTo)],
                event: "shipped",
              }
            : {
                kind: "unresolved",
                category: "missing_evidence",
                reason: "Synthetic mail without a total",
                waitingOn: {
                  kind: "order",
                  orderId:
                    /SYN-\d+/u.exec(
                      `${mail.subject}${mail.content.bodyText}`,
                    )?.[0] ?? "SYN-7001",
                  vendorId: parseShortcodeFor("vendor", vendor.shortcode),
                },
              },
          // As Pi sends it: the call is one operation of its Run.
          _runExecution: {
            runId: pi.runId!,
            operationId: `resolve-${mail.messageId}`,
          },
        },
        pi,
        undefined,
        recipient,
      );
      const [row] = await getDb(ctx.db)
        .select()
        .from(emailTable)
        .where(eq(emailTable.orderMailId, mail.id));
      const links = await readEmailPurchaseEvidence(
        ctx.db,
        [row!.id],
        null,
        "respect",
        "live",
      );
      return {
        purchaseIds: out.purchaseIds,
        /** What the resolve decided, before the Email's own status. */
        resolved: out.status,
        status: row!.status,
        links: links.map(({ kind }) => kind),
        suggested: links.flatMap(({ kind, purchaseId }) =>
          kind === "suggested" ? [purchaseId] : [],
        ),
        shortcode: row!.shortcode,
        mail,
        reread: (linkTo?: string) => read(mail, undefined, linkTo),
      };
    };
    /** The order's own mail, with its item and its total of 42.00. */
    const confirm = async (distinct?: readonly string[]) => {
      const key = `synthetic-${++sent}`;
      const mail = await retainedMailFixture(ctx.db, {
        ledgerPartyId: party.id,
        messageId: key,
        subject: "Your order SYN-7001 is confirmed",
        checksum: await sha256Hex(key),
        bodyText: "Order #SYN-7001\nSynthetic lamp $42.00\nTotal: $42.00",
      });
      const { committed } = await memberImport(ctx.db, ctx.actor, {
        key,
        orders: [
          {
            stableOrderId: key,
            vendorId: parseShortcodeFor("vendor", vendor.shortcode),
            distinctFromPurchases: distinct?.map((code) =>
              parseShortcodeFor("purchase", code),
            ),
            source: mailSource(mail),
            extraction: {
              status: "ready",
              candidate: {
                orderId: "SYN-7001",
                orderedAt: "2026-09-20",
                merchant: vendor.name,
                currency: "USD",
                printedGrandTotal: 42,
                lines: [
                  {
                    title: "Synthetic lamp",
                    amount: 42,
                    lineKind: "principal",
                    costType: "services",
                  },
                ],
                payments: [],
                allShipmentsDelivered: false,
              },
            },
          },
        ],
      });
      return committed.items[0];
    };
    return { party, vendor, admit, arrive, confirm };
  }

  const purchases = () =>
    getDb(ctx.db)
      .select({
        id: purchase.id,
        shortcode: purchase.shortcode,
        orderId: purchase.orderId,
        total: purchase.statedTotal,
        owner: purchase.purchaserOverrideId,
      })
      .from(purchase)
      .where(isNull(purchase.deletedAt));

  it.each([
    ["Your order SYN-7001 is confirmed", "Order #SYN-7001. Thanks!"],
    ["Your order SYN-7001 has shipped", "Order #SYN-7001 is on its way."],
    ["Your order SYN-7001 was delivered", "Order #SYN-7001 is at your door."],
  ])("starts the order from: %s", async (subject, body) => {
    const w = await world();
    const first = await w.arrive(subject, body);
    const [order, ...others] = await purchases();
    expect(others).toEqual([]);
    expect(order).toMatchObject({
      orderId: "SYN-7001",
      total: null,
      owner: w.party.id,
    });
    expect(first).toMatchObject({
      purchaseIds: [order!.shortcode],
      status: "completed",
      links: ["linked"],
    });
    expect(await getDb(ctx.db).select().from(expense)).toEqual([]);

    await w.arrive("Your order SYN-7001 was delivered", "Order #SYN-7001");
    expect(await purchases()).toEqual([order]);
  });

  /** Pi records the mail's package before it resolves the mail. */
  const recordPackage: NonNullable<
    Parameters<Awaited<ReturnType<typeof world>>["arrive"]>[3]
  > = async (mail, pi) => {
    const [row] = await getDb(ctx.db)
      .select()
      .from(emailTable)
      .where(eq(emailTable.orderMailId, mail.id));
    await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "email",
          emailId: parseShortcodeFor("email", row!.shortcode),
          checksum: mail.rawChecksum,
        },
        purchaseId: null,
        shipments: [
          {
            shipmentId: null,
            sourceShipmentKey: null,
            distinctPackageEvidence: null,
            carrierId: null,
            carrierName: "UPS",
            trackingNumber: "1Z999AA10123456791",
            extraTrackingNumbers: [],
            purpose: "unknown",
            observations: [
              {
                sourceEventKey: null,
                kind: "vendor_shipped",
                time: { kind: "date", value: "2026-09-20" },
                timeBasis: "notification_received",
                rawStatus: "shipped",
                location: null,
                carrierId: null,
                carrierName: "UPS",
                trackingNumber: "1Z999AA10123456791",
              },
            ],
          },
        ],
      },
      pi,
    );
  };

  const TRACKED =
    "Order #SYN-7001 is on its way via UPS. Tracking number: 1Z999AA10123456791";
  const parcelOn = async () =>
    (
      await getDb(ctx.db).select({ on: shipment.purchaseId }).from(shipment)
    ).map((row) => row.on);

  it("starts the order together with its package, and its confirmation fills that order", async () => {
    const w = await world();
    const notice = await w.arrive(
      "Your order SYN-7001 has shipped",
      TRACKED,
      PROVED,
      recordPackage,
    );
    const [order, ...others] = await purchases();
    expect(others).toEqual([]);
    expect(notice).toMatchObject({
      purchaseIds: [order!.shortcode],
      status: "completed",
      links: ["linked"],
    });
    // The same commit, without waiting for the Shipment catch-up.
    expect(await parcelOn()).toEqual([order!.id]);

    expect(await w.confirm()).toMatchObject({
      outcome: "updated",
      purchaseId: order!.shortcode,
    });
    expect((await purchases()).map(({ id }) => id)).toEqual([order!.id]);
    expect(await parcelOn()).toEqual([order!.id]);
    expect(await getDb(ctx.db).select().from(expense)).toMatchObject([
      { cost: 4200n },
    ]);
  });

  it("starts nothing while a package the mail prints is not recorded", async () => {
    const w = await world();
    const notice = await w.arrive("Your order SYN-7001 has shipped", TRACKED);
    expect(notice).toMatchObject({
      purchaseIds: [],
      status: "unsettled",
      links: [],
    });
    expect(await purchases()).toEqual([]);
  });

  it.each([
    "Your order SYN-7001 has shipped",
    "Your order SYN-7001 was delivered",
  ])(
    "starts nothing when the package is already on another order: %s",
    async (subject) => {
      const w = await world();
      const [held] = await createPurchaseEventRecords(ctx.db, "purchase", [
        {
          vendorId: w.vendor.id,
          date: "2026-09-19",
          orderId: "SYN-6001",
          purchaserOverrideId: w.party.id,
        },
      ]);
      const { shipmentIds } = await recordShipmentEvidence(
        ctx.db,
        {
          source: {
            kind: "tracking_page",
            url: "https://tracking.example/parcel",
            capturedAt: "2026-09-20T12:00:00Z",
            content: "1Z999AA10123456791",
            externalKey: "synthetic-held-parcel",
          },
          purchaseId: parseShortcodeFor("purchase", held!.shortcode),
          shipments: [
            {
              shipmentId: null,
              sourceShipmentKey: "1Z999AA10123456791",
              distinctPackageEvidence: null,
              carrierId: null,
              carrierName: "UPS",
              trackingNumber: "1Z999AA10123456791",
              extraTrackingNumbers: [],
              purpose: "incoming",
              observations: [
                {
                  sourceEventKey: null,
                  kind: "carrier_possession",
                  time: { kind: "date", value: "2026-09-20" },
                  timeBasis: "stated_event",
                  rawStatus: "In transit",
                  location: null,
                  carrierId: null,
                  carrierName: "UPS",
                  trackingNumber: "1Z999AA10123456791",
                },
              ],
            },
          ],
        },
        ctx.actor,
      );
      expect(shipmentIds).toHaveLength(1);

      const notice = await w.arrive(subject, TRACKED, PROVED, recordPackage);
      // Pi's answer stays open and links nothing itself.
      expect(notice).toMatchObject({
        purchaseIds: [],
        resolved: "unsettled",
        links: [],
      });
      expect((await purchases()).map(({ id }) => id)).toEqual([held!.id]);
      expect(await parcelOn()).toEqual([held!.id]);

      // The store's mail names another order than the package's, so the package
      // neither links nor settles the Email, also when it is read again.
      const stored = async () => {
        const [row] = await getDb(ctx.db)
          .select()
          .from(emailTable)
          .where(eq(emailTable.shortcode, notice.shortcode));
        return {
          id: row!.id,
          status: row!.status,
          linked: row!.funnelLinked,
          linkState: row!.linkState,
          evidence: await readEmailPurchaseEvidence(ctx.db, [row!.id], null),
        };
      };
      const open = {
        status: "unsettled",
        linked: false,
        linkState: "none",
        evidence: [],
      };
      const settled = await stored();
      expect(settled).toMatchObject(open);
      await reconcileEmail(ctx.db, settled.id);
      expect(await stored()).toMatchObject(open);
      expect(await parcelOn()).toEqual([held!.id]);
    },
  );

  const shipped = "Your order SYN-7001 has shipped";
  it.each([
    ["a return label", shipped, "Print your return label for SYN-7001."],
    ["a refund", "Your order SYN-7001 was refunded", "Order #SYN-7001"],
    ["a cancellation", shipped, "Order #SYN-7001 was cancelled."],
    ["a gift", shipped, "Order #SYN-7001. A friend sent you a gift!"],
    ["a replacement", shipped, "Order #SYN-7001 is a replacement order."],
    ["a printed total", shipped, "Order #SYN-7001\nOrder total: $42.00"],
    [
      "a small total beside a higher price",
      shipped,
      "Order #SYN-7001\nLamp 40.00 USD\nGrand Total: 1.8 USD",
    ],
    [
      "a free order",
      shipped,
      "Order #SYN-7001\nLamp $0.00\nGrand Total: 0.0 USD",
    ],
    [
      "a free order beside its usual price",
      shipped,
      "Order #SYN-7001\nLamp Was $40.00 FREE\nPen ($5.00 value)\nTotal: $0.00",
    ],
    ["no order number", "Your order has shipped", "It is on its way."],
    ["no order event", "Rate your order SYN-7001", "Order #SYN-7001"],
    [
      "a sender nobody proved",
      shipped,
      "Order #SYN-7001",
      "mx.google.com; dmarc=fail header.from=shop.example",
    ],
  ])(
    "starts nothing from a mail with %s",
    async (_case, subject, body, proof?: string) => {
      const w = await world();
      const mail = await w.arrive(subject, body, proof);
      expect(mail).toMatchObject({ purchaseIds: [], status: "unsettled" });
      expect(await purchases()).toEqual([]);
    },
  );

  /** Pi leaves a mail open whose order number the index lacks. */
  type Gap = Omit<
    Extract<MailResolveInput["disposition"], { kind: "unresolved" }>,
    "kind"
  >;
  async function leaveOpen(
    bodyText: string,
    given:
      | Gap
      | ((
          mail: Awaited<ReturnType<typeof retainedMailFixture>>,
        ) => Promise<Gap>),
  ) {
    const w = await world();
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: w.party.id,
      messageId: "synthetic-open",
      subject: "Your order has been received",
      checksum: "c".repeat(64),
      content: { snippet: null, bodyHtml: null, bodyText },
    });
    const pi: ActorContext = { ...ctx.actor, runId: await w.admit(mail) };
    const gap = typeof given === "function" ? await given(mail) : given;
    await resolveMail(
      ctx.db,
      {
        mailboxId: mail.mailboxId,
        messageId: mail.messageId,
        checksum: mail.rawChecksum,
        disposition: { kind: "unresolved", ...gap },
        _runExecution: { runId: pi.runId!, operationId: "resolve-open" },
      },
      pi,
      undefined,
      recipient,
    );
    const [saved] = await getDb(ctx.db)
      .select()
      .from(emailTable)
      .where(eq(emailTable.orderMailId, mail.id));
    expect(saved!.orderKeys ?? []).toEqual([]);
    return saved!.latestOutcomeDetail?.waitingOn ?? null;
  }
  const DETAILS =
    "Order Details: 100-2000001-3000001\nParcel 1Z999AA10123456791\nAccount 5550100123, sent 20260920\nQuestions? 800-555-0199, Springfield 12345-6789";

  it.each([
    ["the printed order", "100-2000001-3000001", true],
    ["an order the mail does not print", "100-2000009-3000009", false],
    ["a parcel", "1Z999AA10123456791", false],
  ])("waits at any store when Pi names %s", async (_case, orderId, waits) => {
    const wait = { kind: "order" as const, orderId, vendorId: null };
    expect(
      await leaveOpen(DETAILS, {
        category: "identity_ambiguity",
        reason: "No store is proven.",
        waitingOn: wait,
      }),
    ).toEqual(waits ? wait : null);
  });

  it.each([
    ["an order", "100-2000001-3000001"],
    ["a phone number", "800-555-0199"],
    ["a compact date", "20260920"],
    ["a ZIP code", "12345-6789"],
    ["an account", "5550100123"],
  ])("takes no order from a reason that names %s", async (_case, number) => {
    const reason = `The mail prints ${number}, but no store is proven.`;
    expect(
      await leaveOpen(DETAILS, { category: "identity_ambiguity", reason }),
    ).toBeNull();
  });

  it("still asks what missing evidence waits for when only the reason names a number", async () => {
    await expect(
      leaveOpen(DETAILS, {
        category: "missing_evidence",
        reason: "The mail prints 800-555-0199 and no total.",
      }),
    ).rejects.toMatchObject({ reason: "MAIL_REQUEST_REFUSED" });
  });

  const waitsFor =
    (category: Gap["category"], own: boolean) =>
    async (mail: Awaited<ReturnType<typeof retainedMailFixture>>) => {
      const awaited = own
        ? mail
        : await retainedMailFixture(ctx.db, {
            ledgerPartyId: mail.ledgerPartyId,
            messageId: "synthetic-other",
            checksum: "d".repeat(64),
          });
      const [row] = await getDb(ctx.db)
        .select({ shortcode: emailTable.shortcode })
        .from(emailTable)
        .where(eq(emailTable.orderMailId, awaited.id));
      return {
        category,
        reason: "The mail prints no order number.",
        waitingOn: {
          kind: "email" as const,
          emailId: parseShortcodeFor("email", row!.shortcode),
        },
      };
    };

  it("never lets a mail wait for itself", async () => {
    await expect(
      leaveOpen("Your parcel is here.", waitsFor("missing_evidence", true)),
    ).rejects.toMatchObject({
      reason: "MAIL_REQUEST_REFUSED",
      message: expect.stringContaining("cannot wait for itself"),
    });
  });

  it.each([
    ["not for itself", true, null],
    ["for another mail", false, "email"],
  ])("holds a source that waits %s", async (_case, own, kind) => {
    const wait = await leaveOpen(
      "Your parcel is here.",
      waitsFor("source_held", own),
    );
    expect(wait?.kind ?? null).toBe(kind);
  });

  it("starts nothing from a carrier's mail", async () => {
    const w = await world({ vendor: { name: "OnTrac" } });
    await w.arrive(shipped, "Order #SYN-7001");
    expect(await purchases()).toEqual([]);
  });

  it("starts nothing beside an order whose number the mail also prints", async () => {
    const w = await world();
    await createPurchaseEventRecords(ctx.db, "purchase", [
      { vendorId: w.vendor.id, date: "2026-09-19", orderId: "99887766" },
    ]);
    await w.arrive(shipped, "Order #SYN-7001, reference 99887766.");
    expect((await purchases()).map(({ orderId }) => orderId)).toEqual([
      "99887766",
    ]);
  });

  it("asks about the one booked charge near it, and starts nothing beside several", async () => {
    const w = await world();
    const booked = (date: string) =>
      bookedChargeFixture(ctx.db, ctx.actor, {
        party: w.party,
        vendor: w.vendor,
        amount: 42,
        date,
      });
    await booked("2026-09-19");
    const asked = await w.arrive(shipped, "Order #SYN-7001");
    expect(asked).toMatchObject({ purchaseIds: [], links: ["suggested"] });

    await booked("2026-09-18");
    const waits = await w.arrive(
      "Your order SYN-7002 has shipped",
      "Order #SYN-7002",
    );
    expect(waits).toMatchObject({ status: "unsettled", links: [] });
    expect((await purchases()).map(({ orderId }) => orderId)).toEqual([
      null,
      null,
    ]);
  });

  const ordered = 'Ordered: "Synthetic replacement lamp..." and 1 more item';
  it.each([
    ["\nGrand Total:\n0.0 USD", []],
    ["\nGrand Total: $0.00", []],
    // Without the zero, the same charge joins.
    ["", ["joined"]],
  ])(
    "starts the order from an item's price and %j, and asks before a charge joins if nothing was due",
    async (due, joins) => {
      const w = await world();
      const mail = await w.arrive(
        ordered,
        `Order #SYN-7001\nSynthetic lamp\n40.00 USD${due}`,
      );
      const [order, ...others] = await purchases();
      expect(others).toEqual([]);
      expect(order).toMatchObject({ orderId: "SYN-7001", total: null });
      expect(mail).toMatchObject({ purchaseIds: [order!.shortcode] });

      const card = await insertWithShortcode(ctx.db, "financialAccount", {
        name: "Synthetic card",
        identity: { kind: "credit_card", network: "visa" },
        ledgerPartyId: w.party.id,
      });
      const paid = await seedBankTransaction(ctx.db, {
        accountId: card.id,
        kind: "purchase",
        status: "posted",
        amount: 1700n,
        transactionDate: "2026-09-21",
        postedDate: "2026-09-22",
        merchant: w.vendor.name,
      });
      await reconcilePurchaseOrder(
        ctx.db,
        { kind: "transaction", transactionId: paid.id },
        { actor: ctx.actor },
      );
      expect(await purchases()).toEqual([order]);
      expect(await getDb(ctx.db).select().from(expense)).toHaveLength(
        joins.length,
      );
      expect(
        await getDb(ctx.db)
          .select()
          .from(needsYouQuestion)
          .where(eq(needsYouQuestion.status, "open")),
      ).toHaveLength(1 - joins.length);
    },
  );

  it("starts an order with nothing due beside booked charges, and asks before it merges with one", async () => {
    const w = await world();
    const booked = (amount: number) =>
      bookedChargeFixture(ctx.db, ctx.actor, {
        party: w.party,
        vendor: w.vendor,
        amount,
        date: "2026-09-21",
      });
    const same = await booked(42);
    const other = await booked(41);
    const mail = await w.arrive(
      ordered,
      "Order #SYN-7001\nSynthetic lamp\n42.00 USD\nGrand Total:\n0.0 USD",
    );
    expect(mail).toMatchObject({
      purchaseIds: [expect.any(String)],
      status: "completed",
      links: ["linked"],
    });

    // Only one charge near the order, so nothing but the mail stops a merge.
    await getDb(ctx.db)
      .update(purchase)
      .set({ date: "2026-07-01" })
      .where(eq(purchase.id, other.id));
    // A later mail states the total, which equals the booked charge.
    expect(await w.confirm()).toMatchObject({
      purchaseId: mail.purchaseIds[0],
    });
    expect(await convergeFinanceDuplicatesPage(ctx.db)).toMatchObject({
      merged: 0,
    });
    expect(await purchases()).toHaveLength(3);
    expect(
      await getDb(ctx.db)
        .select({ prompt: needsYouQuestion.prompt })
        .from(needsYouQuestion)
        .where(eq(needsYouQuestion.status, "open")),
    ).toEqual([{ prompt: expect.stringContaining(same.shortcode) }]);
  });

  it("starts a confirmed order beside charges from before it", async () => {
    const w = await world();
    for (const date of ["2026-09-10", "2026-09-12"])
      await bookedChargeFixture(ctx.db, ctx.actor, {
        party: w.party,
        vendor: w.vendor,
        amount: 42,
        date,
      });
    // A parcel can leave long after its order was charged.
    expect(await w.arrive(shipped, "Order #SYN-7001")).toMatchObject({
      purchaseIds: [],
      status: "unsettled",
    });
    expect((await w.arrive(ordered, "Order #SYN-7001")).purchaseIds).toEqual([
      expect.any(String),
    ]);
  });

  it("takes its charge, and stays away once a member undid both", async () => {
    const w = await world();
    await w.arrive(shipped, "Order #SYN-7001");
    const [order] = await purchases();
    const code = parseShortcodeFor("purchase", order!.shortcode);
    const card = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Synthetic card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: w.party.id,
    });
    const paid = await seedBankTransaction(ctx.db, {
      accountId: card.id,
      kind: "purchase",
      status: "posted",
      amount: 4200n,
      transactionDate: "2026-09-21",
      postedDate: "2026-09-22",
      merchant: w.vendor.name,
    });
    const reconcile = () =>
      reconcilePurchaseOrder(
        ctx.db,
        { kind: "transaction", transactionId: paid.id },
        { actor: ctx.actor },
      );
    await reconcile();
    expect(await purchases()).toEqual([order]);

    // A held charge protects the order; the Undo frees it.
    await expect(deletePurchases(ctx.db, [code], ctx.actor)).rejects.toThrow(
      "purchase with live expenses cannot be deleted",
    );
    await undoDuplicateFold(
      ctx.db,
      {
        purchaseId: code,
        reconcileId: (await readLiveDuplicateFold(ctx.db, code))!,
      },
      ctx.actor,
    );
    await deletePurchases(ctx.db, [code], ctx.actor);
    await reconcile();
    const alone = await purchases();
    expect(alone.map(({ orderId }) => orderId)).toEqual([null]);

    // Far from the charge, so only the deletion can stop it.
    await getDb(ctx.db)
      .update(purchase)
      .set({ date: "2026-07-01" })
      .where(eq(purchase.id, alone[0]!.id));
    const later = await w.arrive(
      "Your order SYN-7001 was delivered",
      "Order #SYN-7001",
    );
    expect(later).toMatchObject({ purchaseIds: [], status: "unsettled" });
    expect(await purchases()).toEqual(alone);
  });

  /** The member answers Cubby's question about this mail's one charge. */
  const answer = async (
    asked: Awaited<ReturnType<Awaited<ReturnType<typeof world>>["arrive"]>>,
    decision: "linked" | "distinct" | "dismissed",
  ) => {
    const [email] = await getDb(ctx.db)
      .select({ id: emailTable.id })
      .from(emailTable)
      .where(eq(emailTable.shortcode, asked.shortcode));
    const [link] = (
      await readEmailPurchaseLinks(ctx.db, [email!.id], null)
    ).get(email!.id)!;
    return decideEmailPurchase(
      ctx.db,
      {
        id: parseShortcodeFor("email", asked.shortcode),
        purchaseId: link!.purchaseId,
        expectedChecksum: asked.mail.rawChecksum,
        choiceBasis: link!.choiceBasis!,
        decision,
      },
      ctx.actor,
    );
  };

  /** A booked charge its member linked to the order's shipping mail. */
  const numbered = async (links = false) => {
    const w = await world();
    const charge = await bookedChargeFixture(ctx.db, ctx.actor, {
      party: w.party,
      vendor: w.vendor,
      amount: 42,
      date: "2026-09-19",
    });
    const asked = await w.arrive(
      shipped,
      "Order #SYN-7001 is on its way.",
      PROVED,
      recordPackage,
    );
    await answer(asked, "linked");
    expect(
      await asked.reread(links ? charge.shortcode : undefined),
    ).toMatchObject({ status: "completed" });
    expect(await purchases()).toMatchObject([
      { id: charge.id, orderId: "SYN-7001" },
    ]);
    return { w, charge, asked };
  };

  it.each([
    ["leaves the mail open", false, "distinct"],
    ["leaves the mail open", false, "dismissed"],
    ["links the mail", true, "distinct"],
    ["links the mail", true, "dismissed"],
  ] as const)(
    "gives a linked charge its number and parcel when Pi %s (%s), and the answer %s takes them back in place",
    async (_case, links, taken) => {
      const { w, charge, asked } = await numbered(links);
      await convergeShipmentsPage(ctx.db, null);
      expect(await parcelOn()).toEqual([charge.id]);
      const next = await w.arrive(
        "Your order SYN-7001 was delivered",
        "Order #SYN-7001",
      );
      if (next.status !== "completed") await next.reread(charge.shortcode);
      const lines = () => getDb(ctx.db).select().from(expense);
      const [line] = await lines();
      await updateExpense(
        ctx.db,
        parseShortcodeFor("expense", line!.shortcode),
        { notes: "Synthetic note" },
        ctx.actor,
      );
      const before = await lines();
      /** Mails linked to the charge, and what the order's next notice says. */
      const mails = async () => {
        const rows = await getDb(ctx.db)
          .select({
            id: emailTable.id,
            code: emailTable.shortcode,
            outcome: emailTable.latestOutcome,
          })
          .from(emailTable);
        const links = await readEmailPurchaseEvidence(
          ctx.db,
          rows.map(({ id }) => id),
          null,
          "respect",
          "live",
        );
        return {
          linked: new Set(
            links.flatMap((link) =>
              link.kind === "linked" && link.purchaseId === charge.id
                ? [link.emailId]
                : [],
            ),
          ).size,
          next: rows.find(({ code }) => code !== asked.shortcode)!.outcome,
        };
      };
      expect(await mails()).toEqual({ linked: 2, next: "linked" });

      await answer(asked, taken);
      expect(await mails()).toEqual({ linked: 0, next: "waiting" });
      expect(await purchases()).toMatchObject([
        { id: charge.id, orderId: null },
      ]);
      expect(await lines()).toEqual(before);
      expect(await parcelOn()).toEqual([null]);

      // The order now starts beside the charge, with its parcel.
      await asked.reread();
      await convergeShipmentsPage(ctx.db, null);
      const order = (await purchases()).find(({ orderId }) => orderId);
      expect(order).toMatchObject({ orderId: "SYN-7001" });
      expect(order!.id).not.toBe(charge.id);
      expect(await parcelOn()).toEqual([order!.id]);
      expect(await lines()).toEqual(before);
    },
  );

  it.each(["distinct", "dismissed"] as const)(
    "does not ask about the charge again in the order's next mail once a member marked it %s",
    async (taken) => {
      const { w, charge, asked } = await numbered();
      const next = await w.arrive(
        "Your order SYN-7001 was delivered",
        "Order #SYN-7001",
      );
      await next.reread(charge.shortcode);
      await answer(asked, taken);

      const again = await next.reread();
      expect(again).toMatchObject({ status: "completed" });
      expect(again.suggested).not.toContain(charge.id);
      const order = (await purchases()).find(({ orderId }) => orderId);
      expect(again.purchaseIds).toEqual([order!.shortcode]);
      expect(order!.id).not.toBe(charge.id);
    },
  );

  it("does not ask about that charge in a mail of the order that comes later", async () => {
    const { w, asked } = await numbered();
    await answer(asked, "distinct");
    expect(
      await w.arrive("Your order SYN-7001 was delivered", "Order #SYN-7001"),
    ).toMatchObject({ status: "completed", links: ["linked"] });
  });

  it.each(["distinct", "dismissed"] as const)(
    "reads the mail again when its member marked the charge %s and then linked it after all",
    async (taken) => {
      const { charge, asked } = await numbered();
      await answer(asked, taken);
      expect(await answer(asked, "linked")).toMatchObject({ isAnswered: true });
      await asked.reread();
      expect(await purchases()).toMatchObject([
        { id: charge.id, orderId: "SYN-7001" },
      ]);
    },
  );

  it("keeps the number once the order itself was imported there", async () => {
    const { w, charge, asked } = await numbered();
    expect(await w.confirm()).toMatchObject({ purchaseId: charge.shortcode });
    await answer(asked, "distinct");
    expect(await purchases()).toMatchObject([
      { id: charge.id, orderId: "SYN-7001" },
    ]);
  });

  it("does not number a charge at another shop", async () => {
    const w = await world();
    const charge = await bookedChargeFixture(ctx.db, ctx.actor, {
      party: w.party,
      vendor: w.vendor,
      amount: 42,
      date: "2026-09-19",
    });
    const asked = await w.arrive(shipped, "Order #SYN-7001");
    await answer(asked, "linked");
    const other = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic other shop",
    });
    await getDb(ctx.db)
      .update(purchase)
      .set({ vendorId: other.id })
      .where(eq(purchase.id, charge.id));
    await asked.reread();
    expect(
      (await purchases()).find(({ id }) => id === charge.id),
    ).toMatchObject({ orderId: null });
  });

  it("leaves the number with the order that already has it", async () => {
    const w = await world();
    const charge = await bookedChargeFixture(ctx.db, ctx.actor, {
      party: w.party,
      vendor: w.vendor,
      amount: 42,
      date: "2026-09-19",
    });
    const asked = await w.arrive(shipped, "Order #SYN-7001");
    await answer(asked, "linked");
    await createPurchaseEventRecords(ctx.db, "purchase", [
      { vendorId: w.vendor.id, date: "2026-09-20", orderId: "SYN-7001" },
    ]);
    await asked.reread();
    expect(
      (await purchases()).find(({ id }) => id === charge.id),
    ).toMatchObject({ orderId: null });
  });

  it.each([
    ["distinct", "no other notice"],
    ["dismissed", "no other notice"],
    ["distinct", "another notice before the answer"],
    ["dismissed", "another notice before the answer"],
    ["distinct", "another notice after the answer"],
    ["dismissed", "another notice after the answer"],
  ] as const)(
    "keeps the order apart from a charge its member marked %s, with %s",
    async (decision, other) => {
      const w = await world();
      const charge = await bookedChargeFixture(ctx.db, ctx.actor, {
        party: w.party,
        vendor: w.vendor,
        amount: 42,
        date: "2026-09-19",
      });
      const asked = await w.arrive(shipped, "Order #SYN-7001");
      const anotherNotice = () =>
        w.arrive(
          "Your order SYN-7001 was delivered",
          TRACKED,
          PROVED,
          recordPackage,
        );
      // The answer is about one mail, so any other still has the charge to ask
      // about and starts nothing.
      const notices = [];
      if (other === "another notice before the answer")
        notices.push(await anotherNotice());
      await answer(asked, decision);
      if (other === "another notice after the answer")
        notices.push(await anotherNotice());
      expect(notices).toMatchObject(
        other === "no other notice"
          ? []
          : [{ purchaseIds: [], links: ["suggested"] }],
      );
      await asked.reread();
      const started = (await purchases()).filter(({ orderId }) => orderId);
      expect(started).toHaveLength(1);

      expect(await w.confirm()).toMatchObject({
        outcome: "updated",
        purchaseId: started[0]!.shortcode,
      });
      expect(await convergeFinanceDuplicatesPage(ctx.db)).toMatchObject({
        merged: 0,
        questionsOpened: 0,
      });
      expect((await purchases()).map(({ id }) => id)).toContain(charge.id);
    },
  );

  /** The member entered the order by hand, without its number. */
  const enterByHand = async (w: Awaited<ReturnType<typeof world>>) => {
    const [entered] = await createPurchaseEventRecords(ctx.db, "purchase", [
      { vendorId: w.vendor.id, date: "2026-09-20", statedTotal: 4200n },
    ]);
    return parseShortcodeFor("purchase", entered!.shortcode);
  };

  it.each([
    [false, "created"],
    [true, "updated"],
  ])(
    "asks before the total of an order entered by hand books twice (started: %s)",
    async (started, outcome) => {
      const w = await world();
      const entered = await enterByHand(w);
      if (started) await w.arrive(shipped, "Order #SYN-7001");
      const before = await purchases();
      await expect(w.confirm()).rejects.toMatchObject({
        reason: "ORDER_IDENTITY_CANDIDATE",
        message: expect.stringContaining(entered),
      });
      expect(await purchases()).toEqual(before);

      expect(await w.confirm([entered])).toMatchObject({ outcome });
      // The answer stands for the order's next mail.
      await w.confirm();
      expect(await purchases()).toHaveLength(2);
    },
  );

  it("counts an order entered by hand once after its merge with the started one", async () => {
    const w = await world();
    const entered = await enterByHand(w);
    const { purchaseIds } = await w.arrive(shipped, "Order #SYN-7001");
    await expect(w.confirm()).rejects.toThrow("merge the same order with");
    await mergePurchases(
      ctx.db,
      {
        keepId: entered,
        mergeIds: purchaseIds.map((code) =>
          parseShortcodeFor("purchase", code),
        ),
      },
      ctx.actor,
    );
    expect(await w.confirm()).toMatchObject({ outcome: "updated" });
    expect(await purchases()).toMatchObject([
      { shortcode: entered, orderId: "SYN-7001", total: 4200n },
    ]);
    expect(await getDb(ctx.db).select().from(expense)).toMatchObject([
      { cost: 4200n },
    ]);
  });
});
