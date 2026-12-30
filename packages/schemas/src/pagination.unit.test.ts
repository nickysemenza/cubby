import { productShortcode } from "@cubby/schemas/values/shortcode";
import {
  resolveRelativeDate,
  UNRESOLVABLE_ENTITY_FILTER,
} from "@cubby/schemas/values/filter";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";
import {
  buildPaginatedResponse,
  listGroupByDimensionsSchema,
  listGroupMarginSchema,
  listGroupSummarySchema,
  createPaginatedResponseSchema,
  createPaginatedResponseSchemaWithContext,
  createSortPaginationFields,
  entityFilter,
  entityFilterList,
  MAX_SORTS,
  normalizeSorts,
  sortPaginationFields,
} from "./pagination";

const sortPaginationCombo = z.object(sortPaginationFields);

it("preserves unresolved membership separately from the known-match count", () => {
  const schema = createPaginatedResponseSchema(z.object({ name: z.string() }));
  const response = buildPaginatedResponse(
    { pageIndex: 0, pageSize: 10 },
    [],
    0,
    { unresolvedCount: 3 },
  );
  expect(schema.parse(response).meta).toEqual({
    pageIndex: 0,
    pageSize: 10,
    totalCount: 0,
    hasNextPage: false,
    unresolvedCount: 3,
  });
  expect(
    schema.safeParse({
      ...response,
      meta: { ...response.meta, unresolvedCount: -1 },
    }).success,
  ).toBe(false);
});

it("withholds incomplete numeric totals while retaining their declared status", () => {
  const response = buildPaginatedResponse(
    { pageIndex: 0, pageSize: 10 },
    [],
    2,
    {
      sums: { valuation: 0, count: 2 },
      incompleteSums: ["valuation"],
      totalLabels: { valuation: "Incomplete · $0.00 known" },
    },
  );
  expect(response.meta.sums).toEqual({ count: 2 });
  expect(response.meta.incompleteSums).toEqual(["valuation"]);
  expect(response.meta.totalLabels).toEqual({
    valuation: "Incomplete · $0.00 known",
  });
});

it("carries ordered full-filter group counts in list metadata", () => {
  const groups = [
    {
      key: JSON.stringify(["category-one"]),
      path: ["category-one"],
      label: "Category one",
      count: 2,
      parentCount: 3,
      fraction: 2 / 3,
      overlapping: false,
    },
    {
      key: JSON.stringify(["category-two"]),
      path: ["category-two"],
      label: "Category two",
      count: 1,
      parentCount: 3,
      fraction: 1 / 3,
      overlapping: false,
    },
  ];
  const response = buildPaginatedResponse(
    { pageIndex: 0, pageSize: 1 },
    [{ name: "one" }],
    3,
    {
      groups,
    },
  );
  const schema = createPaginatedResponseSchema(z.object({ name: z.string() }));
  expect(schema.parse(response).meta.groups).toEqual(groups);
  expect(
    schema.safeParse({
      ...response,
      meta: {
        ...response.meta,
        groups: groups.map((group) => ({ ...group, count: -1 })),
      },
    }).success,
  ).toBe(false);
});

describe("exact entity filters", () => {
  const shortcode = productShortcode;

  it("accepts only the internal fallback without weakening the entity schema", () => {
    expect(entityFilter(shortcode).parse("PRD-4K7M")).toBe("PRD-4K7M");
    expect(entityFilter(shortcode).parse(UNRESOLVABLE_ENTITY_FILTER)).toBe(
      UNRESOLVABLE_ENTITY_FILTER,
    );
    expect(entityFilter(shortcode).safeParse("Milwaukee drill").success).toBe(
      false,
    );
    expect(shortcode.safeParse("Milwaukee drill").success).toBe(false);
  });

  it("accepts the internal fallback as a one-or-many value", () => {
    expect(entityFilterList(shortcode).parse(["PRD-4K7M", "PRD-2ABC"])).toEqual(
      ["PRD-4K7M", "PRD-2ABC"],
    );
    expect(entityFilterList(shortcode).parse(UNRESOLVABLE_ENTITY_FILTER)).toBe(
      UNRESOLVABLE_ENTITY_FILTER,
    );
    expect(
      entityFilterList(shortcode).safeParse(["PRD-4K7M", "Milwaukee drill"])
        .success,
    ).toBe(false);
  });
});

describe("normalizeSorts", () => {
  it("keeps a stack in order", () => {
    const first = { orderBy: "location", direction: "asc" as const };
    const second = { orderBy: "price", direction: "desc" as const };
    expect(normalizeSorts([first, second])).toEqual([first, second]);
  });

  it("dedupes by orderBy, first occurrence wins", () => {
    expect(
      normalizeSorts([
        { orderBy: "name", direction: "asc" },
        { orderBy: "name", direction: "desc" },
        { orderBy: "createdAt", direction: "desc" },
      ]),
    ).toEqual([
      { orderBy: "name", direction: "asc" },
      { orderBy: "createdAt", direction: "desc" },
    ]);
  });

  it("schema accepts only the stack form", () => {
    expect(
      sortPaginationCombo.safeParse({
        sort: { orderBy: "name", direction: "asc" },
      }).success,
    ).toBe(false);
    expect(
      createSortPaginationFields({
        sortableFields: ["name", "createdAt"],
        defaultSort: "name",
      }).sort.safeParse({ orderBy: "name", direction: "asc" }).success,
    ).toBe(false);

    const stacked = sortPaginationCombo.parse({
      sort: [
        { orderBy: "name", direction: "asc" },
        { orderBy: "createdAt", direction: "desc" },
      ],
    });
    expect(stacked.sort).toHaveLength(2);
    expect(sortPaginationCombo.parse({}).sort).toEqual([
      { orderBy: "createdAt", direction: "desc" },
    ]);
  });

  it("caps the stack at MAX_SORTS", () => {
    const sorts = ["a", "b", "c", "d", "e"].map((orderBy) => ({
      orderBy,
      direction: "asc" as const,
    }));
    const result = normalizeSorts(sorts);
    expect(result).toHaveLength(MAX_SORTS);
    expect(result.map((s) => s.orderBy)).toEqual(["a", "b", "c"]);
  });
});

it("preserves paginated transforms once and annotates invalid record errors", () => {
  const schema = createPaginatedResponseSchemaWithContext(
    z.object({
      name: z.string(),
      value: z
        .number()
        .transform((value) => value + 1)
        .pipe(z.number()),
    }),
    "fixture",
  );
  const meta = {
    pageIndex: 0,
    pageSize: 10,
    totalCount: 1,
    hasNextPage: false,
  };
  expect(
    schema.parse({ meta, items: [{ name: "Record", value: 1 }] }).items[0]
      ?.value,
  ).toBe(2);
  const invalid = schema.safeParse({
    meta,
    items: [{ name: "Record", value: "bad" }],
  });
  expect(invalid.success).toBe(false);
  expect(invalid.error?.issues[0]?.message).toContain("fixture");
  expect(invalid.error?.issues[0]?.message).toContain(
    "Invalid input: expected number",
  );
  expect(invalid.error?.issues[0]?.path).toEqual(["items", 0, "value"]);
});

it("validates ordered dimensions with per-dimension buckets and ancestor levels", () => {
  expect(
    listGroupByDimensionsSchema.parse([
      { key: "category", level: 2 },
      { key: "date", bucket: "month" },
    ]),
  ).toHaveLength(2);
  for (const input of [
    "category",
    [{ key: "category" }, { key: "category" }],
    ["a", "b", "c", "d"].map((key) => ({ key })),
    [
      { key: "a" },
      { key: "b" },
      { key: "d1", bucket: "month" },
      { key: "d2", bucket: "day" },
    ],
    [
      { key: "a" },
      { key: "b" },
      { key: "c" },
      { key: "d" },
      { key: "date", bucket: "month" },
    ],
    [{ key: "date", bucket: "hour" }],
  ])
    expect(listGroupByDimensionsSchema.safeParse(input).success).toBe(false);

  expect(
    listGroupByDimensionsSchema.parse([
      { key: "carrierId" },
      { key: "shipmentStatus" },
      { key: "vendorId" },
      { key: "activityDate", bucket: "month" },
    ]),
  ).toHaveLength(4);
  expect(
    listGroupByDimensionsSchema.parse([
      { key: "activityDate", bucket: "week" },
      { key: "carrierId" },
      { key: "shipmentStatus" },
      { key: "vendorId" },
    ]),
  ).toHaveLength(4);
  expect(
    listGroupSummarySchema.parse({
      key: JSON.stringify(["c1", "s1", "v1", "2026-04-01"]),
      path: ["c1", "s1", "v1", "2026-04-01"],
      label: "2026-04-01",
      count: 2,
      parentCount: 5,
      fraction: 0.4,
      overlapping: false,
    }).path,
  ).toHaveLength(4);
  expect(
    listGroupMarginSchema.parse({
      dimensions: [0, 1, 3],
      dimensionKeys: ["carrierId", "shipmentStatus", "activityDate"],
      path: ["c1", "s1", "2026-04-01"],
      count: 3,
    }),
  ).toMatchObject({
    dimensions: [0, 1, 3],
    dimensionKeys: ["carrierId", "shipmentStatus", "activityDate"],
  });
});

it("resolves relative filters by civil day across early calendar years", () => {
  expect(resolveRelativeDate("@today+1d", "0099-12-31")).toBe("0100-01-01");
  expect(resolveRelativeDate("@today-1d", "2024-03-01")).toBe("2024-02-29");
  expect(() => resolveRelativeDate("@today", "invalid")).toThrow(
    "Invalid plain date",
  );
  expect(resolveRelativeDate("2024-03-01", "invalid")).toBe("2024-03-01");
});
