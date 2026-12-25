import { parseEntityId } from "@cubby/schemas/identifiers";
import { fromPartial } from "@total-typescript/shoehorn";
import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { z } from "zod";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv, withCfEnv } from "~/server/cf-env";
import { derivedWriteOpSchema } from "~/server/db/derived-write-schema";
import { unwrapDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { uuidArrayParam } from "~/server/db/helpers/query";
import type { DerivedComputes } from "~/server/generic/derived/repo/compute";
import { loadStoredDerived } from "~/server/generic/derived/repo/read";
import { rebuildDeclarations } from "~/server/generic/derived/repo/rebuild";
import {
  acquireDrainLease,
  groupCapturedWrites,
  latestSweepMarker,
  mergeCapturedWrites,
  readCapturedWrites,
  readDerivedQueue,
  requestTargetSweep,
  settleSweepMarkers,
} from "~/server/generic/derived/repo/write-capture";
import type { DerivedWrite } from "~/server/generic/derived/repo/write-targets";
import { drainDerivedWrites } from "~/server/generic/derived/service/drain";
import {
  resolveReach,
  SWEEP_PAGE_MAX_MS,
  sweepDerivedTargetPage,
} from "~/server/generic/derived/service/refresh";
import { insertManyWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import {
  drainFixtureDerivedWrites,
  fixtureComputes,
} from "~/server/testing/derived-refresh";
import {
  createInventoryFixture,
  createProductFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import {
  executeBackgroundJobV4,
  SWEEP_MULTI_PAGE_BUDGET_MS,
  SWEEP_SLOT_LEASE_MS,
} from "~/server/workflows/background-tasks/dispatch-v4";
import { derivedComputes } from "~/server/workflows/derived-computes";

const ROLLUPS = "project.rollups";
/** Rebuilt values never equal this, so a record still holding it was not refreshed. */
const UNTOUCHED = 999;

/** The cursor as a Worker from before ID chains reads it; a frozen copy. */
const legacyCursor = z
  .object({
    afterId: z.uuid().nullable().default(null),
    upTo: z.number().int().nullable().default(null),
    processed: z.number().int().nonnegative().default(0),
    fenceRetries: z.number().int().nonnegative().default(0),
  })
  .catch({ afterId: null, upTo: null, processed: 0, fenceRetries: 0 });

describe("derived sweeps by ID", () => {
  const ctx = withTestDb("mcp");
  let queue: ReturnType<typeof captureBackgroundQueue>;
  beforeEach(() => {
    queue = captureBackgroundQueue();
  });
  afterEach(() => queue.restore());

  const run = (query: ReturnType<typeof sql>) =>
    unwrapDb(ctx.db).execute<Record<string, unknown>>(query);
  const project = (name: string, parentProjectId?: string) =>
    insertFieldsFixture(ctx.db, "project", {
      name: `Synthetic ${name}`,
      costEstimate: 100,
      ...(parentProjectId
        ? { parentProjectId: parseEntityId("project", parentProjectId) }
        : {}),
    });
  const children = async (parentId: string, count: number) => {
    await insertManyWithShortcode(
      ctx.db,
      "project",
      Array.from({ length: count }, (_, index) => ({
        name: `Synthetic child ${index}`,
        costEstimate: 100,
      })),
    );
    const { rows } = await run(sql`
      UPDATE "Project" SET "parentProjectId" = ${parentId}::uuid
      WHERE name LIKE 'Synthetic child %' RETURNING id::text`);
    return rows.map((row) => String(row.id)).sort();
  };
  /** Forget the seed's captured writes, leaving its values unpublished. */
  const forget = async () => {
    queue.messages.length = 0;
    await run(sql`DELETE FROM "DerivedDirtyTarget"`);
  };
  const settle = async () => {
    await queue.drain(ctx.db, { maxTasks: 1000 });
    await forget();
  };
  /** Settle a seed holding Products, whose food values need a USDA binding here. */
  const settleProducts = async () => {
    await drainFixtureDerivedWrites(ctx.db);
    await forget();
  };
  /** Make every stored rollup wrong, uncaptured, so only a refresh can repair one. */
  const spoilRollups = () =>
    run(sql`UPDATE "ProjectReadSnapshot"
      SET rollups = jsonb_set(rollups, '{rollup,subtree,costEstimate}', ${String(UNTOUCHED)}::jsonb)`);
  const estimates = async () => {
    const { rows } = await run(sql`
      SELECT "entityId"::text AS id, (rollups #>> '{rollup,subtree,costEstimate}')::int AS estimate
      FROM "ProjectReadSnapshot"`);
    return new Map(rows.map((row) => [String(row.id), Number(row.estimate)]));
  };
  const isStale = async (id: string) =>
    (await loadStoredDerived(ctx.db, "project", [id], ["rollups"]))
      .get(id)
      ?.get("rollups")?.stale;
  const setCost = (id: string, cost: number) =>
    run(
      sql`UPDATE "Project" SET "costEstimate" = ${cost} WHERE id = ${id}::uuid`,
    );
  const age = (seconds: number) =>
    run(
      sql`UPDATE "DerivedDirtyTarget" SET "dirtyAt" = "dirtyAt" - make_interval(secs => ${seconds})`,
    );

  /** The real computes, recording every record each one is asked for. */
  const spied = (pageSize?: number) => {
    const asked = new Map<string, Set<string>>();
    const record = (key: string, ids: readonly string[]) => {
      const seen = asked.get(key) ?? new Set<string>();
      for (const id of ids) seen.add(id);
      asked.set(key, seen);
    };
    const computes: DerivedComputes = Object.fromEntries(
      Object.entries(fixtureComputes).map(([key, adapter]) => {
        const preparationBatchSize = pageSize ?? adapter.preparationBatchSize;
        return [
          key,
          typeof adapter === "function"
            ? Object.assign(
                (db: typeof ctx.db, ids: readonly string[]) => {
                  record(key, ids);
                  return adapter(db, ids);
                },
                { preparationBatchSize },
              )
            : {
                ...adapter,
                preparationBatchSize,
                prepare: (db: typeof ctx.db, ids: readonly string[]) => {
                  record(key, ids);
                  return adapter.prepare(db, ids);
                },
              },
        ];
      }),
    );
    return { asked, computes };
  };
  /** Run one target's chain to its end, as one kickoff message does. */
  const sweep = async (
    computes: DerivedComputes,
    target: string,
    cursor: Parameters<typeof sweepDerivedTargetPage>[3] = null,
  ) => {
    for (let page = 0; page < 500; page++) {
      const result = await sweepDerivedTargetPage(
        ctx.db,
        computes,
        target,
        cursor,
      );
      if (result.done) return;
      cursor = result.cursor;
    }
    throw new Error("Sweep did not finish");
  };
  /** Run every requested chain, including the dependents each one requests. */
  const sweepAll = async (computes: DerivedComputes) => {
    for (let round = 0; round < 20; round++) {
      const { sweeps } = await readDerivedQueue(ctx.db);
      if (!sweeps.length) return;
      for (const { target } of sweeps) await sweep(computes, target);
    }
    throw new Error("Sweeps did not settle");
  };
  const wholeTableRequests = async () =>
    (
      await run(sql`SELECT compute FROM "DerivedDirtyTarget"
        WHERE op = ${derivedWriteOpSchema.enum.sweep} AND "entityId" = '00000000-0000-0000-0000-000000000000'::uuid`)
    ).rows.map((row) => String(row.compute));

  it("refreshes 251 reached records without a table-wide page", async () => {
    const bystander = await project("bystander");
    const parent = await project("parent");
    const ids = await children(parent.id, 251);
    await forget();
    await run(sql`UPDATE "Project" SET "costEstimate" = 200
      WHERE "parentProjectId" = ${parent.id}::uuid`);

    const { asked, computes } = spied();
    const outcome = await drainDerivedWrites(ctx.db, computes);
    expect(outcome.failure).toBeUndefined();
    expect(outcome.broad).toContain(ROLLUPS);
    expect(await wholeTableRequests()).toEqual([]);
    // One request to the queue status, however many records it lists.
    expect(
      (await readDerivedQueue(ctx.db)).sweeps.find(
        (entry) => entry.target === ROLLUPS,
      )?.requests,
    ).toBe(1);
    expect(await isStale(ids[0]!)).toBe(true);
    expect(asked.get(ROLLUPS)).toBeUndefined();

    await sweepAll(computes);
    const stored = await estimates();
    expect(ids.filter((id) => stored.get(id) !== 200)).toEqual([]);
    expect(stored.has(parent.id)).toBe(true);
    expect(stored.has(bystander.id)).toBe(false);
    expect(await isStale(ids[0]!)).toBe(false);
    // The parent's own row did not change: its subtree rollup follows the children.
    expect([...asked.get(ROLLUPS)!].sort()).toEqual([...ids, parent.id].sort());
    for (const [compute, seen] of asked)
      expect([compute, seen.has(bystander.id)]).toEqual([compute, false]);
  }, 60_000);

  it("resolves the dependents of an ID sweep by ID", async () => {
    const place = async (name: string, parentId?: string) =>
      insertFieldsFixture(ctx.db, "location", {
        name: `Synthetic ${name}`,
        type: "room",
        ...(parentId ? { parentId: parseEntityId("location", parentId) } : {}),
      });
    const room = await place("room");
    const shelf = await place("shelf", room.id);
    const elsewhere = await place("elsewhere", (await place("other")).id);
    const stock = async (name: string, locationId: typeof shelf.id) => {
      const item = await createProductFixture(
        ctx.db,
        makeProductInput({ name: `Synthetic ${name}` }),
        ctx.actor,
      );
      return createInventoryFixture(
        ctx.db,
        {
          productId: item.id,
          locationId,
          amount: { value: 1, unit: "each" },
        },
        ctx.actor,
      );
    };
    const stocked = await stock("stocked", shelf.id);
    await stock("other", elsewhere.id);
    await settleProducts();
    const { asked, computes } = spied();
    await requestTargetSweep(ctx.db, "inventory.valuation", undefined, [
      stocked.entityId,
    ]);
    await sweep(computes, "inventory.valuation");
    // Requested before the valuation settled, so the rollup never read fresh.
    expect(await latestSweepMarker(ctx.db, "inventory.valuation")).toBe(0);
    expect(
      await latestSweepMarker(ctx.db, "location.valuationRollup"),
    ).toBeGreaterThan(0);
    expect(await wholeTableRequests()).toEqual([]);
    await sweepAll(computes);
    expect([...asked.get("inventory.valuation")!]).toEqual([stocked.entityId]);
    expect([...asked.get("location.valuationRollup")!].sort()).toEqual(
      [room.id, shelf.id].sort(),
    );
  });

  it("refreshes again a record requested behind the cursor", async () => {
    const parent = await project("parent");
    const ids = (await children(parent.id, 3)).slice(0, 3);
    await settle();
    const { asked, computes } = spied(1);
    await requestTargetSweep(ctx.db, ROLLUPS, undefined, ids);
    const first = await sweepDerivedTargetPage(ctx.db, computes, ROLLUPS, null);
    expect([...asked.get(ROLLUPS)!]).toEqual([ids[0]]);

    await setCost(ids[0]!, 300);
    await run(
      sql`DELETE FROM "DerivedDirtyTarget" WHERE compute = 'table:Project'`,
    );
    await requestTargetSweep(ctx.db, ROLLUPS, undefined, [ids[0]!]);
    await sweep(computes, ROLLUPS, first.cursor);
    expect((await estimates()).get(ids[0]!)).toBe(100);
    expect(await latestSweepMarker(ctx.db, ROLLUPS)).toBeGreaterThan(0);
    expect(await isStale(ids[0]!)).toBe(true);

    asked.clear();
    await sweepAll(computes);
    expect([...asked.get(ROLLUPS)!]).toEqual([ids[0]]);
    expect((await estimates()).get(ids[0]!)).toBe(300);
    expect(await isStale(ids[0]!)).toBe(false);
  });

  it("still sweeps the whole table for a broad request that arrives mid-chain", async () => {
    const bystander = await project("bystander");
    const parent = await project("parent");
    const ids = await children(parent.id, 3);
    await settle();
    await spoilRollups();
    const { computes } = spied(1);
    await requestTargetSweep(ctx.db, ROLLUPS, undefined, ids);
    const first = await sweepDerivedTargetPage(ctx.db, computes, ROLLUPS, null);
    await requestTargetSweep(ctx.db, ROLLUPS);
    await sweep(computes, ROLLUPS, first.cursor);
    expect((await estimates()).get(bystander.id)).toBe(UNTOUCHED);
    expect(await latestSweepMarker(ctx.db, ROLLUPS)).toBeGreaterThan(0);
    await sweepAll(computes);
    expect([...(await estimates()).values()]).not.toContain(UNTOUCHED);
  });

  it("never settles a whole-table request from an ID chain", async () => {
    const item = await project("one");
    await settle();
    await requestTargetSweep(ctx.db, ROLLUPS);
    await requestTargetSweep(ctx.db, ROLLUPS, undefined, [item.id]);
    await settleSweepMarkers(
      ctx.db,
      ROLLUPS,
      await latestSweepMarker(ctx.db, ROLLUPS),
      { idsOnly: true },
    );
    expect(await wholeTableRequests()).toEqual([`sweep:${ROLLUPS}`]);
  });

  it("recomputes nothing for a kickoff another chain already served", async () => {
    const item = await project("one");
    await settle();
    const { asked, computes } = spied();
    await requestTargetSweep(ctx.db, ROLLUPS);
    await requestTargetSweep(ctx.db, ROLLUPS);
    expect(
      queue.messages.filter(
        (message) =>
          "kind" in message && message.kind === "derived_target_sweep",
      ),
    ).toHaveLength(2);
    await sweep(computes, ROLLUPS);
    expect(asked.get(ROLLUPS)?.has(item.id)).toBe(true);
    asked.clear();
    await sweep(computes, ROLLUPS);
    expect(asked.size).toBe(0);
  });

  it("passes and settles a record deleted after it was requested", async () => {
    const gone = await project("gone");
    const kept = await project("kept");
    await settle();
    await spoilRollups();
    await requestTargetSweep(ctx.db, ROLLUPS, undefined, [gone.id, kept.id]);
    await run(
      sql`UPDATE "Entity" SET "deletedAt" = now() WHERE id = ${gone.id}::uuid`,
    );
    const { asked, computes } = spied(1);
    await sweep(computes, ROLLUPS);
    expect([...asked.get(ROLLUPS)!]).toEqual([kept.id]);
    expect(await latestSweepMarker(ctx.db, ROLLUPS)).toBe(0);
    expect((await estimates()).get(kept.id)).toBe(100);
  });

  it("sweeps only the reached records when a refresh fails", async () => {
    const bystander = await project("bystander");
    const item = await project("failing");
    await settle();
    await spoilRollups();
    await setCost(item.id, 200);
    const outcome = await drainDerivedWrites(ctx.db, {
      ...derivedComputes,
      [ROLLUPS]: async () => {
        throw new Error("Synthetic compute failure");
      },
    });
    expect(outcome.failure).toBeInstanceOf(Error);
    expect(await wholeTableRequests()).toEqual([]);
    await sweepAll(derivedComputes);
    const stored = await estimates();
    expect([stored.get(item.id), stored.get(bystander.id)]).toEqual([
      200,
      UNTOUCHED,
    ]);
  });

  it("restarts as a whole-table pass when an older Worker resumes an ID chain", async () => {
    const parent = await project("parent");
    const ids = await children(parent.id, 3);
    await settle();
    await spoilRollups();
    const { computes } = spied(1);
    await requestTargetSweep(ctx.db, ROLLUPS, undefined, ids);
    const first = await sweepDerivedTargetPage(ctx.db, computes, ROLLUPS, null);
    expect(first.done).toBe(false);
    const upTo = await latestSweepMarker(ctx.db, ROLLUPS);
    const resumed = legacyCursor.parse(first.cursor);
    expect(resumed).toMatchObject({ afterId: null, upTo });

    await spoilRollups();
    await sweep(computes, ROLLUPS, resumed);
    expect([...(await estimates()).values()]).not.toContain(UNTOUCHED);
    expect(await latestSweepMarker(ctx.db, ROLLUPS)).toBe(0);
  });

  describe("kickoffs", () => {
    /** Each kickoff sent, with whether its request was visible to other connections then. */
    const watchKickoffs = () => {
      const sent: { requested: boolean }[] = [];
      setCfEnv(
        fromPartial<Env>({
          BACKGROUND_QUEUE: {
            send: async () => {
              sent.push({
                requested: (await latestSweepMarker(ctx.db, ROLLUPS)) > 0,
              });
            },
          },
        }),
      );
      return sent;
    };

    it("waits for the caller's transaction to commit", async () => {
      const sent = watchKickoffs();
      await withTransactionDatabase(ctx.db, async (tx) => {
        await requestTargetSweep(tx, ROLLUPS);
        expect(sent).toEqual([]);
      });
      expect(sent).toEqual([{ requested: true }]);
    });

    it("sends nothing when the caller's transaction rolls back", async () => {
      const sent = watchKickoffs();
      await expect(
        withTransactionDatabase(ctx.db, async (tx) => {
          await requestTargetSweep(tx, ROLLUPS);
          throw new Error("Synthetic rollback");
        }),
      ).rejects.toThrow("Synthetic rollback");
      expect(sent).toEqual([]);
      expect(await latestSweepMarker(ctx.db, ROLLUPS)).toBe(0);
    });

    it("fails a drain whose kickoff cannot be sent, keeping its request and writes", async () => {
      const parent = await project("parent");
      await children(parent.id, 251);
      setCfEnv(
        fromPartial<Env>({
          BACKGROUND_QUEUE: {
            send: async () => {
              throw new Error("Synthetic queue outage");
            },
          },
        }),
      );
      await expect(drainDerivedWrites(ctx.db, derivedComputes)).rejects.toThrow(
        "Synthetic queue outage",
      );
      expect((await readCapturedWrites(ctx.db, 1)).length).toBe(1);
      expect((await readDerivedQueue(ctx.db)).sweeps).not.toEqual([]);
    }, 60_000);
  });

  describe("late pages", () => {
    afterEach(() => vi.restoreAllMocks());
    /** Move the clock past a page's limit, as a stall does. */
    const stall = () => {
      const now = Date.now.bind(Date);
      vi.spyOn(Date, "now").mockImplementation(
        () => now() + SWEEP_PAGE_MAX_MS + 1_000,
      );
    };
    /** Compute, then run `during` before the page can publish. */
    const interrupted = (during: () => Promise<void>): DerivedComputes => {
      const compute = derivedComputes[ROLLUPS];
      if (typeof compute !== "function") throw new Error("Expected a compute");
      return {
        ...derivedComputes,
        [ROLLUPS]: async (db, ids) => {
          const values = await compute(db, ids);
          await during();
          return values;
        },
      };
    };

    it("stop publishing while the chain still holds its slot", () => {
      expect(SWEEP_PAGE_MAX_MS).toBeLessThan(
        SWEEP_SLOT_LEASE_MS - SWEEP_MULTI_PAGE_BUDGET_MS,
      );
    });

    it("never overwrite what a later chain published and settled", async () => {
      const item = await project("stalled");
      await settle();
      await requestTargetSweep(ctx.db, ROLLUPS);
      const page = await sweepDerivedTargetPage(
        ctx.db,
        interrupted(async () => {
          // A newer value this page's drain fence cannot see.
          await setCost(item.id, 300);
          await run(
            sql`DELETE FROM "DerivedDirtyTarget" WHERE compute = 'table:Project'`,
          );
          await requestTargetSweep(ctx.db, ROLLUPS);
          await sweep(derivedComputes, ROLLUPS);
          expect(await latestSweepMarker(ctx.db, ROLLUPS)).toBe(0);
          stall();
        }),
        ROLLUPS,
        null,
      );
      expect(page.done).toBe(false);
      expect((await estimates()).get(item.id)).toBe(300);
      vi.restoreAllMocks();
      await sweep(derivedComputes, ROLLUPS, page.cursor);
      expect((await estimates()).get(item.id)).toBe(300);
    });

    it("retry the same records in smaller pages", async () => {
      const parent = await project("parent");
      const ids = await children(parent.id, 4);
      await settle();
      await spoilRollups();
      await requestTargetSweep(ctx.db, ROLLUPS, undefined, ids);
      const { asked, computes } = spied(4);
      const late = await sweepDerivedTargetPage(
        ctx.db,
        interrupted(async () => stall()),
        ROLLUPS,
        null,
      );
      vi.restoreAllMocks();
      expect(late).toMatchObject({ done: false, cursor: { fenceRetries: 0 } });
      expect((await estimates()).get(ids[0]!)).toBe(UNTOUCHED);

      const next = await sweepDerivedTargetPage(
        ctx.db,
        computes,
        ROLLUPS,
        late.cursor,
      );
      expect([...asked.get(ROLLUPS)!]).toEqual(ids.slice(0, 2));
      await sweep(computes, ROLLUPS, next.cursor);
      const stored = await estimates();
      expect(ids.map((id) => stored.get(id))).toEqual([100, 100, 100, 100]);
    });

    it("fail once a single record is too slow, and keep its request", async () => {
      const item = await project("slow");
      await settle();
      await requestTargetSweep(ctx.db, ROLLUPS, undefined, [item.id]);
      const requested = await latestSweepMarker(ctx.db, ROLLUPS);
      await expect(
        sweepDerivedTargetPage(
          ctx.db,
          interrupted(async () => stall()),
          ROLLUPS,
          { latePages: 20 },
        ),
      ).rejects.toThrow("took over");
      vi.restoreAllMocks();
      expect(await latestSweepMarker(ctx.db, ROLLUPS)).toBe(requested);
    });

    it("publish nothing through a sink either", async () => {
      await insertFieldsFixture(ctx.db, "expense", {
        name: "Synthetic late line",
        lineKind: "principal",
        costType: "materials",
        trade: "planning",
      });
      await settle();
      const stored = async () =>
        (await run(sql`SELECT count(*)::int AS rows FROM "ExpenseShare"`))
          .rows[0]?.rows;
      const settled = await stored();
      expect(settled).toBeGreaterThan(0);
      await run(sql`DELETE FROM "ExpenseShare"`);
      await requestTargetSweep(ctx.db, "expense.shares");
      const sink = derivedComputes["expense.shares"];
      if (!sink || typeof sink === "function")
        throw new Error("Expected a sink");
      const late = await sweepDerivedTargetPage(
        ctx.db,
        {
          ...derivedComputes,
          "expense.shares": {
            ...sink,
            prepare: async (db, ids) => {
              const prepared = await sink.prepare(db, ids);
              stall();
              return prepared;
            },
          },
        },
        "expense.shares",
        null,
      );
      vi.restoreAllMocks();
      expect(late.done).toBe(false);
      expect(await stored()).toBe(0);
      await sweep(derivedComputes, "expense.shares", late.cursor);
      expect(await stored()).toBe(settled);
    });
  });

  describe("merged batches", () => {
    const shares = () =>
      rebuildDeclarations().find((entry) => entry.target === "expense.shares")!;
    const reach = async (writes: readonly DerivedWrite[]) =>
      [
        ...((await resolveReach(ctx.db, {}, shares(), { writes }, 100)).ids ??
          []),
      ].sort();
    const line = async (name: string) => {
      const item = await insertFieldsFixture(ctx.db, "product", {
        name: `Synthetic ${name}`,
      });
      const row = await insertFieldsFixture(ctx.db, "expense", {
        name: `Synthetic ${name} line`,
        lineKind: "principal",
        costType: "materials",
        trade: "planning",
        productId: item.id,
      });
      return { productId: item.id, expenseId: row.id };
    };

    it("reach only what their writes reach one at a time", async () => {
      const read = await line("recategorized");
      const unread = await line("renamed");
      const category = await insertFieldsFixture(ctx.db, "productCategory", {
        name: "Synthetic category",
      });
      await settleProducts();
      // `expense.shares` reads a Product's category, not its name.
      await run(sql`UPDATE "Product" SET "categoryId" = ${category.id}::uuid
        WHERE id = ${read.productId}::uuid`);
      await run(sql`UPDATE "Product" SET name = 'Synthetic renamed again'
        WHERE id = ${unread.productId}::uuid`);
      const rows = (await readCapturedWrites(ctx.db, 100)).filter(
        (row) => row.table === "Product",
      );
      expect(rows).toHaveLength(2);

      const apart = (
        await Promise.all(rows.map((row) => reach(groupCapturedWrites([row]))))
      )
        .flat()
        .sort();
      expect(apart).toEqual([read.expenseId]);
      expect(await reach(groupCapturedWrites(rows))).toEqual(apart);
      // One write per table unions the columns, so the rename reaches too.
      expect(await reach(mergeCapturedWrites(rows).writes)).toEqual(
        [read.expenseId, unread.expenseId].sort(),
      );
    });

    it("reads a broad row whose columns were lost as a creation", () => {
      const [write] = groupCapturedWrites([
        {
          compute: "table:Product",
          entityId: "00000000-0000-0000-0000-000000000000",
          version: "1",
          table: "Product",
          op: "update",
          ids: null,
          columns: null,
          previous: null,
          dirtyAt: new Date(),
        },
      ]);
      expect(write).toMatchObject({ broad: true, created: true });
    });
  });

  describe("drain admission", () => {
    /** The household gate's slot rules, with the queue beside it. */
    const gated = () => {
      const slots = new Map<string, { token: string; until: number }>();
      const sent: { kind: string; delaySeconds: number }[] = [];
      const env = fromPartial<Env>({
        BACKGROUND_QUEUE: {
          sendBatch: vi.fn(
            async (
              batch: { body: { kind: string }; delaySeconds?: number }[],
            ) => {
              for (const { body, delaySeconds = 0 } of batch)
                sent.push({ kind: body.kind, delaySeconds });
            },
          ),
        },
        CRON_GATE: {
          idFromName: () => fromPartial({}),
          get: () =>
            fromPartial({
              activeSlotCount: async () => 0,
              acquireSlot: async (
                pool: string,
                _holder: string,
                token: string,
                { leaseMs }: { leaseMs: number },
              ) => {
                const held = slots.get(pool);
                if (held && held.until > Date.now() && held.token !== token)
                  return { acquired: false, activeCount: 1 };
                slots.set(pool, { token, until: Date.now() + leaseMs });
                return { acquired: true, activeCount: 1 };
              },
              releaseSlot: async (pool: string) => slots.delete(pool),
            }),
        },
      });
      const drain = () =>
        withCfEnv(env, () =>
          executeBackgroundJobV4(ctx.db, { version: 4, kind: "derived_drain" }),
        );
      const drains = () => sent.filter(({ kind }) => kind === "derived_drain");
      return { drain, drains };
    };

    it("drains an isolated edit when its own wake arrives", async () => {
      const item = await project("isolated");
      await settle();
      await setCost(item.id, 200);
      await age(2);
      const { drain, drains } = gated();
      await drain();
      expect((await estimates()).get(item.id)).toBe(200);
      expect(drains()).toEqual([]);
    });

    it("leaves a burst queued once and stale, then drains it within the bound", async () => {
      const item = await project("burst");
      const later = await project("burst later");
      await settle();
      await setCost(item.id, 200);
      await age(40);
      await setCost(later.id, 200);
      const { drain, drains } = gated();
      await drain();
      await drain();
      await drain();
      expect((await estimates()).get(item.id)).toBe(100);
      expect(await isStale(item.id)).toBe(true);
      // Three wakes, one owed drain.
      expect(drains()).toHaveLength(1);
      expect(drains()[0]!.delaySeconds).toBeGreaterThanOrEqual(1);
      expect(drains()[0]!.delaySeconds).toBeLessThanOrEqual(2);

      // The writes never pause, but the oldest has waited long enough.
      await age(5);
      const { id } = await project("burst latest");
      await drain();
      const stored = await estimates();
      expect([item.id, later.id, id].map((key) => stored.get(key))).toEqual([
        200, 200, 100,
      ]);
      expect(await isStale(item.id)).toBe(false);
    });

    it("grows a grouped burst of small writes into ID sweeps, not a table sweep", async () => {
      const bystander = await project("bystander");
      const parent = await project("parent");
      const ids = await children(parent.id, 260);
      await forget();
      // Many small statements with different columns, merged into one drain.
      for (let start = 0; start < ids.length; start += 10) {
        const batch = ids.slice(start, start + 10);
        await run(
          start % 20
            ? sql`UPDATE "Project" SET "costEstimate" = 200 WHERE id = ANY(${uuidArrayParam(batch)})`
            : sql`UPDATE "Project" SET "costEstimate" = 200, "estimateMode" = "estimateMode", name = name || ' renamed' WHERE id = ANY(${uuidArrayParam(batch)})`,
        );
      }
      await run(sql`UPDATE "Project" SET name = 'Synthetic bystander renamed'
        WHERE id = ${bystander.id}::uuid`);
      await age(3);
      const { asked, computes } = spied();
      const outcome = await drainDerivedWrites(ctx.db, computes, {
        groupBursts: true,
      });
      expect(outcome).toMatchObject({ skipped: false, more: false });
      expect(outcome.broad).toContain(ROLLUPS);
      expect(await wholeTableRequests()).toEqual([]);
      await sweepAll(computes);
      const stored = await estimates();
      expect(ids.filter((id) => stored.get(id) !== 200)).toEqual([]);
      expect(asked.get(ROLLUPS)!.has(bystander.id)).toBe(false);
      expect(stored.has(bystander.id)).toBe(false);
    }, 60_000);

    it("strands nothing behind a drain that died holding the lease", async () => {
      const item = await project("orphaned");
      await settle();
      await setCost(item.id, 200);
      await age(3);
      expect(
        await acquireDrainLease(ctx.db, crypto.randomUUID(), 300_000),
      ).toBe(true);
      const { drain, drains } = gated();
      await drain();
      expect(drains()).toEqual([{ kind: "derived_drain", delaySeconds: 60 }]);
      await run(
        sql`UPDATE "DerivedDrain" SET "leasedUntil" = now() - interval '1 second'`,
      );
      await drain();
      expect((await estimates()).get(item.id)).toBe(200);
      expect(await isStale(item.id)).toBe(false);
    });

    it("does not make a sweep page recompute for a drain with nothing to do", async () => {
      const item = await project("page");
      await settle();
      await requestTargetSweep(ctx.db, ROLLUPS, undefined, [item.id]);
      const compute = derivedComputes[ROLLUPS];
      if (typeof compute !== "function") throw new Error("Expected a compute");
      const page = await sweepDerivedTargetPage(
        ctx.db,
        {
          ...derivedComputes,
          [ROLLUPS]: async (db, ids) => {
            const values = await compute(db, ids);
            await drainDerivedWrites(ctx.db, derivedComputes);
            return values;
          },
        },
        ROLLUPS,
        null,
      );
      expect(page.done).toBe(true);
    });
  });
});
