import { entitySchema } from "@cubby/schemas/entity-core";
import type { ProductId } from "@cubby/schemas/identifiers";
import { and, eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { createInventoryEntry } from "~/domains/inventory/server/repo/crud";
import {
  buildProductCandidatePairsSql,
  productDuplicateDetector,
  productDuplicateType,
} from "~/domains/product/server/repo/duplicates";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  entityExternalId,
  externalSource,
  needsYouQuestion,
  product,
} from "~/server/db/schema";
import {
  keepSeparateDuplicates,
  mergeDuplicates,
} from "~/server/generic/duplicates/answer";
import { canonicalPairKey } from "~/server/generic/duplicates/core";
import { readLikelyDuplicatesList } from "~/server/generic/duplicates/read";
import {
  createDuplicateTypeRegistry,
  type AnyDuplicateTypeEntry,
} from "~/server/generic/duplicates/registry";
import {
  sweepDuplicateTypePage,
  sweepRegisteredDuplicatesPage,
  type DuplicateBudgetHitReport,
  type DuplicateSweepCursorState,
} from "~/server/generic/duplicates/runner";
import { LIKELY_DUPLICATES_CLUSTER_KEY } from "~/server/generic/duplicates/storage";
import { runUndoMerge } from "~/server/generic/merge/operations/merge-undo.server";

// Synthetic check-digit-valid GTIN-14.
const SYNTHETIC_GTIN = "00036000291452";

describe("Product duplicate detector & Likely duplicates lifecycle (Postgres integration)", () => {
  const ctx = withTestDb();

  async function createMember() {
    const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Household Member",
      kind: "member",
    });
    return { party, actor: ctx.actor };
  }

  async function ensureExternalSources(slugs: readonly string[]) {
    for (const slug of slugs) {
      await getDb(ctx.db)
        .insert(externalSource)
        .values({ slug, label: `Synthetic ${slug}`, issuer: slug === "gtin" })
        .onConflictDoNothing();
    }
  }

  it("lists a real duplicate pair with compare facts, merges it, undoes it, and does not relist it; excludes size/variant pairs", async () => {
    const { party, actor } = await createMember();
    await ensureExternalSources(["gtin", "upcitemdb"]);

    const registry = createDuplicateTypeRegistry([productDuplicateType]);
    const brand = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Trail Gear",
    });

    // 1. Real duplicate pair sharing a verified GTIN-14 across two sources.
    const keepProduct = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Titanium Kettle",
      brandId: brand.id,
      model: "TK-900",
      size: "900 ml",
      color: "Silver",
    });
    const donorProduct = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Titanium Camp Kettle",
      brandId: brand.id,
      model: "TK900",
    });
    await getDb(ctx.db)
      .insert(entityExternalId)
      .values([
        {
          entityKind: "product",
          entityId: keepProduct.id,
          source: "gtin",
          kind: "gtin_14",
          externalId: SYNTHETIC_GTIN,
          isPrimary: true,
        },
        {
          entityKind: "product",
          entityId: donorProduct.id,
          source: "upcitemdb",
          kind: "gtin_14",
          externalId: SYNTHETIC_GTIN,
          isPrimary: true,
        },
      ]);

    const purchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: brand.id,
      date: "2026-03-10",
      statedTotal: 4_500n,
    });
    await insertFieldsFixture(ctx.db, "expense", {
      purchaseId: purchase.id,
      productId: keepProduct.id,
      name: "Synthetic Titanium Kettle",
      cost: 4_500n,
      date: "2026-03-10",
      costType: "tools",
      trade: "building",
      lineBasis: "item_line",
      lineKind: "principal",
      economicRole: "vendor",
    });

    // 2. Size/variant pair with same brand + model -> NOT a duplicate (not even possible).
    const sizeSmall = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Merino Shirt",
      brandId: brand.id,
      model: "MS-100",
      size: "S",
      color: "Navy",
    });
    const sizeLarge = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Merino Shirt",
      brandId: brand.id,
      model: "MS-100",
      size: "L",
      color: "Navy",
    });

    // 3. Name-similarity-only pair -> never listed.
    const simA = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Merino Hiking Socks",
      brandId: brand.id,
    });
    const simB = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Merino Hiking",
      brandId: brand.id,
    });

    const swept = await sweepDuplicateTypePage(ctx.db, productDuplicateType);
    expect(swept.opened).toBe(1);

    const listed = await readLikelyDuplicatesList(ctx.db, registry);
    expect(listed.totalCount).toBe(1);
    expect(listed.possibleCount).toBe(0);

    const group = listed.groups.find((g) => g.entity === "product")!;
    expect(group.label).toBe("Products");
    expect(group.isMergeAvailable).toBe(true);
    expect(group.rows).toHaveLength(1);
    expect(group.possibleRows).toHaveLength(0);

    // Size/variant pair never appears in rows or possibleRows.
    const allListedShortcodes = [...group.rows, ...group.possibleRows].flatMap(
      (r) => r.members.map((m) => m.id),
    );
    expect(allListedShortcodes).not.toContain(sizeSmall.shortcode);
    expect(allListedShortcodes).not.toContain(sizeLarge.shortcode);

    expect(allListedShortcodes).not.toContain(simA.shortcode);
    expect(allListedShortcodes).not.toContain(simB.shortcode);

    // Real duplicate row carries brand, size/variant, identifiers, purchase count.
    const row = group.rows[0]!;
    expect(row.rank).toBe("proof");
    expect(row.defaultKeepId).toBe(keepProduct.shortcode);
    expect(row.evidence.map((e) => e.code)).toContain("product_shared_gtin");
    const keepMember = row.members.find((m) => m.id === keepProduct.shortcode)!;
    expect(keepMember.facts).toEqual([
      { key: "brand", label: "Brand", value: "Synthetic Trail Gear" },
      {
        key: "variant",
        label: "Size / variant",
        value: "900 ml · Silver · TK-900",
      },
      { key: "identifiers", label: "Identifiers", value: "GTIN 036000291452" },
      { key: "purchaseCount", label: "Purchases", value: "1 purchase" },
    ]);

    // Merge through shared `mergeDuplicates`.
    const merged = await mergeDuplicates(ctx.db, registry, actor, party.id, {
      rows: [{ questionId: row.id, keepId: keepProduct.shortcode }],
    });
    expect(merged.skipped).toEqual([]);
    expect(merged.merged).toHaveLength(1);
    const mergedItem = merged.merged[0]!;
    expect(mergedItem.survivor).toEqual({
      entity: "product",
      id: keepProduct.shortcode,
      label: "Synthetic Titanium Kettle",
    });

    const [donorAfterMerge] = await getDb(ctx.db)
      .select({ deletedAt: product.deletedAt })
      .from(product)
      .where(eq(product.id, donorProduct.id));
    expect(donorAfterMerge!.deletedAt).not.toBeNull();

    // Undo via generic `runUndoMerge`.
    const undone = await runUndoMerge(
      ctx.db,
      {
        entity: "product",
        id: mergedItem.survivor.id,
        receiptId: mergedItem.receiptId,
      },
      actor,
    );
    expect(undone.status).toBe("undone");

    const liveAfterUndo = await getDb(ctx.db)
      .select({ id: product.id, deletedAt: product.deletedAt })
      .from(product)
      .where(
        sql`${product.id} IN (${keepProduct.id}::uuid, ${donorProduct.id}::uuid)`,
      );
    expect(liveAfterUndo).toHaveLength(2);
    expect(liveAfterUndo.every((r) => r.deletedAt === null)).toBe(true);

    // Re-sweeping and re-reading must NOT relist the undone pair.
    const resweep = await sweepDuplicateTypePage(ctx.db, productDuplicateType);
    expect(resweep.opened).toBe(0);
    expect(resweep.reopened).toBe(0);

    const listedAfterUndo = await readLikelyDuplicatesList(ctx.db, registry);
    expect(listedAfterUndo.totalCount).toBe(0);
    const remainingIds = listedAfterUndo.groups
      .flatMap((g) => [...g.rows, ...g.possibleRows])
      .flatMap((r) => r.members.map((m) => m.id));
    expect(remainingIds).not.toContain(keepProduct.shortcode);
    expect(remainingIds).not.toContain(donorProduct.shortcode);
  });

  it("keeps separate pairs suppressed across re-sweeps and surfaces Product merge refusals as skipped rows", async () => {
    const { party, actor } = await createMember();
    const registry = createDuplicateTypeRegistry([productDuplicateType]);
    const brand = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Workshop",
    });

    // Pair 1: keep separate.
    const sepA = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Brass Clamp",
      brandId: brand.id,
      model: "BC-40",
    });
    const sepB = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Heavy Brass Clamp",
      brandId: brand.id,
      model: "BC40",
    });

    // Pair 2: merge refusal (same location stocked in conflicting units).
    const room = await insertFieldsFixture(ctx.db, "location", {
      name: "Synthetic Garage",
      type: "room",
    });
    const loc = await insertFieldsFixture(ctx.db, "location", {
      name: "Synthetic Shelf",
      type: "shelf",
      parentId: room.id,
    });
    const refA = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Ceramic Wax",
      brandId: brand.id,
      model: "CW-7",
    });
    const refB = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Ceramic Paste Wax",
      brandId: brand.id,
      model: "CW7",
    });
    await createInventoryEntry(
      ctx.db,
      {
        productId: refA.id,
        locationId: loc.id,
        amount: { value: 200, unit: "g" },
      },
      actor,
    );
    await createInventoryEntry(
      ctx.db,
      {
        productId: refB.id,
        locationId: loc.id,
        amount: { value: 2, unit: "each" },
      },
      actor,
    );

    await sweepDuplicateTypePage(ctx.db, productDuplicateType);
    const listed = await readLikelyDuplicatesList(ctx.db, registry);
    const rows = listed.groups[0]!.rows;
    const findRow = (a: string, b: string) =>
      rows.find((r) => {
        const ids = new Set(r.members.map((m) => m.id));
        return ids.has(a) && ids.has(b);
      })!;

    const sepRow = findRow(sepA.shortcode, sepB.shortcode);
    const refRow = findRow(refA.shortcode, refB.shortcode);

    // Keep separate holds across re-sweep even if a name changes.
    const kept = await keepSeparateDuplicates(
      ctx.db,
      registry,
      actor,
      party.id,
      {
        questionIds: [sepRow.id],
      },
    );
    expect(kept.appliedIds).toEqual([sepRow.id]);

    await getDb(ctx.db)
      .update(product)
      .set({ name: "Synthetic Brass Clamp Updated" })
      .where(eq(product.id, sepB.id));
    const afterKeepSweep = await sweepDuplicateTypePage(
      ctx.db,
      productDuplicateType,
    );
    expect(afterKeepSweep.opened).toBe(0);
    expect(afterKeepSweep.reopened).toBe(0);

    // Refused merge returns `merge_failed` with the refusal reason and rolls back.
    const mergeOut = await mergeDuplicates(ctx.db, registry, actor, party.id, {
      rows: [{ questionId: refRow.id, keepId: refA.shortcode }],
    });
    expect(mergeOut.merged).toEqual([]);
    expect(mergeOut.skipped).toEqual([
      expect.objectContaining({
        questionId: refRow.id,
        reason: "merge_failed",
        detail: expect.stringMatching(/different units/i),
      }),
    ]);

    const refLive = await getDb(ctx.db)
      .select({ id: product.id, deletedAt: product.deletedAt })
      .from(product)
      .where(sql`${product.id} IN (${refA.id}::uuid, ${refB.id}::uuid)`);
    expect(refLive.every((r) => r.deletedAt === null)).toBe(true);
  });

  it("enforces the open-row cap across pages and sweeps", async () => {
    const brand = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Cap Maker",
    });
    for (let i = 1; i <= 4; i += 1) {
      await insertFieldsFixture(ctx.db, "product", {
        name: `Synthetic Cap Device ${i} A`,
        brandId: brand.id,
        model: `CAP-${i}00`,
      });
      await insertFieldsFixture(ctx.db, "product", {
        name: `Synthetic Cap Device ${i} B`,
        brandId: brand.id,
        model: `CAP${i}00`,
      });
    }

    const cappedType: AnyDuplicateTypeEntry = {
      ...productDuplicateType,
      volumeBudget: 2,
    };
    const registry = createDuplicateTypeRegistry([cappedType]);

    async function runFullSweep() {
      const reports: DuplicateBudgetHitReport[] = [];
      let cursor: DuplicateSweepCursorState | null = null;
      let opened = 0;
      let pages = 0;
      do {
        const step = await sweepRegisteredDuplicatesPage(ctx.db, registry, {
          cursor,
          limit: 2,
          onBudgetHit: (report) => reports.push(report),
        });
        pages += 1;
        opened += step.page?.opened ?? 0;
        cursor = step.nextCursor;
      } while (cursor !== null && pages < 30);
      return { opened, pages, reports };
    }

    const sweep1 = await runFullSweep();
    expect(sweep1.pages).toBeGreaterThan(2);
    expect(sweep1.opened).toBe(2);
    expect(sweep1.reports).toHaveLength(1);
    expect(sweep1.reports[0]).toMatchObject({
      entity: "product",
      volumeBudget: 2,
      openCount: 2,
    });

    const sweep2 = await runFullSweep();
    expect(sweep2.opened).toBe(0);
    expect(sweep2.reports).toHaveLength(1);

    const openRows = await getDb(ctx.db)
      .select({ id: needsYouQuestion.id })
      .from(needsYouQuestion)
      .where(
        and(
          eq(needsYouQuestion.clusterKey, LIKELY_DUPLICATES_CLUSTER_KEY),
          eq(needsYouQuestion.primaryEntity, "product"),
          eq(needsYouQuestion.status, "open"),
        ),
      );
    expect(openRows).toHaveLength(2);
  });

  it("stays set-based and bounded across 3,000 synthetic Products without pair blowup", async () => {
    const tStart = Date.now();
    const bigBrand = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Mega Catalog",
    });

    // Bulk-insert 3,000 unique synthetic Products (1,000 under one big brand
    // sharing common words + 2,000 unbranded) directly in Postgres.
    await getDb(ctx.db).execute(sql`
      WITH rows AS MATERIALIZED (
        SELECT
          g,
          gen_random_uuid() AS id,
          'PRD-SC' || lpad(g::text, 4, '0') AS shortcode
        FROM generate_series(1, 3000) AS g
      ),
      inserted_entities AS (
        INSERT INTO "Entity" (id, kind, shortcode)
        SELECT id, ${entitySchema.enum.product}, shortcode FROM rows
        RETURNING id
      )
      INSERT INTO "Product" (id, shortcode, name, "brandId", aliases, tags, attributes, "createdAt", "updatedAt")
      SELECT
        r.id,
        r.shortcode,
        CASE
          WHEN r.g <= 1000 THEN 'Synthetic Mega Catalog Gadget Number ' || r.g::text || ' Tok' || r.g::text
          ELSE 'Synthetic Bulk Item ' || r.g::text || ' Unique' || r.g::text
        END,
        CASE WHEN r.g <= 1000 THEN ${bigBrand.id}::uuid ELSE NULL END,
        ARRAY[]::text[],
        ARRAY[]::text[],
        '{}'::jsonb,
        now(),
        now()
      FROM rows r
      JOIN inserted_entities ie ON ie.id = r.id
    `);
    const tInsert = Date.now() - tStart;

    // Seed 2 real duplicate pairs and 1 size-variant pair among the 3,000 rows.
    const dupA = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Gooseneck Pour Kettle",
      brandId: bigBrand.id,
      model: "GPK-77",
    });
    const dupB = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Gooseneck Kettle",
      brandId: bigBrand.id,
      model: "GPK77",
    });
    const exactA = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Ceramic Dripper",
      brandId: bigBrand.id,
    });
    const exactB = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Mega Catalog Synthetic Ceramic Dripper",
      brandId: null,
    });
    const varA = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Camp Mug",
      brandId: bigBrand.id,
      model: "CM-10",
      size: "12 oz",
    });
    const varB = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Camp Mug",
      brandId: bigBrand.id,
      model: "CM-10",
      size: "16 oz",
    });

    // Verify SQL candidate query stays tiny on a targeted anchor batch.
    const t0 = Date.now();
    const sqlPairs = await getDb(ctx.db).execute<{
      left_id: string;
      right_id: string;
    }>(buildProductCandidatePairsSql([dupA.id, exactA.id, varA.id], false));
    const tSql = Date.now() - t0;
    expect(sqlPairs.rows.length).toBeLessThanOrEqual(5);
    expect(tSql).toBeLessThan(5_000);

    // Full keyset sweep across all 3,006 Products with page size 500.
    const seenKeys = new Set<string>();
    let afterId: ProductId | null = null;
    let pages = 0;
    const started = Date.now();
    do {
      const page = await productDuplicateDetector.detect(ctx.db, {
        kind: "sweep",
        afterId,
        limit: 500,
      });
      pages += 1;
      for (const item of page.results) {
        expect(seenKeys.has(item.key)).toBe(false);
        seenKeys.add(item.key);
      }
      afterId = page.nextCursor?.afterId ?? null;
    } while (afterId !== null && pages < 20);
    const elapsedMs = Date.now() - started;

    expect(pages).toBe(7);
    expect(tInsert).toBeLessThan(15_000);
    expect(elapsedMs).toBeLessThan(15_000);
    expect(seenKeys.has(canonicalPairKey("product", dupA.id, dupB.id))).toBe(
      true,
    );
    expect(
      seenKeys.has(canonicalPairKey("product", exactA.id, exactB.id)),
    ).toBe(true);
    expect(seenKeys.has(canonicalPairKey("product", varA.id, varB.id))).toBe(
      false,
    );
    expect(seenKeys.size).toBe(2);
  });
});
