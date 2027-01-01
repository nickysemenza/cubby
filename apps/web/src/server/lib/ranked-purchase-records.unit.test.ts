import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it, vi } from "vite-plus/test";

import { ingredientSellersSummary } from "~/domains/ingredient/server/repo/report-summary";
import { vendorFrequentProductsSummary } from "~/domains/vendor/server/repo/report-summary";
import { createDatabase } from "~/server/db/database-runtime";

it.each([
  {
    report: ingredientSellersSummary,
    source: { entityKind: "ingredient", entityId: "ING-4K7M" },
    viewKey: "vendors",
    target: { entity: "vendor", id: "VEN-4K7M" },
    lines: [{ text: "Last purchase" }],
  },
  {
    report: vendorFrequentProductsSummary,
    source: { entityKind: "vendor", entityId: "VEN-4K7M" },
    viewKey: "relation:products",
    target: { entity: "product", id: "PRD-4K7M" },
    lines: undefined,
  },
])(
  "builds the ranked purchase records for $source.entityKind",
  async ({ report, source, viewKey, target, lines }) => {
    const id = "00000000-0000-4000-8000-000000000001";
    const query = vi
      .fn<(config: { text: string }) => Promise<{ rows: unknown[] }>>()
      .mockResolvedValueOnce({ rows: [[id]] })
      .mockResolvedValueOnce({
        rows: [
          {
            id: target.id,
            name: "Example",
            count: "2",
            total: "4",
            latest: "2026-02-03",
          },
        ],
      });
    const client = drizzle({ client: { query } as never });
    const db = createDatabase(() => ({
      client,
      withConnection: (fn) => fn(client),
    }));

    const [block] = await report(db, source.entityId);
    expect(block).toMatchObject({
      kind: "records",
      totalCount: 4,
      connection: { source, viewKey },
    });
    expect(block?.kind === "records" && block.rows).toStrictEqual([
      {
        ...target,
        title: "Example",
        trailing: "2 purchases",
        time: { kind: "date", value: "2026-02-03" },
        ...(lines ? { lines } : {}),
      },
    ]);
    const statement = query.mock.calls[1]?.[0].text;
    expect(statement).toContain('e."future" = false');
    expect(statement).toContain("ORDER BY count(DISTINCT p.id) DESC");
    expect(statement).toContain("LIMIT 3");
  },
);
