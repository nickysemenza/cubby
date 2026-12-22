import { parseShortcodeFor, userId } from "@cubby/schemas/identifiers";
import { ingestRetailerCaptureInput } from "@cubby/schemas/retailer-capture";
import { and, asc, eq, sql } from "drizzle-orm";
import { buildKernelContext } from "tooling/scenarios/context";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { ingestRetailerCapture } from "~/domains/purchase-import/server/operations/ingest-retailer-capture";
import { recordUndoneOrder } from "~/domains/purchase-money/server/repo/itemization-undo";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { expense, purchase, sourceOrderObservation } from "~/server/db/schema";
import { systemPrincipal } from "~/server/http/authenticate";

import { importsHandlers } from "./imports.server";

const DAY = "2026-02-03";

// Every member, store, order and amount here is synthetic.
describe("settling receipts ingested over MCP", () => {
  const ctx = withTestDb();
  const q = () => repositoryQueries(ctx.db);

  async function household() {
    const party = await insert(ctx.db, "ledgerParty", {
      kind: "member",
      userId: userId.parse(ctx.actor.userId),
      name: "Synthetic member",
    });
    const vendor = await insert(ctx.db, "vendor", { name: "Synthetic store" });
    return { party, vendor };
  }
  type Household = Awaited<ReturnType<typeof household>>;

  const order = (
    { vendor }: Household,
    orderId: string,
    options: { printedGrandTotal?: number } = {},
  ) => ({
    vendorId: parseShortcodeFor("vendor", vendor.shortcode),
    source: { externalKey: `synthetic:${orderId}` },
    orderId,
    orderedAt: DAY,
    currency: "USD",
    printedGrandTotal: options.printedGrandTotal ?? 20,
    lines: [
      { title: `Pine mug ${orderId}`, amount: 12, lineKind: "principal" },
      { title: `Oak tray ${orderId}`, amount: 8, lineKind: "principal" },
    ],
    payments: [{ amount: 20, tender: "card", cardLastFour: "4242" }],
  });
  const input = (...orders: ReturnType<typeof order>[]) =>
    ingestRetailerCaptureInput.parse({ orders });

  async function ingest(...orders: ReturnType<typeof order>[]) {
    const result = await importsHandlers.operations.ingestRetailerCapture({
      data: input(...orders),
      request: {
        principal: systemPrincipal(
          buildKernelContext(ctx.db, ctx.actor.userId),
        ),
        headers: new Headers(),
        signal: new AbortController().signal,
      },
    });
    if (!result.ok) throw new Error(result.error.message);
    return result.data;
  }
  const purchases = () =>
    q()
      .select()
      .from(purchase)
      .where(notDeleted(purchase))
      .orderBy(asc(purchase.orderId));
  const observations = () => q().select().from(sourceOrderObservation);

  it("books each ready order and names its purchase", async () => {
    const home = await household();
    const { items } = await ingest(
      order(home, "TEST-1"),
      order(home, "TEST-2"),
    );
    const booked = await purchases();
    expect(booked.map((row) => row.orderId)).toEqual(["TEST-1", "TEST-2"]);
    expect(items).toMatchObject(
      booked.map((row) => ({
        status: "ingested",
        settlementStatus: "settled",
        settlementReason: null,
        purchaseId: row.shortcode,
      })),
    );
    const lines = await q()
      .select({ cost: expense.cost })
      .from(expense)
      .where(and(eq(expense.purchaseId, booked[0]!.id), notDeleted(expense)));
    expect(new Set(lines.map((line) => line.cost))).toEqual(
      new Set([1200n, 800n]),
    );
  });

  it("keeps the other orders and all evidence when one order fails", async () => {
    const home = await household();
    await getDb(ctx.db).execute(sql`
      CREATE FUNCTION refuse_synthetic_order() RETURNS trigger AS $$
      BEGIN
        IF NEW."orderId" = 'TEST-2' THEN
          RAISE EXCEPTION 'synthetic failure';
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`);
    await getDb(ctx.db).execute(sql`
      CREATE TRIGGER refuse_synthetic_order BEFORE INSERT ON "Purchase"
      FOR EACH ROW EXECUTE FUNCTION refuse_synthetic_order()`);
    const batch = ["TEST-1", "TEST-2", "TEST-3"].map((id) => order(home, id));
    const failed = await ingest(...batch);
    expect(failed.items.map((item) => item.settlementStatus)).toEqual([
      "settled",
      "failed",
      "settled",
    ]);
    expect(failed.items[1]).toMatchObject({
      settlementReason: expect.stringMatching(/replay/iu),
      purchaseId: null,
    });
    expect(await observations()).toHaveLength(3);
    expect(await purchases()).toHaveLength(2);

    await getDb(ctx.db).execute(
      sql`DROP TRIGGER refuse_synthetic_order ON "Purchase"`,
    );
    const replay = await ingest(...batch);
    expect(replay.replayedCount).toBe(3);
    expect(replay.items.map((item) => item.settlementStatus)).toEqual([
      "already_settled",
      "settled",
      "already_settled",
    ]);
    expect(replay.items[0]!.purchaseId).toBe(failed.items[0]!.purchaseId);
    expect(await purchases()).toHaveLength(3);
    expect(await observations()).toHaveLength(3);
  });

  it("settles an identical replay that an earlier capture left unbound", async () => {
    const home = await household();
    await ingestRetailerCapture(
      ctx.db,
      ctx.actor,
      home.party.id,
      input(order(home, "TEST-1")),
    );
    expect(await purchases()).toHaveLength(0);
    const { items } = await ingest(order(home, "TEST-1"));
    const [booked] = await purchases();
    expect(items).toMatchObject([
      {
        status: "replayed",
        settlementStatus: "settled",
        purchaseId: booked!.shortcode,
      },
    ]);
  });

  it("books one order once when a batch repeats it", async () => {
    const home = await household();
    const { items } = await ingest(
      order(home, "TEST-1"),
      order(home, "TEST-1"),
    );
    expect(items.map((item) => item.settlementStatus)).toEqual([
      "settled",
      "already_settled",
    ]);
    expect(await purchases()).toHaveLength(1);
  });

  it("never settles an unready, held or undone order", async () => {
    const home = await household();
    const unready = await ingest(
      order(home, "TEST-1", { printedGrandTotal: 21 }),
    );
    expect(unready.items).toMatchObject([
      {
        settlementStatus: "needs_review",
        settlementReason: "sum_mismatch",
        purchaseId: null,
      },
    ]);

    await ingestRetailerCapture(
      ctx.db,
      ctx.actor,
      home.party.id,
      input(order(home, "TEST-2")),
      { reviewHold: { detail: "Synthetic hold" } },
    );
    const held = await ingest(order(home, "TEST-2"));
    expect(held.items).toMatchObject([
      { settlementStatus: "held", purchaseId: null },
    ]);

    const undone = await insert(ctx.db, "purchase", {
      vendorId: home.vendor.id,
      date: DAY,
    });
    await recordUndoneOrder(
      ctx.db,
      ctx.actor,
      { orderId: "TEST-3" },
      {
        purchaseId: undone.id,
        receiptRef: "synthetic",
        vendorId: home.vendor.id,
        ledgerPartyId: home.party.id,
        totalMinor: 2000,
        date: DAY,
      },
    );
    const waiting = await ingest(order(home, "TEST-3"));
    expect(waiting.items).toMatchObject([
      {
        settlementStatus: "waiting",
        settlementReason: "itemization_undone",
        purchaseId: null,
      },
    ]);
    expect((await purchases()).map((row) => row.id)).toEqual([undone.id]);
  });
});
