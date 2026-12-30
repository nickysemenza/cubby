import { expect, it } from "vite-plus/test";
import { z } from "zod";

import { oneOrManyLists, pagedRead } from "./list-page";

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

it("treats includeTotals as unpinned across cursors and only asks on chunk 0", async () => {
  const rows = Array.from({ length: 12 }, (_, index) => ({
    id: `synthetic-${index}`,
    note: "n".repeat(30_000),
  }));
  const output = z.object({
    items: z.array(z.object({ id: z.string(), note: z.string() })),
    meta: z
      .object({
        hasNextPage: z.boolean(),
        sums: z.record(z.string(), z.number()).optional(),
      })
      .optional(),
  });
  const input = z.object({
    filters: z.object({ ids: z.array(z.string()) }),
    includeTotals: z.boolean().optional(),
    pagination: z.object({
      pageIndex: z.number().int().min(0).default(0),
      pageSize: z.number().int().min(1).max(500).default(10),
    }),
  });
  const read = pagedRead("entity_read.list", input, output, { fullRows: true });
  if (!read) throw new Error("Expected paged entity list");
  const request = z.looseObject({});
  const seenTotalsFlags: Array<boolean | undefined> = [];
  const fetch = async (member: unknown) => {
    const parsed = input.parse(member);
    seenTotalsFlags.push(parsed.includeTotals);
    const start = parsed.pagination.pageIndex * parsed.pagination.pageSize;
    const end = start + parsed.pagination.pageSize;
    return {
      items: rows.slice(start, end),
      meta: {
        hasNextPage: end < rows.length,
        ...(parsed.includeTotals ? { sums: { spend: 42 } } : {}),
      },
    };
  };
  const ids = rows.map(({ id }) => id);
  const firstArgs = { filters: { ids }, includeTotals: true };
  const firstParsed = request.parse(read.input.parse(firstArgs));
  read.check(firstParsed);
  const firstRaw = (await read.read(firstParsed, firstArgs, fetch)) as {
    nextCursor: string | null;
    meta?: { sums?: Record<string, number> };
  };
  expect(firstRaw.meta?.sums).toEqual({ spend: 42 });
  expect(firstRaw.nextCursor).toBeTruthy();

  // Page 2 omits includeTotals while reusing the cursor from page 1.
  const secondArgs = { filters: { ids }, cursor: firstRaw.nextCursor };
  const secondParsed = request.parse(read.input.parse(secondArgs));
  expect(() => read.check(secondParsed)).not.toThrow();
  const secondRaw = (await read.read(secondParsed, secondArgs, fetch)) as {
    meta?: { sums?: Record<string, number> };
  };
  expect(secondRaw.meta?.sums).toBeUndefined();
  expect(seenTotalsFlags[0]).toBe(true);
  expect(seenTotalsFlags.slice(1).every((flag) => flag !== true)).toBe(true);
});

it("stops an offset read when a full page explicitly ends", async () => {
  const input = z.object({
    offset: z.number().optional(),
    limit: z.number().max(2),
  });
  const output = z.object({
    items: z.array(z.object({ id: z.string() })),
    nextOffset: z.number().nullable(),
  });
  const read = pagedRead("test.offset", input, output, { fullRows: true });
  if (!read) throw new Error("Expected offset paging");
  const args = { pageSize: 2 };
  const parsed = z.looseObject({}).parse(read.input.parse(args));
  const result = await read.read(parsed, args, async () => ({
    items: [{ id: "first" }, { id: "last" }],
    nextOffset: null,
  }));
  expect(result).toMatchObject({ pageSize: 2, nextCursor: null });
});

it("normalizes union scalar-vs-array keys against the matching branch", () => {
  const input = z.union([
    z.object({
      mode: z.literal("many"),
      tag: z.array(z.string()),
    }),
    z.object({
      mode: z.literal("one"),
      tag: z.string(),
    }),
  ]);
  const lists = oneOrManyLists("query", input);
  expect(lists.normalize({ mode: "one", tag: "single" })).toEqual({
    mode: "one",
    tag: "single",
  });
  expect(lists.normalize({ mode: "many", tag: "single" })).toEqual({
    mode: "many",
    tag: ["single"],
  });
  expect(lists.normalize({ mode: "many", tag: ["a", "b"] })).toEqual({
    mode: "many",
    tag: ["a", "b"],
  });
});
