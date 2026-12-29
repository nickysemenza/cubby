import { userId } from "@cubby/schemas/identifiers";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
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
});
