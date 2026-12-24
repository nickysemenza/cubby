import { entityRefKey } from "@cubby/schemas/entity";
import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";

import {
  isMineSql,
  loadRecordParties,
  partyEntities,
  recordPartySql,
} from "./record-party";

const ctx = withTestDb();

it("follows the buyer, never who an order is for, and shows unknown to everyone", async () => {
  const buyer = await insertFieldsFixture(ctx.db, "ledgerParty", {
    name: "Synthetic buyer",
    kind: "member",
    userId: ctx.actor.userId,
  });
  const other = await insertFieldsFixture(ctx.db, "ledgerParty", {
    name: "Synthetic other",
    kind: "member",
  });
  const vendor = await insertFieldsFixture(ctx.db, "vendor", {
    name: "Synthetic shop",
  });
  const order = (purchaserOverrideId: typeof buyer.id | null) =>
    createPurchaseEventRecord(ctx.db, "purchase", {
      date: "2026-12-01",
      vendorId: vendor.id,
      purchaserOverrideId,
    });
  const bought = await order(buyer.id);
  const unknown = await order(null);
  const gift = await createPurchaseEventRecord(ctx.db, "expense", {
    purchaseId: bought.id,
    name: "Synthetic gift",
    date: "2026-12-01",
    cost: 100n,
    costType: "materials",
    trade: "other",
    economicRole: "vendor",
    lineBasis: "item_line",
    lineKind: "principal",
  });
  const box = await insertFieldsFixture(ctx.db, "shipment", {
    name: "Synthetic box",
    purchaseId: bought.id,
  });
  const card = await insertFieldsFixture(ctx.db, "financialAccount", {
    name: "Synthetic card",
    identity: { kind: "credit_card", network: "visa" },
    ledgerPartyId: other.id,
    primaryCardholderId: other.id,
  });
  const charge = await seedBankTransaction(ctx.db, {
    accountId: card.id,
    merchant: "Synthetic shop",
    kind: "purchase",
    status: "posted",
    transactionDate: "2026-12-01",
    postedDate: "2026-12-01",
    amount: 100n,
  });

  const parties = await loadRecordParties(ctx.db, [
    { entityKind: "purchase", entityId: bought.id },
    { entityKind: "purchase", entityId: unknown.id },
    { entityKind: "expense", entityId: gift.id },
    { entityKind: "shipment", entityId: box.id },
    { entityKind: "financialTransaction", entityId: charge.id },
    { entityKind: "vendor", entityId: vendor.id },
  ]);
  expect(Object.fromEntries(parties)).toEqual({
    [entityRefKey("purchase", bought.id)]: buyer.shortcode,
    [entityRefKey("purchase", unknown.id)]: null,
    [entityRefKey("expense", gift.id)]: buyer.shortcode,
    [entityRefKey("shipment", box.id)]: buyer.shortcode,
    [entityRefKey("financialTransaction", charge.id)]: other.shortcode,
  });

  const mine = async (id: string, member: typeof buyer.shortcode | null) =>
    (
      await getDb(ctx.db).execute<{ mine: boolean }>(
        sql`SELECT ${isMineSql("purchase", sql`${id}::uuid`, member)} AS mine`,
      )
    ).rows[0]!.mine;
  expect(await mine(bought.id, buyer.shortcode)).toBe(true);
  expect(await mine(bought.id, other.shortcode)).toBe(false);
  expect(await mine(bought.id, null)).toBe(true);
  expect(await mine(unknown.id, other.shortcode)).toBe(true);

  // Every declared entity's SQL runs, so none is found broken in production.
  for (const entity of partyEntities)
    await getDb(ctx.db).execute(
      sql`SELECT ${recordPartySql(entity, sql`${bought.id}::uuid`)}`,
    );
});
