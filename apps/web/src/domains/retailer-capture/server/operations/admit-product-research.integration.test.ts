import { GTIN_KIND, GTIN_SOURCE } from "@cubby/schemas/external-id";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { publicProductResearchHost } from "~/domains/product/server/repo/public-product-research";
import * as research from "~/domains/product/server/repo/unattended-product-research";
import {
  nextUnattendedProductResearch,
  recordProductResearchEvidenceKey,
} from "~/domains/product/server/repo/unattended-product-research";
import { publicProductResearchService } from "~/domains/product/server/service/public-product-research";
import { researchPublicProduct } from "~/domains/purchase-agent/server/service/product-research";
import {
  agentModelTurn,
  fenceDispatchOnDb,
} from "~/domains/purchase-import/server/operations/agent-services";
import { authorizePurchaseAgent } from "~/domains/purchase-import/server/repo/purchase-agent-workerd.fixtures";
import { assertCoordinatorSend } from "~/domains/purchase-import/server/service/execution-transport";
import { recordProductEvidence } from "~/domains/retailer-capture/server/repo/product-evidence";
import { mutateWorkPriority } from "~/domains/work/server/repo/work-priority";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv } from "~/server/cf-env";
import {
  browserAgentCommand,
  browserCompanionGrant,
} from "~/server/db/browser-companion-schema";
import {
  entityExternalId,
  externalSource,
} from "~/server/db/external-identifier-tables";
import { withTransaction } from "~/server/db/helpers/core";
import { qualitySnapshot } from "~/server/db/quality-snapshot-schema";
import {
  dataExceptionRecord,
  expense,
  expenseAttribution,
  inventoryEntry,
  ledgerParty,
  location,
  product,
  purchase,
  run,
  sourceOrderObservation,
  vendor,
} from "~/server/db/schema";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";

import { admitPurchaseGap } from "./admit-purchase-gap";
import { purchaseGapFixture } from "./admit-purchase-gap.fixtures";
import { captureDepsForDatabase } from "./capture-routes";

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
    vi.restoreAllMocks();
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
    return { home, good, line, order };
  }

  async function complete(id: Awaited<ReturnType<typeof load>>["id"]) {
    await q()
      .update(run)
      .set({ status: "completed", createdAt: new Date(Date.now() - 3_600_000) })
      .where(eq(run.id, id));
  }

  const publishGap = (
    id: Awaited<ReturnType<typeof item>>["good"]["id"],
    check: "product_category" | "product_nutrition",
  ) =>
    q()
      .insert(qualitySnapshot)
      .values({
        entityId: id,
        kind: "product",
        rulesVersion: storedEntryFor("product").rulesVersion,
        checks: { [check]: "gap" },
      })
      .onConflictDoUpdate({
        target: qualitySnapshot.entityId,
        set: { checks: { [check]: "gap" } },
      });

  async function inventoryItem() {
    const home = await household();
    const good = await insert(ctx.db, "product", {
      name: "Synthetic stock kettle",
    });
    const shelf = await insert(ctx.db, "location", {
      name: "Synthetic shelf",
      type: "room",
    });
    await authorizePurchaseAgent(ctx.db, ctx.actor.userId);
    await publishGap(good.id, "product_category");
    const stock = (values: Partial<typeof inventoryEntry.$inferInsert>) =>
      insert(ctx.db, "inventory", {
        productId: good.id,
        locationId: shelf.id,
        amountValue: 1,
        amountUnit: "each",
        ...values,
      });
    async function recordStandaloneAcquisition() {
      const line = await insert(ctx.db, "expense", {
        productId: good.id,
        name: "Synthetic standalone acquisition",
        date: "2026-08-10",
        costType: "materials",
        trade: "other",
        lineBasis: "item_line",
        lineKind: "principal",
      });
      await q().insert(expenseAttribution).values({
        expenseId: line.id,
        role: "beneficiary",
        ledgerPartyId: home.party.id,
        weight: 100,
      });
    }
    return { home, good, shelf, stock, recordStandaloneAcquisition };
  }

  it.each(["member", "household", "inherited"] as const)(
    "admits a public-only Product Run from %s inventory without a Purchase",
    async (owner) => {
      const { home, good, stock, recordStandaloneAcquisition } =
        await inventoryItem();
      if (owner === "inherited") {
        await recordStandaloneAcquisition();
        await stock({ ownershipMode: "inherit" });
      } else {
        await stock({
          ownershipMode: "explicit",
          ownerLedgerPartyId: owner === "member" ? home.party.id : null,
          placement: owner === "household" ? "installed" : "stock",
        });
      }
      expect(await q().$count(purchase)).toBe(0);
      const started = await load(await admitPurchaseGap(ctx.db, home.primary));
      expect(started.input).toMatchObject({
        kind: "included_product_research",
        targetKind: "product",
        productId: good.id,
        allowedOrigins: [],
        initialUrl: null,
      });
      expect(started.input).not.toHaveProperty("targetGrantId");
      expect(await q().$count(browserAgentCommand)).toBe(0);
      await expect(
        assertCoordinatorSend(ctx.db, started.id, "included_search"),
      ).resolves.toBeUndefined();
    },
  );

  it.each([0, 3])(
    "schedules moved-up public Product research before an ordinary purchase after %i priority turns",
    async (starts) => {
      const { home, good, stock } = await inventoryItem();
      await stock({
        ownershipMode: "explicit",
        ownerLedgerPartyId: home.party.id,
      });
      await home.order("SYN-PRIORITY-ORDER");
      await home.payAll();
      expect(
        await admitPurchaseGap(ctx.db, home.primary, undefined, "boosted"),
      ).toBeNull();
      await mutateWorkPriority(ctx.db, ctx.actor, home.party.id, {
        id: parseShortcodeFor("product", good.shortcode),
        check: "product_category",
        intent: "boost",
        reason: "Synthetic priority",
        revision: null,
      });
      for (let i = 0; i < starts; i++)
        await research.recordProductResearchTurn(
          ctx.db,
          home.primary.member,
          "capture",
          true,
        );

      await captureDepsForDatabase(ctx.db).admitPurchaseGap?.(
        home.primary,
        true,
      );
      const [admitted] = await q().select({ input: run.input }).from(run);
      expect(admitted?.input).toMatchObject({
        kind: "included_product_research",
        productId: good.id,
      });
    },
  );

  it("honors newly snoozed public Product work during locked admission", async () => {
    const { home, good, stock } = await inventoryItem();
    await stock({
      ownershipMode: "explicit",
      ownerLedgerPartyId: home.party.id,
    });
    const pick = research.nextUnattendedProductResearch;
    vi.spyOn(research, "nextUnattendedProductResearch").mockImplementationOnce(
      async (...args) => {
        const candidate = await pick(...args);
        expect(candidate?.id).toBe(good.id);
        await mutateWorkPriority(ctx.db, ctx.actor, home.party.id, {
          id: parseShortcodeFor("product", good.shortcode),
          check: "product_category",
          intent: "snooze",
          until: new Date(Date.now() + 86_400_000).toISOString(),
          reason: "Synthetic snooze before claim",
          revision: null,
        });
        return candidate;
      },
    );
    expect(await admitPurchaseGap(ctx.db, home.primary)).toBeNull();
    expect(await q().$count(run)).toBe(0);
  });

  it("admits an unsupported title with a local GTIN only to check its trusted direct listing", async () => {
    const { home, good, stock } = await inventoryItem();
    await stock({
      ownershipMode: "explicit",
      ownerLedgerPartyId: home.party.id,
    });
    await q()
      .update(product)
      .set({ name: "Imaginary Glimmer Kettle" })
      .where(eq(product.id, good.id));
    await q()
      .insert(externalSource)
      .values({ slug: GTIN_SOURCE, label: "GTIN" })
      .onConflictDoNothing();
    await q().insert(entityExternalId).values({
      entityId: good.id,
      entityKind: "product",
      kind: GTIN_KIND,
      source: GTIN_SOURCE,
      externalId: "00036000291452",
      isPrimary: true,
    });
    expect(await admitPurchaseGap(ctx.db, home.primary)).toBeNull();
    const source = "synthetic-direct-catalog";
    await q().insert(externalSource).values({
      slug: source,
      label: "Synthetic catalog",
      vendorId: home.vendor.id,
      issuer: true,
    });
    await q().insert(entityExternalId).values({
      entityId: good.id,
      entityKind: "product",
      kind: "retailer_sku",
      source,
      externalId: "SYN-DIRECT-KETTLE",
      url: "https://store.example/products/synthetic-direct-kettle",
      isPrimary: true,
    });
    const started = await load(await admitPurchaseGap(ctx.db, home.primary));
    const generation = started.dispatchEventId;
    if (!generation) throw new Error("Expected the scheduled Run generation");
    const fetcher = vi.fn(async () => new Response(null, { status: 404 }));
    const ask = vi.fn();
    const service = publicProductResearchService(
      publicProductResearchHost(ctx.db, started.id, async () => {}),
      { fetcher, browser: null, egress: null },
    );
    expect(
      await researchPublicProduct(
        service,
        { generation, focus: "listing", callId: "synthetic-direct" },
        ask,
      ),
    ).toEqual({ status: "unverified", reason: "no_safe_search_terms" });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(ask).not.toHaveBeenCalled();
  });

  it.each([
    "unattributed catalog",
    "unresolved owner",
    "other member",
    "deleted owner",
    "deleted inventory",
    "deleted location",
    "zero inventory",
  ] as const)("holds a Product with %s", async (scenario) => {
    const { home, shelf, stock } = await inventoryItem();
    if (scenario === "unresolved owner")
      await stock({ ownershipMode: "inherit" });
    else if (scenario === "other member" || scenario === "deleted owner") {
      const peer = await partnerOf(home);
      await stock({
        ownershipMode: "explicit",
        ownerLedgerPartyId: peer.party.id,
      });
      if (scenario === "deleted owner")
        await q()
          .update(ledgerParty)
          .set({ deletedAt: new Date() })
          .where(eq(ledgerParty.id, peer.party.id));
    } else if (scenario !== "unattributed catalog") {
      await stock({
        ownershipMode: "explicit",
        ...(scenario === "deleted inventory" && { deletedAt: new Date() }),
        ...(scenario === "zero inventory" && { amountValue: 0 }),
      });
      if (scenario === "deleted location")
        await q()
          .update(location)
          .set({ deletedAt: new Date() })
          .where(eq(location.id, shelf.id));
    }
    expect(await admitPurchaseGap(ctx.db, home.primary)).toBeNull();
  });

  it("fences a reserved inventory search after an explicit transfer", async () => {
    const { home, stock, recordStandaloneAcquisition } = await inventoryItem();
    const peer = await partnerOf(home);
    await recordStandaloneAcquisition();
    const entry = await stock({ ownershipMode: "inherit" });
    const started = await load(await admitPurchaseGap(ctx.db, home.primary));
    const generation = started.dispatchEventId;
    if (!generation) throw new Error("Expected the scheduled Run generation");
    const service = publicProductResearchService(
      publicProductResearchHost(ctx.db, started.id, async () => {}),
    );
    const call = {
      generation,
      focus: "listing",
      callId: "synthetic-stock",
    } as const;
    const reserved = await service.reserve(call);
    if (reserved.kind !== "reserved") throw new Error("Expected a reservation");
    await q()
      .update(inventoryEntry)
      .set({ ownershipMode: "explicit", ownerLedgerPartyId: peer.party.id })
      .where(eq(inventoryEntry.id, entry.id));
    await expect(
      assertCoordinatorSend(ctx.db, started.id, "included_search"),
    ).rejects.toThrow("access or evidence changed");
    const stale = { status: "unverified", reason: "stale_target" };
    expect(await service.reserve(call)).toEqual({
      kind: "settled",
      result: stale,
    });
    expect(
      await service.verify({
        ...call,
        revision: reserved.revision,
        sources: [],
      }),
    ).toEqual(stale);
  });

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
    const send = vi.fn(async (warm: () => boolean) => {
      expect(warm()).toBe(false);
      return new Response("synthetic coordinator response");
    });
    const turn = () =>
      agentModelTurn(
        fromPartial<Env>({
          HYPERDRIVE: fromPartial({ connectionString: ctx.databaseUrl }),
        }),
        { waitUntil: () => {} },
        started.id,
        { generation, request: { id: crypto.randomUUID() } },
        send,
        (db) => fenceDispatchOnDb(db, started.id, "synthetic", generation),
      );
    expect((await turn()).status).toBe(200);
    expect(send).toHaveBeenCalledTimes(1);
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
    expect((await turn()).status).toBe(403);
    expect(send).toHaveBeenCalledTimes(1);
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

  it("prioritizes three new imports and reserves the next turn for backlog", async () => {
    const { home, good: old, line } = await item();
    await q()
      .update(expense)
      .set({
        createdAt: new Date(Date.now() - 30 * 24 * 60 * 60_000),
      })
      .where(eq(expense.id, line.id));
    await q()
      .update(product)
      .set({ kind: "durable" })
      .where(eq(product.id, old.id));
    await publishGap(old.id, "product_category");
    const order = await home.order("SYN-RECENT-ITEMS", { daysAgo: 730 });
    const recent: string[] = [];
    for (let index = 0; index < 4; index++) {
      const target = await insert(ctx.db, "product", {
        name: "Synthetic Trail Kettle",
      });
      recent.push(target.id);
      await insert(ctx.db, "expense", {
        purchaseId: order.id,
        productId: target.id,
        name: "Synthetic item",
        date: order.date,
        lineBasis: "item_line",
        lineKind: "principal",
        costType: "materials",
        trade: "other",
      });
    }
    const starts = [];
    for (let index = 0; index < 5; index++) {
      const started = await load(await admitPurchaseGap(ctx.db, home.primary));
      starts.push((started.input as { productId: string }).productId);
      await complete(started.id);
    }
    expect(starts.slice(0, 3).every((id) => recent.includes(id))).toBe(true);
    expect(starts[3]).toBe(old.id);
    expect(new Set([starts[0], starts[1], starts[2], starts[4]])).toEqual(
      new Set(recent),
    );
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
      .update(product)
      .set({ kind: "durable" })
      .where(eq(product.id, good.id));
    await publishGap(good.id, "product_category");
    setClock("2026-08-11T06:30:00Z");
    expect(await admitPurchaseGap(ctx.db, home.primary)).toBeNull();
    setClock(daytime);
    const started = await load(await admitPurchaseGap(ctx.db, home.primary));
    await complete(started.id);
    expect(await admitPurchaseGap(ctx.db, home.primary)).toBeNull();
    await recordProductEvidence(ctx.db, home.primary.member, {
      productId: good.id,
      vendorId: home.vendor.id,
      url: "https://store.example/products/synthetic-kettle",
      sku: "SYN-AX-10",
    });
    await withTransaction(ctx.db, async (tx) => {
      await tx
        .update(product)
        .set({ model: "AX-10" })
        .where(eq(product.id, good.id));
      await recordProductResearchEvidenceKey(tx, good.id, home.primary.member);
    });
    expect(
      await nextUnattendedProductResearch(ctx.db, home.primary.member, good.id),
    ).toBeNull();
    expect(await admitPurchaseGap(ctx.db, home.primary)).toBeNull();
    await recordProductEvidence(ctx.db, home.primary.member, {
      productId: good.id,
      vendorId: home.vendor.id,
      url: "https://store.example/products/synthetic-kettle?variant=21",
      sku: "SYN-AX-10B",
    });
    const newListing = await load(await admitPurchaseGap(ctx.db, home.primary));
    expect(newListing.clientKey).not.toBe(started.clientKey);
    await complete(newListing.id);
    await qdb
      .update(product)
      .set({ color: "Blue" })
      .where(eq(product.id, good.id));
    const changed = await load(await admitPurchaseGap(ctx.db, home.primary));
    expect(changed.clientKey).not.toBe(newListing.clientKey);
  });

  it("reopens spent terms for new catalog identifiers and verified variant URLs", async () => {
    const { home, good } = await item();
    const admit = () => admitPurchaseGap(ctx.db, home.primary);
    const first = await load(await admit());
    await q()
      .insert(externalSource)
      .values({ slug: "synthetic-shop", label: "Synthetic Catalog" });
    const [identifier] = await q()
      .insert(entityExternalId)
      .values({
        entityId: good.id,
        entityKind: "product",
        source: "synthetic-shop",
        kind: "retailer_sku",
        externalId: "SYN-416",
        url: "https://store.example/products/synthetic-kettle?token=test",
        isPrimary: true,
      })
      .returning({ id: entityExternalId.id });
    if (!identifier) throw new Error("Expected the synthetic identifier");
    const patch = (values: Partial<typeof entityExternalId.$inferInsert>) =>
      q()
        .update(entityExternalId)
        .set(values)
        .where(eq(entityExternalId.id, identifier.id));
    await expect(
      assertCoordinatorSend(ctx.db, first.id, "included_search"),
    ).rejects.toThrow("access or evidence changed");
    await complete(first.id);
    const withSku = await load(await admit());
    expect(withSku.clientKey).not.toBe(first.clientKey);
    await complete(withSku.id);
    await patch({
      url: "https://store.example/products/synthetic-kettle?token=other",
    });
    expect(await admit()).toBeNull();
    const url = "https://store.example/products/synthetic-kettle?variant=21";
    await patch({ url });
    const withUrl = await load(await admit());
    expect(withUrl.clientKey).not.toBe(withSku.clientKey);
    await complete(withUrl.id);
    await patch({ url: url + "#details" });
    expect(await admit()).toBeNull();
    await patch({ url: url.replace("21", "22") });
    const withVariant = await load(await admit());
    expect(withVariant.clientKey).not.toBe(withUrl.clientKey);
    await complete(withVariant.id);
    await q()
      .insert(externalSource)
      .values({ slug: "synthetic-supplier", label: "Synthetic Supplier" });
    await patch({ source: "synthetic-supplier" });
    const withSupplier = await load(await admit());
    expect(withSupplier.clientKey).not.toBe(withVariant.clientKey);
    await complete(withSupplier.id);
    await patch({ externalId: "SYN-417" });
    const withNewCode = await load(await admit());
    expect(withNewCode.clientKey).not.toBe(withSupplier.clientKey);
    await complete(withNewCode.id);
    await patch({ kind: "item_number" });
    const withNewKind = await load(await admit());
    expect(withNewKind.clientKey).not.toBe(withNewCode.clientKey);
  });

  it("keys receipt listings to the observing member and ignores repeat purchases", async () => {
    const { home, good } = await item();
    const peer = await partnerOf(home);
    const admit = () => admitPurchaseGap(ctx.db, home.primary);
    const first = await load(await admit());
    await complete(first.id);
    const listing = {
      productId: good.id,
      vendorId: home.vendor.id,
      url: "https://store.example/products/synthetic-kettle?variant=25",
      sku: "SYN-PRIVATE-LISTING",
    };
    expect(
      await recordProductEvidence(ctx.db, peer.primary.member, listing),
    ).toBe(true);
    expect(await admit()).toBeNull();
    expect(
      await recordProductEvidence(ctx.db, home.primary.member, listing),
    ).toBe(true);
    const afterListing = await load(await admit());
    expect(afterListing.clientKey).not.toBe(first.clientKey);
    expect(afterListing.clientKey).toMatch(/^product-research:[a-f0-9]{64}$/);
    expect(JSON.stringify(afterListing.input)).not.toContain(listing.sku);
    expect(JSON.stringify(afterListing.input)).not.toContain(listing.url);
    await complete(afterListing.id);
    const repeat = await home.order("SYN-CATALOG-REPEAT");
    await insert(ctx.db, "expense", {
      purchaseId: repeat.id,
      productId: good.id,
      name: "Synthetic repeat item",
      date: repeat.date,
      lineBasis: "item_line",
      lineKind: "principal",
      costType: "materials",
      trade: "other",
    });
    expect(
      await recordProductEvidence(ctx.db, home.primary.member, listing),
    ).toBe(false);
    expect(await admit()).toBeNull();
  });

  it("reopens spent research for a newly accepted member-owned listing once", async () => {
    const { home, good } = await item();
    const peer = await partnerOf(home);
    const admit = () => admitPurchaseGap(ctx.db, home.primary);
    const original = await load(await admit());
    await complete(original.id);

    async function acceptLine(
      orderId: string,
      url: string,
      owner = home.party.id,
      unbound = false,
    ) {
      const order = await home.order(orderId);
      const line = await insert(ctx.db, "expense", {
        purchaseId: order.id,
        productId: good.id,
        name: "Synthetic accepted kettle",
        date: order.date,
        lineBasis: "item_line",
        lineKind: "principal",
        costType: "materials",
        trade: "other",
      });
      const binding = {
        lineIndex: 0,
        stableLineId: "synthetic-kettle-line",
        productId: good.id,
        legacyExpenseId: line.id,
      };
      const [saved] = await q()
        .insert(sourceOrderObservation)
        .values({
          ledgerPartyId: owner,
          purchaseId: order.id,
          vendorId: home.vendor.id,
          orderKey: orderId,
          sourceKind: "vendor_export",
          sourceExternalKey: orderId,
          checksum: await sha256Hex(orderId),
          contentFingerprint: await sha256Hex(`receipt:${orderId}`),
          createdAt: new Date("2025-01-01T00:00:00Z"),
          productBindings: unbound ? [] : [binding],
          extraction: {
            status: "ready",
            candidate: {
              orderId,
              orderedAt: order.date,
              merchant: "Synthetic store",
              currency: "USD",
              printedGrandTotal: 20,
              lines: [
                {
                  title: good.name,
                  amount: 20,
                  lineKind: "principal",
                  costType: "materials",
                  sku: "SYN-ACCEPTED-KETTLE",
                  productUrl: url,
                },
              ],
              payments: [],
            },
          },
        })
        .returning({ id: sourceOrderObservation.id });
      if (!saved) throw new Error("Expected the synthetic observation");
      return { id: saved.id, binding };
    }

    const url =
      "https://store.example/products/synthetic-accepted-kettle?variant=357";
    await acceptLine("SYN-ACCEPTED-OTHER", url, peer.party.id);
    expect(await admit()).toBeNull();
    await acceptLine("SYN-ACCEPTED-OWN", url);
    const refreshed = await load(await admit());
    expect(refreshed.clientKey).not.toBe(original.clientKey);
    expect(JSON.stringify(refreshed.input)).not.toContain(
      "SYN-ACCEPTED-KETTLE",
    );
    expect(JSON.stringify(refreshed.input)).not.toContain(url);
    await complete(refreshed.id);
    const historical = await acceptLine(
      "SYN-ACCEPTED-CHANGED",
      url.replace("357", "358"),
      home.party.id,
      true,
    );
    await withTransaction(ctx.db, async (tx) => {
      await tx
        .update(product)
        .set({ model: "AX-10" })
        .where(eq(product.id, good.id));
      await recordProductResearchEvidenceKey(tx, good.id, home.primary.member);
    });
    await acceptLine("SYN-ACCEPTED-REPEAT", url);
    expect(await admit()).toBeNull();
    await q()
      .update(sourceOrderObservation)
      .set({ productBindings: [historical.binding] })
      .where(eq(sourceOrderObservation.id, historical.id));
    const newVariant = await load(await admit());
    expect(newVariant.clientKey).not.toBe(refreshed.clientKey);
    await complete(newVariant.id);
    // An undo consumes the restored catalog revision with both listings.
    await withTransaction(ctx.db, async (tx) => {
      await tx
        .update(product)
        .set({ model: null })
        .where(eq(product.id, good.id));
      await recordProductResearchEvidenceKey(tx, good.id, home.primary.member);
    });
    expect(await admit()).toBeNull();
  });

  it("reopens once for a URL-less issuer receipt and once for its newly proven regional host", async () => {
    const { home, good, line, order } = await item();
    const orderId = "SYN-CATALOG-1";
    const admit = () => admitPurchaseGap(ctx.db, home.primary);
    const original = await load(await admit());
    await complete(original.id);
    await q().insert(externalSource).values({
      slug: "synthetic-store-issuer",
      label: "Synthetic store",
      vendorId: home.vendor.id,
      issuer: true,
    });
    await q()
      .insert(sourceOrderObservation)
      .values({
        ledgerPartyId: home.party.id,
        purchaseId: order.id,
        vendorId: home.vendor.id,
        orderKey: orderId,
        sourceKind: "vendor_export",
        sourceExternalKey: orderId,
        checksum: await sha256Hex("URL-less synthetic receipt"),
        contentFingerprint: await sha256Hex(
          "URL-less synthetic receipt candidate",
        ),
        productBindings: [
          {
            lineIndex: 0,
            stableLineId: "synthetic-kettle-line",
            productId: good.id,
            legacyExpenseId: line.id,
          },
        ],
        extraction: {
          status: "ready",
          candidate: {
            orderId,
            orderedAt: order.date,
            merchant: "Synthetic store",
            currency: "USD",
            printedGrandTotal: 20,
            lines: [
              {
                title: good.name,
                amount: 20,
                lineKind: "principal",
                costType: "materials",
              },
            ],
            payments: [],
          },
        },
      });
    const setTemplate = (orderUrlTemplate: string) =>
      q()
        .update(vendor)
        .set({ orderUrlTemplate })
        .where(eq(vendor.id, home.vendor.id));
    const root = await load(await admit());
    expect(root.clientKey).not.toBe(original.clientKey);
    await complete(root.id);
    expect(await admit()).toBeNull();
    await q()
      .update(vendor)
      .set({ browserDomains: ["store.example", "account.store.example"] })
      .where(eq(vendor.id, home.vendor.id));
    expect(await admit()).toBeNull();
    await setTemplate("https://foreign-store.example/orders/{orderId}");
    expect(await admit()).toBeNull();
    await setTemplate("https://store.example/account/orders/{orderId}");
    expect(await admit()).toBeNull();

    await setTemplate("https://us.store.example/orders/{orderId}");
    const reopened = await load(await admit());
    expect(reopened.clientKey).not.toBe(root.clientKey);
    expect(JSON.stringify(reopened.input)).not.toContain("us.store.example");
    expect(JSON.stringify(reopened.input)).not.toContain(orderId);
    await complete(reopened.id);

    await setTemplate("https://us.store.example/account/orders/{orderId}");
    expect(await admit()).toBeNull();
  });

  it.each([
    "category filled",
    "category waived",
    "recent category waived",
    "nutrition filled",
  ] as const)(
    "fences reservation, hosted spend and completion with stale quality when %s",
    async (change) => {
      const { home, good, line } = await item();
      if (change !== "recent category waived") {
        await q()
          .update(expense)
          .set({ createdAt: new Date(Date.now() - 30 * 24 * 60 * 60_000) })
          .where(eq(expense.id, line.id));
      }
      const needsNutrition = change === "nutrition filled";
      const ingredient = needsNutrition
        ? await insert(ctx.db, "ingredient", {
            name: "Synthetic kettle ingredient",
          })
        : null;
      await q()
        .update(product)
        .set({
          kind: "durable",
          brandId: home.vendor.id,
          model: "AX-10",
          ingredientId: ingredient?.id ?? null,
        })
        .where(eq(product.id, good.id));
      const check = needsNutrition ? "product_nutrition" : "product_category";
      if (change !== "recent category waived") await publishGap(good.id, check);
      const started = await load(await admitPurchaseGap(ctx.db, home.primary));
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
      if (reserved.kind !== "reserved")
        throw new Error("Expected a reservation");

      if (change === "category filled") {
        const category = await insert(ctx.db, "productCategory", {
          name: "Synthetic kettle category",
        });
        await q()
          .update(product)
          .set({ categoryId: category.id })
          .where(eq(product.id, good.id));
      } else if (needsNutrition) {
        await q()
          .update(product)
          .set({ usdaUnavailable: true })
          .where(eq(product.id, good.id));
      } else {
        // Seed the waiver while retaining the preceding published state.
        await q().insert(dataExceptionRecord).values({
          entityId: good.id,
          entityKind: "product",
          check,
          reason: "unavailable",
          note: "Synthetic evidence exception.",
        });
      }

      await expect(
        assertCoordinatorSend(ctx.db, started.id, "included_search"),
      ).rejects.toThrow("access or evidence changed");
      const stale = { status: "unverified", reason: "stale_target" };
      expect(
        await service.reserve({
          ...call,
          focus: "specifications",
          callId: "synthetic-label",
        }),
      ).toEqual({
        kind: "settled",
        result: stale,
      });
      expect(
        await service.verify({
          ...call,
          revision: reserved.revision,
          sources: [],
        }),
      ).toEqual(stale);
    },
  );

  it("discards a fetched citation when its remaining gap closes during the read", async () => {
    const { home, good } = await item();
    await q()
      .update(product)
      .set({ brandId: home.vendor.id, model: "AX-10" })
      .where(eq(product.id, good.id));
    const started = await load(await admitPurchaseGap(ctx.db, home.primary));
    const generation = started.dispatchEventId;
    if (!generation) throw new Error("Expected the scheduled Run generation");
    const fetcher = vi.fn(async () => {
      const category = await insert(ctx.db, "productCategory", {
        name: "Synthetic kettle category",
      });
      await q()
        .update(product)
        .set({ categoryId: category.id })
        .where(eq(product.id, good.id));
      return new Response("<main>Synthetic Trail Kettle AX-10</main>", {
        headers: { "content-type": "text/html" },
      });
    });
    const service = publicProductResearchService(
      publicProductResearchHost(ctx.db, started.id, async () => {}),
      { fetcher, browser: null, egress: null },
    );
    const call = {
      generation,
      focus: "listing",
      callId: "synthetic-citation",
    } as const;
    const reserved = await service.reserve(call);
    if (reserved.kind !== "reserved") throw new Error("Expected a reservation");
    expect(
      await service.verify({
        ...call,
        revision: reserved.revision,
        sources: [
          {
            url: "https://example.com/products/synthetic-kettle",
            title: "Synthetic Trail Kettle",
            quote: "Synthetic Trail Kettle AX-10",
          },
        ],
      }),
    ).toEqual({ status: "unverified", reason: "stale_target" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
