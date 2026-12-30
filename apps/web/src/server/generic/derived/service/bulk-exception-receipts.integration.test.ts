import type { ScoredEntity } from "@cubby/schemas/data-quality";
import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { DERIVED_BROAD_ENTITY_ID } from "~/server/db/derived-write-schema";
import { unwrapDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  prepareQualityPublications,
  publishQualitySnapshots,
} from "~/server/generic/data-quality/repo/stored";
import {
  derivedSink,
  isDerivedSink,
  type DerivedComputes,
} from "~/server/generic/derived/repo/compute";
import { publishSnapshotPage } from "~/server/generic/derived/repo/rebuild";
import {
  deleteCapturedWrites,
  readCapturedWrites,
  settleSweepMarkers,
} from "~/server/generic/derived/repo/write-capture";
import { drainDerivedWrites } from "~/server/generic/derived/service/drain";
import {
  refreshDerivedForWrite,
  sweepDerivedTargetPage,
} from "~/server/generic/derived/service/refresh";
import { insertManyWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import { fixtureComputes } from "~/server/testing/derived-refresh";

const VENDORS = 620;
const PROJECTS = 500;
const EXCEPTIONS = VENDORS + PROJECTS;
/** No evaluator writes this, so a record still holding it was never republished. */
const UNTOUCHED = `{"untouched":"gap"}`;

const statusRow = z.object({
  rows: z.coerce.number(),
  owners: z.record(z.string(), z.number()),
  affected: z.coerce.number(),
  checked: z.coerce.number(),
  changed: z.coerce.number(),
  unchanged: z.coerce.number(),
  removed: z.coerce.number(),
  superseded: z.coerce.number(),
  shared: z.coerce.number(),
  pending: z.coerce.number(),
});

/** A reason-only edit of over 1,000 exceptions, and the receipt it leaves. */
describe("bulk exception reason edits", () => {
  const ctx = withTestDb("mcp");
  let queue: ReturnType<typeof captureBackgroundQueue>;
  beforeEach(() => {
    queue = captureBackgroundQueue();
  });
  afterEach(() => queue.restore());

  const run = async (query: ReturnType<typeof sql>) =>
    (await unwrapDb(ctx.db).execute<Record<string, unknown>>(query)).rows;
  const idsOf = async (query: ReturnType<typeof sql>) =>
    (await run(query)).map((row) => String(row.id));
  /** Every receipt, whose pending owners are always exactly its target rows. */
  const receipts = async () => {
    const rows = await run(sql`SELECT s.*, (
        SELECT count(*) FROM "DerivedWriteReceiptTarget" t WHERE t."receiptId" = s.id
      ) AS targets FROM "DerivedWriteReceiptStatus" s ORDER BY id`);
    expect(rows.map((row) => row.pending)).toEqual(
      rows.map((row) => row.targets),
    );
    return z.array(statusRow).parse(rows);
  };
  const targetRows = async () =>
    Number(
      (await run(sql`SELECT count(*) AS n FROM "DerivedWriteReceiptTarget"`))[0]
        ?.n,
    );
  const pending = () =>
    run(sql`SELECT "entityId"::text AS id, op, columns, previous
      FROM "DerivedDirtyTarget" WHERE compute = 'table:DataException' ORDER BY "entityId"`);
  const sweepTargets = async () =>
    (
      await run(
        sql`SELECT DISTINCT compute FROM "DerivedDirtyTarget" WHERE op = ${"sweep"} ORDER BY 1`,
      )
    ).map((row) => row.compute);
  const snapshots = async (kind: ScoredEntity) =>
    new Map(
      (
        await run(
          sql`SELECT "entityId"::text AS id, checks FROM "QualitySnapshot" WHERE kind = ${kind}`,
        )
      ).map((row) => [String(row.id), row.checks]),
    );

  /** Every vendor and project holds one exception whose reason waives nothing. */
  const seed = async () => {
    await insertManyWithShortcode(
      ctx.db,
      "vendor",
      Array.from({ length: VENDORS }, (_, index) => ({
        name: `Synthetic vendor ${index}`,
        // Its website check applies only to a vendor worth researching.
        orderEvidence: "online_account" as const,
      })),
    );
    await insertManyWithShortcode(
      ctx.db,
      "project",
      Array.from({ length: PROJECTS }, (_, index) => ({
        name: `Synthetic project ${index}`,
      })),
    );
    await run(sql`INSERT INTO "DataException" ("entityId", "entityKind", "check", reason, note)
      SELECT id, kind, CASE kind WHEN ${"vendor"} THEN 'vendor_website' ELSE 'project_kind' END,
        ${"research_duplicate_pending"}, 'synthetic'
      FROM "Entity" WHERE id IN (
        SELECT id FROM "Vendor" WHERE name LIKE 'Synthetic %' UNION ALL SELECT id FROM "Project")`);
    for (const kind of ["vendor", "project"] as const) await publish(kind);
    await run(sql`DELETE FROM "DerivedDirtyTarget"`);
    queue.messages.length = 0;
  };
  const owners = (kind: ScoredEntity) =>
    idsOf(sql`SELECT "entityId"::text AS id FROM "DataException"
      WHERE "entityKind" = ${kind} ORDER BY "entityId"`);
  const publish = async (kind: ScoredEntity, ids?: readonly string[]) => {
    const page = ids ?? (await owners(kind));
    const rows = await prepareQualityPublications(ctx.db, kind, page);
    return publishQualitySnapshots(ctx.db, { kind, ids: page, rows });
  };
  const setReason = (reason: string) =>
    run(sql`UPDATE "DataException" SET reason = ${reason}`);
  const drainAllCaptures = async (
    computes: DerivedComputes = fixtureComputes,
  ) => {
    for (let page = 0; page < 10; page++) {
      const outcome = await drainDerivedWrites(ctx.db, computes);
      expect(outcome.failure).toBeUndefined();
      if (!outcome.more) return;
    }
    throw new Error("Derived write drain did not finish within 10 pages");
  };
  const settle = async (computes: DerivedComputes = fixtureComputes) => {
    await drainAllCaptures(computes);
    await queue.drain(ctx.db, { maxTasks: 200 });
  };
  /** The stored checks equal a fresh evaluation of every owner of the kind. */
  const expectRebuilt = async (kind: ScoredEntity) => {
    const stored = await snapshots(kind);
    const live = await prepareQualityPublications(
      ctx.db,
      kind,
      await owners(kind),
    );
    expect(live.length).toBeGreaterThan(0);
    expect(new Map(live.map((row) => [row.entityId, row.checks]))).toEqual(
      new Map(live.map((row) => [row.entityId, stored.get(row.entityId)])),
    );
  };

  it("refreshes only the owners it names, and counts each once", async () => {
    await seed();
    const task = await insertFieldsFixture(ctx.db, "task", {
      name: "Synthetic task",
    });
    const bystander = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic vendor without an exception",
    });
    await publish("task", [task.id]);
    await publish("vendor", [bystander.id]);
    await run(sql`UPDATE "QualitySnapshot" SET checks = ${UNTOUCHED}::jsonb
      WHERE "entityId" = ANY(${uuidArrayParam([task.id, bystander.id])})`);
    await run(sql`DELETE FROM "DerivedDirtyTarget"`);
    const before = new Map([
      ...(await snapshots("vendor")),
      ...(await snapshots("project")),
    ]);

    // Give some rows the reason they already hold: they are not part of the write.
    const [idle] = await idsOf(
      sql`SELECT id::text FROM "DataException" ORDER BY id LIMIT 1`,
    );
    await run(
      sql`UPDATE "DataException" SET reason = ${"not_applicable"} WHERE id = ${idle}::uuid`,
    );
    await settle();
    expect(await receipts()).toEqual([]);
    await setReason("not_applicable");

    const rows = await pending();
    expect(rows).toHaveLength(EXCEPTIONS - 1);
    expect(rows.map((row) => row.id)).not.toContain(DERIVED_BROAD_ENTITY_ID);
    expect(rows.every((row) => row.previous === null)).toBe(true);
    expect(await receipts()).toEqual([
      expect.objectContaining({
        rows: EXCEPTIONS - 1,
        affected: EXCEPTIONS - 1,
        checked: 0,
        pending: EXCEPTIONS - 1,
      }),
    ]);

    expect((await drainDerivedWrites(ctx.db, fixtureComputes)).broad).toEqual([
      "project.dataQuality",
      "vendor.dataQuality",
    ]);
    expect(await sweepTargets()).toEqual([
      "sweep:project.dataQuality",
      "sweep:vendor.dataQuality",
    ]);
    await settle();

    const after = new Map([
      ...(await snapshots("vendor")),
      ...(await snapshots("project")),
    ]);
    const changed = [...before].filter(
      ([id, checks]) =>
        JSON.stringify(after.get(id)) !== JSON.stringify(checks),
    ).length;
    expect(changed).toBeGreaterThan(1000);
    const [receipt] = await receipts();
    // One owner was already waived by the single edit above.
    expect(receipt).toMatchObject({
      affected: EXCEPTIONS - 1,
      checked: EXCEPTIONS - 1,
      changed: changed - 1,
      unchanged: EXCEPTIONS - changed,
      removed: 0,
      superseded: 0,
      shared: 0,
      pending: 0,
    });
    for (const id of [task.id, bystander.id])
      expect(
        await run(
          sql`SELECT checks FROM "QualitySnapshot" WHERE "entityId" = ${id}::uuid`,
        ),
      ).toEqual([{ checks: JSON.parse(UNTOUCHED) }]);
    await expectRebuilt("vendor");
    await expectRebuilt("project");
  });

  it("falls back to a broad write without proof", async () => {
    await seed();
    const broadAfter = async (...statements: ReturnType<typeof sql>[]) => {
      const seen: unknown[] = [];
      await unwrapDb(ctx.db)
        .transaction(async (tx) => {
          for (const statement of statements) await tx.execute(statement);
          const { rows } = await tx.execute<Record<string, unknown>>(sql`
            SELECT (SELECT array_agg("entityId"::text) FROM "DerivedDirtyTarget"
                WHERE compute = 'table:DataException') AS ids,
              (SELECT count(*)::int FROM "DerivedWriteReceipt") AS receipts`);
          seen.push(...rows);
          throw new Error("synthetic rollback");
        })
        .catch((error: unknown) => {
          if (!(
            error instanceof Error && error.message === "synthetic rollback"
          ))
            throw error;
        });
      return seen;
    };
    const broad = [{ ids: [DERIVED_BROAD_ENTITY_ID], receipts: 0 }];
    const reason = sql`UPDATE "DataException" SET reason = ${"not_applicable"}`;

    expect(
      await broadAfter(sql`UPDATE "DataException" SET "updatedAt" = now()`),
      "only the timestamp changed",
    ).toEqual(broad);
    expect(
      await broadAfter(
        sql`UPDATE "DataException" SET reason = ${"not_applicable"}, note = 'synthetic note'`,
      ),
      "another column changed",
    ).toEqual(broad);
    expect(
      await broadAfter(
        sql`UPDATE "DataException" SET "check" = 'synthetic_check', reason = ${"not_applicable"}`,
      ),
      "the exempted check changed",
    ).toEqual(broad);
    expect(
      await broadAfter(sql`UPDATE "DataException" SET id = CASE
        WHEN id = (SELECT min(id::text)::uuid FROM "DataException") THEN gen_random_uuid() ELSE id END,
        reason = ${"not_applicable"}`),
      "a row changed its id",
    ).toEqual(broad);
    expect(
      await broadAfter(sql`UPDATE "DataException" SET id = gen_random_uuid()`),
      "every row changed its id",
    ).toEqual(broad);
    const [trigger] =
      await run(sql`SELECT pg_get_triggerdef(oid) AS ddl FROM pg_trigger
      WHERE tgname = 'DataException_derived_capture_update'`);
    expect(
      await broadAfter(
        sql.raw(
          String(trigger?.ddl)
            .replace("CREATE TRIGGER", "CREATE OR REPLACE TRIGGER")
            .replace('"project",', ""),
        ),
        reason,
      ),
      "an undeclared owner kind",
    ).toEqual(broad);
    expect(
      await broadAfter(
        sql`INSERT INTO "DataException" ("entityId", "entityKind", "check", reason, note)
          SELECT "entityId", "entityKind", 'synthetic_' || n, reason, note
          FROM "DataException", generate_series(1, 9) n`,
        sql`DELETE FROM "DerivedDirtyTarget"`,
        reason,
      ),
      "over 10,000 rows",
    ).toEqual(broad);
    expect(
      await broadAfter(sql`DELETE FROM "DataException"`),
      "a delete",
    ).toEqual(broad);

    // The rolled-back statements left nothing, and an app edit also stamps updatedAt.
    expect([await pending(), await receipts(), await targetRows()]).toEqual([
      [],
      [],
      0,
    ]);
    await run(
      sql`UPDATE "DataException" SET reason = ${"not_applicable"}, "updatedAt" = now()`,
    );
    expect(await pending()).toHaveLength(EXCEPTIONS);
  });

  it("accepts exactly 10,000 changes, deduplicates owners, and rolls back the receipt with the write", async () => {
    await seed();
    await run(sql`INSERT INTO "DataException" ("entityId", "entityKind", "check", reason, note)
      SELECT "entityId", "entityKind", 'synthetic_' || n, reason, note
      FROM "DataException", generate_series(1, 8) n
      ORDER BY n, "entityId" LIMIT ${10_000 - EXCEPTIONS}`);
    await run(sql`DELETE FROM "DerivedDirtyTarget"`);
    const refused = new Error("synthetic write rollback");
    await expect(
      withTransactionDatabase(ctx.db, async (tx) => {
        await unwrapDb(tx).execute(
          sql`UPDATE "DataException" SET reason = ${"not_applicable"}`,
        );
        const { rows } = await unwrapDb(tx).execute<
          Record<string, unknown>
        >(sql`
          SELECT rows, owners, affected FROM "DerivedWriteReceipt"`);
        expect(rows).toEqual([
          {
            rows: 10_000,
            owners: { vendor: VENDORS, project: PROJECTS },
            affected: EXCEPTIONS,
          },
        ]);
        expect(await receipts()).toEqual([]);
        expect(await pending()).toEqual([]);
        throw refused;
      }),
    ).rejects.toBe(refused);
    expect(await receipts()).toEqual([]);
    expect(await pending()).toEqual([]);
    await setReason("not_applicable");
    expect(await pending()).toHaveLength(10_000);
    expect(await receipts()).toMatchObject([
      { rows: 10_000, affected: EXCEPTIONS, pending: EXCEPTIONS },
    ]);
    await setReason("not_applicable");
    expect(await receipts()).toHaveLength(1);
    await settle();
    expect(await receipts()).toMatchObject([
      { checked: EXCEPTIONS, changed: EXCEPTIONS, shared: 0, pending: 0 },
    ]);
  });

  it("keeps what other pending writes of the same rows reach", async () => {
    await seed();
    const old = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic former owner",
    });
    await publish("vendor", [old.id]);
    const [moved, created] = await idsOf(
      sql`SELECT id::text FROM "DataException" WHERE "entityKind" = ${"vendor"} ORDER BY id LIMIT 2`,
    );
    const [current] = await run(
      sql`SELECT "entityId"::text AS id FROM "DataException" WHERE id = ${moved}::uuid`,
    );
    await run(
      sql`UPDATE "DataException" SET "entityId" = ${old.id}::uuid WHERE id = ${moved}::uuid`,
    );
    await run(sql`DELETE FROM "DerivedDirtyTarget"`);
    // Its stored checks now predate the move back.
    await run(
      sql`UPDATE "QualitySnapshot" SET checks = ${UNTOUCHED}::jsonb WHERE "entityId" = ${old.id}::uuid`,
    );
    await run(
      sql`UPDATE "DataException" SET "entityId" = ${current?.id}::uuid WHERE id = ${moved}::uuid`,
    );
    await run(sql`INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op)
      VALUES ('table:DataException', ${created}::uuid, 'insert')`);

    await setReason("not_applicable");
    const rows = new Map((await pending()).map((row) => [row.id, row]));
    expect(rows.get(moved)).toMatchObject({
      op: "update",
      columns: expect.arrayContaining(["entityId", "reason"]),
      previous: { entityId: [old.id] },
    });
    expect(rows.get(created)).toMatchObject({ op: "insert", columns: null });
    await settle();
    await expectRebuilt("vendor");
    const [refreshedOld] = await prepareQualityPublications(ctx.db, "vendor", [
      old.id,
    ]);
    expect((await snapshots("vendor")).get(old.id)).toEqual(
      refreshedOld?.checks,
    );
    expect((await receipts())[0]).toMatchObject({
      affected: EXCEPTIONS,
      pending: 0,
    });

    // A pending broad write still sweeps every kind it reached.
    await run(
      sql`UPDATE "DataException" SET note = note || ' edited', reason = ${"confirmed"}`,
    );
    await setReason("not_applicable");
    expect((await pending()).map((row) => row.id)).toContain(
      DERIVED_BROAD_ENTITY_ID,
    );
    await drainDerivedWrites(ctx.db, fixtureComputes);
    expect(await sweepTargets()).toContain("sweep:task.dataQuality");
    await settle();
    expect((await receipts()).map((row) => row.pending)).toEqual([0, 0]);
    await expectRebuilt("vendor");
    await expectRebuilt("project");
  });

  it("settles only what a publication read, and only once", async () => {
    await seed();
    const page = (await owners("vendor")).slice(0, 100);
    const vendorRows = (ids = page) =>
      prepareQualityPublications(ctx.db, "vendor", ids);
    const publishRows = (
      rows: Awaited<ReturnType<typeof vendorRows>>,
      ids = page,
    ) => publishQualitySnapshots(ctx.db, { kind: "vendor", ids, rows });

    // Read while the first edit was still uncommitted: it covers neither receipt.
    const stale = await unwrapDb(ctx.db).transaction(async (tx) => {
      await tx.execute(
        sql`UPDATE "DataException" SET reason = ${"not_applicable"}`,
      );
      return vendorRows();
    });
    await publishRows(stale);
    expect((await receipts())[0]).toMatchObject({
      checked: 0,
      pending: EXCEPTIONS,
    });

    // Read between the two edits: it covers the first alone.
    const between = await vendorRows();
    await setReason("confirmed");
    await publishRows(between);
    expect(await receipts()).toMatchObject([
      { checked: 100, changed: 100, shared: 0, pending: EXCEPTIONS - 100 },
      { checked: 0, pending: EXCEPTIONS },
    ]);

    // A refused publication takes its outcomes back with its values.
    const both = (await owners("vendor")).slice(0, 200);
    const fresh = await vendorRows(both);
    await expect(
      publishSnapshotPage(ctx.db, async (tx) => {
        await publishQualitySnapshots(tx, {
          kind: "vendor",
          ids: both,
          rows: fresh,
        });
        throw new Error("synthetic refusal");
      }),
    ).rejects.toThrow("synthetic refusal");
    expect((await receipts())[1]).toMatchObject({
      checked: 0,
      pending: EXCEPTIONS,
    });

    // One publication answers both receipts; a racing copy and a retry add
    // nothing to either.
    for (const copies of [2, 1]) {
      await Promise.all(
        Array.from({ length: copies }, () => publishRows(fresh, both)),
      );
      expect(await receipts()).toMatchObject([
        { checked: 200, changed: 200, shared: 0, pending: EXCEPTIONS - 200 },
        {
          checked: 200,
          changed: 100,
          unchanged: 100,
          shared: 100,
          pending: EXCEPTIONS - 200,
        },
      ]);
    }

    // A publication that already stood newer is not this one's outcome.
    const later = (await owners("vendor")).slice(200, 210);
    const late = await vendorRows(later);
    await run(sql`UPDATE "QualitySnapshot" SET "computedAt" = "computedAt" + interval '1 hour'
      WHERE "entityId" = ANY(${uuidArrayParam(later)})`);
    await publishRows(late, later);
    expect(await receipts()).toMatchObject([
      { checked: 200, superseded: 10, shared: 0 },
      { checked: 200, superseded: 10, shared: 110 },
    ]);

    // The same transaction cannot order its own write against its read.
    await withTransactionDatabase(ctx.db, async (tx) => {
      const ids = (await owners("project")).slice(0, 5);
      const rows = await prepareQualityPublications(tx, "project", ids);
      await unwrapDb(tx).execute(
        sql`UPDATE "DataException" SET reason = ${"not_applicable"}`,
      );
      await publishQualitySnapshots(tx, { kind: "project", ids, rows });
    });
    expect((await receipts())[2]).toMatchObject({
      checked: 0,
      pending: EXCEPTIONS,
    });
    await settle();
    expect((await receipts()).map((row) => row.pending)).toEqual([0, 0, 0]);
    await expectRebuilt("project");
  });

  /** Run `first` in a transaction held open until `second` waits on it. */
  const overlap = async (
    first: (tx: typeof ctx.db) => Promise<unknown>,
    second: () => Promise<unknown>,
    rollback = false,
  ) => {
    let waiting: Promise<unknown> | undefined;
    const refused = new Error("synthetic competing rollback");
    await withTransactionDatabase(ctx.db, async (tx) => {
      await first(tx);
      waiting = second();
      await expect
        .poll(() =>
          run(sql`SELECT FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`),
        )
        .toHaveLength(1);
      if (rollback) throw refused;
    }).catch((error: unknown) => {
      if (error !== refused) throw error;
    });
    await waiting;
  };

  it("counts an owner two publications race for once in each receipt", async () => {
    await seed();
    const page = (await owners("vendor")).slice(0, 10);
    const read = () => prepareQualityPublications(ctx.db, "vendor", page);
    await setReason("not_applicable");
    const older = await read();
    await setReason("confirmed");
    const newer = await read();
    // Neither publication holds a snapshot row, so they meet at the targets.
    await run(sql`UPDATE "QualitySnapshot" SET "computedAt" = "computedAt" + interval '1 hour'
      WHERE "entityId" = ANY(${uuidArrayParam(page)})`);
    await overlap(
      (tx) =>
        publishQualitySnapshots(tx, { kind: "vendor", ids: page, rows: older }),
      () =>
        publishQualitySnapshots(ctx.db, {
          kind: "vendor",
          ids: page,
          rows: newer,
        }),
    );
    // The second settled only the later receipt, so it shares nothing.
    expect(await receipts()).toMatchObject([
      { superseded: 10, shared: 0, pending: EXCEPTIONS - 10 },
      { superseded: 10, shared: 0, pending: EXCEPTIONS - 10 },
    ]);
  });

  it("settles removal when the publication holding its target rolls back", async () => {
    await seed();
    await setReason("not_applicable");
    const [gone] = (await owners("vendor")).slice(0, 1);
    if (!gone) throw new Error("Expected a vendor");
    const ids = [gone];
    const prepared = await prepareQualityPublications(ctx.db, "vendor", ids);
    // The remaining obligation for this owner is its ID sweep.
    await run(sql`DELETE FROM "DerivedDirtyTarget"`);
    await run(sql`INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op)
      VALUES ('sweep:vendor.dataQuality', ${gone}::uuid, ${"sweep"})`);
    await overlap(
      async (tx) => {
        await publishQualitySnapshots(tx, {
          kind: "vendor",
          ids,
          rows: prepared,
        });
        await setDeleted(ids, true);
      },
      () =>
        settleSweepMarkers(
          ctx.db,
          "vendor.dataQuality",
          Number.MAX_SAFE_INTEGER,
        ),
      true,
    );
    expect(await receipts()).toMatchObject([
      { checked: 1, removed: 1, changed: 0, pending: EXCEPTIONS - 1 },
    ]);
  });

  it("rolls back receipt settlement when the source commit fence refuses a publication", async () => {
    await seed();
    await setReason("not_applicable");
    const ids = await idsOf(sql`SELECT id::text FROM "DataException"
      WHERE "entityKind" = ${"vendor"} ORDER BY id LIMIT 10`);
    const vendor = fixtureComputes["quality.vendor"];
    if (!vendor || !isDerivedSink(vendor)) throw new Error("Expected a sink");
    const racing: DerivedComputes = {
      ...fixtureComputes,
      "quality.vendor": derivedSink({
        ...vendor,
        publish: async (...args) => {
          await vendor.publish(...args);
          await setReason("confirmed");
        },
      }),
    };
    const outcome = await refreshDerivedForWrite(ctx.db, racing, [
      { table: "DataException", columns: ["reason"], ids },
    ]);
    expect(outcome.fenced).toContain("vendor.dataQuality");
    expect(await receipts()).toMatchObject([
      { checked: 0, pending: EXCEPTIONS },
      { checked: 0, pending: EXCEPTIONS },
    ]);
    await settle();
    expect(await receipts()).toMatchObject([
      { checked: EXCEPTIONS, pending: 0 },
      { checked: EXCEPTIONS, shared: EXCEPTIONS, pending: 0 },
    ]);
    await expectRebuilt("vendor");
  });

  /** Delete vendors, or restore them, on both rows the app writes. */
  const setDeleted = async (
    ids: readonly (string | undefined)[],
    deleted: boolean,
  ) => {
    for (const table of ["Entity", "Vendor"])
      await run(sql`UPDATE ${sql.identifier(table)}
        SET "deletedAt" = ${deleted ? sql`now()` : sql`NULL`}
        WHERE id = ANY(${uuidArrayParam(z.array(z.string()).parse(ids))})`);
  };

  it("counts an owner still gone when its refresh finishes as removed", async () => {
    await seed();
    await setReason("not_applicable");
    const [restored, gone, merged, kept] = await owners("vendor");
    if (!gone) throw new Error("Expected a vendor");
    const before = (await snapshots("vendor")).get(gone);
    await setDeleted([restored, gone, merged], true);
    await run(
      sql`UPDATE "Entity" SET "mergedIntoId" = ${kept}::uuid WHERE id = ${merged}::uuid`,
    );

    // Finishing unrelated writes does not end the wait.
    await run(
      sql`UPDATE "Vendor" SET name = name || ' renamed' WHERE id = ${kept}::uuid`,
    );
    const unrelated = z
      .array(
        z.object({
          compute: z.string(),
          entityId: z.string(),
          version: z.string(),
        }),
      )
      .parse(
        await run(sql`SELECT compute, "entityId"::text, version::text
          FROM "DerivedDirtyTarget" WHERE "entityId" = ${kept}::uuid`),
      );
    expect(unrelated).toHaveLength(1);
    await deleteCapturedWrites(ctx.db, unrelated, async () => {});
    expect((await receipts())[0]).toMatchObject({
      removed: 0,
      pending: EXCEPTIONS,
    });

    // Restored in time, an owner is refreshed like any other. The drain asks
    // no sweep for the two still gone, so nothing owes them once it is done.
    await setDeleted([restored], false);
    await drainAllCaptures();
    expect((await receipts())[0]).toMatchObject({ removed: 2 });

    // Deleted after that, one waits for the sweep that still lists it.
    const listed = await idsOf(sql`SELECT DISTINCT d."entityId"::text AS id
      FROM "DerivedDirtyTarget" d
      JOIN "DerivedWriteReceiptTarget" t ON t."entityId" = d."entityId"
      WHERE d.compute = 'sweep:vendor.dataQuality'`);
    const late = listed.find((id) => id !== kept && id !== restored);
    await setDeleted([late], true);
    const sweep = async (target: string) => {
      let cursor: Parameters<typeof sweepDerivedTargetPage>[3] = null;
      for (;;) {
        const page = await sweepDerivedTargetPage(
          ctx.db,
          fixtureComputes,
          target,
          cursor,
        );
        if (page.done) return;
        cursor = page.cursor;
      }
    };
    await sweep("project.dataQuality");
    expect((await receipts())[0]).toMatchObject({
      removed: 2,
      pending: listed.length,
    });
    await sweep("vendor.dataQuality");
    const [receipt] = await receipts();
    expect(receipt).toMatchObject({
      checked: EXCEPTIONS,
      changed: EXCEPTIONS - 3,
      removed: 3,
      pending: 0,
    });
    expect(await targetRows()).toBe(0);

    // Restored later, it is refreshed for that edit; the receipt stands.
    await settle();
    await setDeleted([gone], false);
    await settle();
    expect((await snapshots("vendor")).get(gone)).not.toEqual(before);
    await expectRebuilt("vendor");
    expect(await receipts()).toEqual([receipt]);
  });

  it("retires a removed owner whichever finisher commits last", async () => {
    await seed();
    const [first, second] = await owners("vendor");
    if (!first || !second) throw new Error("Expected two vendors");
    for (const [gone, sweepFirst, waiting] of [
      [first, true, 1],
      [second, false, 2],
    ] as const) {
      await setReason(sweepFirst ? "not_applicable" : "confirmed");
      await setDeleted([gone], true);
      // It still owes one captured write and one sweep request.
      await run(sql`DELETE FROM "DerivedDirtyTarget" WHERE compute <> 'table:DataException'
        OR "entityId" NOT IN (SELECT id FROM "DataException"
          WHERE "entityId" = ANY(${uuidArrayParam([first, gone])}))`);
      await run(sql`INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op)
        VALUES ('sweep:vendor.dataQuality', ${gone}::uuid, ${"sweep"})`);
      const [exception] = await idsOf(
        sql`SELECT id::text FROM "DataException" WHERE "entityId" = ${gone}::uuid`,
      );
      const rows = (await readCapturedWrites(ctx.db, 10)).filter(
        (row) => row.entityId === exception,
      );
      expect(rows).toHaveLength(1);
      const drained = (db: typeof ctx.db) =>
        deleteCapturedWrites(db, rows, async () => {});
      const swept = (db: typeof ctx.db) =>
        settleSweepMarkers(db, "vendor.dataQuality", Number.MAX_SAFE_INTEGER);
      const owed = async () =>
        (
          await run(
            sql`SELECT FROM "DerivedWriteReceiptTarget" WHERE "entityId" = ${gone}::uuid`,
          )
        ).length;
      expect(await owed()).toBe(waiting);
      const [held, last] = sweepFirst ? [swept, drained] : [drained, swept];
      await overlap(held, () => last(ctx.db));
      expect(await owed()).toBe(0);
    }
    // The later edit also named the first owner, which still owes its write.
    expect(await receipts()).toMatchObject([
      { removed: 2, shared: 0 },
      { removed: 1, shared: 1, pending: EXCEPTIONS - 1 },
    ]);
    const last = await readCapturedWrites(ctx.db, 10);
    expect(last).toHaveLength(1);
    await deleteCapturedWrites(ctx.db, last, async () => {});
    expect(await receipts()).toMatchObject([
      { removed: 2, shared: 0 },
      { removed: 2, shared: 1 },
    ]);
  });

  it("finishes removal if a skipped owner returns before sweep completion and is deleted again", async () => {
    await seed();
    await setReason("not_applicable");
    const [gone] = await owners("vendor");
    if (!gone) throw new Error("Expected a vendor");
    await run(sql`DELETE FROM "DerivedDirtyTarget"`);
    await run(sql`INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op)
      VALUES ('sweep:vendor.dataQuality', ${gone}::uuid, ${"sweep"})`);
    await setDeleted([gone], true);
    // The cursor skipped the tombstone. It returns before the last page can
    // clear the request and the restoration queues another refresh.
    await setDeleted([gone], false);
    let finishing: Promise<void> | undefined;
    let finished = false;
    await withTransactionDatabase(ctx.db, async (tx) => {
      await settleSweepMarkers(
        tx,
        "vendor.dataQuality",
        Number.MAX_SAFE_INTEGER,
      );
      expect(await receipts()).toMatchObject([{ checked: 0 }]);
      await setDeleted([gone], true);
      const writes = await readCapturedWrites(ctx.db, 10);
      expect(writes).toHaveLength(1);
      expect(writes[0]).toMatchObject({
        table: "Vendor",
        entityId: gone,
        columns: expect.arrayContaining(["deletedAt"]),
      });
      // Keep the marker deletion uncommitted until the tombstone finisher
      // has either passed it or waited for its transaction.
      finishing = deleteCapturedWrites(ctx.db, writes, async () => {}).finally(
        () => {
          finished = true;
        },
      );
      await expect
        .poll(
          async () =>
            finished ||
            (
              await run(sql`SELECT FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event = 'advisory'`)
            ).length === 1,
        )
        .toBe(true);
    });
    await finishing;
    expect(await receipts()).toMatchObject([
      { checked: 1, removed: 1, pending: EXCEPTIONS - 1 },
    ]);
  });

  it("leaves an edit that lands during a sweep to the next one", async () => {
    await seed();
    await setReason("not_applicable");
    await drainAllCaptures();
    const vendor = fixtureComputes["quality.vendor"];
    if (!vendor || !isDerivedSink(vendor)) throw new Error("Expected a sink");
    let edits = 0;
    const racing: DerivedComputes = {
      ...fixtureComputes,
      "quality.vendor": derivedSink({
        ...vendor,
        prepare: async (db, ids) => {
          const prepared = await vendor.prepare(db, ids);
          // Sweeps publish past source writes; those writes stay queued.
          if (!edits++) await setReason("research_duplicate_pending");
          return prepared;
        },
      }),
    };
    const page = await sweepDerivedTargetPage(
      ctx.db,
      racing,
      "vendor.dataQuality",
      null,
    );
    expect(page.done).toBe(false);
    const [first, second] = await receipts();
    expect(first?.checked).toBeGreaterThan(0);
    expect(first).toMatchObject({ checked: first?.changed });
    expect(second).toMatchObject({ checked: 0, pending: EXCEPTIONS });

    await settle();
    expect((await receipts()).map((row) => row.pending)).toEqual([0, 0]);
    expect((await receipts())[1]?.changed).toBe(first?.checked);
    await expectRebuilt("vendor");
    await expectRebuilt("project");
  });
});
