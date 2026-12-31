import { gardenCropKeys, gardenCropLabel } from "@cubby/schemas/garden-guide";
import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";

import { plantSearch } from "./search-read-plant";
import { gardenCropLabelSql } from "./windows";

describe("plant search crop labels", () => {
  const ctx = withTestDb();

  it("matches gardenCropLabel for every crop key and omits unknown or null keys", async () => {
    const q = getDb(ctx.db);
    for (const key of gardenCropKeys) {
      const { rows } = await q.execute<{ label: string | null }>(
        sql`SELECT ${gardenCropLabelSql(sql`${key}::text`)} AS label`,
      );
      expect({ key, label: rows[0]?.label ?? null }).toEqual({
        key,
        label: gardenCropLabel(key),
      });
    }

    for (const invalid of [null, "unknown-crop"]) {
      const { rows } = await q.execute<{ label: string | null }>(
        sql`SELECT ${gardenCropLabelSql(sql`${invalid}::text`)} AS label`,
      );
      expect(rows[0]?.label ?? null).toBeNull();
    }
  });

  it("uses canonical crop labels in plantSearch.document subtitles", async () => {
    const rauRam = await insertFieldsFixture(ctx.db, "plant", {
      name: "Synthetic herb",
      gardenGuideKey: "rau-ram",
      verdict: "yes",
    });
    const snapBean = await insertFieldsFixture(ctx.db, "plant", {
      name: "Synthetic pole bean",
      gardenGuideKey: "bean-snap",
      verdict: null,
    });
    const chard = await insertFieldsFixture(ctx.db, "plant", {
      name: "Synthetic greens",
      gardenGuideKey: "chard",
      verdict: "no",
    });

    const query = plantSearch.document({
      types: sql`'plant'`,
      requested: undefined,
      bounded: () => sql`TRUE`,
    });
    const { rows } = await getDb(ctx.db).execute<{
      id: string;
      concat_ws: string;
    }>(
      sql`SELECT * FROM (${query}) doc(kind, id, shortcode, name, concat_ws, verdict, aliases, keywords)`,
    );
    const byId = new Map(rows.map((row) => [row.id, row.concat_ws]));
    expect(byId.get(rauRam.id)).toBe("Vietnamese coriander · yes");
    expect(byId.get(snapBean.id)).toBe("Snap bean");
    expect(byId.get(chard.id)).toBe("Swiss chard · no");
  });
});
