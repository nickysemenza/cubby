import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { defineContract, mutation, query } from "~/contracts/define";
import { badgeMayBeStale, noteBadgeWrite } from "~/lib/read-consistency";

import { calendarHouseholdRipple, exactRippleTags } from "./cache-tags";
import { invalidateOperationTags } from "./operation-cache";
import { overrideOperationDispatch } from "./operation-call";
import {
  defineOperationDomain,
  isOperationQueryKey,
} from "./operation-catalog";

const calendarContract = defineContract("calendar", {
  range: query({
    input: z.object({ start: z.string() }),
    output: z.object({ items: z.array(z.string()) }),
  }),
  rotateFeed: mutation({
    input: z.object({ household: z.string() }),
    output: z.object({ token: z.string() }),
  }),
});
const calendar = defineOperationDomain(calendarContract, {
  range: { tags: [["calendar", "range"]], cache: "browse" },
  rotateFeed: {
    invalidates: (input) => calendarHouseholdRipple(input.household),
  },
});

describe("operation catalog", () => {
  it("rejects invalid contract cache policy when the domain initializes", () => {
    const schemas = { input: z.object({}), output: z.object({}) };
    expect(() =>
      defineOperationDomain(
        defineContract("calendar", {
          range: Object.assign(query(schemas), {
            invalidates: ["calendarFeed"],
          }),
        }),
      ),
    ).toThrow("calendar.range is a query and cannot declare invalidates");
    expect(() =>
      defineOperationDomain(
        defineContract("calendar", {
          rotateFeed: Object.assign(mutation(schemas), {
            cache: { tags: [["calendar"]] },
          }),
        }),
      ),
    ).toThrow("calendar.rotateFeed is a mutation and cannot declare cache");
  });

  it("reads current data when an invalidated inactive baseline is fetched later", async () => {
    const restore = overrideOperationDispatch(
      async (_operation, _input, { headers }) => ({
        ok: true,
        data: {
          items: [
            new Headers(headers).get("x-cubby-read-consistency") === "strong"
              ? "fresh"
              : "cached",
          ],
        },
      }),
    );
    const client = new QueryClient();
    try {
      const options = calendar.range.queryOptions({ start: "2026-10-27" });
      expect(await client.fetchQuery(options)).toEqual({ items: ["cached"] });
      await invalidateOperationTags(
        client,
        exactRippleTags([["calendar", "range"]]),
      );
      expect(await client.fetchQuery(options)).toEqual({ items: ["fresh"] });
    } finally {
      client.clear();
      restore();
    }
  });
  it("keeps a badge provisional until a successful read starts beyond the cache window", async () => {
    const client = new QueryClient();
    vi.useFakeTimers();
    vi.stubGlobal("window", {});
    const headersRead: (string | null)[] = [];
    const restore = overrideOperationDispatch(
      async (_op, _input, { headers }) => {
        headersRead.push(new Headers(headers).get("x-cubby-read-consistency"));
        return { ok: true, data: {} };
      },
    );
    try {
      const dashboard = defineOperationDomain(
        defineContract("dashboard", {
          counts: query({
            input: z.undefined(),
            output: z.object({}),
            cache: { tags: [["dashboard"]] },
          }),
        }),
      );
      const options = dashboard.counts.queryOptions();
      const badge = client.getQueryCache().build(client, options);
      noteBadgeWrite();
      await client.fetchQuery(options);
      expect(badgeMayBeStale(badge)).toBe(true);
      await invalidateOperationTags(client, exactRippleTags([["dashboard"]]), {
        removeInactive: true,
      });
      expect(client.getQueryCache().get(badge.queryHash)).toBe(badge);
      await vi.advanceTimersByTimeAsync(90_000);
      expect(badgeMayBeStale(badge)).toBe(true);
      badge.invalidate();
      await client.fetchQuery(options);
      expect(headersRead).toEqual([null, null]);
      expect(badgeMayBeStale(badge)).toBe(false);
    } finally {
      restore();
      vi.unstubAllGlobals();
      vi.useRealTimers();
      client.clear();
    }
  });
  it("recognizes only complete registered finite operation keys", () => {
    expect(
      isOperationQueryKey(calendar.range.queryKey({ start: "2026-08-25" })),
    ).toBe(true);
    expect(
      isOperationQueryKey([
        "operation",
        "not.registered",
        { input: { start: "2026-08-25" } },
      ]),
    ).toBe(false);
    expect(
      isOperationQueryKey(["operation", "calendar.range", { entity: 4 }]),
    ).toBe(false);
  });

  it("derives stable finite and infinite keys with entity specialization", () => {
    expect(calendar.range.queryKey({ start: "2026-08-25" })).toEqual([
      "operation",
      "calendar.range",
      { input: { start: "2026-08-25" } },
    ]);

    const entityDetail = defineOperationDomain(
      defineContract("entity", {
        detail: query({
          input: z.object({ entity: z.string(), id: z.string() }),
          output: z.object({ id: z.string() }),
        }),
      }),
    ).detail.forEntity("product");
    expect(entityDetail.queryKey({ entity: "product", id: "P1" })).toEqual([
      "operation",
      "entity.detail",
      { entity: "product", input: { entity: "product", id: "P1" } },
    ]);
    expect(
      entityDetail.policy({ entity: "product", id: "P1" }).meta.cacheTags,
    ).toContainEqual(["product"]);
    expect(
      entityDetail.infiniteQueryOptions(
        { entity: "product", id: "P1" },
        {
          initialPageParam: 0,
          pageParamSchema: z.number().int().nonnegative(),
          page: (input, page) => ({ ...input, id: `${input.id}-${page}` }),
          getNextPageParam: () => undefined,
        },
      ).queryKey,
    ).toEqual([
      "operation",
      "entity.detail",
      "infinite",
      { entity: "product", input: { entity: "product", id: "P1" } },
    ]);
  });

  it("uses an explicit adapter, parses output, and retains policy metadata", async () => {
    const adapter = vi.fn(async () => ({ items: ["meal"] }));
    const operation = calendar.range.withTransport(adapter);

    await expect(operation.call({ start: "today" })).resolves.toEqual({
      items: ["meal"],
    });
    expect(adapter).toHaveBeenCalledWith({
      operation: "calendar.range",
      input: { start: "today" },
      signal: undefined,
    });
    expect(operation.queryOptions({ start: "today" })).toMatchObject({
      staleTime: 300_000,
      meta: {
        cacheTags: [["calendar", "range"]],
        cacheProfile: "browse",
      },
    });
  });

  it("computes mutation invalidations and invalidates matching tag prefixes", async () => {
    const tags = calendar.rotateFeed.invalidates({
      household: "home",
    });
    expect(tags).toEqual([["calendar", "home"]]);

    const queryClient = new QueryClient();
    queryClient.setQueryDefaults(["operation", "calendar.range", {}], {
      meta: { cacheTags: [["calendar", "home", "range"]] },
    });
    queryClient.setQueryData(["operation", "calendar.range", {}], ["cached"]);
    await invalidateOperationTags(queryClient, tags);
    expect(
      queryClient.getQueryState(["operation", "calendar.range", {}])
        ?.isInvalidated,
    ).toBe(true);
  });
});
