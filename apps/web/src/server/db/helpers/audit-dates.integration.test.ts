import { and, eq, inArray } from "drizzle-orm";
import { TEST_HOME_ID, withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { auditDateWhereConditions } from "~/server/db/helpers/query";
import { location } from "~/server/db/schema";

describe("audit date filters", () => {
  const ctx = withTestDb();

  it("selects whole household days, not UTC days", async () => {
    // Timestamp columns hold UTC wall time. The household's Sep 1 runs from
    // 07:00Z Sep 1 to 07:00Z Sep 2 (PDT).
    const at = {
      "before household day": "2026-09-01T06:30:00Z",
      "household morning": "2026-09-01T15:00:00Z",
      "household evening": "2026-09-02T03:00:00Z",
      "after household day": "2026-09-02T07:30:00Z",
    };
    const ids = [];
    for (const [name, createdAt] of Object.entries(at)) {
      const row = await insertWithShortcode(ctx.db, "location", {
        name,
        type: "room",
        parentId: TEST_HOME_ID,
      });
      await getDb(ctx.db)
        .update(location)
        .set({ createdAt: new Date(createdAt) })
        .where(eq(location.id, row.id));
      ids.push(row.id);
    }

    const rows = await getDb(ctx.db)
      .select({ name: location.name })
      .from(location)
      .where(
        and(
          inArray(location.id, ids),
          ...auditDateWhereConditions(location, {
            createdFrom: "2026-09-01",
            createdTo: "2026-09-01",
          }),
        ),
      );
    expect(rows.map((row) => row.name).sort()).toEqual([
      "household evening",
      "household morning",
    ]);

    // The last four-digit day has no next day to bound by; it is unbounded.
    const open = await getDb(ctx.db)
      .select({ name: location.name })
      .from(location)
      .where(
        and(
          inArray(location.id, ids),
          ...auditDateWhereConditions(location, {
            createdFrom: "2026-09-02",
            createdTo: "9999-12-31",
          }),
        ),
      );
    expect(open.map((row) => row.name)).toEqual(["after household day"]);
  });
});
