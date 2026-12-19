import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { and, eq, sql } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  findOrCreateVendor,
  readVendorById,
} from "~/domains/vendor/server/repo/vendor";
import { withDatabaseOperationMetrics } from "~/server/db/db-observability";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { withOperationReadBudget } from "~/server/db/interactive-read-budget";
import {
  MoneyLockUpgradeError,
  withMoneyLock,
  withMoneyScope,
} from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { auditLog, purchase } from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { entityCommandSchema } from "~/server/entity-kernel/contracts";
import { executeEntity, executeEntityAs } from "~/server/entity-kernel/execute";
import { findPgError } from "~/server/errors/db-errors";
import { requireActor } from "~/server/http/request-context";
import { drainStoredDerived } from "~/server/testing/background-queue";
import {
  createProductFixture,
  makeExpenseInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import { updatePurchase } from "./purchase";

describe("Purchase record-scoped write locks and readback query reduction", () => {
  const ctx = withTestDb();

  const makeReq = (db = ctx.db) =>
    requireActor(
      createTestRequestContext(db, {
        auth: { userId: ctx.actor.userId },
      }),
    );

  const createFixturePurchases = async () => {
    const req = makeReq();
    const vendorInternalId = await findOrCreateVendor(
      ctx.db,
      "Synthetic Lock Vendor",
    );
    const vendor = await readVendorById(ctx.db, vendorInternalId);
    const { output: project } = await createRepoEntity(ctx, "project", {
      name: "Synthetic Lock Project",
      defaultTrade: "building",
    });
    const outingResult = await executeEntity(
      req,
      entityCommandSchema.parse({
        action: "create",
        entity: "outing",
        data: {
          name: "Synthetic Lock Outing",
          startDate: "2026-02-10",
        },
      }),
    );
    if (outingResult.action !== "create")
      throw new Error("Expected outing create result");
    const outing = outingResult.item;
    const categoryResult = await executeEntity(
      req,
      entityCommandSchema.parse({
        action: "create",
        entity: "spendingCategory",
        data: { name: "Synthetic Lock Category" },
      }),
    );
    if (categoryResult.action !== "create")
      throw new Error("Expected category create result");
    const categoryId = parseShortcodeFor(
      "spendingCategory",
      categoryResult.item.id,
    );
    const product = await createProductFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Lock Widget" }),
      req.actorContext,
    );
    const purA = await createRepoEntity(ctx, "purchase", {
      vendorId: vendor.id,
      defaultProjectId: project.id,
      date: "2026-02-10",
      orderId: "SYN-LOCK-A",
      statedTotal: 55,
    });
    const purB = await createRepoEntity(ctx, "purchase", {
      vendorId: vendor.id,
      defaultProjectId: project.id,
      date: "2026-02-11",
      orderId: "SYN-LOCK-B",
      statedTotal: 40,
    });
    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic Lock Line A",
        date: "2026-02-10",
        cost: 55,
        purchaseId: purA.output.id,
        projectId: project.id,
        productId: product.id,
      }),
    );
    return { req, vendor, project, outing, categoryId, product, purA, purB };
  };

  const probeEntityUpdate = async (
    id: string,
    data: Record<string, unknown>,
  ): Promise<string> =>
    withTransactionDatabase(ctx.db, async (txDb) => {
      await repositoryQueries(txDb).execute(
        sql`SET LOCAL lock_timeout = '100ms'`,
      );
      await executeEntity(
        makeReq(txDb),
        entityCommandSchema.parse({
          action: "update",
          entity: "purchase",
          id,
          data,
        }),
      );
      return "updated" as const;
    }).catch((error: unknown) => findPgError(error)?.code ?? String(error));

  it("allows concurrent safe edits on different Purchases in parallel across every Purchase-local scoped field", async () => {
    const { req, outing, purA, purB } = await createFixturePurchases();

    // Hold a record-scoped lock on Purchase A; safe Purchase-local updates on
    // Purchase B must proceed immediately without blocking or raising MoneyLockUpgradeError.
    await withMoneyScope(ctx.db, [`purchase:${purA.entityId}`], async () => {
      const updated = await executeEntityAs(req, "update", {
        entity: "purchase",
        id: purB.output.id,
        data: {
          notes: "Synthetic parallel note",
          displayLabel: "Synthetic parallel label",
          defaultOutingId: parseShortcodeFor("outing", outing.id),
          itemizationExpectation: "required",
        },
      });
      expect(updated.action).toBe("update");
      expect(updated.item.notes).toBe("Synthetic parallel note");
    });

    // Verify immediate readback, Decision, and AuditLog for Purchase B.
    const detailB = await executeEntityAs(req, "get", {
      entity: "purchase",
      id: purB.output.id,
      missing: "error",
    });
    expect(detailB.item?.notes).toBe("Synthetic parallel note");
    expect(detailB.item?.displayLabel).toBe("Synthetic parallel label");

    const [decisionsB, auditsB] = await Promise.all([
      getDb(ctx.db)
        .select({ slot: decision.slot, value: decision.value })
        .from(decision)
        .where(
          and(
            eq(decision.subject, `purchase:${purB.entityId}`),
            eq(decision.channel, "assignment"),
          ),
        ),
      getDb(ctx.db)
        .select({ changes: auditLog.changes })
        .from(auditLog)
        .where(
          and(
            eq(auditLog.entityKind, "purchase"),
            eq(auditLog.entityId, purB.entityId),
            eq(auditLog.action, "update"),
          ),
        ),
    ]);
    expect(decisionsB.map((d) => d.slot)).toEqual(
      expect.arrayContaining([
        "notes",
        "displayLabel",
        "defaultOutingId",
        "itemizationExpectation",
      ]),
    );
    expect(auditsB).toHaveLength(1);
    expect(auditsB[0]?.changes?.notes).toEqual({
      from: null,
      to: "Synthetic parallel note",
    });

    // Fire true concurrent pairs on Purchase A and Purchase B simultaneously.
    for (let i = 0; i < 5; i++) {
      const [rA, rB] = await Promise.all([
        executeEntityAs(req, "update", {
          entity: "purchase",
          id: purA.output.id,
          data: { notes: `Synthetic pair A-${i}` },
        }),
        executeEntityAs(req, "update", {
          entity: "purchase",
          id: purB.output.id,
          data: { notes: `Synthetic pair B-${i}` },
        }),
      ]);
      expect(rA.item.notes).toBe(`Synthetic pair A-${i}`);
      expect(rB.item.notes).toBe(`Synthetic pair B-${i}`);
    }
  });

  it("serializes same-Purchase safe edits and safe-vs-exclusive money locks cleanly without deadlock", async () => {
    const { req, project, categoryId, product, purA, purB } =
      await createFixturePurchases();

    // 1. Holding purchase:A blocks another safe edit on purchase:A, blocks an
    //    exclusive edit on purchase:B, and admits a safe edit on purchase:B.
    const whileHoldingA = await withMoneyScope(
      ctx.db,
      [`purchase:${purA.entityId}`],
      async () => ({
        otherSafe: await probeEntityUpdate(purB.output.id, {
          notes: "Admitted while A held",
        }),
        sameSafe: await probeEntityUpdate(purA.output.id, {
          notes: "Blocked while A held",
        }),
        otherExclusive: await probeEntityUpdate(purB.output.id, {
          orderId: "SYN-EXCL-B",
        }),
      }),
    );
    expect(whileHoldingA).toEqual({
      otherSafe: "updated",
      sameSafe: "55P03",
      otherExclusive: "55P03",
    });

    // 1b. Inherited-policy fields (spendingCategoryId, defaultProjectId,
    //     defaultTrade) must acquire exclusive cubby:money so they serialize
    //     against concurrent Product category updates holding a disjoint
    //     product:<id> money scope (preventing cross-record validation races).
    const whileHoldingProduct = await withMoneyScope(
      ctx.db,
      [`product:${product.id}`],
      async () => ({
        safeNotes: await probeEntityUpdate(purB.output.id, {
          notes: "Admitted while product held",
        }),
        spendingCategoryId: await probeEntityUpdate(purB.output.id, {
          spendingCategoryId: categoryId,
        }),
        defaultProjectId: await probeEntityUpdate(purB.output.id, {
          defaultProjectId: project.id,
        }),
        defaultTrade: await probeEntityUpdate(purB.output.id, {
          defaultTrade: "electrical",
        }),
      }),
    );
    expect(whileHoldingProduct).toEqual({
      safeNotes: "updated",
      spendingCategoryId: "55P03",
      defaultProjectId: "55P03",
      defaultTrade: "55P03",
    });

    // Once released, blocked writes succeed immediately.
    expect(
      await probeEntityUpdate(purA.output.id, { notes: "After A released" }),
    ).toBe("updated");
    expect(
      await probeEntityUpdate(purB.output.id, { orderId: "SYN-EXCL-B" }),
    ).toBe("updated");
    expect(
      await probeEntityUpdate(purB.output.id, {
        spendingCategoryId: categoryId,
        defaultProjectId: project.id,
        defaultTrade: "electrical",
      }),
    ).toBe("updated");

    // 2. Holding exclusive cubby:money blocks a safe edit on purchase:A.
    const whileHoldingExclusive = await withMoneyLock(ctx.db, () =>
      probeEntityUpdate(purA.output.id, {
        notes: "Blocked by exclusive lock",
      }),
    );
    expect(whileHoldingExclusive).toBe("55P03");
    expect(
      await probeEntityUpdate(purA.output.id, {
        notes: "After exclusive released",
      }),
    ).toBe("updated");

    // 3. Inside a scoped transaction for purchase:A, attempting an exclusive
    //    edit or an edit on purchase:B refuses with MoneyLockUpgradeError.
    await withMoneyScope(
      ctx.db,
      [`purchase:${purA.entityId}`],
      async (txDb) => {
        await expect(
          updatePurchase(
            txDb,
            purA.output.id,
            { orderId: "SYN-UPGRADE" },
            ctx.actor,
          ),
        ).rejects.toBeInstanceOf(MoneyLockUpgradeError);
        await expect(
          updatePurchase(
            txDb,
            purB.output.id,
            { notes: "Wrong scope" },
            ctx.actor,
          ),
        ).rejects.toBeInstanceOf(MoneyLockUpgradeError);
      },
    );

    // 4. Two concurrent safe edits on the same Purchase serialize cleanly.
    const [first, second] = await Promise.all([
      executeEntityAs(req, "update", {
        entity: "purchase",
        id: purA.output.id,
        data: { notes: "Concurrent same-1" },
      }),
      executeEntityAs(req, "update", {
        entity: "purchase",
        id: purA.output.id,
        data: { notes: "Concurrent same-2" },
      }),
    ]);
    expect(
      [first.item.notes, second.item.notes].toSorted((a, b) =>
        String(a).localeCompare(String(b)),
      ),
    ).toEqual(["Concurrent same-1", "Concurrent same-2"]);
    const finalDetail = await executeEntityAs(req, "get", {
      entity: "purchase",
      id: purA.output.id,
      missing: "error",
    });
    expect(["Concurrent same-1", "Concurrent same-2"]).toContain(
      finalDetail.item?.notes,
    );
  });

  it("hits tight SQL budgets for purchase.update(notes) + entity.detail while preserving Decision, AuditLog, idempotency, and undo", async () => {
    const { req, purA } = await createFixturePurchases();
    await drainStoredDerived(ctx.db);

    // Warm lazy loaders before measuring SQL counts.
    await executeEntityAs(req, "get", {
      entity: "purchase",
      id: purA.output.id,
      missing: "null",
    });
    await executeEntity(
      req,
      entityCommandSchema.parse({
        action: "update",
        entity: "purchase",
        id: purA.output.id,
        data: { notes: "warm-note" },
      }),
    );
    await drainStoredDerived(ctx.db);

    // 1. Measure single safe update(notes): 8 SQL (down from 20).
    const { result: updated, metrics: mutMetrics } =
      await withDatabaseOperationMetrics(async (metrics) => {
        const result = await executeEntityAs(req, "update", {
          entity: "purchase",
          id: purA.output.id,
          data: { notes: "budget-note-1" },
        });
        return { result, metrics };
      });
    expect(updated.action).toBe("update");
    expect(updated.item.notes).toBe("budget-note-1");
    expect(updated.appliedFields).toEqual(["notes"]);
    expect(mutMetrics.queryCount).toBeLessThanOrEqual(8);

    // Verify immediate strong readback + SQL counts (dirty interactive & non-interactive).
    // With sound column/predicate-scoped quality freshness, preloaded reference
    // shortcodes, and single-query related quality hydration, updating `notes`
    // hits the exact clean snapshot fast path: 5 SQL / 2 busy intervals
    // (15 SQL / 5 busy intervals with local per-query statement_timeout wrappers).
    const { detail: dirtyDetail, metrics: dirtyInteractive } =
      await withOperationReadBudget(true, 10_000, () =>
        withDatabaseOperationMetrics(async (metrics) => {
          const detail = await executeEntityAs(req, "get", {
            entity: "purchase",
            id: purA.output.id,
            missing: "error",
          });
          return { detail, metrics };
        }),
      );
    expect(dirtyDetail.item?.notes).toBe("budget-note-1");
    expect(dirtyDetail.item?.fields.vendorId.result).toMatchObject({
      kind: "live",
      decision: { outcome: { kind: "value", value: purA.output.vendorId } },
    });
    expect(dirtyDetail.item?.fields.defaultProjectId.result).toMatchObject({
      kind: "live",
      decision: {
        outcome: { kind: "value", value: purA.output.defaultProjectId },
      },
    });
    expect(dirtyInteractive.queryCount).toBeLessThanOrEqual(16);
    expect(dirtyInteractive.queryBusyIntervals).toBeLessThanOrEqual(5);

    const { metrics: dirtyNonInteractive } = await withDatabaseOperationMetrics(
      async (metrics) => {
        await executeEntityAs(req, "get", {
          entity: "purchase",
          id: purA.output.id,
          missing: "error",
        });
        return { metrics };
      },
    );
    expect(dirtyNonInteractive.queryCount).toBeLessThanOrEqual(6);
    expect(dirtyNonInteractive.queryBusyIntervals).toBeLessThanOrEqual(3);

    // Clean interactive readback after drain.
    await drainStoredDerived(ctx.db);
    const { metrics: cleanInteractive } = await withOperationReadBudget(
      true,
      10_000,
      () =>
        withDatabaseOperationMetrics(async (metrics) => {
          await executeEntityAs(req, "get", {
            entity: "purchase",
            id: purA.output.id,
            missing: "error",
          });
          return { metrics };
        }),
    );
    expect(cleanInteractive.queryCount).toBeLessThanOrEqual(16);
    expect(cleanInteractive.queryBusyIntervals).toBeLessThanOrEqual(5);

    // 2. Idempotent repeat: same value writes Decision, emits no duplicate AuditLog,
    //    and leaves updatedAt unchanged.
    const [rowBeforeRepeat] = await getDb(ctx.db)
      .select({ updatedAt: purchase.updatedAt })
      .from(purchase)
      .where(eq(purchase.id, purA.entityId));
    const auditsBeforeRepeat = await getDb(ctx.db)
      .select({ id: auditLog.id })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "purchase"),
          eq(auditLog.entityId, purA.entityId),
          eq(auditLog.action, "update"),
        ),
      );
    const repeated = await executeEntityAs(req, "update", {
      entity: "purchase",
      id: purA.output.id,
      data: { notes: "budget-note-1" },
    });
    expect(repeated.item.notes).toBe("budget-note-1");
    expect(repeated.appliedFields).toEqual(["notes"]);
    const [rowAfterRepeat] = await getDb(ctx.db)
      .select({ updatedAt: purchase.updatedAt })
      .from(purchase)
      .where(eq(purchase.id, purA.entityId));
    const auditsAfterRepeat = await getDb(ctx.db)
      .select({ id: auditLog.id })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "purchase"),
          eq(auditLog.entityId, purA.entityId),
          eq(auditLog.action, "update"),
        ),
      );
    expect(rowAfterRepeat?.updatedAt).toEqual(rowBeforeRepeat?.updatedAt);
    expect(auditsAfterRepeat).toHaveLength(auditsBeforeRepeat.length);

    // 3. Undo / revert restores prior value with full AuditLog & readback.
    await executeEntity(
      req,
      entityCommandSchema.parse({
        action: "update",
        entity: "purchase",
        id: purA.output.id,
        data: { notes: "warm-note" },
      }),
    );
    const reverted = await executeEntityAs(req, "get", {
      entity: "purchase",
      id: purA.output.id,
      missing: "error",
    });
    expect(reverted.item?.notes).toBe("warm-note");
  });
});
