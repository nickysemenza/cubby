import { entitySummary } from "@cubby/schemas/entity-summary";
import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import { CURRENT_MEMBER_FILTER } from "@cubby/schemas/values/filter";
import { type SQL, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import { getEntityCounts } from "~/domains/dashboard/server/repo/dashboard";
import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { refreshPurchaseReadSnapshots } from "~/domains/purchase/server/repo/purchase-read-snapshot";
import {
  buildFiltersFromManifest,
  filterGetterFromColumnFilters,
} from "~/entity/filters";
import { generatedEntityFilterCodecs } from "~/entity/generated/entity-filter-codecs.gen";
import { parseEntityListInput } from "~/entity/model/list-contracts";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { derivedDirtyTarget } from "~/server/db/schema";
import { kernelScaffold } from "~/server/entity-kernel/scaffolds";
import { SHORTCODE_TABLE } from "~/server/generic/shortcode/repo/shortcode-utils";

import { isMineSql } from "./record-party";

const ctx = withTestDb();

const mineLists = [
  "purchase",
  "expense",
  "shipment",
  "email",
  "shopOrder",
  "financialTransaction",
] as const;

// Failure: a list's own filter drifting from the shared rule for whose a
// record is, which hides a member's record from the list they open.
it("opens each list on exactly the records the shared rule calls Mine", async () => {
  const member = (name: string, userId?: typeof ctx.actor.userId) =>
    insertFieldsFixture(ctx.db, "ledgerParty", {
      name,
      kind: "member",
      userId,
    });
  const buyer = await member("Synthetic buyer", ctx.actor.userId);
  const other = await member("Synthetic other");
  const household = await insertFieldsFixture(ctx.db, "ledgerParty", {
    name: "Synthetic household",
    kind: "household",
  });
  const vendor = await insertFieldsFixture(ctx.db, "vendor", {
    name: "Synthetic shop",
  });

  const purchaseIds: string[] = [];
  for (const [index, party] of [buyer, other, null, household].entries()) {
    const order = await createPurchaseEventRecord(ctx.db, "purchase", {
      date: "2026-12-01",
      vendorId: vendor.id,
      purchaserOverrideId: party?.id ?? null,
    });
    purchaseIds.push(order.id);
    await createPurchaseEventRecord(ctx.db, "expense", {
      purchaseId: order.id,
      name: `Synthetic line ${index}`,
      date: "2026-12-01",
      cost: 100n,
      costType: "materials",
      trade: "other",
      economicRole: "vendor",
      lineBasis: "item_line",
      lineKind: "principal",
    });
    await insertFieldsFixture(ctx.db, "shipment", {
      name: `Synthetic box ${index}`,
      purchaseId: order.id,
    });
  }
  await insertFieldsFixture(ctx.db, "shipment", {
    name: "Synthetic box with no purchase",
  });

  const charge = async (
    name: string,
    holder: typeof buyer | null,
    authorizedUsers: {
      ledgerPartyId: LedgerPartyShortcode;
      validFrom: string | null;
      validTo: string | null;
    }[] = [],
  ) => {
    const card = await insertFieldsFixture(ctx.db, "financialAccount", {
      name,
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: household.id,
      primaryCardholderId: holder?.id ?? null,
      authorizedUsers,
    });
    await seedBankTransaction(ctx.db, {
      accountId: card.id,
      merchant: name,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-12-01",
      postedDate: "2026-12-02",
      amount: 100n,
    });
  };
  const authorized = { ledgerPartyId: other.shortcode };
  await charge("Synthetic own card", buyer);
  await charge("Synthetic other card", other);
  await charge("Synthetic card of nobody", null);
  await charge("Synthetic shared card", other, [
    { ...authorized, validFrom: "2026-11-01", validTo: null },
  ]);
  await charge("Synthetic card shared until the day before", other, [
    { ...authorized, validFrom: null, validTo: "2026-11-30" },
  ]);

  for (const [index, party] of [buyer, other].entries()) {
    await insertFieldsFixture(ctx.db, "email", {
      ledgerPartyId: party.id,
      mailboxId: "synthetic-mailbox",
      messageId: `synthetic-message-${index}`,
      checksum: "a".repeat(64),
      status: "completed",
      subject: "Synthetic order confirmation",
      sender: "orders@synthetic.example.test",
    });
    await insertFieldsFixture(ctx.db, "shopOrder", {
      ledgerPartyId: party.id,
      shopOrderId: `synthetic-shop-${index}`,
      source: "shopify",
      displayName: `#SYN-${index}`,
      rawPayload: {},
    });
  }

  const listIds = async (
    entity: (typeof mineLists)[number],
    who: LedgerPartyShortcode,
  ) => {
    const scaffold = kernelScaffold(entity);
    if (!scaffold) throw new Error(`No list scaffold for ${entity}`);
    // The kernel resolves the token before a repository reads it.
    const opening = entitySummary[entity].list.initialFilter.map(
      ({ id, value }) => ({
        id,
        value: [value]
          .flat()
          .map((v) => (v === CURRENT_MEMBER_FILTER ? who : v)),
      }),
    );
    expect(opening.flatMap(({ value }) => value)).toContain(who);
    const { filters } = parseEntityListInput(entity, {
      entity,
      filters: buildFiltersFromManifest(
        generatedEntityFilterCodecs[entity],
        filterGetterFromColumnFilters<unknown>(opening),
      ),
    });
    const table = SHORTCODE_TABLE[entity];
    const read = async (where: SQL | undefined) =>
      (await getDb(ctx.db).select({ id: table.id }).from(table).where(where))
        .map(({ id }) => id)
        .toSorted();
    return {
      listed: await read(await scaffold.prepareWhere(ctx.db, filters)),
      mine: await read(isMineSql(entity, sql`${table.id}`, who)),
      // The open list counts its own Mine filter's options.
      facets: await Promise.all(
        opening.map(({ id }) => scaffold.countBy(ctx.db, {}, id)),
      ),
      all: await read(undefined),
    };
  };

  const agree = async () => {
    const sizes: Record<string, number[]> = {};
    for (const entity of mineLists)
      for (const who of [buyer.shortcode, other.shortcode]) {
        const { listed, mine, all, facets } = await listIds(entity, who);
        expect(listed, `${entity} for ${who}`).toEqual(mine);
        expect(listed.length).toBeLessThan(all.length);
        for (const facet of facets)
          expect(facet).toMatchObject({
            kind: "values",
            options: expect.arrayContaining([
              { value: who, count: expect.any(Number) },
            ]),
          });
        (sizes[entity] ??= [all.length]).push(listed.length);
      }
    return sizes;
  };
  // [everyone, buyer's list, other's list]
  const expected = {
    purchase: [4, 3, 3],
    expense: [4, 3, 3],
    shipment: [5, 4, 4],
    email: [2, 1, 1],
    shopOrder: [2, 1, 1],
    financialTransaction: [5, 3, 4],
  };

  // Computed live while a snapshot is owed, then read from the snapshot.
  expect(await agree()).toEqual(expected);
  await refreshPurchaseReadSnapshots(ctx.db, purchaseIds);
  await getDb(ctx.db).delete(derivedDirtyTarget);
  expect(await agree()).toEqual(expected);

  // Household counts stay on everyone.
  expect(await getEntityCounts(ctx.db)).toMatchObject({
    purchase: 4,
    expense: 4,
    financialTransaction: 5,
  });
});
