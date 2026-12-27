import { vendorOut } from "@cubby/schemas/entities/vendor";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { type LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import { drizzle, type NodePgClient } from "drizzle-orm/node-postgres";
import { expectStatementBudget } from "tooling/test/statement-budget";
import { TEST_ACTOR, withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { createInventoryEntry } from "~/domains/inventory/server/repo/crud";
import { setInventoryOwnership } from "~/domains/inventory/server/repo/ownership-mutations";
import { createLedgerParty } from "~/domains/ledger-party/server/repo/ledger-party";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import {
  createDatabase,
  resolveDatabaseRuntime,
} from "~/server/db/database-runtime";
import { executeEntity } from "~/server/entity-kernel/execute";
import { listOperations } from "~/server/entity-kernel/list-operations";
import { refreshSearchDocument } from "~/server/generic/search/repo/search-document";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { createOperationDispatch } from "~/server/operation-runtime/operation-dispatch.server";
import { drainStoredDerived } from "~/server/testing/background-queue";
import {
  createLocationFixture,
  createProductIdentityFixture,
  makeLocationInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import {
  buildKernelContext,
  seedReferenceUniverse,
} from "./reference-universe.fixtures";

describe("complete list composition", () => {
  const ctx = withTestDb();
  it("keeps uncounted page continuation inside the requested live population", async () => {
    const first = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic first",
    });
    const second = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic second",
    });
    const deleted = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic deleted",
      deletedAt: new Date("2026-01-01T00:00:00Z"),
    });
    await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic outside scope",
    });
    const context = buildKernelContext(ctx.db);
    const operation = await listOperations("vendor");
    const input = {
      filters: { ids: [first.shortcode, second.shortcode, deleted.shortcode] },
      sort: [{ orderBy: "name", direction: "asc" }],
      includeCount: false,
    };
    for (const pageIndex of [0, 1, 2]) {
      const page = await operation.listFields(
        context,
        {
          ...input,
          pagination: { pageIndex, pageSize: 1 },
        },
        ["id", "name"],
      );
      const complete = await executeEntity(context, {
        action: "list",
        entity: "vendor",
        ...input,
        sort: [{ orderBy: "name", direction: "asc" }],
        pagination: { pageIndex, pageSize: 1 },
      });
      if (complete.action !== "list") throw new Error("Wrong list action");
      expect(complete.meta.totalCount).toBeUndefined();
      expect(complete.items.map((row) => row.id)).toEqual(
        page.items.map((row) => row.id),
      );
      expect(complete.meta.hasNextPage).toBe(page.meta.hasNextPage);
      expect(page.meta.totalCount).toBeUndefined();
      expect(page.meta.hasNextPage).toBe(pageIndex === 0);
      expect(page.items.map((row) => row.id)).toEqual(
        pageIndex === 0
          ? [first.shortcode]
          : pageIndex === 1
            ? [second.shortcode]
            : [],
      );
    }
    const counted = await operation.listFields(
      context,
      {
        ...input,
        includeCount: true,
        pagination: { pageIndex: 0, pageSize: 1 },
      },
      ["id", "name"],
    );
    expect(counted.meta).toMatchObject({ totalCount: 2, hasNextPage: true });
  });
  it("includes active and recent Runs while retaining older failures in the opening phases", async () => {
    const old = new Date(Date.now() - 30 * 86_400_000);
    const seed = (
      status: "completed" | "failed" | "running",
      endedAt: Date | null,
    ) =>
      insertWithShortcode(ctx.db, "run", {
        purpose: "sweep",
        trigger: "manual",
        actorUserId: ctx.actor.userId,
        actorName: "Synthetic member",
        actorEmail: "member@example.test",
        status,
        endedAt,
      });
    const [older, recent, failed, active] = await Promise.all([
      seed("completed", old),
      seed("completed", new Date()),
      seed("failed", old),
      seed("running", null),
    ]);
    const all = [older, recent, failed, active];
    const page = await (
      await listOperations("run")
    ).listFields(
      buildKernelContext(ctx.db),
      {
        filters: {
          ids: all.map((row) => row.shortcode),
          phase: ["needs", "active", "finished"],
        },
        includeCount: true,
      },
      ["id"],
    );
    expect(page.items.map((row) => row.id).sort()).toEqual(
      [recent, failed, active].map((row) => row.shortcode).sort(),
    );
    expect(page.meta.totalCount).toBe(3);
  });
  it("returns a canonical keeper after a Vendor merge", async () => {
    const keeper = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic canonical keeper",
      itemizationExpectation: "required",
    });
    const donor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic canonical donor",
    });
    const response = await executeEntity(buildKernelContext(ctx.db), {
      action: "merge",
      entity: "vendor",
      data: {
        keepId: parseShortcodeFor("vendor", keeper.shortcode),
        mergeIds: [parseShortcodeFor("vendor", donor.shortcode)],
      },
    });
    const kept = vendorOut.parse(response.item);
    expect(kept.fields.itemizationExpectation.current.assignment).toMatchObject(
      {
        kind: "value",
        value: "required",
        ownership: { kind: "record" },
      },
    );
    expect(fieldValueOf(kept.fields.itemizationExpectation)).toBe("required");
    expect(kept).not.toHaveProperty("itemizationExpectation");
    expect(kept).not.toHaveProperty("fieldResolutions");
    expect(kept).not.toHaveProperty("derived");
    expect(response.mergeSummary).toMatchObject({
      deletedIds: [parseShortcodeFor("vendor", donor.shortcode)],
    });
  });

  it("counts distinct ownership views independently and reloads after a write", async () => {
    const first = await createLedgerParty(
      ctx.db,
      { name: "Synthetic first owner", kind: "member", notes: null },
      TEST_ACTOR,
    );
    const second = await createLedgerParty(
      ctx.db,
      { name: "Synthetic second owner", kind: "guest", notes: null },
      TEST_ACTOR,
    );
    const location = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Synthetic owner count shelf" }),
      TEST_ACTOR,
    );
    const stocked = async (
      name: string,
      owner: LedgerPartyShortcode | null | undefined,
      price: number | null = null,
    ) => {
      const product = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name, price }),
        TEST_ACTOR,
      );
      await refreshSearchDocument(ctx.db, "product", product.entityId);
      const entry = await createInventoryEntry(
        ctx.db,
        {
          productId: product.entityId,
          locationId: location.entityId,
          amount: { value: 1, unit: "each" },
        },
        TEST_ACTOR,
      );
      const id = await resolveOrThrow(ctx.db, "inventory", entry.id);
      if (owner !== undefined)
        await setInventoryOwnership(
          ctx.db,
          id,
          { mode: "explicit", ownerId: owner },
          undefined,
          TEST_ACTOR,
        );
      return id;
    };
    await stocked("Synthetic calibratedvoltmeter", first.output.id, 10);
    await stocked("Synthetic first ordinary", first.output.id);
    await stocked("Synthetic second ordinary", second.output.id);
    const household = await stocked("Synthetic household ordinary", null);
    await stocked("Synthetic unresolved ordinary", undefined);
    await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic unstocked ordinary" }),
      TEST_ACTOR,
    );
    const views = [
      { id: "first", filters: { ownerLedgerPartyId: [first.output.id] } },
      { id: "second", filters: { ownerLedgerPartyId: [second.output.id] } },
      { id: "household", filters: { ownerLedgerPartyId: ["@household"] } },
      { id: "unknown", filters: { ownerLedgerPartyId: ["@unknown"] } },
      { id: "has", filters: { ownerPresenceFilter: "has" } },
      { id: "none", filters: { ownerPresenceFilter: "none" } },
      {
        id: "secondary",
        filters: {
          ownerLedgerPartyId: [first.output.id],
          pricePresenceFilter: "has",
        },
      },
    ];
    const operation = await listOperations("product");
    const context = buildKernelContext(ctx.db);
    const uncounted = {
      filters: {},
      includeCount: false,
      includeTotals: true,
      pagination: { pageIndex: 0, pageSize: 1 },
    };
    const withoutTotals = await operation.listFields(
      context,
      {
        filters: {},
        includeCount: false,
        pagination: { pageIndex: 0, pageSize: 1 },
      },
      ["id", "name"],
    );
    expect(withoutTotals.meta.sums).toBeUndefined();
    expect(withoutTotals.meta.totalLabels).toBeUndefined();
    expect(withoutTotals.meta.incompleteSums).toBeUndefined();
    const partial = await operation.listFields(context, uncounted, [
      "id",
      "name",
    ]);
    expect(partial.meta.totalCount).toBeUndefined();
    expect(partial.meta.unresolvedCount).toBeUndefined();
    expect(partial.meta.incompleteSums).toEqual(["price"]);
    expect(partial.meta.sums).not.toHaveProperty("price");
    expect(partial.meta.totalLabels?.price).toBe("Incomplete · $10 known");
    const known = await operation.listFields(
      context,
      { ...uncounted, filters: views[0]?.filters },
      ["id", "name"],
    );
    expect(known.items).toEqual([]);
    expect(known.meta.totalCount).toBeUndefined();
    expect(known.meta.unresolvedCount).toBeUndefined();
    expect(known.meta.incompleteSums).toEqual(["price", "expenseTotal"]);
    expect(known.meta.sums).toEqual({});
    const unresolved = await operation.listFields(
      context,
      {
        ...uncounted,
        filters: views[0]?.filters,
        resultMembership: "unresolved",
      },
      ["id", "name"],
    );
    expect(unresolved.items).toHaveLength(1);
    expect(unresolved.meta.hasNextPage).toBe(true);
    expect(unresolved.meta.sums).toEqual({});
    const search = {
      pagination: uncounted.pagination,
      includeTotals: true,
      filters: { ...views[0]?.filters, searchQuery: "calibratedvoltmeter" },
    };
    const pendingSearch = await operation.listFields(context, search, [
      "id",
      "name",
    ]);
    expect(pendingSearch.meta).toMatchObject({
      totalCount: 0,
      unresolvedCount: 1,
      incompleteSums: ["price", "expenseTotal"],
    });
    const pending = await expectStatementBudget(
      () => operation.viewCounts(context, { views }),
      { statements: 1, parameters: 250 },
    );
    expect(pending.total).toBe(6);
    expect(pending.views.find((view) => view.id === "first")).toMatchObject({
      count: 0,
      unresolvedCount: 6,
    });
    await drainStoredDerived(ctx.db);
    const counts = await operation.viewCounts(context, { views });
    // Published empty prices are settled outcomes, unlike missing publications.
    const complete = await operation.listFields(context, uncounted, [
      "id",
      "name",
    ]);
    expect(complete.meta.incompleteSums).toBeUndefined();
    expect(complete.meta.sums?.price).toBe(10);
    expect(complete.meta.totalLabels?.price).toBe("$10");
    const completeSearch = await operation.listFields(context, search, [
      "id",
      "name",
    ]);
    expect(completeSearch.meta).toMatchObject({
      totalCount: 1,
      unresolvedCount: 0,
      sums: { price: 10 },
    });
    expect(counts.total).toBe(6);
    expect(
      counts.views.every((view) => (view.unresolvedCount ?? 0) === 0),
    ).toBe(true);
    expect(counts.views.map((view) => view.count)).toEqual([
      2, 1, 1, 1, 5, 1, 1,
    ]);
    await setInventoryOwnership(
      ctx.db,
      household,
      { mode: "explicit", ownerId: second.output.id },
      undefined,
      TEST_ACTOR,
    );
    await drainStoredDerived(ctx.db);
    const refreshed = await operation.viewCounts(context, { views });
    expect(refreshed.views.map((view) => view.count)).toEqual([
      2, 2, 0, 1, 5, 1, 1,
    ]);
  });
  it("keeps stored result and work state on the public field envelope", async () => {
    await seedReferenceUniverse(ctx.db);
    const result = await executeEntity(buildKernelContext(ctx.db), {
      action: "list",
      entity: "product",
      filters: {},
      pagination: { pageIndex: 0, pageSize: 2 },
    });
    expect(result.action).toBe("list");
    if (result.action !== "list") throw new Error("Wrong list action");
    expect(result.items.length).toBeGreaterThan(0);
    for (const row of result.items) {
      expect(row).toHaveProperty("fields.quantityVariance.result.kind");
    }
  }, 60_000);

  it("skips totals on a second web HTTP page while preserving legacy Apple totals across pages", async () => {
    const first = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic HTTP Vendor A",
    });
    const second = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic HTTP Vendor B",
    });
    const executedSql: string[] = [];
    const logger = {
      logQuery(query: string) {
        executedSql.push(query);
      },
    };
    const baseRuntime = resolveDatabaseRuntime(ctx.db);
    const pgClientOf = (client: typeof baseRuntime.client) =>
      // SAFETY: `withTestDb` backs `DatabaseRuntime` with `drizzle-orm/node-postgres`.
      (client as unknown as { $client: NodePgClient }).$client;
    const loggedClient = drizzle({
      client: pgClientOf(baseRuntime.client),
      logger,
    });
    const loggedDb = createDatabase(() => ({
      client: loggedClient,
      withConnection: (fn) =>
        baseRuntime.withConnection((conn) =>
          fn(drizzle({ client: pgClientOf(conn), logger })),
        ),
    }));
    const apiContext = requireActor(
      createTestRequestContext(loggedDb, {
        auth: { userId: ctx.actor.userId },
      }),
    );
    const { handleOperationRequest } = createOperationDispatch({
      authenticate: async () =>
        systemPrincipal(apiContext, { channel: "cli", credential: "api-key" }),
    });
    const pageMetaSchema = z.object({
      meta: z.object({
        sums: z.record(z.string(), z.number()).optional(),
        totalLabels: z.record(z.string(), z.string()).optional(),
      }),
    });
    const postList = async (input: Record<string, unknown>) => {
      const response = await handleOperationRequest(
        new Request("https://cubby.example/api/operations/entity.list", {
          method: "POST",
          body: JSON.stringify({ operation: "entity.list", input }),
          headers: {
            "content-type": "application/json",
            origin: "https://cubby.example",
          },
        }),
      );
      expect(response.status).toBe(200);
      const { data } = z
        .object({ data: z.unknown() })
        .parse(await response.json());
      return pageMetaSchema.parse(data);
    };
    const baseInput = {
      entity: "vendor",
      filters: { ids: [first.shortcode, second.shortcode] },
      sort: [{ orderBy: "name", direction: "asc" }],
      includeCount: true,
    };

    const totalsQueries = () =>
      executedSql.filter((text) => text.includes("total_rollup_"));

    // Web page 0 asks for totals; web page 1 explicitly passes includeTotals: false and runs no totals query.
    const webPage0 = await postList({
      ...baseInput,
      fields: ["id", "name"],
      pagination: { pageIndex: 0, pageSize: 1 },
      includeTotals: true,
    });
    expect(totalsQueries()).toHaveLength(1);
    expect(totalsQueries()[0]).toContain("total_rollup_0");
    executedSql.length = 0;

    const webPage1 = await postList({
      ...baseInput,
      fields: ["id", "name"],
      pagination: { pageIndex: 1, pageSize: 1 },
      includeTotals: false,
    });
    expect(totalsQueries()).toHaveLength(0);
    expect(webPage0.meta.sums).toEqual({ spend: 0, purchaseCount: 0 });
    expect(webPage0.meta.totalLabels).toEqual({
      spend: "$0",
      purchaseCount: "0",
    });
    expect(webPage1.meta.sums).toBeUndefined();
    expect(webPage1.meta.totalLabels).toBeUndefined();

    // Already-installed Apple app omits `fields` and `includeTotals`, and keeps totals on both page 0 and page 1.
    for (const pageIndex of [0, 1]) {
      executedSql.length = 0;
      const legacy = await postList({
        ...baseInput,
        pagination: { pageIndex, pageSize: 1 },
      });
      expect(totalsQueries()).toHaveLength(1);
      expect(legacy.meta.sums).toEqual({ spend: 0, purchaseCount: 0 });
      expect(legacy.meta.totalLabels).toEqual({
        spend: "$0",
        purchaseCount: "0",
      });
    }
  });
});
