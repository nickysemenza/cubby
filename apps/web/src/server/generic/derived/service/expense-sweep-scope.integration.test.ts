import type { ExpenseLineKind } from "@cubby/schemas/expense-line-kind";
import type { ExpenseId, PurchaseId } from "@cubby/schemas/identifiers";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, eq, inArray, sql } from "drizzle-orm";
import { insertSettlementTransaction } from "tooling/test/settlement-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { expenseJointAllocationSql } from "~/domains/expense/server/repo/expense-project-allocation";
import {
  expenseSharesSink,
  expenseSharesStoredOrLiveSql,
  refreshExpenseShares,
} from "~/domains/expense/server/repo/expense-share-store";
import {
  loadExpenseAllocations,
  loadExpenseAllocationsLive,
} from "~/domains/household-contribution/server/repo/allocation";
import {
  expenseContributionsSink,
  refreshExpenseContributions,
} from "~/domains/household-contribution/server/repo/expense-contribution-store";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import {
  databaseForTransaction,
  getDb,
  withTransaction,
} from "~/server/db/helpers/core";
import {
  entityIdentity,
  expense,
  expenseAttribution,
  expenseContribution,
  expenseShare,
} from "~/server/db/schema";
import type { DerivedComputes } from "~/server/generic/derived/repo/compute";
import { snapshotCursor } from "~/server/generic/derived/repo/snapshot-state";
import {
  readCapturedWrites,
  requestTargetSweep,
} from "~/server/generic/derived/repo/write-capture";
import { drainDerivedWrites } from "~/server/generic/derived/service/drain";
import { rebuildSnapshotPage } from "~/server/generic/derived/service/rebuild";
import { sweepDerivedTargetPage } from "~/server/generic/derived/service/refresh";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import {
  drainFixtureDerivedWrites,
  fixtureComputes,
} from "~/server/testing/derived-refresh";
import type { PageJson } from "~/server/workflows/background-tasks/direct-page";

const DATE = "2026-05-10";
/** No refresh writes this time, so a row still carrying it was not written. */
const UNTOUCHED = new Date("2001-01-01T00:00:00.000Z");

const stores = [
  { target: "expense.shares", table: expenseShare, sink: expenseSharesSink },
  {
    target: "expense.contributions",
    table: expenseContribution,
    sink: expenseContributionsSink,
  },
] as const;

describe("expense projection sweep and rebuild scope", () => {
  const ctx = withTestDb("mcp");
  let queue: ReturnType<typeof captureBackgroundQueue>;

  beforeEach(() => {
    queue = captureBackgroundQueue();
  });
  afterEach(() => {
    queue.restore();
  });

  const computesWithPages = (size: number): DerivedComputes => ({
    ...fixtureComputes,
    ...Object.fromEntries(
      stores.map(({ target, sink }) => [
        target,
        { ...sink, preparationBatchSize: size },
      ]),
    ),
  });

  const line = async (
    purchaseId: PurchaseId | null,
    lineKind: ExpenseLineKind,
    cost: number | null,
    extra: Partial<typeof expense.$inferInsert> = {},
  ): Promise<ExpenseId> =>
    (
      await insertFieldsFixture(ctx.db, "expense", {
        purchaseId,
        name: `Synthetic ${lineKind}`,
        date: DATE,
        cost: cost === null ? null : moneyToMinor(cost),
        costType: "materials",
        lineKind,
        future: false,
        ...extra,
      })
    ).id;

  /** Every purchase shape whose allocation reads more than its own line. */
  const seed = async () => {
    const db = ctx.db;
    const household = await insertFieldsFixture(db, "ledgerParty", {
      name: "Synthetic Household",
      kind: "household",
    });
    const alpha = await insertFieldsFixture(db, "ledgerParty", {
      name: "Synthetic Alpha",
      kind: "member",
    });
    const beta = await insertFieldsFixture(db, "ledgerParty", {
      name: "Synthetic Beta",
      kind: "member",
    });
    const vendor = await insertFieldsFixture(db, "vendor", {
      name: "Synthetic Hardware",
    });
    const patio = await insertFieldsFixture(db, "project", {
      name: "Synthetic Patio",
      defaultTrade: "building",
    });
    const shed = await insertFieldsFixture(db, "project", {
      name: "Synthetic Shed",
      defaultTrade: "electrical",
    });
    const accounts = await Promise.all(
      [alpha, beta].map((party) =>
        insertFieldsFixture(db, "financialAccount", {
          name: `Synthetic card ${party.name}`,
          identity: { kind: "cash" },
          ledgerPartyId: party.id,
        }),
      ),
    );
    const purchase = async (
      values: { statedTotal?: number; cancelled?: boolean } = {},
    ) =>
      (
        await insertFieldsFixture(db, "purchase", {
          vendorId: vendor.id,
          date: DATE,
          defaultProjectId: patio.id,
          ...(values.statedTotal === undefined
            ? {}
            : { statedTotal: moneyToMinor(values.statedTotal) }),
          ...(values.cancelled ? { lifecycleDisposition: "cancelled" } : {}),
        })
      ).id;

    // Three uneven positives, one return, and adjustments in both directions.
    const mixed = await purchase();
    const mixedItem = await line(mixed, "principal", 60, {
      projectId: patio.id,
    });
    const mixedTax = await line(mixed, "tax", 8.05);
    const mixedLines = [
      mixedItem,
      mixedTax,
      await line(mixed, "principal", 33.33, { projectId: shed.id }),
      await line(mixed, "principal", 10.01),
      await line(mixed, "principal", -20, { projectId: shed.id }),
      await line(mixed, "discount", -3.01),
      await line(mixed, "tax", -1.67),
      await line(mixed, "shipping", 0.01),
    ];

    const unpriced = await purchase();
    const unpricedLines = [
      await line(unpriced, "principal", null),
      await line(unpriced, "principal", 25),
      await line(unpriced, "tax", 2.01),
      await line(unpriced, "unclassified", 4),
    ];

    const cancelled = await purchase({ statedTotal: 0, cancelled: true });
    const original = await line(cancelled, "principal", 100);
    const cancelledLines = [
      original,
      await line(cancelled, "principal", -100, { offsetsExpenseId: original }),
    ];

    const waived = await purchase({ statedTotal: 0 });
    const waivedLines = [
      await line(waived, "fee", 20),
      await line(waived, "discount", -20),
    ];

    // Two owners paid; each unbooked refund pairs with one of their credits.
    const refunded = await purchase();
    const refundedLines = [
      await line(refunded, "principal", 50),
      await line(refunded, "principal", -12),
      await line(refunded, "principal", -7),
    ];
    for (const [account, amount, kind] of [
      [accounts[0]!, 30, "purchase"],
      [accounts[1]!, 20, "purchase"],
      [accounts[0]!, -12, "refund"],
      [accounts[1]!, -7, "refund"],
    ] as const)
      await insertSettlementTransaction(db, {
        accountId: account.id,
        purchaseId: refunded,
        kind,
        status: "posted",
        amount,
        transactionDate: DATE,
        postedDate: DATE,
      });

    const standalone = await line(null, "principal", 33.34, {
      projectId: shed.id,
    });

    await getDb(db)
      .insert(expenseAttribution)
      .values(
        [household, alpha, beta].map((party) => ({
          expenseId: mixedItem,
          role: "beneficiary" as const,
          ledgerPartyId: party.id,
          weight: 1,
        })),
      );

    const ids = [
      ...mixedLines,
      ...unpricedLines,
      ...cancelledLines,
      ...waivedLines,
      ...refundedLines,
      standalone,
    ].sort();
    return {
      ids,
      mixedItem,
      mixedTax,
      mixedLines,
      cancelledLines,
      refundLines: refundedLines.slice(1),
      owners: [alpha.id, beta.id],
    };
  };

  const readRows = async (table: (typeof stores)[number]["table"]) => {
    const rows = await getDb(ctx.db).select().from(table);
    return rows
      .map(({ updatedAt: _updatedAt, ...row }) =>
        JSON.stringify(row, (_key, value: unknown) =>
          typeof value === "bigint" ? value.toString() : value,
        ),
      )
      .sort();
  };

  const readStores = async () =>
    Object.fromEntries(
      await Promise.all(
        stores.map(
          async ({ target, table }) => [target, await readRows(table)] as const,
        ),
      ),
    );

  /** Rebuild both stores through the expanding path, one record at a time. */
  const refreshExpanding = async (ids: readonly ExpenseId[]) => {
    for (const id of ids) {
      await refreshExpenseShares(ctx.db, [id]);
      await refreshExpenseContributions(ctx.db, [id]);
    }
    return readStores();
  };

  /** Make every stored row wrong, and leave some rows only a delete can fix. */
  const corruptStores = async (ids: readonly ExpenseId[]) => {
    const db = getDb(ctx.db);
    await db.update(expenseShare).set({ attributedCents: 999_999n });
    await db.update(expenseContribution).set({ amountCents: 999_999n });
    const [share] = await db.select().from(expenseShare).limit(1);
    const [contribution] = await db.select().from(expenseContribution).limit(1);
    if (!share || !contribution) throw new Error("Expected stored rows");
    await db
      .insert(expenseShare)
      .values(
        ids.map((id) => ({ ...share, expenseId: id, rowKey: "a:obsolete" })),
      );
    await db.insert(expenseContribution).values(
      ids.map((id) => ({
        ...contribution,
        expenseId: id,
        allocationKey: "~obsolete",
      })),
    );
  };

  const stamp = (table: (typeof stores)[number]["table"]) =>
    getDb(ctx.db).update(table).set({ updatedAt: UNTOUCHED });

  /** Expenses with a row written since the last stamp. */
  const writtenIds = async (table: (typeof stores)[number]["table"]) =>
    [
      ...new Set(
        (
          await getDb(ctx.db)
            .select({ id: table.expenseId, updatedAt: table.updatedAt })
            .from(table)
        )
          .filter((row) => row.updatedAt.getTime() !== UNTOUCHED.getTime())
          .map((row) => row.id),
      ),
    ].sort();

  const storedIds = async (table: (typeof stores)[number]["table"]) =>
    new Set(
      (await getDb(ctx.db).select({ id: table.expenseId }).from(table)).map(
        (row) => row.id,
      ),
    );

  /** Run a whole sweep, checking after each page what it wrote. */
  const sweep = async (
    { target, table }: (typeof stores)[number],
    ids: readonly ExpenseId[],
    size: number,
    cursor: PageJson | null = null,
    { allChanged = true }: { allChanged?: boolean } = {},
  ) => {
    const computes = computesWithPages(size);
    // A chain that starts with nothing requested has nothing to sweep.
    if (cursor === null) await requestTargetSweep(ctx.db, target);
    let afterId = "";
    let pages = 0;
    for (; pages <= ids.length + 1; pages++) {
      await stamp(table);
      const before = await storedIds(table);
      const page = ids.filter((id) => id > afterId).slice(0, size);
      const result = await sweepDerivedTargetPage(
        ctx.db,
        computes,
        target,
        cursor,
      );
      const after = await storedIds(table);
      const pageStored = page.filter((id) => after.has(id));
      const written = await writtenIds(table);
      if (allChanged) {
        expect(written).toEqual(pageStored);
      } else {
        // Diff-before-write skips unchanged rows, so every written ID must stay within the page.
        expect(written.filter((id) => !pageStored.includes(id))).toEqual([]);
      }
      // No live expense outside the page loses rows, even for a moment.
      expect(
        ids.filter(
          (id) => before.has(id) && !after.has(id) && !page.includes(id),
        ),
      ).toEqual([]);
      if (result.done) return pages + 1;
      cursor = result.cursor;
      afterId = page.at(-1)!;
    }
    throw new Error("Sweep did not finish");
  };

  const expectReadersMatchLive = async (ids: readonly ExpenseId[]) => {
    const db = getDb(ctx.db);
    const shares = async (query: ReturnType<typeof sql>) =>
      (
        await db.execute<Record<string, unknown>>(
          sql`SELECT * FROM (${query}) s`,
        )
      ).rows
        .map((row) => JSON.stringify(row))
        .sort();
    expect(await shares(expenseSharesStoredOrLiveSql(ids))).toEqual(
      await shares(expenseJointAllocationSql(ids)),
    );
    expect(await loadExpenseAllocations(ctx.db, { expenseIds: ids })).toEqual(
      await loadExpenseAllocationsLive(ctx.db, { expenseIds: ids }),
    );
  };

  const softDelete = async (ids: readonly ExpenseId[]) => {
    const db = getDb(ctx.db);
    const deletedAt = new Date();
    await db.update(expense).set({ deletedAt }).where(inArray(expense.id, ids));
    await db
      .update(entityIdentity)
      .set({ deletedAt })
      .where(inArray(entityIdentity.id, ids));
  };

  it("sweeps split purchases to the same rows as the expanding refresh", async () => {
    const { ids, mixedTax, cancelledLines, refundLines, owners } = await seed();
    await drainFixtureDerivedWrites(ctx.db);
    const expected = await refreshExpanding(ids);

    // The fixture reaches the purchase-wide rules it is meant to split.
    const db = getDb(ctx.db);
    const taxShares = await db
      .select()
      .from(expenseShare)
      .where(eq(expenseShare.expenseId, mixedTax));
    expect(taxShares).toHaveLength(3);
    expect(
      taxShares.reduce((sum, row) => sum + (row.attributedCents ?? 0n), 0n),
    ).toBe(805n);
    const cancelledFunders = await db
      .select()
      .from(expenseContribution)
      .where(inArray(expenseContribution.expenseId, cancelledLines));
    expect(
      cancelledFunders
        .filter((row) => row.role === "funder")
        .map((row) => row.basis),
    ).toEqual(["not_charged", "not_charged"]);

    const refundFunders = await db
      .select()
      .from(expenseContribution)
      .where(
        and(
          inArray(expenseContribution.expenseId, refundLines),
          eq(expenseContribution.role, "funder"),
        ),
      );
    expect(
      Object.fromEntries(
        refundFunders.map((row) => [row.amountCents, row.ledgerPartyId]),
      ),
    ).toEqual({ "-1200": owners[0], "-700": owners[1] });

    for (const size of [1, 2, 3]) {
      await corruptStores(ids);
      for (const store of stores) await sweep(store, ids, size);
      expect(await readStores()).toEqual(expected);
    }
    // A page that escalated to the drain lease keeps the same scope.
    await corruptStores(ids);
    for (const store of stores)
      await sweep(store, ids, 3, {
        afterId: null,
        upTo: 1,
        processed: 0,
        fenceRetries: 2,
      });
    expect(await readStores()).toEqual(expected);
    await expectReadersMatchLive(ids);
  });

  it("keeps the sweep marker until the last page and serves live values meanwhile", async () => {
    const { ids } = await seed();
    await drainFixtureDerivedWrites(ctx.db);
    await refreshExpanding(ids);
    await corruptStores(ids);
    const markers = async (target: string) =>
      (
        await getDb(ctx.db).execute<{ found: number }>(
          sql`SELECT 1 AS found FROM "DerivedDirtyTarget" WHERE compute = ${`sweep:${target}`}`,
        )
      ).rows.length;

    for (const { target } of stores) await requestTargetSweep(ctx.db, target);
    for (const { target } of stores) {
      let cursor: PageJson | null = null;
      for (let page = 0; page < ids.length; page++) {
        expect(await markers(target)).toBe(1);
        await expectReadersMatchLive(ids);
        const result = await sweepDerivedTargetPage(
          ctx.db,
          computesWithPages(5),
          target,
          cursor,
        );
        if (result.done) break;
        cursor = result.cursor;
      }
      expect(await markers(target)).toBe(0);
    }
    await expectReadersMatchLive(ids);
  });

  it("repairs every sibling from one page of the daily rebuild", async () => {
    const { ids, mixedLines } = await seed();
    await drainFixtureDerivedWrites(ctx.db);
    await refreshExpanding(ids);
    await corruptStores(ids);
    // Linked mail has no write capture, so siblings that earlier pages passed
    // rely on this page.
    const last = [...mixedLines].sort().at(-1)!;
    const afterId = ids[ids.indexOf(last) - 1]!;

    for (const { target, table } of stores) {
      await stamp(table);
      const result = await rebuildSnapshotPage(
        ctx.db,
        computesWithPages(1),
        snapshotCursor({ target, afterId }),
        {
          deadline: new Date(Date.now() + 25_000),
          signal: new AbortController().signal,
          renew: async () => true,
          fence: async () => {},
          fenced: (work) =>
            withTransaction(ctx.db, (tx) => work(databaseForTransaction(tx))),
        },
      );
      await withTransaction(ctx.db, async (tx) =>
        result.publish?.(databaseForTransaction(tx)),
      );
      expect(await writtenIds(table)).toEqual([...mixedLines].sort());
    }
  });

  it("clears the rows of soft-deleted siblings no page lists", async () => {
    const { ids, mixedItem, mixedTax } = await seed();
    await drainFixtureDerivedWrites(ctx.db);
    await refreshExpanding(ids);
    await softDelete([mixedItem]);
    // A write too broad to resolve by ID leaves its rows for the sweep.
    await getDb(ctx.db).execute(sql`DELETE FROM "DerivedDirtyTarget"`);
    for (const { table } of stores)
      expect((await storedIds(table)).has(mixedItem)).toBe(true);

    const live = ids.filter((id) => id !== mixedItem);
    for (const store of stores)
      await sweep(store, live, 2, null, { allChanged: false });

    for (const { table } of stores)
      expect((await storedIds(table)).has(mixedItem)).toBe(false);
    const swept = await readStores();
    expect(swept).toEqual(await refreshExpanding(live));
    const tax = await getDb(ctx.db)
      .select()
      .from(expenseShare)
      .where(eq(expenseShare.expenseId, mixedTax));
    expect(tax.map((row) => row.principalExpenseId)).not.toContain(mixedItem);
    expect(tax).toHaveLength(2);
  });

  it("still updates siblings when a targeted refresh names one expense", async () => {
    const { ids, mixedItem, mixedTax, mixedLines } = await seed();
    await drainFixtureDerivedWrites(ctx.db);
    await refreshExpanding(ids);

    // A publisher that says nothing about its pass expands to repair every corrupted sibling.
    await corruptStores(ids);
    for (const { table, sink } of stores) {
      await stamp(table);
      await sink.publish(
        ctx.db,
        [mixedItem],
        await sink.prepare(ctx.db, [mixedItem]),
        0,
      );
      expect(await writtenIds(table)).toEqual([...mixedLines].sort());
    }

    await refreshExpanding(ids);
    await getDb(ctx.db)
      .update(expense)
      .set({ cost: moneyToMinor(75) })
      .where(eq(expense.id, mixedItem));
    for (const { table } of stores) await stamp(table);
    await drainFixtureDerivedWrites(ctx.db);
    // Diff-before-write touches only changed rows within the purchase's siblings.
    const writtenShares = await writtenIds(expenseShare);
    expect(writtenShares).toContain(mixedItem);
    expect(writtenShares).toContain(mixedTax);
    expect(writtenShares.filter((id) => !mixedLines.includes(id))).toEqual([]);
    expect(await writtenIds(expenseContribution)).toEqual([mixedItem]);
    const drained = await readStores();
    expect(drained).toEqual(await refreshExpanding(ids));
    await expectReadersMatchLive(ids);
  });

  it("still updates siblings when a sweep covers only one expense", async () => {
    const { ids, mixedItem, mixedLines } = await seed();
    await drainFixtureDerivedWrites(ctx.db);
    const expected = await refreshExpanding(ids);
    await corruptStores(ids);
    for (const { target, table } of stores) {
      await stamp(table);
      await requestTargetSweep(ctx.db, target, undefined, [mixedItem]);
      let result = await sweepDerivedTargetPage(
        ctx.db,
        computesWithPages(1),
        target,
        null,
      );
      if (!result.done)
        result = await sweepDerivedTargetPage(
          ctx.db,
          computesWithPages(1),
          target,
          result.cursor,
        );
      expect(result.done).toBe(true);
      // No later page visits the siblings, so this one must keep them current.
      expect(await writtenIds(table)).toEqual([...mixedLines].sort());
    }
    const ofPurchase = (stored: Awaited<ReturnType<typeof readStores>>) =>
      Object.values(stored).map((rows) =>
        rows.filter((row) =>
          mixedLines.some((id) => row.includes(`"expenseId":"${id}"`)),
        ),
      );
    expect(ofPurchase(await readStores())).toEqual(ofPurchase(expected));
  });

  it("converges when a write lands between two pages of one purchase", async () => {
    const { ids, mixedLines } = await seed();
    await drainFixtureDerivedWrites(ctx.db);
    await refreshExpanding(ids);
    const [first, ...later] = [...mixedLines].sort();
    const changed = later.at(-1)!;

    // Sweep through the purchase's first line, then change its last one.
    const cursors = new Map<string, PageJson | null>();
    for (const { target } of stores) {
      await requestTargetSweep(ctx.db, target);
      let cursor: PageJson | null = null;
      for (const _id of ids.slice(0, ids.indexOf(first!) + 1))
        cursor = (
          await sweepDerivedTargetPage(
            ctx.db,
            computesWithPages(1),
            target,
            cursor,
          )
        ).cursor;
      cursors.set(target, cursor);
    }
    await getDb(ctx.db)
      .update(expense)
      .set({ cost: moneyToMinor(41.07) })
      .where(eq(expense.id, changed));
    await expectReadersMatchLive(ids);

    for (const { target } of stores) {
      let cursor = cursors.get(target) ?? null;
      for (let page = 0; page <= ids.length; page++) {
        const result = await sweepDerivedTargetPage(
          ctx.db,
          computesWithPages(1),
          target,
          cursor,
        );
        cursor = result.cursor;
        if (result.done) break;
      }
    }
    // The sweep forgets no write, so readers stay live until the drain.
    expect(
      (await readCapturedWrites(ctx.db, 100)).map((row) => row.entityId),
    ).toContain(changed);
    await expectReadersMatchLive(ids);

    await drainFixtureDerivedWrites(ctx.db);
    const settled = await readStores();
    expect(settled).toEqual(await refreshExpanding(ids));
    await expectReadersMatchLive(ids);
  });

  it.each(stores)(
    "rolls back a $target page that a drain of the same purchase overtakes",
    async ({ target, sink }) => {
      const { ids, mixedLines } = await seed();
      await drainFixtureDerivedWrites(ctx.db);
      await refreshExpanding(ids);
      const [first, ...later] = [...mixedLines].sort();
      const previous = ids[ids.indexOf(first!) - 1] ?? null;

      const published = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const sweeping = sweepDerivedTargetPage(
        ctx.db,
        {
          ...fixtureComputes,
          [target]: {
            ...sink,
            preparationBatchSize: 1,
            publish: async (...args) => {
              const result = await sink.publish(...args);
              published.resolve();
              await resume.promise;
              return result;
            },
          },
        } satisfies DerivedComputes,
        target,
        { afterId: previous, upTo: 1, processed: 0, fenceRetries: 0 },
      );
      let draining: ReturnType<typeof drainDerivedWrites> | undefined;
      try {
        await Promise.race([published.promise, sweeping]);
        await getDb(ctx.db)
          .update(expense)
          .set({ cost: moneyToMinor(41.07) })
          .where(eq(expense.id, later.at(-1)!));
        // The drain takes its lease, then waits for the page's row locks.
        draining = drainDerivedWrites(ctx.db, fixtureComputes);
        await expect
          .poll(
            async () =>
              (
                await getDb(ctx.db).execute<{ found: number }>(
                  sql`SELECT 1 AS found FROM pg_locks WHERE NOT granted`,
                )
              ).rows.length,
            { timeout: 15_000 },
          )
          .toBeGreaterThan(0);
      } finally {
        resume.resolve();
      }
      expect((await sweeping).cursor).toEqual(
        expect.objectContaining({ afterId: previous, fenceRetries: 1 }),
      );
      expect((await draining)?.failure).toBeUndefined();
      await drainFixtureDerivedWrites(ctx.db);
      const settled = await readStores();
      expect(settled).toEqual(await refreshExpanding(ids));
    },
  );
});
