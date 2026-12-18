import type { Page } from "@playwright/test";
import { openFixtureDb, createFixtureGraph, ensureMemberParty } from "./core";

/** Two Purchases sharing one unallocated synthetic statement charge. */
export async function seedSplitSettlementPrerequisite(
  page: Page,
  name: string,
) {
  const [
    db,
    member,
    { insertFieldsFixture },
    { moneyToMinor },
    { insertWithShortcode },
  ] = await Promise.all([
    openFixtureDb(),
    ensureMemberParty(page, name),
    import("~/server/ai/fields/fields.fixtures"),
    import("@cubby/schemas/values/money"),
    import("~/server/generic/shortcode/repo/shortcode-utils"),
  ]);
  const vendor = await insertWithShortcode(db, "vendor", { name });
  const first = await insertFieldsFixture(db, "purchase", {
    vendorId: vendor.id,
    orderId: "SYN-SPLIT-1",
    date: "2026-09-10",
    statedTotal: 4250n,
  });
  const second = await insertFieldsFixture(db, "purchase", {
    vendorId: vendor.id,
    orderId: "SYN-SPLIT-2",
    date: "2026-09-10",
    statedTotal: 4850n,
  });
  const card = await insertWithShortcode(db, "financialAccount", {
    name: `${name} card`,
    identity: { kind: "credit_card", network: "visa" },
    ledgerPartyId: member.id,
  });
  const transaction = await insertFieldsFixture(db, "financialTransaction", {
    accountId: card.id,
    kind: "purchase",
    status: "posted",
    amount: moneyToMinor(91),
    merchant: name,
    transactionDate: "2026-09-12",
    postedDate: "2026-09-12",
  });
  return { first, second, transaction };
}

export async function seedRelationshipReviewPrerequisite(
  page: Page,
  name: string,
) {
  const [db, { count }, schema, { getDb }, { resolveProductBrandName }] =
    await Promise.all([
      openFixtureDb(),
      import("drizzle-orm"),
      import("~/server/db/schema"),
      import("~/server/db/helpers/core"),
      import("~/domains/vendor/server/repo/product-brand"),
    ]);
  // Separate date windows keep earlier browser cases out of the top-three candidates.
  const [projectCount] = await getDb(db)
    .select({ value: count() })
    .from(schema.project);
  const year = 2100 + (projectCount?.value ?? 0);
  const { current, target, product, expense } = await createFixtureGraph(
    page,
    async (create, graphDb) => {
      const current = await create("project", {
        name: `${name} current`,
        dates: { start: `${year}-05-01`, end: `${year}-05-31` },
      });
      const target = await create("project", {
        name: `${name} suggested`,
        dates: { start: `${year}-05-01`, end: `${year}-05-31` },
      });
      const brandId = await resolveProductBrandName(graphDb, "E2E fixture");
      const product = await create("product", {
        brandId,
        name: `${name} switch`,
      });
      await create("expense", {
        name: `${name} supporting expense`,
        projectId: target.id,
        productId: product.id,
        date: `${year}-05-02`,
        cost: 10,
        trade: "electrical",
        costType: "materials",
      });
      const expense = await create("expense", {
        name: `${name} reviewed expense`,
        projectId: current.id,
        productId: product.id,
        date: `${year}-05-10`,
        cost: 20,
        trade: "electrical",
        costType: "materials",
      });
      return { current, target, product, expense };
    },
  );
  return { current, target, product, expense };
}
