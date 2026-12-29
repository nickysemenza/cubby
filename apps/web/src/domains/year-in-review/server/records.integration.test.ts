import { userId } from "@cubby/schemas/identifiers";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  expense,
  healthStream,
  healthReading,
  outingAttendance,
  outingSet,
  outingSetAttendance,
} from "~/server/db/schema";

import {
  healthTypes,
  readAttendance,
  readHousehold,
  readMoney,
  readRuns,
  readSleepSamples,
  recordedYears,
} from "./records.server";
import { summarizeMoney } from "./summarize";

describe("year in review record scope", () => {
  const ctx = withTestDb();

  it("applies the viewer boundary to years, aggregates and evidence", async () => {
    const viewer = await insertFieldsFixture(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Viewer",
    });
    const other = await insertFieldsFixture(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Other member",
    });
    const scoped = {
      db: ctx.db,
      party: viewer.id,
      user: userId.parse(crypto.randomUUID()),
    };
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Example store",
    });
    const account = await insertFieldsFixture(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: other.id,
    });
    const ownAccount = await insertFieldsFixture(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: viewer.id,
    });
    const ownPurchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      vendorAccountId: ownAccount.id,
      date: "2024-02-02",
      displayLabel: "Viewer order",
    });
    const privatePurchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      vendorAccountId: account.id,
      date: "2022-02-02",
      purchaserOverrideId: viewer.id,
      displayLabel: "Private order",
    });
    await insertFieldsFixture(ctx.db, "expense", {
      name: "Private line",
      purchaseId: privatePurchase.id,
      date: "2022-02-02",
      cost: 2900n,
      costType: "materials",
    });
    const visible = await insertFieldsFixture(ctx.db, "expense", {
      name: "Shared line",
      date: "2024-02-02",
      cost: 3900n,
      costType: "materials",
    });

    const festival = await insertFieldsFixture(ctx.db, "outing", {
      name: "Example festival",
      kind: "festival",
      startDate: "2024-02-02",
      endDate: "2024-02-04",
    });
    const privateOuting = await insertFieldsFixture(ctx.db, "outing", {
      name: "Other member's outing",
      kind: "concert",
      startDate: "2023-02-02",
    });
    const db = getDb(ctx.db);
    await db.insert(outingAttendance).values([
      { outingId: festival.id, ledgerPartyId: viewer.id },
      { outingId: privateOuting.id, ledgerPartyId: other.id },
    ]);
    for (const [index, day] of ["2024-02-03", "2024-02-04"].entries()) {
      const [set] = await db
        .insert(outingSet)
        .values({ outingId: festival.id, date: day, sortOrder: index })
        .returning({ id: outingSet.id });
      await db.insert(outingSetAttendance).values({
        outingSetId: set!.id,
        ledgerPartyId: index ? other.id : viewer.id,
      });
    }
    const [stream] = await db
      .insert(healthStream)
      .values({ memberId: other.id, type: healthTypes.sleep })
      .returning({ id: healthStream.id });
    await db.insert(healthReading).values({
      streamId: stream!.id,
      uuid: crypto.randomUUID(),
      start: new Date("2021-04-03T04:00:00Z"),
      end: new Date("2021-04-03T14:00:00Z"),
      label: "asleepCore",
    });

    expect(await recordedYears(scoped, "2025-12-31")).toEqual([2024]);
    const range = { from: "2021-01-01", to: "2024-12-31" };
    const attendance = await readAttendance(scoped, range);
    expect(attendance.visits.map(({ id }) => id)).toEqual([festival.shortcode]);
    expect(attendance.sets.map(({ day }) => day)).toEqual(["2024-02-03"]);
    const money = await readMoney(scoped, range);
    expect(money.orders.map(({ id }) => id)).toEqual([ownPurchase.shortcode]);
    expect(money.expenses.map(({ id }) => id)).toEqual([visible.shortcode]);
    expect(await readSleepSamples(scoped, range)).toEqual([]);
    expect(await readRuns(scoped, range)).toEqual([]);
    expect(await readHousehold(scoped, range)).toEqual({
      meals: [],
      garden: [],
      projects: [],
    });
  });
  it("allocates tax and shipping across mixed purchases without repeating expense or order totals", async () => {
    const viewer = await insertFieldsFixture(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Viewer",
    });
    const scope = {
      db: ctx.db,
      party: viewer.id,
      user: userId.parse(crypto.randomUUID()),
    };
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Example supply store",
    });
    const day = "2024-06-01";
    const order = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: day,
      purchaserOverrideId: viewer.id,
    });
    for (const [label, cents] of [
      ["Floor", 6000n],
      ["Wall", 4000n],
    ] as const) {
      const project = await insertFieldsFixture(ctx.db, "project", {
        name: label,
      });
      const category = await insertFieldsFixture(ctx.db, "spendingCategory", {
        name: label,
      });
      await insertFieldsFixture(ctx.db, "expense", {
        name: `${label} material`,
        date: day,
        cost: cents,
        costType: "materials",
        lineKind: "principal",
        purchaseId: order.id,
        projectId: project.id,
        spendingCategoryId: category.id,
      });
    }
    for (const [lineKind, cost] of [
      ["tax", 805n],
      ["shipping", 500n],
    ] as const) {
      await insertFieldsFixture(ctx.db, "expense", {
        name: lineKind,
        date: day,
        cost,
        costType: "materials",
        lineKind,
        purchaseId: order.id,
      });
    }
    const money = await readMoney(scope, { from: day, to: day });
    expect(money.expenses).toHaveLength(4);
    const { spending, purchases, projectCosts } = summarizeMoney(money);
    expect(spending.measures[0]).toMatchObject({ value: 113.05 });
    expect(spending.measures[1]).toMatchObject({ value: 4 });
    expect(purchases.measures[0]).toMatchObject({ value: 1 });
    expect(
      spending.sections[0]?.rows.map(({ label, value }) => [label, value]),
    ).toEqual([
      ["Floor", 67.83],
      ["Wall", 45.22],
    ]);
    expect(
      [...projectCosts.values()]
        .map((shares) => [
          shares[0]?.projectName,
          shares.reduce((sum, { cents }) => sum + (cents ?? 0), 0),
        ])
        .sort(([a], [b]) => String(a).localeCompare(String(b))),
    ).toEqual([
      ["Floor", 6783],
      ["Wall", 4522],
    ]);
    const other = await insertFieldsFixture(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Other member",
    });
    const bank = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Other account",
      identity: { kind: "bank_account", accountType: "checking" },
      ledgerPartyId: other.id,
    });
    const charge = await seedBankTransaction(ctx.db, {
      accountId: bank.id,
      kind: "purchase",
      status: "posted",
      amount: 3000n,
      postedDate: day,
      transactionDate: day,
      merchant: "Example supply store",
    });
    const hidden = await insertFieldsFixture(ctx.db, "expense", {
      name: "Other member's line",
      date: day,
      cost: 3000n,
      costType: "materials",
      lineKind: "principal",
      purchaseId: order.id,
      bookingTransactionCode: charge.shortcode,
    });
    const visible = await readMoney(scope, { from: day, to: day });
    const recap = summarizeMoney(visible);
    expect(visible.expenses).toHaveLength(4);
    expect(recap.spending.measures[0]).toMatchObject({ value: 113.05 });
    expect(recap.spending.sections[0]?.rows).toMatchObject([
      { label: "Unclassified", value: 113.05 },
    ]);
    expect(recap.projectCosts.size).toBe(0);

    await getDb(ctx.db)
      .update(expense)
      .set({ deletedAt: new Date() })
      .where(eq(expense.id, hidden.id));
    const restored = await readMoney(scope, { from: day, to: day });
    expect(restored.expenses).toHaveLength(money.expenses.length);
    const tax = restored.expenses.find(({ label }) => label === "tax");
    expect(
      tax?.shares
        .toSorted((a, b) => (b.cents ?? 0) - (a.cents ?? 0))
        .map(({ categoryName, projectName, cents }) => [
          categoryName,
          projectName,
          cents,
        ]),
    ).toEqual([
      ["Floor", "Floor", 483],
      ["Wall", "Wall", 322],
    ]);
  });
});
