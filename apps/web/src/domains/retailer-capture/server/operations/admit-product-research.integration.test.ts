import { fromPartial } from "@total-typescript/shoehorn";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { publicProductResearchHost } from "~/domains/product/server/repo/public-product-research";
import { nextUnattendedProductResearch } from "~/domains/product/server/repo/unattended-product-research";
import { publicProductResearchService } from "~/domains/product/server/service/public-product-research";
import { authorizePurchaseAgent } from "~/domains/purchase-import/server/repo/purchase-agent-workerd.fixtures";
import { assertCoordinatorSend } from "~/domains/purchase-import/server/service/execution-transport";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv } from "~/server/cf-env";
import { browserCompanionGrant } from "~/server/db/browser-companion-schema";
import { qualitySnapshot } from "~/server/db/quality-snapshot-schema";
import { expense, product, run } from "~/server/db/schema";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";

import { admitPurchaseGap } from "./admit-purchase-gap";
import { purchaseGapFixture } from "./admit-purchase-gap.fixtures";

const daytime = "2026-08-11T18:00:00Z";
const householdClock = Symbol.for("cubby.test.admission-clock-offset");
const setClock = (instant: string) =>
  Object.assign(globalThis, {
    [householdClock]: Date.parse(instant) - Date.now(),
  });

describe("unattended public Product research", () => {
  const ctx = withTestDb();
  const { household, load, partnerOf, q, setRepairWritesSwitch } =
    purchaseGapFixture(ctx);

  beforeEach(() => {
    setClock(daytime);
    setCfEnv(
      fromPartial<Env>({
        BACKGROUND_QUEUE: {
          send: async () => undefined,
          sendBatch: async () => undefined,
        },
      }),
    );
  });
  afterEach(() => {
    Reflect.deleteProperty(globalThis, householdClock);
    setCfEnv(undefined);
  });

  async function item() {
    const home = await household();
    const order = await home.order("SYN-CATALOG-1", { daysAgo: 730 });
    const good = await insert(ctx.db, "product", {
      name: "Synthetic Trail Kettle",
      color: "Steel",
    });
    const line = await insert(ctx.db, "expense", {
      purchaseId: order.id,
      productId: good.id,
      name: "Synthetic original item",
      date: order.date,
      lineBasis: "item_line",
      lineKind: "principal",
      costType: "materials",
      trade: "other",
    });
    await authorizePurchaseAgent(ctx.db, ctx.actor.userId);
    return { home, good, line };
  }

  it("admits a newly itemized older order and fences hosted search on the browser grant", async () => {
    const { home, good } = await item();
    const peer = await partnerOf(home);
    await setRepairWritesSwitch(
      ctx.db,
      { enabled: true, unattended: true },
      peer.party.id,
    );
    await authorizePurchaseAgent(ctx.db, peer.primary.member.userId);
    expect(
      await nextUnattendedProductResearch(ctx.db, peer.primary.member),
    ).toBeNull();
    const calls = await Promise.all([
      admitPurchaseGap(ctx.db, home.primary),
      admitPurchaseGap(ctx.db, home.primary),
    ]);
    expect(calls.filter(Boolean)).toHaveLength(1);
    const started = await load(calls.find(Boolean) ?? null);
    expect(started.input).toMatchObject({
      kind: "included_product_research",
      targetKind: "product",
      productShortcode: good.shortcode,
      researchGrantId: home.primary.grantId,
      allowedOrigins: [],
      initialUrl: null,
    });
    expect(started.input).not.toHaveProperty("targetGrantId");
    await expect(
      assertCoordinatorSend(ctx.db, started.id, "paid"),
    ).rejects.toThrow("only allows included");
    await expect(
      assertCoordinatorSend(ctx.db, started.id, "included_search"),
    ).resolves.toBeUndefined();
    const generation = started.dispatchEventId;
    if (!generation) throw new Error("Expected the scheduled Run generation");
    const service = publicProductResearchService(
      publicProductResearchHost(ctx.db, started.id, async () => {}),
    );
    const call = {
      generation,
      focus: "listing",
      callId: "synthetic-listing",
    } as const;
    const reserved = await service.reserve(call);
    expect(reserved).toMatchObject({
      kind: "reserved",
      terms: { name: "Synthetic Trail Kettle", color: "Steel" },
    });
    if (reserved.kind !== "reserved") throw new Error("Expected a reservation");
    await setRepairWritesSwitch(ctx.db, { enabled: true, unattended: false });
    await expect(
      assertCoordinatorSend(ctx.db, started.id, "included_search"),
    ).rejects.toThrow("access or evidence changed");
    expect(
      await service.verify({
        ...call,
        revision: reserved.revision,
        sources: [],
      }),
    ).toEqual({ status: "unverified", reason: "stale_target" });
    await setRepairWritesSwitch(ctx.db, { enabled: true, unattended: true });
    await q()
      .update(browserCompanionGrant)
      .set({ revokedAt: new Date() })
      .where(eq(browserCompanionGrant.id, home.primary.grantId));
    await expect(
      assertCoordinatorSend(ctx.db, started.id, "included_search"),
    ).rejects.toThrow("access or evidence changed");
  });

  it("uses category-only gaps and spends a Product revision once", async () => {
    const { home, good, line } = await item();
    const qdb = q();
    await qdb
      .update(expense)
      .set({
        createdAt: new Date(Date.now() - 30 * 24 * 60 * 60_000),
      })
      .where(eq(expense.id, line.id));
    await qdb
      .insert(qualitySnapshot)
      .values({
        entityId: good.id,
        kind: "product",
        rulesVersion: storedEntryFor("product").rulesVersion,
        checks: { product_category: "gap" },
      })
      .onConflictDoUpdate({
        target: qualitySnapshot.entityId,
        set: { checks: { product_category: "gap" } },
      });
    setClock("2026-08-11T06:30:00Z");
    expect(await admitPurchaseGap(ctx.db, home.primary)).toBeNull();
    setClock(daytime);
    const started = await load(await admitPurchaseGap(ctx.db, home.primary));
    await qdb
      .update(run)
      .set({ status: "completed", createdAt: new Date(Date.now() - 3_600_000) })
      .where(eq(run.id, started.id));
    expect(await admitPurchaseGap(ctx.db, home.primary)).toBeNull();
    await qdb
      .update(product)
      .set({ color: "Blue" })
      .where(eq(product.id, good.id));
    const changed = await load(await admitPurchaseGap(ctx.db, home.primary));
    expect(changed.clientKey).not.toBe(started.clientKey);
  });
});
