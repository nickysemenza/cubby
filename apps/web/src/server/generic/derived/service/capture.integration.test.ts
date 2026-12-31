import { entitySchema } from "@cubby/schemas/entity";
import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import {
  derivedCaptureTables,
  membershipKey,
} from "~/server/db/derived-capture";
import { entityStoredDerivedDeclarations } from "~/server/db/derived-declarations";
import { DERIVED_BROAD_ENTITY_ID } from "~/server/db/derived-write-schema";
import { unwrapDb } from "~/server/db/helpers/core";
import { getDb } from "~/server/db/helpers/core";
import {
  deviceInstall,
  email,
  entityLink,
  mealFoodEntry,
  run,
} from "~/server/db/schema";
import { derivedSink } from "~/server/generic/derived/repo/compute";
import { loadStoredDerived } from "~/server/generic/derived/repo/read";
import { withoutDerivedCapture } from "~/server/generic/derived/repo/write-capture";
import { resolveDependentTargets } from "~/server/generic/derived/repo/write-targets";
import { drainDerivedWrites } from "~/server/generic/derived/service/drain";
import { linkValues } from "~/server/generic/entity-links/repo/entity-links";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import { createInventoryFixture } from "~/server/testing/repo.fixtures";
import { derivedComputes } from "~/server/workflows/derived-computes";

describe("derived write capture", () => {
  const ctx = withTestDb("mcp");
  let queue: ReturnType<typeof captureBackgroundQueue>;

  beforeEach(() => {
    queue = captureBackgroundQueue();
  });

  afterEach(() => queue.restore());

  const expenseCount = async (projectId: string) => {
    const { rows } = await unwrapDb(ctx.db).execute<{ count: number | null }>(
      sql`SELECT (rollups #>> '{rollup,expenseCount}')::int AS count
        FROM "ProjectReadSnapshot" WHERE "entityId" = ${projectId}::uuid`,
    );
    return rows[0]?.count ?? null;
  };

  const stale = async (
    entity: "project" | "location",
    id: string,
    key: string,
  ) =>
    (await loadStoredDerived(ctx.db, entity, [id], [key])).get(id)?.get(key)
      ?.stale;

  const captured = async (table: string) => {
    const { rows } = await unwrapDb(ctx.db).execute<{
      op: string;
      columns: string[] | null;
      previous: Record<string, string[]> | null;
    }>(
      sql`SELECT op, columns, previous FROM "DerivedDirtyTarget" WHERE compute = ${`table:${table}`} ORDER BY "dirtyAt"`,
    );
    return rows;
  };

  const testComputes = {
    ...derivedComputes,
    "product.conversionCoverage": derivedSink({
      prepare: async () => null,
      publish: async () => {},
    }),
  };

  const drainAll = async () => {
    for (let page = 0; page < 20; page++)
      if (!(await drainDerivedWrites(ctx.db, testComputes)).more) return;
    throw new Error("Captured writes did not drain");
  };

  it("captures again after a publish throws to a caller that carries on", async () => {
    const project = await insertFieldsFixture(ctx.db, "project", {
      name: "Synthetic leak project",
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic leak vendor",
    });
    const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
    });
    const expense = await createPurchaseEventRecord(ctx.db, "expense", {
      name: "Synthetic leak line",
      costType: "materials",
      trade: "planning",
      lineKind: "principal",
      cost: 1200n,
      date: "2026-10-08",
      purchaseId: purchase.id,
    });
    await drainAll();
    queue.messages.length = 0;
    expect(await expenseCount(project.id)).toBe(0);

    await unwrapDb(ctx.db).transaction(async (tx) => {
      try {
        await withoutDerivedCapture(tx, async () => {
          throw new Error("synthetic publish failure");
        });
      } catch {
        // Caller handles publish error and continues transaction
      }
      await tx.execute(
        sql`UPDATE "Expense" SET "projectId" = ${project.id}::uuid WHERE id = ${expense.id}::uuid`,
      );
    });

    // The committed Expense update must be captured, mark rollups stale,
    // enqueue derived_drain, and recompute ProjectReadSnapshot.rollups.
    const rows = await captured("Expense");
    const isStale = await stale("project", project.id, "rollups");
    const woke = queue.messages.some(
      (message) => "kind" in message && message.kind === "derived_drain",
    );
    await queue.drain(ctx.db);
    const countAfter = await expenseCount(project.id);

    expect({ rows: rows.length, isStale, woke, countAfter }).toEqual({
      rows: 1,
      isStale: true,
      woke: true,
      countAfter: 1,
    });
  });

  it("reads stale while a failed drain's sweep is pending", async () => {
    const project = await insertFieldsFixture(ctx.db, "project", {
      name: "Synthetic sweep freshness project",
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic sweep vendor",
    });
    const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      defaultProjectId: project.id,
    });
    await createPurchaseEventRecord(ctx.db, "expense", {
      name: "Synthetic first line",
      costType: "materials",
      trade: "planning",
      lineKind: "principal",
      cost: 1000n,
      date: "2026-10-07",
      purchaseId: purchase.id,
    });
    await drainAll();
    queue.messages.length = 0;
    expect(await expenseCount(project.id)).toBe(1);
    expect(await stale("project", project.id, "rollups")).toBe(false);

    await createPurchaseEventRecord(ctx.db, "expense", {
      name: "Synthetic second line",
      costType: "materials",
      trade: "planning",
      lineKind: "principal",
      cost: 2000n,
      date: "2026-10-08",
      purchaseId: purchase.id,
    });
    expect(await stale("project", project.id, "rollups")).toBe(true);
    queue.messages.length = 0;

    // Drain encounters a failure on project.rollups and falls back to derived_target_sweep.
    const failingComputes = {
      ...derivedComputes,
      "project.rollups": async () => {
        throw new Error("synthetic transient compute failure");
      },
    };
    const outcome = await drainDerivedWrites(ctx.db, failingComputes);
    expect(outcome.broad).toContain("project.rollups");
    expect(queue.messages).toContainEqual(
      expect.objectContaining({
        kind: "derived_target_sweep",
        target: "project.rollups",
      }),
    );

    // Before derived_target_sweep runs, the stored rollup is still 1 (stale),
    // so loadStoredDerived MUST still report stale=true.
    const countWhileSweepPending = await expenseCount(project.id);
    const staleWhileSweepPending = await stale(
      "project",
      project.id,
      "rollups",
    );
    expect({ countWhileSweepPending, staleWhileSweepPending }).toEqual({
      countWhileSweepPending: 1,
      staleWhileSweepPending: true,
    });
  });

  it("sweeps a dependent value after its broad upstream sweep", async () => {
    const home = await insertFieldsFixture(ctx.db, "location", {
      name: "Synthetic home",
      type: "house",
    });
    const location = await insertFieldsFixture(ctx.db, "location", {
      name: "Synthetic pantry",
      type: "room",
      parentId: home.id,
    });
    const product = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic widget",
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic supplier",
    });
    const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
    });
    await createPurchaseEventRecord(ctx.db, "expense", {
      name: "Synthetic widget purchase",
      productId: product.id,
      productQuantity: 5,
      cost: 5000n,
      lineKind: "principal",
      costType: "materials",
      trade: "planning",
      date: "2025-01-01",
      purchaseId: purchase.id,
    });
    const inv = await createInventoryFixture(
      ctx.db,
      {
        productId: product.id,
        locationId: location.id,
        amount: { value: 1, unit: "each" },
      },
      ctx.actor,
    );
    await drainAll();
    queue.messages.length = 0;

    const readLocationValuation = async () => {
      const stored = await loadStoredDerived(
        ctx.db,
        "location",
        [location.id],
        ["valuationRollup"],
      );
      const entry = stored.get(location.id)?.get("valuationRollup");
      return {
        totalValuation: (entry?.value as { totalValuation?: number } | null)
          ?.totalValuation,
        stale: entry?.stale,
      };
    };
    const readInventoryValuation = async () => {
      const stored = await loadStoredDerived(
        ctx.db,
        "inventory",
        [inv.entityId],
        ["valuation"],
      );
      const entry = stored.get(inv.entityId)?.get("valuation");
      return { value: entry?.value, stale: entry?.stale };
    };

    const invBefore = await readInventoryValuation();
    const locBefore = await readLocationValuation();
    expect({ invBefore, locBefore }).toEqual({
      invBefore: { value: expect.any(Number), stale: false },
      locBefore: { totalValuation: expect.any(Number), stale: false },
    });

    // Change only InventoryEntry.amountValue (watched by inventory.valuation;
    // location.valuationRollup reaches it ONLY through dependsOn: inventory.valuation).
    await unwrapDb(ctx.db).execute(
      sql`UPDATE "InventoryEntry" SET "amountValue" = 5 WHERE id = ${inv.entityId}::uuid`,
    );
    queue.messages.length = 0;

    // Simulate a broad write (>1000 rows coalesces to DERIVED_BROAD_ENTITY_ID)
    // on InventoryEntry where only amountValue changed.
    await unwrapDb(ctx.db).execute(
      sql`UPDATE "DerivedDirtyTarget"
        SET "entityId" = '00000000-0000-0000-0000-000000000000'::uuid
        WHERE compute = 'table:InventoryEntry'`,
    );
    const outcome = await drainDerivedWrites(ctx.db, testComputes);
    expect(outcome.broad).toContain("inventory.valuation");
    // Run ALL enqueued sweeps (derived_target_sweep) with healthy computes.
    await queue.drain(ctx.db);

    const invAfter = await readInventoryValuation();
    const locAfter = await readLocationValuation();
    expect({
      inventoryValuation: invAfter.value,
      locationTotalValuation: locAfter.totalValuation,
      locationStale: locAfter.stale,
    }).toEqual({
      inventoryValuation: (invBefore.value as number) * 5,
      locationTotalValuation: (invBefore.value as number) * 5,
      locationStale: false,
    });
  });

  it("captures a narrow input row repointed to another target", async () => {
    const meal = await insertFieldsFixture(ctx.db, "meal", {
      name: "Synthetic lunch",
      date: "2026-10-08",
    });
    const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic eater",
      kind: "member",
    });
    const p1 = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic apple",
    });
    const p2 = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic pear",
    });
    const [entry] = await unwrapDb(ctx.db)
      .insert(mealFoodEntry)
      .values({
        mealId: meal.id,
        ledgerPartyId: party.id,
        sourceKind: "product",
        productId: p1.id,
        amountValue: 1,
        amountUnit: "each",
      })
      .returning({ id: mealFoodEntry.id });
    await drainAll();
    queue.messages.length = 0;

    // Repoint productId (e.g. product merge) without touching deletedAt.
    await unwrapDb(ctx.db).execute(
      sql`UPDATE "MealFoodEntry" SET "productId" = ${p2.id}::uuid WHERE id = ${entry!.id}::uuid`,
    );

    const rows = await captured("MealFoodEntry");
    expect(rows).toEqual([
      expect.objectContaining({
        op: "update",
        previous: expect.objectContaining({ productId: [p1.id] }),
      }),
    ]);
  });

  it("captures an in-place primary-key update as a broad dirty target with prior match values", async () => {
    const meal = await insertFieldsFixture(ctx.db, "meal", {
      name: "Synthetic PK move meal",
      date: "2026-10-09",
    });
    const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic PK move eater",
      kind: "member",
    });
    const p1 = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic PK move product",
    });
    const [entry] = await unwrapDb(ctx.db)
      .insert(mealFoodEntry)
      .values({
        mealId: meal.id,
        ledgerPartyId: party.id,
        sourceKind: "product",
        productId: p1.id,
        amountValue: 1,
        amountUnit: "each",
      })
      .returning({ id: mealFoodEntry.id });
    await drainAll();
    queue.messages.length = 0;

    // Pure PK move on a non-ownerKinds table: must record a broad dirty target
    // with wildcard columns and preserve prior match values from derived_old.
    await unwrapDb(ctx.db).execute(
      sql`UPDATE "MealFoodEntry" SET id = gen_random_uuid() WHERE id = ${entry!.id}::uuid`,
    );

    const { rows } = await unwrapDb(ctx.db).execute<{
      entityId: string;
      op: string;
      columns: string[] | null;
      previous: Record<string, string[]> | null;
    }>(
      sql`SELECT "entityId", op, columns, previous FROM "DerivedDirtyTarget" WHERE compute = 'table:MealFoodEntry' ORDER BY "dirtyAt"`,
    );
    expect(rows).toEqual([
      expect.objectContaining({
        entityId: DERIVED_BROAD_ENTITY_ID,
        op: "update",
        columns: null,
        previous: expect.objectContaining({ productId: [p1.id] }),
      }),
    ]);
  });

  it("records wildcard columns when one statement moves a primary key and edits another row", async () => {
    const meal = await insertFieldsFixture(ctx.db, "meal", {
      name: "Synthetic mixed PK move meal",
      date: "2026-10-10",
    });
    const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic mixed PK move eater",
      kind: "member",
    });
    const p1 = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic mixed PK product A",
    });
    const p2 = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic mixed PK product B",
    });
    const inserted = await unwrapDb(ctx.db)
      .insert(mealFoodEntry)
      .values([
        {
          mealId: meal.id,
          ledgerPartyId: party.id,
          sourceKind: "product",
          productId: p1.id,
          amountValue: 1,
          amountUnit: "each",
        },
        {
          mealId: meal.id,
          ledgerPartyId: party.id,
          sourceKind: "product",
          productId: p2.id,
          amountValue: 2,
          amountUnit: "each",
        },
      ])
      .returning({ id: mealFoodEntry.id });
    const [e1, e2] = inserted;
    await drainAll();
    queue.messages.length = 0;

    await unwrapDb(ctx.db).execute(
      sql`UPDATE "MealFoodEntry"
        SET
          id = CASE WHEN id = ${e1!.id}::uuid THEN gen_random_uuid() ELSE id END,
          "amountValue" = CASE WHEN id = ${e2!.id}::uuid THEN 3 ELSE "amountValue" END
        WHERE id IN (${e1!.id}::uuid, ${e2!.id}::uuid)`,
    );

    const { rows } = await unwrapDb(ctx.db).execute<{
      entityId: string;
      op: string;
      columns: string[] | null;
      previous: Record<string, string[]> | null;
    }>(
      sql`SELECT "entityId", op, columns, previous FROM "DerivedDirtyTarget" WHERE compute = 'table:MealFoodEntry' ORDER BY "dirtyAt"`,
    );
    expect(rows).toEqual([
      expect.objectContaining({
        entityId: DERIVED_BROAD_ENTITY_ID,
        op: "update",
        columns: null,
        previous: expect.objectContaining({
          productId: expect.arrayContaining([p1.id, p2.id]),
        }),
      }),
    ]);
  });

  it("captures each table by its declared UUID key", async () => {
    const tables = [...derivedCaptureTables().keys()];
    const { rows } = await unwrapDb(ctx.db).execute<{
      table_name: string;
      data_type: string | null;
    }>(sql`
      SELECT t.name AS table_name, c.data_type
      FROM (VALUES ${sql.join(
        tables.map(
          (name) => sql`(${name}::text,${membershipKey(name) ?? "id"}::text)`,
        ),
        sql`, `,
      )}) AS t(name, key_column)
      LEFT JOIN information_schema.columns c
        ON c.table_schema = 'public' AND c.table_name = t.name AND c.column_name = t.key_column
      WHERE c.data_type IS DISTINCT FROM 'uuid'
    `);
    expect(rows).toEqual([]);
  });

  // A trigger reports physical names, so a misnamed column never refreshes.
  it("watches only columns that exist", async () => {
    const watched = entityStoredDerivedDeclarations().flatMap((entry) =>
      entry.inputs.flatMap((input) =>
        (input.columns ?? []).map((column) => ({ table: input.table, column })),
      ),
    );
    const { rows } = await unwrapDb(ctx.db).execute<{
      table: string;
      column: string;
    }>(sql`
      SELECT DISTINCT t.name AS "table", t.col AS "column"
      FROM (VALUES ${sql.join(
        watched.map(
          ({ table, column }) => sql`(${table}::text,${column}::text)`,
        ),
        sql`, `,
      )}) AS t(name, col)
      LEFT JOIN information_schema.columns c
        ON c.table_schema = 'public' AND c.table_name = t.name AND c.column_name = t.col
      WHERE c.column_name IS NULL
      ORDER BY 1, 2
    `);
    expect(rows).toEqual([]);
  });

  it("ripples a kit's price to its components through the declared link", async () => {
    const kit = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic kit",
    });
    const part = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic part",
    });
    await getDb(ctx.db)
      .insert(entityLink)
      .values(linkValues("productComponent", kit.id, part.id, 1));
    const price = entityStoredDerivedDeclarations().find(
      (entry) => entry.target === "product.price",
    );
    if (!price?.dependsOn[0]) throw new Error("Expected the kit dependency");
    expect(
      (
        await resolveDependentTargets(
          ctx.db,
          price,
          price,
          price.dependsOn[0],
          [kit.id],
          10,
        )
      ).toSorted(),
    ).toEqual([kit.id, part.id].toSorted());
  });

  it("suppresses derived capture on high-churn non-semantic columns and unchanged updates while preserving semantic invalidation parity", async () => {
    const db = unwrapDb(ctx.db);
    const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic parity member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const hostDevice = await insertFieldsFixture(ctx.db, "device", {
      name: "Synthetic phone",
      platform: "ios",
    });
    const install = await insertFieldsFixture(ctx.db, "deviceInstall", {
      deviceId: hostDevice.id,
      installationId: "syn-install-parity",
      appVersion: null,
    });
    const runRow = await insertFieldsFixture(ctx.db, "run", {
      purpose: "mail_discovery",
      trigger: "manual",
      status: "running",
      ledgerPartyId: party.id,
      actorUserId: ctx.actor.userId,
      actorName: "Synthetic Member",
      actorEmail: "syn@example.test",
      actorLedgerPartyShortcode: party.shortcode,
    });
    const mailRow = await insertFieldsFixture(ctx.db, "email", {
      ledgerPartyId: party.id,
      provider: "gmail",
      mailboxId: "syn-parity-mailbox",
      messageId: "syn-parity-msg",
      checksum: "a".repeat(64),
      classification: "uncertain",
      status: "pending",
    });
    const prod = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic parity product",
    });
    await drainAll();
    queue.messages.length = 0;

    // 1. High-churn non-semantic updates and unchanged-column updates must emit
    //    ZERO DerivedDirtyTarget rows (eliminating write amplification).
    const liveEvent = {
      generation: "gen-1",
      sequence: 1,
      eventId: "evt-1",
      phase: "scanning",
      currentItem: "Page 1",
      awaitingApproval: false,
      detail: "Scanning page 1",
      createdAt: "2026-12-01T10:00:00Z",
    };
    await db
      .update(run)
      .set({
        heartbeatAt: new Date("2026-12-01T10:00:00Z"),
        liveProgress: liveEvent,
        progressHistory: [liveEvent],
        ordersSeen: 12,
        imported: 3,
        updated: 1,
        skipped: 8,
        updatedAt: new Date("2026-12-01T10:00:01Z"),
      })
      .where(sql`${run.id} = ${runRow.id}::uuid`);

    await db
      .update(deviceInstall)
      .set({
        lastSeenAt: new Date("2026-12-01T10:05:00Z"),
        remotePaused: true,
        pushLastError: "transient-apns",
        updatedAt: new Date("2026-12-01T10:05:01Z"),
      })
      .where(sql`${deviceInstall.id} = ${install.id}::uuid`);

    await db
      .update(email)
      .set({
        historyId: "99999",
        searchExpiresAt: new Date("2026-12-08T00:00:00Z"),
        projectionComputedAt: new Date("2026-12-01T10:06:00Z"),
        funnelPreviewState: "selected",
        updatedAt: new Date("2026-12-01T10:06:01Z"),
      })
      .where(sql`${email.id} = ${mailRow.id}::uuid`);

    // Unchanged value UPDATE on Product must also be a zero-capture no-op.
    await db.execute(
      sql`UPDATE "Product" SET name = name WHERE id = ${prod.id}::uuid`,
    );

    expect(await captured("Run")).toEqual([]);
    expect(await captured("DeviceInstall")).toEqual([]);
    expect(await captured("Email")).toEqual([]);
    expect(await captured("Product")).toEqual([]);

    // 2. Semantic mutations on each table MUST still capture and refresh derived
    //    projections with exact parity.
    await db
      .update(deviceInstall)
      .set({ appVersion: "2.99.0" })
      .where(sql`${deviceInstall.id} = ${install.id}::uuid`);
    await db
      .update(run)
      .set({ status: "completed", endedAt: new Date() })
      .where(sql`${run.id} = ${runRow.id}::uuid`);
    await db
      .update(email)
      .set({ classification: "unrelated", status: "completed" })
      .where(sql`${email.id} = ${mailRow.id}::uuid`);

    expect(await captured("DeviceInstall")).toHaveLength(1);
    expect(await captured("Run")).toHaveLength(1);
    expect(await captured("Email")).toHaveLength(1);

    await drainAll();

    // Email.importAttempts is semantic (drives reconcile-email unresolved_exhausted)
    // and MUST capture a DerivedDirtyTarget row when updated.
    await db
      .update(email)
      .set({ importAttempts: { revision: "a".repeat(64), count: 2 } })
      .where(sql`${email.id} = ${mailRow.id}::uuid`);
    expect(await captured("Email")).toHaveLength(1);

    await drainAll();

    const { rows: installSnap } = await db.execute<{
      checks: Record<string, string>;
    }>(sql`
      SELECT checks FROM "QualitySnapshot"
      WHERE kind = ${entitySchema.enum.deviceInstall} AND "entityId" = ${install.id}::uuid
    `);
    expect(installSnap[0]?.checks?.device_install_version).toBe("pass");

    const { rows: runSnap } = await db.execute<{
      checks: Record<string, string>;
    }>(sql`
      SELECT checks FROM "QualitySnapshot"
      WHERE kind = ${entitySchema.enum.run} AND "entityId" = ${runRow.id}::uuid
    `);
    expect(runSnap[0]?.checks?.run_timeline).toBe("pass");

    const { rows: emailSnap } = await db.execute<{
      checks: Record<string, string>;
    }>(sql`
      SELECT checks FROM "QualitySnapshot"
      WHERE kind = ${entitySchema.enum.email} AND "entityId" = ${mailRow.id}::uuid
    `);
    expect(emailSnap[0]?.checks?.email_relevance_undecided).toBe("pass");
  });
});
