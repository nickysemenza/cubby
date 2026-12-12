import {
  completenessScore,
  type DataCheck,
  dataChecksByEntity,
} from "@cubby/schemas/data-quality";
import type { EntityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import { sql } from "drizzle-orm";
import { TEST_ACTOR, withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { textArrayParam } from "~/server/db/helpers/array-param";
import { unwrapDb } from "~/server/db/helpers/core";
import { product } from "~/server/db/schema";
import { publishQualityFixtures } from "~/server/testing/quality.fixtures";
import {
  createProductFixture,
  listProductsFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import { storedEntryFor } from "./entry";
import { scoreSql } from "./sql";

const page = { pageIndex: 0, pageSize: 50 };
const checks = dataChecksByEntity.product.options;
const assessed: readonly DataCheck[] = [
  "product_name",
  "product_brand",
  "product_external_id",
  "product_category",
  "product_price",
  "product_image",
  "product_cutout",
  "amazon_asin",
  "product_unpurchased",
  "product_nutrition",
  "product_package_size",
];

/** Every product check not_applicable except the named states. */
const snapshot = (
  states: Partial<Record<DataCheck, EntityQualityCheckState>>,
): Record<string, EntityQualityCheckState> =>
  Object.fromEntries(
    checks.map((check) => [check, states[check] ?? "not_applicable"]),
  );
const passing = (picked: readonly DataCheck[]) =>
  Object.fromEntries(picked.map((check) => [check, "pass" as const]));

/**
 * The list sort and the score-band filter read the exact integer the row
 * displays. Synthetic snapshots isolate the ordering rule from check
 * evaluation: a record with fewer gaps but a lower score must rank first.
 */
describe("data quality: numeric score sort and score bands", () => {
  const ctx = withTestDb();

  const seed = async () => {
    const make = (name: string) =>
      createProductFixture(
        ctx.db,
        makeProductInput({ name, model: null, brandId: null }),
        TEST_ACTOR,
      );
    const rows = {
      // 1 pass, 1 gap: score 50, one gap.
      half: await make("DQ score half"),
      // 9 pass, 2 gaps: score 82, two gaps. Gap count alone ranked it first.
      mostly: await make("DQ score mostly"),
      // Every assessed check passes but a diagnostic defect is open: 100, defect.
      defect: await make("DQ score defect"),
      complete: await make("DQ score complete"),
      unassessed: await make("DQ score unassessed"),
    };
    await publishQualityFixtures(ctx.db, "product");
    const states = {
      half: snapshot({ product_name: "pass", product_brand: "gap" }),
      mostly: snapshot({
        ...passing(assessed.slice(0, 9)),
        product_nutrition: "gap",
        product_package_size: "gap",
      }),
      defect: snapshot({ ...passing(assessed), product_orphaned: "gap" }),
      complete: snapshot(passing(assessed)),
      unassessed: snapshot({}),
    } satisfies Record<keyof typeof rows, unknown>;
    for (const [key, row] of Object.entries(rows)) {
      await unwrapDb(ctx.db).execute(sql`
        UPDATE "QualitySnapshot" SET checks = ${JSON.stringify(states[key as keyof typeof rows])}::jsonb
        WHERE "entityId" = ${row.entityId} AND kind = ${"product"}
          AND "rulesVersion" = ${storedEntryFor("product").rulesVersion}`);
    }
    return rows;
  };

  it("stores the score completenessScore displays", async () => {
    const rows = await seed();
    const scores = await unwrapDb(ctx.db).execute<{
      id: string;
      score: number | null;
    }>(sql`SELECT ${product.id} AS id, ${scoreSql("product")} AS score
      FROM ${product} WHERE ${product.id}::text = ANY(${textArrayParam(
        Object.values(rows).map((row) => row.entityId),
      )})`);
    const byId = new Map(scores.rows.map((row) => [row.id, row.score]));
    // Published snapshots: the same integers `completenessScore` returns.
    expect(byId.get(rows.half.entityId)).toBe(completenessScore(1, 1));
    expect(byId.get(rows.half.entityId)).toBe(50);
    expect(byId.get(rows.mostly.entityId)).toBe(completenessScore(9, 2));
    expect(byId.get(rows.mostly.entityId)).toBe(82);
    expect(byId.get(rows.defect.entityId)).toBe(100);
    expect(byId.get(rows.complete.entityId)).toBe(completenessScore(11, 0));
    expect(byId.get(rows.unassessed.entityId)).toBeNull();
  });

  it("sorts defects first, then the lowest score, unassessed last", async () => {
    const rows = await seed();
    const ids = Object.values(rows).map((row) => row.id);
    const order = async (direction: "asc" | "desc") =>
      (
        await listProductsFixture(
          ctx.db,
          { ids },
          [{ orderBy: "dataQuality", direction }],
          page,
        )
      ).data.map((row) => row.id);

    expect(await order("asc")).toEqual([
      rows.defect.id,
      rows.half.id,
      rows.mostly.id,
      rows.complete.id,
      rows.unassessed.id,
    ]);
    expect(await order("desc")).toEqual([
      rows.complete.id,
      rows.defect.id,
      rows.mostly.id,
      rows.half.id,
      rows.unassessed.id,
    ]);
  });

  it("filters by score band; a defect outranks its score", async () => {
    const rows = await seed();
    const ids = Object.values(rows).map((row) => row.id);
    const listed = async (filters: Record<string, unknown>) =>
      new Set(
        (await listProductsFixture(ctx.db, { ids, ...filters }, [], page)).data.map(
          (row) => row.id,
        ),
      );
    expect(await listed({ dataScoreBand: ["defect"] })).toEqual(
      new Set([rows.defect.id]),
    );
    expect(await listed({ dataScoreBand: ["low"] })).toEqual(
      new Set([rows.half.id]),
    );
    expect(await listed({ dataScoreBand: ["partial"] })).toEqual(
      new Set([rows.mostly.id]),
    );
    expect(await listed({ dataScoreBand: ["complete"] })).toEqual(
      new Set([rows.complete.id]),
    );
    expect(await listed({ dataScoreBand: ["low", "partial"] })).toEqual(
      new Set([rows.half.id, rows.mostly.id]),
    );
    // Exclude keeps the unassessed record, like the status filter.
    expect(await listed({ dataScoreExclude: ["defect"] })).toEqual(
      new Set([
        rows.half.id,
        rows.mostly.id,
        rows.complete.id,
        rows.unassessed.id,
      ]),
    );
  });
});
