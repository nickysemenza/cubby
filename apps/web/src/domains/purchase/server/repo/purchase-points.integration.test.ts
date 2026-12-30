/** Points and miles spent on a Purchase: a number per program, never money. */
import { buildFiltersFromManifest } from "@cubby/schemas/entity-definitions/list-filters";
import type { PurchaseId } from "@cubby/schemas/identifiers";
import type { PlotDrillTarget } from "@cubby/schemas/plot";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { updateFinancialAccount } from "~/domains/financial-account/server/repo/financial-account";
import { drillListFilters } from "~/domains/plot/drill-filters";
import { executePlotQuery } from "~/domains/plot/server/engine";
import { loadItemizationGraph } from "~/domains/purchase-money/server/repo/purchase-itemization";
import { foldChargeInto } from "~/domains/purchase/server/repo/purchase-fold";
import { generatedEntityFilterCodecs } from "~/entity/generated/entity-filter-codecs.gen";
import { parseEntityListInput } from "~/entity/model/list-contracts";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { purchase } from "~/server/db/schema";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

import {
  mergePurchases,
  purchaseScaffold,
  readPurchase,
  updatePurchase,
} from "./purchase";

describe("points used on a Purchase", () => {
  const ctx = withTestDb();

  async function world() {
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Airline",
    });
    const account = (name: string, kind: "other" | "credit_card") =>
      insertFieldsFixture(ctx.db, "financialAccount", {
        name,
        identity:
          kind === "other" ? { kind } : { kind, network: "visa" as const },
      });
    const buy = (own: Partial<typeof purchase.$inferInsert> = {}) =>
      insertFieldsFixture(ctx.db, "purchase", {
        vendorId: vendor.id,
        date: "2026-04-10",
        ...own,
      });
    return {
      vendor,
      buy,
      miles: await account("Synthetic miles", "other"),
      points: await account("Synthetic points", "other"),
      card: await account("Synthetic card", "credit_card"),
    };
  }

  it("needs a program and a number, and refuses a card as the program", async () => {
    const { buy, miles, card } = await world();
    const row = await buy();
    const update = (data: Parameters<typeof updatePurchase>[2]) =>
      updatePurchase(ctx.db, row.shortcode, data, ctx.actor);

    await expect(update({ pointsUsed: 35_000 })).rejects.toThrow(
      /both a program and a number/u,
    );
    await expect(update({ pointsAccountId: miles.shortcode })).rejects.toThrow(
      /both a program and a number/u,
    );
    await expect(
      update({ pointsAccountId: card.shortcode, pointsUsed: 35_000 }),
    ).rejects.toThrow(/not a card/u);

    await update({ pointsAccountId: miles.shortcode, pointsUsed: 35_000 });
    expect(await readPurchase(ctx.db, row.shortcode)).toMatchObject({
      pointsAccountId: miles.shortcode,
      pointsUsed: 35_000,
    });
    await expect(update({ pointsUsed: null })).rejects.toThrow(
      /both a program and a number/u,
    );
    await update({ pointsUsed: 40_000 });
    expect(await readPurchase(ctx.db, row.shortcode)).toMatchObject({
      pointsAccountId: miles.shortcode,
      pointsUsed: 40_000,
    });
    await update({ pointsAccountId: null, pointsUsed: null });
    expect(await readPurchase(ctx.db, row.shortcode)).toMatchObject({
      pointsAccountId: null,
      pointsUsed: null,
    });
    await expect(
      getDb(ctx.db)
        .update(purchase)
        .set({ pointsAccountId: miles.id })
        .where(eq(purchase.id, row.id)),
    ).rejects.toMatchObject({ cause: { constraint: "Purchase_points_check" } });
  });

  it("keeps points when one side folds in, and refuses a second payment or cancellation mismatch", async () => {
    const { buy, miles } = await world();
    const spent = { pointsAccountId: miles.id, pointsUsed: 35_000 };
    const [order, charge, same, other] = [
      await buy(),
      await buy(spent),
      await buy(spent),
      await buy({ ...spent, pointsUsed: 1 }),
    ];
    const fold = (from: typeof order, into: typeof order = order) =>
      withTransaction(ctx.db, (tx) =>
        foldChargeInto(tx, from.id, into.id, ctx.actor),
      );
    await fold(charge);
    const [kept] = await getDb(ctx.db)
      .select()
      .from(purchase)
      .where(eq(purchase.id, order.id));
    expect(kept).toMatchObject(spent);
    await expect(fold(same)).rejects.toThrow(/clear the points on one/iu);
    await expect(fold(other)).rejects.toThrow(/clear the points on one/iu);

    const returned = await buy({ ...spent, lifecycleDisposition: "cancelled" });
    const activeEmpty = await buy();
    const cancelledEmpty = await buy({ lifecycleDisposition: "cancelled" });
    await expect(fold(returned, activeEmpty)).rejects.toThrow(
      /only one.*cancelled/iu,
    );
    await expect(fold(order, cancelledEmpty)).rejects.toThrow(
      /only one.*cancelled/iu,
    );
  });

  it("refuses merging two bookings that both spent points until one is cleared", async () => {
    const { buy, miles } = await world();
    const spent = { pointsAccountId: miles.id, pointsUsed: 5_000 };
    const [kept, other] = [await buy(spent), await buy(spent)];
    const merge = (sameOrder?: true) =>
      mergePurchases(
        ctx.db,
        { keepId: kept.shortcode, mergeIds: [other.shortcode], sameOrder },
        ctx.actor,
      );
    await expect(merge()).rejects.toThrow(/clear the points on one/iu);
    await expect(merge(true)).rejects.toThrow(/clear the points on one/iu);

    await updatePurchase(
      ctx.db,
      other.shortcode,
      { pointsAccountId: null, pointsUsed: null },
      ctx.actor,
    );
    await merge();
    expect(await readPurchase(ctx.db, kept.shortcode)).toMatchObject({
      pointsAccountId: miles.shortcode,
      pointsUsed: 5_000,
    });
  });

  it("omits absent points from the Purchase hash projection", async () => {
    const { buy, miles } = await world();
    const digested = async (row: { id: PurchaseId }) =>
      (await loadItemizationGraph(ctx.db, row.id, [])).purchase;
    const plain = await digested(await buy());
    expect(plain).not.toHaveProperty("pointsUsed");
    expect(plain).not.toHaveProperty("pointsAccountId");
    expect(
      await digested(
        await buy({ pointsAccountId: miles.id, pointsUsed: 35_000 }),
      ),
    ).toMatchObject({ pointsAccountId: miles.id, pointsUsed: 35_000 });
  });

  it("keeps a program with points spent from becoming a loan", async () => {
    const { buy, miles, points } = await world();
    await buy({ pointsAccountId: miles.id, pointsUsed: 35_000 });
    const lend = (account: typeof miles) =>
      updateFinancialAccount(
        ctx.db,
        account.shortcode,
        { identity: { kind: "loan" } },
        ctx.actor,
      );
    await expect(lend(miles)).rejects.toThrow(/cannot become a loan/u);
    await lend(points);
  });

  it("adds up points by program and opens the purchases behind them", async () => {
    const { buy, miles, points } = await world();
    const flight = await buy({
      pointsAccountId: miles.id,
      pointsUsed: 35_000,
    });
    const upgrade = await buy({
      pointsAccountId: miles.id,
      pointsUsed: 20_000,
    });
    const hotel = await buy({
      pointsAccountId: points.id,
      pointsUsed: 12_000,
    });
    await buy();
    await buy({
      pointsAccountId: miles.id,
      pointsUsed: 90_000,
      lifecycleDisposition: "cancelled",
    });

    const range = { start: "2026-04-01", end: "2026-04-30" };
    const query = (topN?: number) =>
      executePlotQuery(
        {
          db: ctx.db,
          actorContext: ctx.actor,
        } as AuthenticatedOperationContext,
        {
          dateFrom: range.start,
          dateTo: range.end,
          granularity: "month",
          compare: "none",
          series: [{ metric: "purchase.points", groupBy: "accountId", topN }],
        },
        { loadCoachingOverview: vi.fn() },
      );
    const drilled = async (drill: PlotDrillTarget | null | undefined) => {
      const values = new Map(
        drillListFilters(drill!, range).map(({ id, value }) => [id, value]),
      );
      const { filters } = parseEntityListInput("purchase", {
        entity: "purchase",
        filters: buildFiltersFromManifest(
          generatedEntityFilterCodecs.purchase,
          (columnId) => values.get(columnId),
        ),
        pagination: { pageIndex: 0, pageSize: 50 },
      });
      const { data } = await purchaseScaffold.read(ctx.db, {
        filters,
        pagination: { pageIndex: 0, pageSize: 50 },
        sorts: [],
        readIntent: "page",
      });
      return data.map(({ id }) => id).toSorted();
    };
    const codes = (...rows: (typeof flight)[]) =>
      rows.map(({ shortcode }) => shortcode).toSorted();

    const { series } = await query();
    const byLabel = new Map(series.map((s) => [s.breakdownLabel, s]));
    expect(
      series.map((s) => [s.breakdownLabel, s.total, s.count, s.unit]),
    ).toEqual([
      ["Synthetic miles", 55_000, 2, "points"],
      ["Synthetic points", 12_000, 1, "points"],
      ["Total", 67_000, 3, "points"],
    ]);
    expect(byLabel.get("Synthetic miles")!.values).toEqual([55_000]);
    expect(await drilled(byLabel.get("Synthetic miles")!.drill)).toEqual(
      codes(flight, upgrade),
    );
    expect(await drilled(byLabel.get("Total")!.drill)).toEqual(
      codes(flight, upgrade, hotel),
    );

    const folded = await query(1);
    const other = folded.series.find((s) => s.role === "other")!;
    expect([other.total, other.count, other.values]).toEqual([
      12_000,
      1,
      [12_000],
    ]);
    expect(await drilled(other.drill)).toEqual(codes(hotel));
  });
});
