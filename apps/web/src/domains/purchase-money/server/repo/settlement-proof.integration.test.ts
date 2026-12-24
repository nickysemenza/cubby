import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { eq } from "drizzle-orm";
import { appendDecisionFixtures } from "tooling/test/decision-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { commitSettlementAllocations } from "~/domains/financial-transaction/server/repo/financial-transaction-allocations";
import {
  createPurchaseEventRecord,
  updatePurchaseEventWhere,
} from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import {
  mailSource,
  memberImport,
  memberImportWorld,
  retainedMailFixture,
} from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { orderEventKey } from "~/domains/purchase-money/server/policy/payment-keys";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { withPiPublicationCheck } from "~/server/db/pi-write-context";
import {
  financialTransactionAllocation,
  purchase,
  sourceOrderObservation,
} from "~/server/db/schema";

import { convergeFinancialEvidence } from "./financial-convergence";
import { provenEmailSettlement } from "./settlement-proof";

describe("provenEmailSettlement", () => {
  const ctx = withTestDb();

  async function seedWorld() {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const card = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic member credit card",
      ledgerPartyId: party.id,
      identity: { kind: "credit_card", network: "visa" },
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
    return { party, vendor, card };
  }

  async function importEmailOrder(
    world: Awaited<ReturnType<typeof seedWorld>>,
    input: {
      key?: string;
      messageId?: string;
      checksum?: string;
      orderId?: string;
      orderedAt?: string;
      total?: number;
    } = {},
  ) {
    const orderId = input.orderId ?? "SYN-ORDER-1001";
    const orderedAt = input.orderedAt ?? "2026-09-10T12:00:00.000Z";
    const total = input.total ?? 48.5;
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: world.party.id,
      vendorId: world.vendor.id,
      messageId: input.messageId ?? `synthetic-mail-${orderId.toLowerCase()}`,
      orderKeys: [orderId],
      checksum: input.checksum ?? "a".repeat(64),
      receivedAt: new Date(orderedAt),
      subject: `Synthetic order ${orderId}`,
      bodyText: `Synthetic order ${orderId} total $${total.toFixed(2)}`,
    });
    const { committed } = await memberImport(ctx.db, ctx.actor, {
      key: input.key ?? `synthetic-import-${orderId.toLowerCase()}`,
      defaultTrade: "other",
      orders: [
        {
          stableOrderId: orderId.toLowerCase(),
          vendorId: world.vendor.shortcode,
          source: mailSource(mail),
          extraction: {
            status: "ready",
            candidate: {
              orderId,
              orderedAt,
              merchant: world.vendor.name,
              currency: "USD",
              printedGrandTotal: total,
              lines: [
                {
                  title: "Synthetic bench tune-up",
                  amount: total,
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
    const purchaseCode = committed.items[0]?.purchaseId;
    if (!purchaseCode)
      throw new Error("Synthetic Email order import did not book a Purchase");
    const db = getDb(ctx.db);
    const [acceptedPurchase] = await db
      .select()
      .from(purchase)
      .where(eq(purchase.shortcode, purchaseCode));
    const [observation] = await db
      .select()
      .from(sourceOrderObservation)
      .where(eq(sourceOrderObservation.emailId, mail.emailId));
    if (!acceptedPurchase || !observation)
      throw new Error("Synthetic accepted Purchase or observation missing");
    return {
      mail,
      acceptedPurchase,
      observation,
      amountMinor: moneyToMinor(total),
    };
  }

  async function seedCardCharge(
    world: Awaited<ReturnType<typeof seedWorld>>,
    input: {
      amountMinor?: bigint;
      status?: "posted" | "pending";
      date?: string;
      rawDescription?: string;
    } = {},
  ) {
    const status = input.status ?? "posted";
    const date = input.date ?? "2026-09-11";
    return seedBankTransaction(
      ctx.db,
      {
        accountId: world.card.id,
        kind: "purchase",
        status,
        transactionDate: date,
        postedDate: status === "posted" ? date : null,
        amount: input.amountMinor ?? 4850n,
        merchant: world.vendor.name,
        rawDescription:
          input.rawDescription ?? "SYNTHETIC SERVICE MERCHANT #01",
      },
      ctx.actor,
    );
  }

  it("proves an unallocated same-owner posted credit card charge and returns the accepted Purchase shortcode", async () => {
    const world = await seedWorld();
    const { mail, acceptedPurchase, observation, amountMinor } =
      await importEmailOrder(world);
    const charge = await seedCardCharge(world, { amountMinor });

    const proven = await provenEmailSettlement(ctx.db, mail.emailId, charge.id);

    expect(
      await provenEmailSettlement(
        ctx.db,
        mail.emailId,
        charge.id,
        "publication",
      ),
    ).toBeUndefined();
    expect(proven).toMatchObject({
      sourceOrderId: observation.id,
      purchaseId: acceptedPurchase.shortcode,
      purchaseDeleted: false,
    });
  });

  it("rejects a matching receipt when the saved lines have changed", async () => {
    const world = await seedWorld();
    const { mail, acceptedPurchase, amountMinor } =
      await importEmailOrder(world);
    const charge = await seedCardCharge(world, { amountMinor });
    await insertFieldsFixture(ctx.db, "expense", {
      purchaseId: acceptedPurchase.id,
      name: "Additional service",
      costType: "services",
      date: "2026-09-11",
      lineKind: "principal",
      cost: 1n,
    });
    expect(
      await provenEmailSettlement(ctx.db, mail.emailId, charge.id),
    ).toBeUndefined();
  });

  it("holds a purchase already funded by another posting", async () => {
    const world = await seedWorld();
    const { mail, acceptedPurchase } = await importEmailOrder(world);
    const charge = await seedCardCharge(world);
    const other = await seedCardCharge(world, { amountMinor: 100n });
    await commitSettlementAllocations(
      ctx.db,
      [
        {
          transactionId: other.id,
          next: [
            {
              purchaseId: acceptedPurchase.id,
              amountMinor: 100n,
              confirmsMerchant: false,
            },
          ],
        },
      ],
      ctx.actor,
    );
    expect(
      await provenEmailSettlement(ctx.db, mail.emailId, charge.id),
    ).toBeUndefined();
  });

  it("requires a publication check for Run writes and holds anchored reconciliation", async () => {
    const world = await seedWorld();
    await importEmailOrder(world);
    const charge = await seedCardCharge(world, {
      rawDescription: "Order #SYN-ORDER-1001",
    });
    const run = () =>
      convergeFinancialEvidence(
        ctx.db,
        {
          transactionId: parseShortcodeFor(
            "financialTransaction",
            charge.shortcode,
          ),
        },
        {
          ...ctx.actor,
          agentId: "pi:synthetic",
          runId: parseEntityId("run", crypto.randomUUID()),
        },
      );
    await expect(run()).rejects.toThrow("no settlement proof");
    const seen: string[][] = [];
    await expect(
      withPiPublicationCheck(async (ids) => {
        seen.push(ids);
        throw new Error("No direct match");
      }, run),
    ).rejects.toThrow("No direct match");
    expect(seen).toEqual([[]]);
    expect(
      await getDb(ctx.db)
        .select()
        .from(financialTransactionAllocation)
        .where(eq(financialTransactionAllocation.transactionId, charge.id)),
    ).toEqual([]);
  });

  it("rolls back the actual match if the claimed order fails the final check", async () => {
    const world = await seedWorld();
    const { acceptedPurchase } = await importEmailOrder(world);
    const charge = await seedCardCharge(world);
    const seen: string[][] = [];
    await expect(
      withPiPublicationCheck(
        async (ids) => {
          seen.push(ids);
          throw new Error("Synthetic claim changed");
        },
        () =>
          convergeFinancialEvidence(
            ctx.db,
            {
              transactionId: parseShortcodeFor(
                "financialTransaction",
                charge.shortcode,
              ),
            },
            { ...ctx.actor, agentId: "pi:synthetic" },
          ),
      ),
    ).rejects.toThrow("Synthetic claim changed");
    expect(seen).toEqual([[charge.id, acceptedPurchase.id]]);
    expect(
      await getDb(ctx.db)
        .select()
        .from(financialTransactionAllocation)
        .where(eq(financialTransactionAllocation.transactionId, charge.id)),
    ).toEqual([]);
  });

  it("rejects a posted charge already allocated to an unrelated Purchase", async () => {
    const world = await seedWorld();
    const { mail, amountMinor } = await importEmailOrder(world);
    const charge = await seedCardCharge(world, { amountMinor });
    const unrelatedPurchase = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        vendorId: world.vendor.id,
        date: "2026-09-11",
        statedTotal: amountMinor,
        purchaserOverrideId: world.party.id,
      },
      ctx.actor,
    );
    await commitSettlementAllocations(
      ctx.db,
      [
        {
          transactionId: charge.id,
          next: [
            {
              purchaseId: unrelatedPurchase.id,
              amountMinor,
              confirmsMerchant: false,
            },
          ],
        },
      ],
      ctx.actor,
    );

    expect(
      await provenEmailSettlement(ctx.db, mail.emailId, charge.id),
    ).toBeUndefined();
  });

  it("rejects a posted charge split across the accepted Purchase and another Purchase", async () => {
    const world = await seedWorld();
    const { mail, acceptedPurchase, amountMinor } =
      await importEmailOrder(world);
    const charge = await seedCardCharge(world, { amountMinor });
    const otherPurchase = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        vendorId: world.vendor.id,
        date: "2026-09-11",
        statedTotal: 1850n,
        purchaserOverrideId: world.party.id,
      },
      ctx.actor,
    );
    await commitSettlementAllocations(
      ctx.db,
      [
        {
          transactionId: charge.id,
          next: [
            {
              purchaseId: acceptedPurchase.id,
              amountMinor: 3000n,
              confirmsMerchant: false,
            },
            {
              purchaseId: otherPurchase.id,
              amountMinor: 1850n,
              confirmsMerchant: false,
            },
          ],
        },
      ],
      ctx.actor,
    );

    expect(
      await provenEmailSettlement(ctx.db, mail.emailId, charge.id),
    ).toBeUndefined();
  });

  it("rejects when the printed vendor order reference belongs to a different Purchase than the accepted one", async () => {
    const world = await seedWorld();
    const { mail, acceptedPurchase, amountMinor } =
      await importEmailOrder(world);
    await updatePurchaseEventWhere(
      ctx.db,
      "purchase",
      { orderId: "SYN-OTHER-9002" },
      eq(purchase.id, acceptedPurchase.id),
      ctx.actor,
    );
    await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        vendorId: world.vendor.id,
        date: "2026-09-10",
        orderId: "SYN-ORDER-1001",
        statedTotal: amountMinor,
        purchaserOverrideId: world.party.id,
      },
      ctx.actor,
    );
    const charge = await seedCardCharge(world, { amountMinor });

    expect(
      await provenEmailSettlement(ctx.db, mail.emailId, charge.id),
    ).toBeUndefined();
  });

  it("respects a current member dismissal even when an accepted receipt remains", async () => {
    const world = await seedWorld();
    const { mail, acceptedPurchase } = await importEmailOrder(world);
    const charge = await seedCardCharge(world);
    const eventId = crypto.randomUUID();
    const dismissal = {
      channel: "assignment" as const,
      kind: "set" as const,
      subject: `email:${mail.emailId}`,
      field: `link:${acceptedPurchase.id}:${eventId}`,
      value: {
        originalId: mail.id,
        eventId,
        decision: "dismissed",
        authority: "member",
        active: true,
      },
    };
    await appendDecisionFixtures(
      ctx.db,
      { ...ctx.actor, channel: "web", agentId: null },
      [dismissal],
    );
    expect(
      await provenEmailSettlement(ctx.db, mail.emailId, charge.id),
    ).toBeUndefined();
    await appendDecisionFixtures(
      ctx.db,
      { ...ctx.actor, channel: "web", agentId: null },
      [{ ...dismissal, value: { ...dismissal.value, active: false } }],
    );
    expect(
      await provenEmailSettlement(ctx.db, mail.emailId, charge.id),
    ).toMatchObject({ purchaseId: acceptedPurchase.shortcode });
  });

  it("rejects a pending credit card charge", async () => {
    const world = await seedWorld();
    const { mail, amountMinor } = await importEmailOrder(world);
    const pendingCharge = await seedCardCharge(world, {
      amountMinor,
      status: "pending",
    });

    expect(
      await provenEmailSettlement(ctx.db, mail.emailId, pendingCharge.id),
    ).toBeUndefined();
  });

  it("rejects when a rival posted charge at the same amount sits inside the posting window", async () => {
    const world = await seedWorld();
    const { mail, amountMinor } = await importEmailOrder(world);
    const charge = await seedCardCharge(world, { amountMinor });
    await seedCardCharge(world, {
      amountMinor,
      date: "2026-09-12",
      rawDescription: "SYNTHETIC SERVICE MERCHANT #02",
    });

    expect(
      await provenEmailSettlement(ctx.db, mail.emailId, charge.id),
    ).toBeUndefined();
  });

  it("rejects when a rival accepted order at the same amount sits inside the posting window", async () => {
    const world = await seedWorld();
    const { mail, amountMinor } = await importEmailOrder(world);
    await importEmailOrder(world, {
      key: "synthetic-import-rival",
      messageId: "synthetic-rival-order-mail",
      checksum: "b".repeat(64),
      orderId: "SYN-ORDER-1002",
      orderedAt: "2026-09-10T16:00:00.000Z",
      total: 48.5,
    });
    const charge = await seedCardCharge(world, { amountMinor });

    expect(
      await provenEmailSettlement(ctx.db, mail.emailId, charge.id),
    ).toBeUndefined();
  });

  it("rejects when an identity decision marks the order distinct from the posting", async () => {
    const world = await seedWorld();
    const { mail, observation, amountMinor } = await importEmailOrder(world);
    const charge = await seedCardCharge(world, { amountMinor });
    await appendDecisionFixtures(ctx.db, ctx.actor, [
      {
        channel: "identity",
        kind: "distinct",
        subject: orderEventKey(observation),
        field: `financialTransaction:${charge.id}`,
      },
    ]);

    expect(
      await provenEmailSettlement(ctx.db, mail.emailId, charge.id),
    ).toBeUndefined();
  });

  it.each(["order", "posting"])(
    "rejects when an assignment decision names another Purchase for the %s",
    async (subject) => {
      const world = await seedWorld();
      const { mail, observation, amountMinor } = await importEmailOrder(world);
      const charge = await seedCardCharge(world, { amountMinor });
      const otherPurchase = await createPurchaseEventRecord(
        ctx.db,
        "purchase",
        {
          vendorId: world.vendor.id,
          date: "2026-09-10",
          statedTotal: amountMinor,
          purchaserOverrideId: world.party.id,
        },
        ctx.actor,
      );
      await appendDecisionFixtures(ctx.db, ctx.actor, [
        {
          channel: "assignment",
          kind: "set",
          subject:
            subject === "order"
              ? orderEventKey(observation)
              : `financialTransaction:${charge.id}`,
          field: "purchaseId",
          value: otherPurchase.id,
        },
      ]);

      expect(
        await provenEmailSettlement(ctx.db, mail.emailId, charge.id),
      ).toBeUndefined();
    },
  );
});
