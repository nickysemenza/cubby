/** A mail names an order but not what it cost. The order starts from the mail,
 * stays one Purchase, and does not come back once a member deleted it. */
import type { ActorContext } from "@cubby/schemas/context";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import { mailResearchRunInput } from "@cubby/schemas/run-fields";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { eq, isNull } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { readEmailPurchaseEvidence } from "~/domains/email/server/repo/email-purchase-links";
import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { createPurchaseEventRecords } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import {
  readLiveDuplicateFold,
  undoDuplicateFold,
} from "~/domains/purchase-money/server/repo/duplicate-fold";
import { reconcilePurchaseOrder } from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import { deletePurchases } from "~/domains/purchase/server/repo/purchase";
import {
  convergeShipmentsPage,
  recordShipmentEvidence,
} from "~/domains/shipment/server/repo/evidence";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  email as emailTable,
  expense,
  purchase,
  shipment,
} from "~/server/db/schema";

import { resolveMail } from "./mail-tool";
import {
  bookedChargeFixture,
  memberImportWorld,
  retainedMailFixture,
} from "./order-import.fixtures";

const FROM = "orders@shop.example";
const PROVED = "mx.google.com; dmarc=pass header.from=shop.example";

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
        .set({ runId: run.id, status: "researching" })
        .where(eq(emailTable.orderMailId, mail.id));
      const pi: ActorContext = { ...ctx.actor, runId: run.id };
      await prepare?.(mail, pi);
      const out = await resolveMail(
        ctx.db,
        {
          mailboxId: mail.mailboxId,
          messageId: mail.messageId,
          checksum: mail.rawChecksum,
          disposition: {
            kind: "unresolved",
            category: "missing_evidence",
            reason: "Synthetic mail without a total",
            waitingOn: {
              kind: "order",
              orderId: /SYN-\d+/u.exec(subject + bodyText)?.[0] ?? "SYN-7001",
              vendorId: parseShortcodeFor("vendor", vendor.shortcode),
            },
          },
        },
        pi,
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
        status: row!.status,
        links: links.map(({ kind }) => kind),
        shortcode: row!.shortcode,
      };
    };
    return { party, vendor, arrive };
  }

  const purchases = () =>
    getDb(ctx.db)
      .select({
        id: purchase.id,
        shortcode: purchase.shortcode,
        orderId: purchase.orderId,
        total: purchase.statedTotal,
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
    expect(order).toMatchObject({ orderId: "SYN-7001", total: null });
    expect(first).toMatchObject({
      purchaseIds: [order!.shortcode],
      status: "completed",
      links: ["linked"],
    });
    expect(await getDb(ctx.db).select().from(expense)).toEqual([]);

    await w.arrive("Your order SYN-7001 was delivered", "Order #SYN-7001");
    expect(await purchases()).toEqual([order]);
  });

  it("gives the order the package its mail already recorded", async () => {
    const w = await world();
    await w.arrive(
      "Your order SYN-7001 has shipped",
      "Order #SYN-7001 is on its way.",
      PROVED,
      async (mail, pi) => {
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
      },
    );
    await convergeShipmentsPage(ctx.db, null);
    const [order] = await purchases();
    expect(
      await getDb(ctx.db).select({ on: shipment.purchaseId }).from(shipment),
    ).toEqual([{ on: order!.id }]);
  });

  const shipped = "Your order SYN-7001 has shipped";
  it.each([
    ["a return label", shipped, "Print your return label for SYN-7001."],
    ["a refund", "Your order SYN-7001 was refunded", "Order #SYN-7001"],
    ["a cancellation", shipped, "Order #SYN-7001 was cancelled."],
    ["a gift", shipped, "Order #SYN-7001. A friend sent you a gift!"],
    ["a replacement", shipped, "Order #SYN-7001 is a replacement order."],
    ["a printed total", shipped, "Order #SYN-7001\nOrder total: $42.00"],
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
});
