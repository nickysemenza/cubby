import { expect, it } from "vite-plus/test";
import { z } from "zod";

import { pagedRead } from "./list-page";

it("resumes an implicit known-ID list at the byte limit without repeating rows", async () => {
  const rows = Array.from({ length: 12 }, (_, index) => ({
    id: `synthetic-${index}`,
    note: "n".repeat(30_000),
  }));
  const output = z.object({
    items: z.array(z.object({ id: z.string(), note: z.string() })),
    meta: z.object({ hasNextPage: z.boolean() }).optional(),
  });
  const input = z.object({
    filters: z.object({ ids: z.array(z.string()) }),
    pagination: z.object({
      pageIndex: z.number().int().min(0).default(0),
      pageSize: z.number().int().min(1).max(500).default(10),
    }),
  });
  const read = pagedRead("entity_read.list", input, output, { fullRows: true });
  if (!read) throw new Error("Expected paged entity list");
  const request = z.looseObject({});
  const response = output.extend({
    pageSize: z.number(),
    nextCursor: z.string().nullable(),
    truncated: z.boolean().optional(),
  });
  const fetch = async (member: unknown) => {
    const { pagination } = input.parse(member);
    const start = pagination.pageIndex * pagination.pageSize;
    const end = start + pagination.pageSize;
    return {
      items: rows.slice(start, end),
      meta: { hasNextPage: end < rows.length },
    };
  };
  const ids = rows.map(({ id }) => id);
  const seen: string[] = [];
  let cursor: string | null = null;
  for (const hasMore of [true, true, true, false]) {
    const args = { filters: { ids }, ...(cursor ? { cursor } : {}) };
    const parsed = request.parse(read.input.parse(args));
    expect(parsed.pageSize).toBeUndefined();
    read.check(parsed);
    const raw = await read.read(parsed, args, fetch);
    expect(Buffer.byteLength(JSON.stringify(raw))).toBeLessThanOrEqual(100_000);
    const result = response.parse(raw);
    expect(result.pageSize).toBe(12);
    expect(result.items).toHaveLength(3);
    expect(result.truncated).toBe(hasMore ? true : undefined);
    cursor = result.nextCursor;
    expect(Boolean(cursor)).toBe(hasMore);
    seen.push(...result.items.map(({ id }) => id));
  }
  expect(seen).toEqual(ids);
});
