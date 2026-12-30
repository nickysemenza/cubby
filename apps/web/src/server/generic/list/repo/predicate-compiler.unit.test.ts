import { and, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { PgDialect } from "drizzle-orm/pg-core";
import { expect, it, vi } from "vite-plus/test";

import { createDatabase } from "~/server/db/database-runtime";
import { expense, planting } from "~/server/db/schema";

import { ListContext } from "./field-compiler";
import {
  declaredFilterPredicates,
  prepareReferenceFilters,
} from "./predicate-compiler";

it("prepares Expense reference filters in one lookup and compares UUIDs on their foreign keys", async () => {
  const firstVendor = "00000000-0000-4000-8000-000000000001";
  const otherVendor = "00000000-0000-4000-8000-000000000002";
  const product = "00000000-0000-4000-8000-000000000003";
  const query = vi.fn(
    async (_config: { text: string }, _values: unknown[]) => ({
      rows: [
        { target: "vendor", code: "VEN-4K7M", id: firstVendor },
        { target: "vendor", code: "VEN-6X2T", id: otherVendor },
        { target: "product", code: "PRD-4K7M", id: product },
      ],
    }),
  );
  const client = drizzle({ client: { query } as never });
  const db = createDatabase(() => ({
    client,
    withConnection: (fn) => fn(client),
  }));
  const { prepare, reads } = prepareReferenceFilters("expense");
  const filters = {
    vendorId: ["ven-4k7m", "VEN-6X2T"],
    purchaseIdExclude: ["VEN-8R2T"],
    productId: ["PRD-4K7M"],
  };
  expect(reads({})).toBe(false);
  const resolve = await prepare.load(db, filters);
  expect(query).toHaveBeenCalledTimes(1);
  const call = query.mock.calls[0];
  if (!call) throw new Error("Expected one reference filter query");
  const [statement, codes] = call;
  expect(statement.text).toContain('FROM "Vendor"');
  expect(statement.text).toContain('FROM "Product"');
  expect(
    codes.flatMap((value) =>
      Array.isArray(value)
        ? value
        : (String(value).match(/\w+-[A-Z0-9]{4}/g) ?? []),
    ),
  ).toEqual(
    expect.arrayContaining(["VEN-4K7M", "VEN-6X2T", "VEN-8R2T", "PRD-4K7M"]),
  );
  expect(resolve("vendor", ["VEN-8R2T"])).toEqual([]);
  expect(resolve("vendor", ["VEN-9M2P"])).toBeUndefined();

  const compile = (request: object) =>
    new PgDialect().sqlToQuery(
      and(
        ...declaredFilterPredicates("expense", expense, request, {
          context: ListContext.empty,
          derived: {},
          resolveReferenceIds: resolve,
        }),
      )!,
    );
  const { sql, params } = compile(filters);
  expect(sql).toContain('JOIN "Purchase"');
  expect(sql).toContain('lf1."deletedAt" IS NULL');
  expect(sql).toContain('lf1."vendorId" = ANY($');
  expect(sql).toContain('"Expense"."productId" = $');
  expect(sql).not.toContain('"Vendor"');
  expect(params).toContain(`{${firstVendor},${otherVendor}}`);
  expect(params).toContain(product);
  expect(compile({ vendorId: ["VEN-8R2T"] }).sql).toBe("false");
});

it("excludes intervals without a start from a lower-only overlap filter", () => {
  const start = sql`planting_start`;
  const end = sql`planting_end`;
  const condition = and(
    ...declaredFilterPredicates(
      "planting",
      planting,
      { activeFrom: "2026-05-01" },
      {
        context: ListContext.empty,
        derived: { activeSpan: [start, end] },
      },
    ),
  );
  const query = new PgDialect().sqlToQuery(condition!);
  expect(query.sql).toContain("(planting_start) IS NOT NULL");
  expect(query.sql).toContain(
    "((planting_end) IS NULL OR (planting_end) >= $1::date)",
  );
  expect(query.params).toEqual(["2026-05-01"]);
});
