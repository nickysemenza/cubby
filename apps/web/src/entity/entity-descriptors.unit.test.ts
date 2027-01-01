import { describe, expect, it } from "vite-plus/test";

import { entityDetailFor } from "~/entity/entity-detail";
import { entityListFor } from "~/entity/entity-list";
import { entityPreviewQueryOptions } from "~/entity/entity-query";

import type { EntityListResultByEntity } from "./model/list-contracts";

/**
 * Query keys are the persisted-cache and SSR-hydration contract: a changed key
 * silently strands every persisted entry and re-fetches every hydrated route.
 * These literals are the captured shapes of the positional helpers the scoped
 * descriptors replaced — assert against the literals, never old-versus-new, so
 * a refactor cannot make the comparison vacuous.
 */
const PRODUCT_LIST_INPUT = {
  filters: { nameFilter: "bolt", brandId: "VEN-TEST" },
  sort: [{ orderBy: "name", direction: "asc" as const }],
  pagination: { pageIndex: 0, pageSize: 25 },
};

const KEYS = {
  detailCanonical: [
    "operation",
    "entity.detail",
    {
      entity: "product",
      input: {
        entity: "product",
        shortcode: "PRD-4K7M",
        presentation: { version: 1, surface: "page" },
      },
    },
  ],
  detailAlias: [
    "operation",
    "entity.detail",
    {
      entity: "location",
      input: {
        entity: "location",
        shortcode: "LOC-4K7M",
        presentation: { version: 1, surface: "page" },
      },
    },
  ],
  list: [
    "operation",
    "entity.list",
    {
      entity: "product",
      input: {
        entity: "product",
        includeCount: true,
        filters: { nameFilter: "bolt", brandId: "VEN-TEST" },
        sort: [{ orderBy: "name", direction: "asc" }],
        pagination: { pageIndex: 0, pageSize: 25 },
      },
    },
  ],
  listSparse: [
    "operation",
    "entity.list",
    {
      entity: "product",
      input: { entity: "product", includeCount: true, filters: {} },
    },
  ],
  listGroupBy: [
    "operation",
    "entity.list",
    {
      entity: "expense",
      input: {
        entity: "expense",
        includeCount: true,
        filters: {},
        sort: [{ orderBy: "transactionDate", direction: "desc" }],
        pagination: { pageIndex: 0, pageSize: 50 },
        groupBy: [{ key: "vendor" }],
      },
    },
  ],
  listInfinite: [
    "operation",
    "entity.list",
    "infinite",
    {
      entity: "product",
      input: {
        entity: "product",
        includeCount: true,
        filters: { nameFilter: "bolt", brandId: "VEN-TEST" },
        sort: [{ orderBy: "name", direction: "asc" }],
        pagination: { pageIndex: 0, pageSize: 25 },
      },
    },
  ],
} as const;

describe("entity detail query keys", () => {
  it("keys on the canonical shortcode", () => {
    expect(entityDetailFor("product").queryKey("PRD-4K7M")).toEqual(
      KEYS.detailCanonical,
    );
    expect(entityDetailFor("product").queryKey("p-4k7m")).toEqual(
      KEYS.detailCanonical,
    );
    expect(entityDetailFor("location").queryKey("L-4K7M")).toEqual(
      KEYS.detailAlias,
    );
    expect(entityDetailFor("product").queryOptions("p-4k7m").queryKey).toEqual(
      KEYS.detailCanonical,
    );
  });

  it("uses the inspector key for previews and separates it from the full page", () => {
    const inspector = entityDetailFor("price", "inspector").queryKey(
      "PRC-4K7M",
    );
    expect(entityPreviewQueryOptions("price", "PRC-4K7M").queryKey).toEqual(
      inspector,
    );
    expect(inspector).not.toEqual(
      entityDetailFor("price").queryKey("PRC-4K7M"),
    );
  });
});

describe("entity list query keys", () => {
  it("keys on the parsed list input", () => {
    expect(
      entityListFor("product").queryOptions(PRODUCT_LIST_INPUT).queryKey,
    ).toEqual(KEYS.list);
    expect(
      entityListFor("product").queryOptions({ filters: {} }).queryKey,
    ).toEqual(KEYS.listSparse);
    expect(
      entityListFor("expense").queryOptions({
        filters: {},
        sort: [{ orderBy: "transactionDate", direction: "desc" }],
        pagination: { pageIndex: 0, pageSize: 50 },
        groupBy: [{ key: "vendor" }],
      }).queryKey,
    ).toEqual(KEYS.listGroupBy);
  });

  it("normalizes the infinite key to the first page", () => {
    expect(
      entityListFor("product").infiniteQueryOptions({
        ...PRODUCT_LIST_INPUT,
        pagination: { pageIndex: 3, pageSize: 25 },
      }).queryKey,
    ).toEqual(KEYS.listInfinite);
  });

  it("pages until the server reports there is no next page", () => {
    const options =
      entityListFor("product").infiniteQueryOptions(PRODUCT_LIST_INPUT);
    const page = (pageIndex: number, hasNextPage: boolean) =>
      ({
        items: [],
        meta: { pageIndex, pageSize: 25, hasNextPage },
      }) satisfies EntityListResultByEntity["product"];
    expect(options.initialPageParam).toBe(0);
    expect(options.getNextPageParam(page(0, true), [], 0, [])).toBe(1);
    expect(options.getNextPageParam(page(2, false), [], 2, [])).toBeUndefined();
    expect(options.getNextPageParam(page(0, false), [], 0, [])).toBeUndefined();
  });
});
