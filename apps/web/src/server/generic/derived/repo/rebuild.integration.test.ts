import { entitySchema } from "@cubby/schemas/entity";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { getDb } from "~/server/db/helpers/core";
import { kernelPass } from "~/server/db/kernel-schema";
import { setDataException } from "~/server/generic/data-quality/repo/exceptions";
import {
  derivedSink,
  type DerivedComputes,
} from "~/server/generic/derived/repo/compute";
import {
  readSnapshotState,
  snapshotCursor,
  DERIVED_SNAPSHOT_PASS,
  SNAPSHOT_FOLLOW_UP_LIMIT,
} from "~/server/generic/derived/repo/snapshot-state";
import { runSnapshotPage } from "~/server/generic/derived/snapshot.fixtures";
import { QueuedHouseholdGateBusyError } from "~/server/kernel/gate";
import { storedQuality } from "~/server/testing/quality.fixtures";
import {
  createProductIdentityFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { derivedComputes } from "~/server/workflows/derived-computes";

import { rebuildDeclarations, requestDerivedRebuild } from "./rebuild";

describe("hourly deterministic snapshot Pass", () => {
  const ctx = withTestDb();
  const cursor = async () => {
    const [row] = await getDb(ctx.db)
      .select()
      .from(kernelPass)
      .where(eq(kernelPass.name, DERIVED_SNAPSHOT_PASS));
    return snapshotCursor(z.json().parse(row?.cursor ?? null));
  };
  const stubbed = (): DerivedComputes =>
    Object.fromEntries(
      Object.keys(derivedComputes).map((key) => [
        key,
        derivedSink({ prepare: async () => null, publish: async () => {} }),
      ]),
    );
  const complete = async (computes: DerivedComputes) => {
    for (let page = 0; page < 500; page++)
      if (!(await runSnapshotPage(ctx.db, computes))) return;
    throw new Error("Synthetic snapshot did not finish");
  };
  const products = (names: string[]) =>
    Promise.all(
      names.map((name) =>
        createProductIdentityFixture(
          ctx.db,
          makeProductInput({ name }),
          ctx.actor,
        ),
      ),
    );

  it("shrinks abandoned pages and retains the prior value when a repeatedly terminated record is skipped", async () => {
    const ids = (
      await products(["Synthetic first", "Synthetic second", "Synthetic third"])
    )
      .map((row) => row.entityId)
      .sort();
    const seen: string[][] = [];
    const computes = {
      ...stubbed(),
      "product.price": Object.assign(
        async (_db: typeof ctx.db, page: readonly string[]) => {
          seen.push([...page]);
          return new Map(page.map((id) => [id, { value: 99, sort: 99 }]));
        },
        { preparationBatchSize: 2 },
      ),
    };
    // Creating the Products already queued one automatic cycle. An explicit repair promotes it.
    expect(await requestDerivedRebuild(ctx.db)).toEqual({ existing: true });
    expect((await cursor()).cursorAttempts).toBe(0);
    const price = rebuildDeclarations().find(
      (entry) => entry.compute === "product.price",
    )!;
    await getDb(ctx.db)
      .update(kernelPass)
      .set({
        cursor: {
          ...(await cursor()),
          target: price.target,
          cursorAttempts: 3,
        },
      })
      .where(eq(kernelPass.name, DERIVED_SNAPSHOT_PASS));
    await runSnapshotPage(ctx.db, computes);
    expect(seen[0]).toEqual([ids[0]]);
    await getDb(ctx.db).execute(
      sql`INSERT INTO "ProductReadSnapshot" ("entityId", price, "priceComputedAt") VALUES (${ids[1]}::uuid, 12, now()) ON CONFLICT ("entityId") DO UPDATE SET price = excluded.price`,
    );
    await getDb(ctx.db)
      .update(kernelPass)
      .set({
        cursor: {
          ...(await cursor()),
          target: price.target,
          afterId: ids[0]!,
          cursorAttempts: 7,
        },
      })
      .where(eq(kernelPass.name, DERIVED_SNAPSHOT_PASS));
    seen.length = 0;
    await complete(computes);
    expect(seen.some((page) => page.includes(ids[1]!))).toBe(false);
    expect(await readSnapshotState(ctx.db)).toMatchObject({
      running: false,
      failures: 1,
      error: expect.stringContaining("Rebuild skipped one record"),
    });
    expect(
      await getDb(ctx.db).execute(
        sql`SELECT price AS value FROM "ProductReadSnapshot" WHERE "entityId" = ${ids[1]}::uuid`,
        "objects",
      ),
    ).toEqual([{ value: 12 }]);
  });

  it("retains a failed target and completes later quality and search with the failure visible", async () => {
    const rows = await products([
      "Synthetic first",
      "Synthetic failed page",
      "Synthetic last",
    ]);
    const ids = rows.map((row) => row.entityId).sort();
    const realPhases = new Set(
      rebuildDeclarations()
        .filter(
          (entry) =>
            entry.rebuildPhase === "quality" || entry.rebuildPhase === "search",
        )
        .map((entry) => entry.compute),
    );
    const computes = {
      ...stubbed(),
      ...Object.fromEntries(
        Object.entries(derivedComputes).filter(([key]) => realPhases.has(key)),
      ),
      "product.price": Object.assign(
        async (_db: typeof ctx.db, page: readonly string[]) => {
          if (page.includes(ids[1]!))
            throw new Error("Synthetic provider unavailable");
          return new Map(page.map((id) => [id, { value: 12, sort: 12 }]));
        },
        { preparationBatchSize: 1 },
      ),
    };
    await requestDerivedRebuild(ctx.db);
    await complete(computes);
    expect(await readSnapshotState(ctx.db)).toMatchObject({
      running: false,
      failures: 1,
      failedPages: 1,
      finishedAt: expect.any(String),
      error: expect.stringContaining("Synthetic provider unavailable"),
    });
    expect(
      await getDb(ctx.db).execute(
        sql`SELECT EXISTS (SELECT 1 FROM "QualitySnapshot" WHERE "entityId" = ${ids[0]}::uuid) AS quality, EXISTS (SELECT 1 FROM "SearchDocument" WHERE "entityId" = ${ids[0]}::uuid AND "deletedAt" IS NULL) AS search`,
        "objects",
      ),
    ).toEqual([{ quality: true, search: true }]);
    expect(
      await getDb(ctx.db).execute(
        sql`SELECT price AS value FROM "ProductReadSnapshot" WHERE "entityId" = ${ids[2]}::uuid`,
        "objects",
      ),
    ).toEqual([{ value: 12 }]);
    await requestDerivedRebuild(ctx.db, { force: false });
    expect(await readSnapshotState(ctx.db)).toMatchObject({
      running: true,
      error: null,
    });
    expect(await requestDerivedRebuild(ctx.db)).toEqual({ existing: true });
  });

  it("publishes an edited Research record while the saved cursor is still on Email", async () => {
    const row = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic unbranded item", brandId: null }),
      ctx.actor,
    );
    const computes = {
      ...stubbed(),
      "quality.product": derivedComputes["quality.product"]!,
    };
    await requestDerivedRebuild(ctx.db, { force: false });
    await getDb(ctx.db)
      .update(kernelPass)
      .set({ cursor: { target: "product.dataQuality" } })
      .where(eq(kernelPass.name, DERIVED_SNAPSHOT_PASS));
    expect(await runSnapshotPage(ctx.db, computes)).toBe(true);
    expect(
      (await storedQuality(ctx.db, row.entityId))?.checks.product_brand,
    ).toBe("gap");

    const live = await setDataException(
      ctx.db,
      {
        entityId: row.id,
        check: "product_brand",
        reason: "not_applicable",
        note: "The synthetic item is unbranded.",
      },
      ctx.actor,
    );
    expect(live.gaps.map((gap) => gap.check)).not.toContain("product_brand");
    // Anchor the fixture's source revision to Postgres. The test runner and
    // the database can have different wall clocks.
    await getDb(ctx.db).execute(sql`
      UPDATE "Product" SET "updatedAt" = clock_timestamp() AT TIME ZONE 'UTC'
      WHERE id = ${row.entityId}`);
    await getDb(ctx.db)
      .update(kernelPass)
      .set({
        cursor: {
          ...(await cursor()),
          target: "email.dataQuality",
          afterId: "00000000-0000-4000-8000-000000000001",
          pages: 20,
        },
      })
      .where(eq(kernelPass.name, DERIVED_SNAPSHOT_PASS));
    const saved = await cursor();
    await requestDerivedRebuild(ctx.db, { force: false });
    await requestDerivedRebuild(ctx.db, { force: false });
    expect(await cursor()).toMatchObject({
      target: saved.target,
      afterId: saved.afterId,
      processedRecords: saved.processedRecords,
    });
    expect(await runSnapshotPage(ctx.db, computes)).toBe(true);
    expect(await cursor()).toMatchObject({
      target: saved.target,
      afterId: saved.afterId,
      processedRecords: saved.processedRecords + 1,
    });
    expect(
      (await storedQuality(ctx.db, row.entityId))?.checks.product_brand,
    ).toBe("waived");
    expect(await runSnapshotPage(ctx.db, computes)).toBe(true);
    expect((await cursor()).target).not.toBe(saved.target);
    await complete(computes);
    expect((await readSnapshotState(ctx.db)).history).toHaveLength(2);
  });

  it("publishes missing Work inputs before continuing a paused search phase", async () => {
    const [newProduct, alreadyPublished] = await products([
      "Synthetic Product that arrived during the pass",
      "Synthetic already assessed Product",
    ]);
    if (!newProduct || !alreadyPublished)
      throw new Error("Missing synthetic Products");
    await getDb(ctx.db).execute(sql`
      INSERT INTO "QualitySnapshot" ("entityId", kind, "rulesVersion", checks, "computedAt")
      VALUES (${alreadyPublished.entityId}, ${entitySchema.enum.product}, 1, '{"product_brand":"waived"}', '2026-09-02')
    `);
    const search = rebuildDeclarations().find(
      (entry) => entry.rebuildPhase === "search",
    );
    if (!search) throw new Error("Missing search declaration");
    const position = crypto.randomUUID();
    await getDb(ctx.db)
      .update(kernelPass)
      .set({
        cursor: {
          target: search.target,
          afterId: position,
          startedAt: "2026-09-02T00:00:00.000Z",
        },
      })
      .where(eq(kernelPass.name, DERIVED_SNAPSHOT_PASS));
    const computes = {
      ...stubbed(),
      "quality.product": derivedComputes["quality.product"]!,
    };
    // Each claim covers one bounded catch-up page. The search cursor stays put.
    for (let page = 0; page < 5; page++)
      expect(await runSnapshotPage(ctx.db, computes)).toBe(true);
    expect(await cursor()).toMatchObject({
      target: search.target,
      afterId: position,
      workInputCatchUp: null,
    });
    expect(await storedQuality(ctx.db, newProduct.entityId)).toMatchObject({
      checks: { product_brand: "gap" },
    });
    expect(
      await storedQuality(ctx.db, alreadyPublished.entityId),
    ).toMatchObject({ checks: { product_brand: "waived" } });
  });

  it("retries a dropped connection on the same cursor without counting a failure", async () => {
    await products(["Synthetic connection drop"]);
    const first = rebuildDeclarations()[0]!;
    const dropped = new Error("Failed query: begin", {
      cause: new Error("Connection terminated unexpectedly"),
    });
    const computes = {
      ...stubbed(),
      [first.compute]: Object.assign(
        async () => {
          throw dropped;
        },
        { preparationBatchSize: 1 },
      ),
    };
    await requestDerivedRebuild(ctx.db);
    await runSnapshotPage(ctx.db, computes);
    expect(await cursor()).toMatchObject({
      target: first.target,
      afterId: null,
      cursorAttempts: 1,
      failures: 0,
      passFailures: 0,
      failedPages: 0,
    });
    expect((await cursor()).error).toContain(
      "Connection terminated unexpectedly",
    );
    for (let retry = 0; retry < 3; retry++) {
      await getDb(ctx.db)
        .update(kernelPass)
        .set({ availableAt: new Date(0) })
        .where(eq(kernelPass.name, DERIVED_SNAPSHOT_PASS));
      await runSnapshotPage(ctx.db, computes);
    }
    expect(await cursor()).toMatchObject({
      failures: 1,
      error: expect.stringContaining("Rebuild skipped one record"),
    });
    expect((await cursor()).error).toContain(
      "Connection terminated unexpectedly",
    );
  });

  it("halves a timed-out publication and retries the same singleton after a preparation timeout", async () => {
    const ids = (await products(["Small one", "Small two"]))
      .map((row) => row.entityId)
      .sort();
    const price = rebuildDeclarations().find(
      (entry) => entry.compute === "product.price",
    )!;
    const seen: string[][] = [];
    const computes = {
      ...stubbed(),
      [price.compute]: derivedSink({
        preparationBatchSize: 2,
        prepare: async (db, page) => {
          seen.push([...page]);
          if (seen.length === 2)
            await getDb(db).execute(sql`
              DO $$ BEGIN RAISE SQLSTATE '57014' USING MESSAGE = 'Synthetic snapshot statement timeout'; END $$
            `);
          return page.length;
        },
        publish: async (tx, _ids, length) => {
          if (length > 1) {
            await getDb(tx).execute(sql`
              SET LOCAL transaction_timeout = 0;
              SET LOCAL transaction_timeout = '100ms';
            `);
            await getDb(tx).execute(sql`SELECT pg_sleep(0.3)`);
          }
        },
      }),
    };
    await requestDerivedRebuild(ctx.db);
    await getDb(ctx.db)
      .update(kernelPass)
      .set({ cursor: { ...(await cursor()), target: price.target } })
      .where(eq(kernelPass.name, DERIVED_SNAPSHOT_PASS));
    for (let retry = 0; retry < 2; retry++) {
      await runSnapshotPage(ctx.db, computes);
      expect(await cursor()).toMatchObject({
        target: price.target,
        afterId: null,
        pages: 0,
        cursorAttempts: retry,
      });
      expect(await readSnapshotState(ctx.db)).toMatchObject({
        running: true,
        error: expect.stringContaining(retry === 0 ? "25P04" : "57014"),
      });
      await getDb(ctx.db)
        .update(kernelPass)
        .set({ availableAt: new Date(0) })
        .where(eq(kernelPass.name, DERIVED_SNAPSHOT_PASS));
    }
    await runSnapshotPage(ctx.db, computes);
    expect(seen).toEqual([ids, [ids[0]], [ids[0]]]);
    expect(await cursor()).toMatchObject({
      afterId: ids[0],
      pages: 1,
      failedPages: 0,
    });
  });

  it("records and skips a single record that repeatedly exceeds its preparation budget", async () => {
    const [record] = await products(["Synthetic record that times out"]);
    const price = rebuildDeclarations().find(
      (entry) => entry.compute === "product.price",
    )!;
    await requestDerivedRebuild(ctx.db);
    await getDb(ctx.db)
      .update(kernelPass)
      .set({
        cursor: {
          ...(await cursor()),
          target: price.target,
          cursorAttempts: 2,
        },
      })
      .where(eq(kernelPass.name, DERIVED_SNAPSHOT_PASS));
    const computes = {
      ...stubbed(),
      [price.compute]: Object.assign(
        async () => {
          await getDb(ctx.db).execute(sql`
          DO $$ BEGIN RAISE SQLSTATE '57014' USING MESSAGE = 'Synthetic statement timeout'; END $$
        `);
          return new Map();
        },
        { preparationBatchSize: 1 },
      ),
    };
    await runSnapshotPage(ctx.db, computes);
    await getDb(ctx.db)
      .update(kernelPass)
      .set({ availableAt: new Date(0) })
      .where(eq(kernelPass.name, DERIVED_SNAPSHOT_PASS));
    await runSnapshotPage(ctx.db, computes);
    expect(await cursor()).toMatchObject({
      afterId: record!.entityId,
      failedPages: 1,
      error: expect.stringContaining("budget"),
    });
  });

  it("keeps the snapshot preparation budget when publication is refused by the gate", async () => {
    await products(["Synthetic queued publication"]);
    const price = rebuildDeclarations().find(
      (entry) => entry.compute === "product.price",
    )!;
    let busy = true;
    const computes = {
      ...stubbed(),
      [price.compute]: derivedSink({
        prepare: async () => true,
        async publish(_db, _ids, _prepared, remaining) {
          if (busy) throw new QueuedHouseholdGateBusyError();
          expect(remaining).toBe(1);
          return 1;
        },
      }),
    };
    await requestDerivedRebuild(ctx.db);
    await getDb(ctx.db)
      .update(kernelPass)
      .set({
        cursor: {
          ...(await cursor()),
          target: price.target,
          cursorAttempts: 2,
          followUps: SNAPSHOT_FOLLOW_UP_LIMIT - 1,
        },
      })
      .where(eq(kernelPass.name, DERIVED_SNAPSHOT_PASS));
    await runSnapshotPage(ctx.db, computes);
    expect(await cursor()).toMatchObject({
      target: price.target,
      afterId: null,
      cursorAttempts: 2,
      pages: 0,
      passFailures: 0,
      followUps: SNAPSHOT_FOLLOW_UP_LIMIT - 1,
    });
    busy = false;
    await getDb(ctx.db)
      .update(kernelPass)
      .set({ availableAt: new Date(0) })
      .where(eq(kernelPass.name, DERIVED_SNAPSHOT_PASS));
    await runSnapshotPage(ctx.db, computes);
    expect(await cursor()).toMatchObject({
      cursorAttempts: 0,
      pages: 1,
      passFailures: 0,
      followUps: SNAPSHOT_FOLLOW_UP_LIMIT,
    });
  });
});
