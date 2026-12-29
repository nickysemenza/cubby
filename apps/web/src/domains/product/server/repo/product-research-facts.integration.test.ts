import { fromPartial } from "@total-typescript/shoehorn";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { authorizePurchaseAgent } from "~/domains/purchase-import/server/repo/purchase-agent-workerd.fixtures";
import { admitPurchaseGap } from "~/domains/retailer-capture/server/operations/admit-purchase-gap";
import { purchaseGapFixture } from "~/domains/retailer-capture/server/operations/admit-purchase-gap.fixtures";
import { readRunRepairWrites } from "~/domains/retailer-capture/server/repo/repair-writes";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { appendDecisions } from "~/server/ai/fields/repo/append-decisions";
import { recordScopeKey } from "~/server/ai/fields/repo/provenance-keys";
import { setCfEnv } from "~/server/cf-env";
import { withTransaction } from "~/server/db/helpers/core";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  auditLog,
  entityExternalId,
  externalSource,
  product,
  run as runTable,
} from "~/server/db/schema";

import { publicProductResearchService } from "../service/public-product-research";
import { updateProduct } from "./crud";
import {
  applyProductResearchFacts,
  lockProductResearchTarget,
  undoProductResearchFact,
  type ProvenProductResearchFact,
} from "./product-research-facts";
import { publicProductResearchHost } from "./public-product-research";
import { nextUnattendedProductResearch } from "./unattended-product-research";

const publicUrl = "https://maker.example/synthetic/kettle";
const proof = {
  proof: "exact_variant",
  sourceUrl: publicUrl,
  observedAt: "2026-08-11T18:00:00.000Z",
} as const;
const model = {
  ...proof,
  field: "model",
  value: "T-240",
  excerpt: "Model: T-240",
} as const;
const size = {
  ...proof,
  field: "size",
  value: "1.5 L",
  excerpt: "Size: 1.5 L",
} as const;
const color = {
  ...proof,
  field: "color",
  value: "Slate",
  excerpt: "Color: Slate",
} as const;
const sku = {
  ...proof,
  field: "identifier",
  value: {
    source: "synthetic-catalog",
    kind: "retailer_sku",
    externalId: "001-AB",
  },
  excerpt: "Retailer SKU: 001-AB",
} as const;

describe("applying Product research facts", () => {
  const ctx = withTestDb();
  const q = () => repositoryQueries(ctx.db);

  async function seed() {
    const party = await insert(ctx.db, "ledgerParty", {
      kind: "member",
      userId: ctx.actor.userId,
      name: "Synthetic member",
    });
    const row = await insert(ctx.db, "product", {
      name: "Synthetic Trail Kettle",
    });
    const maker = await insert(ctx.db, "vendor", { name: "Synthetic Maker" });
    const category = await insert(ctx.db, "productCategory", {
      name: "Synthetic kettles",
    });
    const generation = crypto.randomUUID();
    const run = await insert(ctx.db, "run", {
      purpose: "product_enrichment",
      input: { kind: "product_capture_research", productId: row.id },
      status: "running",
      trigger: "scheduled",
      cause: "scheduled",
      dispatchEventId: generation,
      actorName: party.name,
      actorEmail: "member@example.test",
      actorUserId: ctx.actor.userId,
      actorLedgerPartyShortcode: party.shortcode,
      actorLedgerPartyName: party.name,
      actorLedgerPartyKind: party.kind,
      ledgerPartyId: party.id,
    });
    const member = { userId: ctx.actor.userId, ledgerPartyId: party.id };
    await q()
      .insert(externalSource)
      .values({ slug: sku.value.source, label: "Synthetic issuer" })
      .onConflictDoNothing();
    const read = () =>
      q()
        .select()
        .from(product)
        .where(eq(product.id, row.id))
        .then(([current]) => current);
    const apply = (
      facts: readonly ProvenProductResearchFact[],
      options?: { expectedRevision?: string; failAfterWrite?: boolean },
    ) =>
      withMoneyLock(ctx.db, (db) =>
        withTransaction(db, async (tx) => {
          const target = await lockProductResearchTarget(tx, row.id);
          if (!target) throw new Error("Missing Product");
          const result = await applyProductResearchFacts(tx, {
            runId: run.id,
            generation,
            member,
            target,
            expectedRevision: options?.expectedRevision ?? target.revision,
            facts,
            source: "capture",
            sourceRef: "synthetic-browser-command",
          });
          if (options?.failAfterWrite) throw new Error("Abort before commit");
          return result;
        }),
      );
    const undo = (receiptRef: string) =>
      undoProductResearchFact(ctx.db, ctx.actor, party.id, {
        productShortcode: row.shortcode,
        receiptRef,
      });
    const ids = () =>
      q()
        .select()
        .from(entityExternalId)
        .where(eq(entityExternalId.entityId, row.id));
    return { row, maker, category, run, read, apply, undo, ids };
  }

  it("rejects a different Capture target and historical enrichment Runs", async () => {
    const f = await seed();
    for (const input of [
      { kind: "product_capture_research", productId: crypto.randomUUID() },
      { kind: "historical", productId: f.row.id },
    ]) {
      await q()
        .update(runTable)
        .set({ input })
        .where(eq(runTable.id, f.run.id));
      expect(await f.apply([model])).toBeNull();
    }
    expect((await f.read())?.model).toBeNull();
  });

  it("writes independent family and exact-variant facts with one sourced receipt each", async () => {
    const f = await seed();
    const facts = await f.apply([
      {
        ...proof,
        field: "brand",
        proof: "product_family",
        value: f.maker.name,
        excerpt: `Brand: ${f.maker.name}`,
      },
      {
        ...proof,
        field: "category",
        proof: "product_family",
        value: f.category.name,
        excerpt: `Category: ${f.category.name}`,
      },
      model,
      size,
      color,
      sku,
    ]);
    expect(facts?.map(({ field }) => field)).toEqual([
      "brand",
      "category",
      "model",
      "size",
      "color",
      "identifier",
    ]);
    expect(await f.read()).toMatchObject({
      brandId: f.maker.id,
      categoryId: f.category.id,
      model: model.value,
      size: size.value,
      color: color.value,
    });
    expect(await f.ids()).toMatchObject([
      { externalId: sku.value.externalId, deletedAt: null },
    ]);
    const receipts = await readRunRepairWrites(
      ctx.db,
      f.run.id,
      ctx.actor.userId,
    );
    expect(receipts).toHaveLength(6);
    expect(receipts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          field: "brand",
          value: f.maker.name,
          sourceUrl: publicUrl,
          observedAt: proof.observedAt,
          evidenceHash: expect.stringMatching(/^[a-f0-9]{64}$/u),
          undone: false,
        }),
      ]),
    );
    expect(new Set(receipts.map(({ receiptRef }) => receiptRef)).size).toBe(6);
    for (const fact of facts ?? []) {
      await expect(f.undo(fact.receiptRef)).resolves.toEqual({
        replayed: false,
      });
      await expect(f.undo(fact.receiptRef)).resolves.toEqual({
        replayed: true,
      });
    }
    expect(await f.read()).toMatchObject({
      brandId: null,
      categoryId: null,
      model: null,
      size: null,
      color: null,
    });
    expect(await f.ids()).toMatchObject([
      { externalId: sku.value.externalId, deletedAt: expect.any(Date) },
    ]);
    expect(await f.apply([model, size, color, sku])).toEqual([]);
    expect(await readRunRepairWrites(ctx.db, f.run.id)).toEqual(
      expect.arrayContaining(
        (facts ?? []).map(({ receiptRef }) =>
          expect.objectContaining({ receiptRef, undone: true }),
        ),
      ),
    );
  });

  it("holds conflicts, member vetoes, populated fields, and unproven variant attributes", async () => {
    const f = await seed();
    await updateProduct(ctx.db, f.row.id, { color: "Member Blue" }, ctx.actor);
    await appendDecisions(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        subject: recordScopeKey("product", f.row.id),
        field: "size",
        kind: "none",
      },
    ]);
    expect(
      await f.apply([
        model,
        { ...model, value: "T-909", excerpt: "Model: T-909" },
        size,
        color,
        { ...size, proof: "product_family" },
        { ...model, value: "345", excerpt: "Color number: 345" },
      ]),
    ).toEqual([]);
    expect(await f.read()).toMatchObject({
      size: null,
      model: null,
      color: "Member Blue",
    });
  });

  it("keeps other proven facts when an identifier collides", async () => {
    const f = await seed();
    const peer = await insert(ctx.db, "product", {
      name: "Synthetic Peer Kettle",
    });
    await updateProduct(
      ctx.db,
      peer.id,
      {
        externalIds: [{ op: "add", key: sku.value }],
      },
      ctx.actor,
    );
    expect(await f.apply([sku, model])).toMatchObject([{ field: "model" }]);
    expect(await f.ids()).toEqual([]);
    expect(await f.read()).toMatchObject({ model: model.value });
  });

  it("rolls back every field, identifier, audit and receipt when the enclosing attempt rolls back", async () => {
    const f = await seed();
    await expect(
      f.apply([model, size, sku], { failAfterWrite: true }),
    ).rejects.toThrow("Abort before commit");
    expect(await f.read()).toMatchObject({ model: null, size: null });
    expect(await f.ids()).toEqual([]);
    expect(await readRunRepairWrites(ctx.db, f.run.id)).toEqual([]);
    expect(
      await q().select().from(auditLog).where(eq(auditLog.entityId, f.row.id)),
    ).toEqual([]);
  });

  it("rejects stale proof and refuses undo after an intervening field edit even if the value returns", async () => {
    const f = await seed();
    const revision = await withMoneyLock(ctx.db, (db) =>
      withTransaction(
        db,
        async (tx) => (await lockProductResearchTarget(tx, f.row.id))?.revision,
      ),
    );
    expect(revision).toEqual(expect.any(String));
    await updateProduct(ctx.db, f.row.id, { color: "Member Blue" }, ctx.actor);
    expect(await f.apply([model], { expectedRevision: revision })).toBeNull();
    const [saved] = (await f.apply([model])) ?? [];
    expect(saved).toBeDefined();
    await updateProduct(
      ctx.db,
      f.row.id,
      { model: "Member Choice" },
      ctx.actor,
    );
    await updateProduct(ctx.db, f.row.id, { model: model.value }, ctx.actor);
    await expect(f.undo(saved!.receiptRef)).rejects.toThrow(
      "dependencies changed",
    );
    expect(await f.read()).toMatchObject({ model: model.value });
    expect(await readRunRepairWrites(ctx.db, f.run.id)).toMatchObject([
      { undone: false },
    ]);
  });

  it("rejects an inverse when later evidence or an identifier in the same slot depends on it", async () => {
    const f = await seed();
    const [identity, scalar] = (await f.apply([sku, size])) ?? [];
    expect(identity).toBeDefined();
    expect(scalar).toBeDefined();
    await updateProduct(
      ctx.db,
      f.row.id,
      {
        externalIds: [
          { op: "add", key: { ...sku.value, externalId: "001-XY" } },
        ],
      },
      ctx.actor,
    );
    await expect(f.undo(identity!.receiptRef)).rejects.toThrow("slot changed");
    await insert(ctx.db, "expense", {
      name: "Synthetic later linked line",
      productId: f.row.id,
      lineKind: "principal",
      costType: "materials",
      trade: "other",
      date: "2026-08-11",
    });
    await expect(f.undo(scalar!.receiptRef)).rejects.toThrow(
      "dependencies changed",
    );
    expect(await f.read()).toMatchObject({ size: size.value });
    expect(await f.ids()).toHaveLength(2);
  });

  it.each([false, true])(
    "settles a public listing with registered barcode %s",
    async (registered) => {
      const { household, load } = purchaseGapFixture(ctx);
      const clock = Symbol.for("cubby.test.admission-clock-offset");
      Object.assign(globalThis, {
        [clock]: Date.parse(proof.observedAt) - Date.now(),
      });
      setCfEnv(
        fromPartial<Env>({
          BACKGROUND_QUEUE: {
            send: async () => undefined,
            sendBatch: async () => undefined,
          },
        }),
      );
      try {
        const home = await household();
        const order = await home.order("SYN-CATALOG-2", { daysAgo: 730 });
        const name = "Synthetic Trail Kettle";
        const row = await insert(ctx.db, "product", { name });
        const barcode = "00036000291452";
        if (registered)
          await updateProduct(ctx.db, row.id, { barcode }, ctx.actor);
        await insert(ctx.db, "expense", {
          purchaseId: order.id,
          productId: row.id,
          name,
          date: order.date,
          lineBasis: "item_line",
          lineKind: "principal",
          costType: "materials",
          trade: "other",
        });
        await authorizePurchaseAgent(ctx.db, ctx.actor.userId);
        const started = await load(
          await admitPurchaseGap(ctx.db, home.primary),
        );
        const generation = started.dispatchEventId;
        if (!generation) throw new Error("Missing public research dispatch");
        const quote = `${name} · GTIN ${barcode} · ${model.excerpt}`;
        const productData = {
          "@type": "Product",
          name,
          gtin14: barcode,
          mpn: model.value,
        };
        const service = publicProductResearchService(
          publicProductResearchHost(ctx.db, started.id, async () => {}),
          {
            fetcher: async () =>
              new Response(
                `<html><head><script type="application/ld+json">${JSON.stringify(productData)}</script></head><body><main><h1>${quote}</h1><p>A synthetic public product page with manufacturer information and specifications.</p></main></body></html>`,
                { headers: { "content-type": "text/html" } },
              ),
            browser: null,
            egress: null,
          },
        );
        const call = {
          callId: "synthetic-research",
          generation,
          focus: "listing",
        } as const;
        const reserved = await service.reserve(call);
        if (reserved.kind !== "reserved")
          throw new Error("Expected a public reservation");
        const result = await service.verify({
          ...call,
          revision: reserved.revision,
          sources: [
            {
              url: "https://example.com/products/synthetic-kettle",
              title: name,
              quote,
            },
          ],
        });
        const [updated] = await q()
          .select({ model: product.model })
          .from(product)
          .where(eq(product.id, row.id));
        const writes = await readRunRepairWrites(
          ctx.db,
          started.id,
          ctx.actor.userId,
        );
        expect(result).toMatchObject(
          registered
            ? {
                status: "verified",
                facts: [{ field: "model", value: model.value }],
              }
            : {
                status: "unverified",
                preview: { matchBasis: "product_terms" },
              },
        );
        expect(updated?.model).toBe(registered ? model.value : null);
        expect(writes).toMatchObject(
          registered ? [{ kind: "save_product_fact", field: "model" }] : [],
        );
        expect(
          await nextUnattendedProductResearch(ctx.db, home.primary.member),
        ).toBeNull();
        const [saved] = writes;
        const undone = saved
          ? await undoProductResearchFact(ctx.db, ctx.actor, home.party.id, {
              productShortcode: row.shortcode,
              receiptRef: saved.receiptRef,
            })
          : null;
        expect(undone).toEqual(registered ? { replayed: false } : null);
        expect(
          await nextUnattendedProductResearch(ctx.db, home.primary.member),
        ).toBeNull();
      } finally {
        Reflect.deleteProperty(globalThis, clock);
        setCfEnv(undefined);
      }
    },
  );
});
