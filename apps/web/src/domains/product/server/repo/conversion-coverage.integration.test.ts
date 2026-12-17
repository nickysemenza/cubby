import { fromPartial } from "@total-typescript/shoehorn";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, it, expect } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { withCfEnv } from "~/server/cf-env";
import { getDb } from "~/server/db/helpers/core";
import { productConversionCoverage as coverage } from "~/server/db/schema";
import { renewConversionPage } from "~/server/workflows/derived-computes";

import {
  dueProductConversions,
  writeProductConversionCoverageProjection,
} from "./conversion-coverage";

describe("Conversion renewal", () => {
  const ctx = withTestDb();
  it("renews aged results and preserves a concurrent publication across a full page", async () => {
    const db = getDb(ctx.db);
    const ids = [];
    for (let i = 0; i < 101; i++) {
      const row = await insertFieldsFixture(ctx.db, "product", {
        name: "Synthetic mug " + i,
      });
      ids.push(row.id);
    }
    const item = ids[0]!;
    const base = {
      productId: item,
      coverageTier: "none" as const,
      applicableKinds: [],
      coveredKinds: [],
      islandCount: 0,
      status: "ready" as const,
    };
    await db.delete(coverage);
    await writeProductConversionCoverageProjection(ctx.db, [base]);
    const get = async () =>
      (
        await db.select().from(coverage).where(eq(coverage.productId, item))
      )[0]!;
    const fresh = await get();
    expect(await dueProductConversions(ctx.db, undefined, 102)).not.toContain(
      item,
    );
    await db
      .update(coverage)
      .set({ computedAt: sql`now()-interval '6 days 1 hour'` });
    expect(await dueProductConversions(ctx.db, undefined, 102)).toContain(item);
    await writeProductConversionCoverageProjection(ctx.db, [base]);
    expect((await get()).computedAt.getTime()).toBeGreaterThanOrEqual(
      fresh.computedAt.getTime(),
    );
    await db.update(coverage).set({ computedAt: sql`now()-interval '8 days'` });
    const env = fromPartial<Env>({
      USDA_ACTIVE_RELEASE: "2026-04",
      USDA_RELEASE: { getByName: () => fromPartial({}) },
    });
    const first = await withCfEnv(env, () => renewConversionPage(ctx.db, null));
    expect(first.done).toBe(false);
    const [winner, unavailable] = await dueProductConversions(
      ctx.db,
      undefined,
      2,
    );
    if (!winner || !unavailable) throw Error("Expected two eligible products");
    await writeProductConversionCoverageProjection(ctx.db, [
      { ...base, productId: winner, islandCount: 2 },
      { ...base, productId: unavailable, status: "unavailable" },
    ]);
    if (!first.publish) throw Error("Missing first page");
    await first.publish(ctx.db);
    const last = await withCfEnv(env, () =>
      renewConversionPage(ctx.db, first.cursor),
    );
    expect(last.done).toBe(true);
    if (!last.publish) throw Error("Missing last page");
    await last.publish(ctx.db);
    expect(await dueProductConversions(ctx.db, undefined, 102)).toEqual([
      unavailable,
    ]);
    const rows = await db.select().from(coverage);
    expect(rows).toHaveLength(101);
    expect(rows.find((r) => r.productId === winner)?.islandCount).toBe(2);
  });
});
