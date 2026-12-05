import { MACHINERY_RAW_ERROR_BYTES } from "@cubby/schemas/kernel/machinery";
import { askProducer, kernelWaitCause } from "@cubby/schemas/kernel/machinery";
import { and, eq, inArray, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { beforeEach, describe, expect, it, vi } from "vitest";
/**
 * The kernel's dangerous rules (ADR 0029): order-independent convergence,
 * the `seq` and `rev` fences, claim expiry, never resending an unknown ask,
 * history protection, and decisions that outlive recomputation.
 */
import { z } from "zod";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { askResponseClaims } from "~/server/ai/response-cache";
import type { Database } from "~/server/db/database";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import { withHouseholdWrite } from "~/server/db/helpers/core";
import { withKernelApply } from "~/server/db/kernel-apply-context";
import {
  answer,
  ask as askTable,
  decision,
  manualEntry,
  evidenceBinding,
  drift,
  keyRev,
  recordKey,
  scopeState,
  scopeDirty,
} from "~/server/db/kernel-schema";
import { registerOwnedColumns } from "~/server/db/owned-columns";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import {
  auditLog,
  ledgerParty,
  transactionImport,
  vendor,
  financialTransaction,
  expense,
} from "~/server/db/schema";
import { manualTransactionEvidence } from "~/server/domains/financial-transaction/repo/manual-evidence";
import {
  vendorIdentityRows,
  vendorMerchants,
} from "~/server/domains/financial-transaction/repo/money-read-indexes";
import { createPurchaseEventRecord } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { mailOwnerUserIdSql } from "~/server/domains/purchase-import/repo/order-evidence";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import {
  readDuePassPositions,
  RUN_EXECUTE_PASS,
} from "~/server/domains/run/repo/run-execution";
import {
  PURCHASE_AGENT_TURN_FEATURE,
  stopRunExecution,
} from "~/server/domains/run/repo/run-work-retirement";
import { readKernelDiagnostics } from "~/server/domains/work/repo/kernel-diagnostics";
import { readWorkStatus } from "~/server/domains/work/service/work-status";
import {
  findPgError,
  translateDatabaseWriteFailure,
} from "~/server/errors/db-errors";
import { ensureExternalSources } from "~/server/generic/entity-links/repo/entity-external-ids";
import { startPass } from "~/server/kernel/api";
import * as askRetryWork from "~/server/kernel/ask-gap";
import {
  askRejectedSql,
  askStuckSql,
  settledWithoutAnswer,
} from "~/server/kernel/ask-rejection";
import {
  withExplicitDrain,
  withPassPage,
  withWorkContext,
} from "~/server/kernel/context";
import {
  recordProviderResponse,
  refusedBeforeSending,
} from "~/server/kernel/produce-ledger";
import {
  WorkDeferredError,
  WorkEvidenceObsoleteError,
} from "~/server/kernel/work-errors";
import * as backgroundTasks from "~/server/workflows/background-tasks/publish";
import { retireHostedTurnPage } from "~/server/workflows/runs/hosted-turn-retirement-pass";

import {
  cancelRunAsks,
  retryRunAsks,
  createKernel,
  columnOwner,
  bindingWrites,
  repointOwnedReference,
  defineModule,
  defineAsk,
  defineReconciler,
  source,
  defineEvidence,
  defineReadIndex,
  writes,
  definePass,
  evidenceRow,
  recordSubject,
  recordIdentity,
  type Kernel,
} from "./api";
import { applyComputed, runClaimedScopes } from "./apply";
import {
  AskUnknownError,
  expireAsks,
  claimExternalAsk,
  queueAsk,
  runQueuedAsks,
  settleAskOutcome,
  settleExternalAsk,
} from "./ask";
import {
  releaseFundingWaits,
  renewScopeClaims,
  nextWakeSql,
  drainWorkState,
  stopUnregisteredWork,
  claimAsk,
  claimAsks,
  releaseClaim,
  cancelClaimable,
  claimPass,
  ClaimLapsedError,
  claimScopeBatch,
  claimScopes,
  fenceClaim,
  scopeClaimOrder,
} from "./claim";
import * as kernelClaim from "./claim";
import { computeBatch } from "./compute";
import type { Reconciler } from "./define";
import { markDirty } from "./dirty";
import { approveByCubby } from "./drift";
import { askEnvelope, inputHashOf } from "./envelope";
import { enterWriteTransaction, householdWrite } from "./gate";
import { answerKey, scopeOwnerKey } from "./keys";
import { runClaimedPages, runOnePass } from "./pass";
import { claimPassFixture, seedPass } from "./pass.fixtures";
import { machineryActorSql, machineryStageSql } from "./projection";
import { publishTransaction } from "./publication";
import { LockedReadChangedError } from "./reads";
import { ownedColumns } from "./registry";
import { dependentScope } from "./testing/dependent-scope.fixtures";
import {
  CATEGORY_SCOPE,
  chargeEvidence,
  fixtureCharge,
  fixtureModule,
  fixturePurchase,
  fixtureExpense,
  fixtureAllocation,
  fixtureReceipt,
  fixtureReadSnapshot,
  PURCHASE_SCOPE,
  PURCHASE_TABLE,
  receiptEvidence,
  resetFixtureTables,
  type FixtureHooks,
} from "./testing/kernel.fixtures";
import { ASK } from "./vocab";
import { loadRunPasses } from "./work";

const RUN = { budgetMs: 20_000 };

describe("evidence-facts kernel", () => {
  const ctx = withTestDb();
  beforeEach(async () => {
    await resetFixtureTables(ctx.db);
  });

  const kernelWith = (hooks: FixtureHooks = {}) => {
    const fixture = fixtureModule({
      categorize: async () => "Groceries",
      ...hooks,
    });
    const kernel = createKernel([fixture.module]);
    registerOwnedColumns(ownedColumns(kernel.registry));
    return { kernel, fixture };
  };
  it("claims a downstream kind in its turn while upstream work keeps arriving", async () => {
    const idle = (scope: string, after?: string[]) =>
      defineReconciler<string>({
        scope,
        lane: "money",
        version: 1,
        after,
        reads: [],
        writes: [],
        load: async (_reads, keys) => new Map(keys.map((key) => [key, key])),
        reconcile: (_key, c) => c.done(),
      });
    const kernel = createKernel([
      defineModule({
        name: "order",
        reconcilers: [
          idle("synthetic.down", ["synthetic.up"]),
          idle("synthetic.up"),
        ],
      }),
    ]);
    const q = repositoryQueries(ctx.db);
    const dirty = (kind: string, key: string) =>
      q.execute(
        sql`INSERT INTO "ScopeDirty" ("scopeKind", "scopeKey", lane, reason) VALUES (${kind}, ${key}, ${"money"}, 'synthetic')`,
      );
    await dirty("synthetic.down", "waiting");
    await dirty("synthetic.up", "first");
    const [up, down] = scopeClaimOrder(kernel.registry) as [
      Reconciler,
      Reconciler,
    ];
    const claim = async (kinds: Reconciler[]) =>
      (await claimScopeBatch(q, kinds, 10)).map(
        (scope) => `${scope.kind}:${scope.key}`,
      );
    expect(await claim([up, down])).toEqual(["synthetic.up:first"]);
    await dirty("synthetic.up", "arriving");
    expect(await claim([down, up])).toEqual(["synthetic.down:waiting"]);
    expect(await claim([down, up])).toEqual(["synthetic.up:arriving"]);
    await dirty("synthetic.up", "fresh-head");
    await dirty("synthetic.up", "retry");
    await q.execute(sql`UPDATE "ScopeDirty" SET "lastError" = 'synthetic connection failure'
      WHERE "scopeKind" = 'synthetic.up' AND "scopeKey" = ${"retry"}`);
    await dirty("synthetic.up", "fresh");
    expect(await claim([up])).toEqual([
      "synthetic.up:fresh-head",
      "synthetic.up:fresh",
    ]);
    expect(await claim([up])).toEqual(["synthetic.up:retry"]);
    expect(
      (
        await q.execute<{ later: boolean }>(
          sql`SELECT ${await nextWakeSql(kernel.registry)} > now() AS later`,
        )
      ).rows,
    ).toEqual([{ later: true }]);
  });

  it("parks unregistered work as Stuck, keeps a dirty scope claimable, and excludes it from the next wake", async () => {
    const { kernel } = kernelWith();
    const q = repositoryQueries(ctx.db);
    await q.execute(
      sql`INSERT INTO "ScopeDirty" ("scopeKind", "scopeKey", lane, reason) VALUES ('synthetic.removed', ${"scope"}, ${"money"}, 'synthetic')`,
    );
    await q.execute(
      sql`INSERT INTO "Ask" ("inputHash", feature, producer, "promptVersion", input) VALUES ('synthetic-removed', 'synthetic.removed', ${"model"}, '1', '{}')`,
    );
    await q.execute(
      sql`INSERT INTO "Pass" (name,key) VALUES ('synthetic.removed',${"default"})`,
    );
    await stopUnregisteredWork(ctx.db, kernel.registry);
    expect(
      (
        await q.execute<{ at: null }>(
          sql`SELECT ${await nextWakeSql(kernel.registry)} AS at`,
        )
      ).rows,
    ).toEqual([{ at: null }]);
    expect(
      (
        await q.execute<{ stage: string; error: string }>(
          sql`SELECT stage,error FROM "ScopeState" WHERE "scopeKind"='synthetic.removed'`,
        )
      ).rows,
    ).toEqual([
      { stage: "stuck", error: "Unregistered reconciler: synthetic.removed" },
    ]);
    expect(
      (
        await q.execute<{ attempts: number }>(
          sql`SELECT attempts FROM "ScopeDirty" WHERE "scopeKind"='synthetic.removed'`,
        )
      ).rows,
    ).toEqual([{ attempts: 0 }]);
    const status = await readWorkStatus(ctx.db, new Date());
    expect(status.stuckCount).toBe(3);
    const { failures } = await readKernelDiagnostics(ctx.db, ctx.actor);
    expect(failures).toContainEqual(
      expect.objectContaining({
        target: { type: "scope", kind: "synthetic.removed", key: "scope" },
        label: "Record reconciliation · synthetic.removed",
        failureClass: "failed",
        error: "Unregistered reconciler: synthetic.removed",
      }),
    );
    expect(
      (
        await q.execute<{ attempts: number; lastError: string }>(
          sql`SELECT attempts,"lastError" FROM "Ask" WHERE feature='synthetic.removed'`,
        )
      ).rows[0],
    ).toMatchObject({
      attempts: 3,
      lastError: "Unregistered Ask kind: synthetic.removed",
    });
    expect(
      (
        await q.execute<{ attempts: number; lastError: string }>(
          sql`SELECT attempts,"lastError" FROM "Pass" WHERE name='synthetic.removed'`,
        )
      ).rows[0],
    ).toMatchObject({
      attempts: 5,
      lastError: "Unregistered Pass: synthetic.removed",
    });
  });
  const charge = (
    orderRef: string,
    amountMinor: number,
    sourceRef = `stmt-${orderRef}-${amountMinor}`,
  ) => evidenceRow(chargeEvidence, { sourceRef, orderRef, amountMinor });
  const receipt = (
    orderRef: string,
    merchant: string,
    extra: { sourceRef?: string; categoryHint?: string } = {},
  ) =>
    evidenceRow(receiptEvidence, {
      sourceRef: extra.sourceRef ?? `mail-${orderRef}-${merchant}`,
      orderRef,
      amountMinor: 1250,
      merchant,
      categoryHint: extra.categoryHint ?? null,
    });
  const purchases = async (db: Database) =>
    repositoryQueries(db)
      .select()
      .from(fixturePurchase)
      .orderBy(fixturePurchase.orderRef);
  const dirtyCount = async (db: Database) =>
    Number(
      (
        await repositoryQueries(db).execute<{ n: number }>(
          sql`SELECT count(*)::int AS n FROM "ScopeDirty"`,
        )
      ).rows[0]!.n,
    );
  const settle = (kernel: Kernel) => kernel.run(ctx.db, RUN);
  const sweep = (kernel: Kernel, key: string, kind = PURCHASE_SCOPE) =>
    kernel.reconcileNow(ctx.db, [{ kind, key }], { sweep: true });

  it("dirties prepared roster readers when an empty declared table gains a row", async () => {
    const seen: number[] = [];
    const scope = { kind: "fixture.roster", key: "synthetic" };
    const reconciler = defineReconciler({
      scope: scope.kind,
      version: 1,
      lane: "catalog",
      reads: [source.history(fixtureReceipt, ["sourceRef"])],
      writes: [],
      async load(reads, keys) {
        return new Map(
          await Promise.all(
            keys.map(
              async (key) =>
                [
                  key,
                  await reads
                    .for(key)
                    .prepare(
                      [fixtureReceipt],
                      async (db) =>
                        (
                          await repositoryQueries(db)
                            .select()
                            .from(fixtureReceipt)
                        ).length,
                    ),
                ] as const,
            ),
          ),
        );
      },
      reconcile(count, c) {
        seen.push(count);
        return c.done();
      },
    });
    const module = fixtureModule();
    const kernel = createKernel([
      module.module,
      defineModule({ name: "roster", reconcilers: [reconciler] }),
    ]);
    await kernel.emitWrites(ctx.db, {
      table: fixtureReceipt,
      ids: [],
      columns: ["sourceRef"],
      discovers: [scope],
    });
    // A member run that fails after dirtying still leaves the runner a wake.
    const claimFailure = vi
      .spyOn(kernelClaim, "claimScopes")
      .mockRejectedValueOnce(new Error("Synthetic claim failure"));
    const wake = vi.spyOn(backgroundTasks, "wakeKernel").mockResolvedValue();
    await expect(kernel.reconcileNow(ctx.db, [scope])).rejects.toThrow(
      "Synthetic claim failure",
    );
    expect(wake).toHaveBeenCalled();
    wake.mockRestore();
    claimFailure.mockRestore();
    await kernel.reconcileNow(ctx.db, [scope]);
    expect(seen.at(-1)).toBe(0);
    await kernel.append(ctx.db, [
      receipt("SYNTHETIC-ROSTER", "Synthetic grocer"),
    ]);
    await kernel.emitWrites(ctx.db, {
      table: fixtureReceipt,
      ids: [],
      columns: ["sourceRef"],
    });
    await kernel.reconcileNow(ctx.db, [scope]);
    expect(seen.at(-1)).toBe(1);
  });

  it("reserves public codes during reconcile and retries a collision without leaking an identity", async () => {
    expect(await columnOwner(financialTransaction, "amount")).toBe("bankEvent");
    expect(await columnOwner(financialTransaction, "ledgerTransferId")).toBe(
      "transferPair",
    );
    const target = writes(vendor, [], {
      entity: "vendor",
      createOnly: ["name"],
    });
    let retainedReference: string | null = null;
    const reconciler = defineReconciler<string>({
      scope: PURCHASE_SCOPE,
      lane: "money",
      version: 1,
      reads: [],
      writes: [target],
      load: async (_reads, keys) => new Map(keys.map((key) => [key, key])),
      reconcile(key, c) {
        const identity = c.identity(target, "seller");
        const id = c.record(
          target,
          "seller",
          { name: `Synthetic ${key}` },
          {
            provenance: retainedReference
              ? {
                  reference:
                    c.reference("vendor", retainedReference) ?? "missing",
                }
              : {},
          },
        );
        if (id !== identity.id)
          throw new Error("A declared record changed its reserved identity");
        return c.done();
      },
    });
    const kernel = createKernel([
      defineModule({
        name: "codes",
        evidence: [chargeEvidence],
        reconcilers: [reconciler],
      }),
    ]);
    await kernel.append(ctx.db, [charge("ORD-CODE", 1250)]);
    const q = repositoryQueries(ctx.db);
    const claimed = await claimScopes(q, kernel.registry, "money", 10);
    const computed = await computeBatch(
      q,
      kernel.registry,
      reconciler,
      [{ kind: PURCHASE_SCOPE, key: "ORD-CODE" }],
      { locked: false, hideBaseline: false },
    );
    const desired = computed[0]!.desired!.records[0]!;
    expect(desired.shortcode).toMatch(/^VEN-/);
    await q.insert(entityIdentity).values({
      id: crypto.randomUUID(),
      kind: "vendor",
      shortcode: desired.shortcode,
      deletedAt: new Date(),
    });
    expect(
      (
        await applyComputed(
          ctx.db,
          kernel.registry,
          reconciler,
          computed,
          claimed,
          { releaseBaseline: false, mode: "member" },
        )
      )[0]?.status,
    ).toBe("conflict");
    expect(
      await q
        .select()
        .from(entityIdentity)
        .where(eq(entityIdentity.id, desired.id)),
    ).toEqual([]);
    await settle(kernel);
    const [stored] = await q
      .select()
      .from(vendor)
      .where(eq(sql`${vendor.id}::text`, desired.id));
    expect(stored?.id).toBe(desired.id);
    expect(stored?.shortcode).toMatch(/^VEN-/);
    expect(stored?.shortcode).not.toBe(desired.shortcode);
    await q
      .update(entityIdentity)
      .set({ mergedIntoId: stored!.id })
      .where(eq(entityIdentity.shortcode, desired.shortcode!));
    retainedReference = desired.shortcode;
    await q
      .update(vendor)
      .set({ name: "Member catalog name" })
      .where(eq(vendor.id, stored!.id));
    await kernel.append(ctx.db, [charge("ORD-CODE", 1400)]);
    await settle(kernel);
    expect(
      (await q.select().from(vendor).where(eq(vendor.id, stored!.id)))[0]?.name,
    ).toBe("Member catalog name");
    const replay = await computeBatch(
      q,
      kernel.registry,
      reconciler,
      [{ kind: PURCHASE_SCOPE, key: "ORD-CODE" }],
      { locked: false, hideBaseline: false },
    );
    expect(replay[0]?.desired?.records[0]).toMatchObject({
      id: desired.id,
      shortcode: stored!.shortcode,
    });
    expect(replay[0]?.desired?.records[0]?.provenance.reference).toBe(
      stored!.id,
    );
  });

  it("reindexes evidence keys when a reviewed association moves and dirties both scopes", async () => {
    const { kernel } = kernelWith();
    await kernel.append(ctx.db, [
      charge("ORD-FROM", 1250),
      charge("ORD-TO", 1250),
      receipt("ORD-FROM", "Synthetic Seller"),
    ]);
    await settle(kernel);
    const [evidence] = await repositoryQueries(ctx.db)
      .select()
      .from(fixtureReceipt);
    await repositoryTransactionDatabase(ctx.db, async (tx) => {
      await repositoryQueries(tx)
        .update(fixtureReceipt)
        .set({ orderRef: "ORD-TO" })
        .where(eq(fixtureReceipt.id, evidence!.id));
      await kernel.emitWrites(tx, {
        table: fixtureReceipt,
        ids: [evidence!.id],
        columns: ["orderRef"],
      });
    });
    await settle(kernel);
    expect(
      (await purchases(ctx.db)).map((row) => [row.orderRef, row.merchant]),
    ).toEqual([
      ["ORD-FROM", null],
      ["ORD-TO", "Synthetic Seller"],
    ]);
    expect(
      await repositoryQueries(ctx.db).select().from(fixtureReceipt),
    ).toHaveLength(1);
  });

  it("keeps accepted money through shared lookup edits and retains member Sweep reviews", async () => {
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic original",
    });
    const scope = {
      kind: PURCHASE_SCOPE,
      key: "synthetic-record",
    };
    const q = repositoryQueries(ctx.db);
    const [sourceRow] = await q
      .insert(fixtureReceipt)
      .values({
        sourceRef: "synthetic-pointer-a",
        orderRef: scope.key,
        amountMinor: 100,
      })
      .returning();
    const output = writes(fixturePurchase, ["orderRef", "amountMinor"]);
    let nextAmount = 100;
    const reconcile = vi.fn((_name: string, c: import("./api").Pure) => {
      c.record(output, scope.key, {
        orderRef: scope.key,
        amountMinor: nextAmount,
      });
      return c.done();
    });
    const owner = defineReconciler<string>({
      scope: scope.kind,
      lane: "money",
      version: 1,
      reads: [
        source.table(
          vendor,
          [
            "name",
            "aliases",
            "itemizationExpectation",
            "orderEvidence",
            "deletedAt",
          ],
          [vendorIdentityRows, vendorMerchants],
        ),
        source.table(fixtureReceipt, ["sourceRef", "amountMinor"]),
      ],
      writes: [output],
      async load(reads, keys) {
        return new Map(
          await Promise.all(
            keys.map(async (key) => {
              const scoped = reads.for(key);
              const [sellers, , originals] = await Promise.all([
                scoped.lookup(vendor, vendorIdentityRows, [seller.id]),
                scoped.lookup(vendor, vendorMerchants, ["synthetic new alias"]),
                scoped.rows(fixtureReceipt, [sourceRow!.id]),
              ]);
              scoped.acceptedContent(
                `row:FixtureReceipt:${sourceRow!.id}`,
                1,
                originals.get(sourceRow!.id)?.amountMinor ?? null,
              );
              return [key, sellers[0]!.name] as const;
            }),
          ),
        );
      },
      reconcile,
    });
    const kernel = createKernel([
      defineModule({ name: "acceptedProjection", reconcilers: [owner] }),
    ]);
    expect((await kernel.reconcileNow(ctx.db, [scope]))[0]?.status).toBe(
      "applied",
    );
    await q.insert(evidenceBinding).values({
      factKind: "manualEntry",
      factId: crypto.randomUUID(),
      eventKey: scope.key,
      basis: "baseline",
      scopeKind: scope.kind,
      scopeKey: scope.key,
    });
    nextAmount = 200;
    reconcile.mockClear();
    await markDirty(q, kernel.registry, {
      discovers: [scope],
      keys: [],
      reason: "follow-up",
    });
    await settle(kernel);
    expect(reconcile).not.toHaveBeenCalled();
    await q
      .update(vendor)
      .set({ name: "Synthetic renamed" })
      .where(eq(vendor.id, seller.id));
    await markDirty(q, kernel.registry, {
      keys: [`index:vendor.identityRow:${seller.id}`],
      reason: "write:Vendor",
    });
    await settle(kernel);
    expect(reconcile).not.toHaveBeenCalled();
    expect(await q.select().from(drift)).toEqual([]);

    const sourceKey = `row:FixtureReceipt:${sourceRow!.id}`;
    await q.update(fixtureReceipt).set({ sourceRef: "synthetic-pointer-b" });
    await markDirty(q, kernel.registry, {
      keys: [sourceKey],
      reason: "write:FixtureReceipt",
    });
    await settle(kernel);
    expect(reconcile).not.toHaveBeenCalled();

    await kernel.reconcileNow(ctx.db, [scope], { sweep: true });
    expect(reconcile).toHaveBeenCalled();
    expect(await q.select().from(drift)).toHaveLength(1);
    const [preview] = await q.select().from(drift);
    expect(preview?.difference).toMatchObject({ memberSweep: true });
    reconcile.mockClear();
    await kernel.reconcileNow(ctx.db, [scope]);
    expect(reconcile).not.toHaveBeenCalled();
    expect(await q.select().from(drift)).toHaveLength(1);

    // A predecessor routine publication has no member Sweep marker.
    await q.update(drift).set({ difference: sql`difference - 'memberSweep'` });
    await kernel.reconcileNow(ctx.db, [scope]);
    expect(reconcile).not.toHaveBeenCalled();
    expect(await q.select().from(drift)).toEqual([]);
    expect((await purchases(ctx.db))[0]?.amountMinor).toBe(100);

    await kernel.reconcileNow(ctx.db, [scope], { sweep: true });
    reconcile.mockClear();
    nextAmount = 300;
    await q.update(fixtureReceipt).set({ amountMinor: 300 });
    await markDirty(q, kernel.registry, {
      keys: [sourceKey],
      reason: "follow-up",
    });
    await settle(kernel);
    expect(reconcile).toHaveBeenCalled();
    const [changed] = await q.select().from(drift);
    expect(changed?.proposalHash).not.toBe(preview?.proposalHash);
    expect(changed?.difference).toMatchObject({ memberSweep: false });
    reconcile.mockClear();
    const [aliased] = await q
      .update(vendor)
      .set({ aliases: ["synthetic new alias"] })
      .where(eq(vendor.id, seller.id))
      .returning();
    await kernel.emitWrites(ctx.db, {
      table: vendor,
      ids: [seller.id],
      columns: ["aliases"],
      before: [seller],
      after: [aliased!],
    });
    await settle(kernel);
    expect(reconcile).toHaveBeenCalled();
    const [current] = await q.select().from(drift);
    const [review] = await kernel.previewDrift(
      ctx.db,
      scope,
      current!.proposalHash,
      null,
      false,
    );
    await markDirty(q, kernel.registry, {
      keys: [],
      discovers: [scope],
      reason: "follow-up",
    });
    const [queued] = await q
      .select()
      .from(scopeDirty)
      .where(eq(scopeDirty.scopeKey, scope.key));
    await q
      .update(scopeState)
      .set({ version: 0, rules: "synthetic-old-stamp" })
      .where(
        and(
          eq(scopeState.scopeKind, scope.kind),
          eq(scopeState.scopeKey, scope.key),
        ),
      );
    expect(
      await kernel.approveReviewedDrift(
        ctx.db,
        ctx.actor,
        [review!.review],
        false,
        true,
      ),
    ).toMatchObject({ counts: { kept: 1 } });
    expect(
      await q
        .select()
        .from(scopeDirty)
        .where(eq(scopeDirty.scopeKey, scope.key)),
    ).toEqual([queued]);
    expect(
      await q
        .select()
        .from(decision)
        .where(eq(decision.proposalHash, current!.proposalHash)),
    ).toContainEqual(
      expect.objectContaining({
        field: "approval",
        value: expect.objectContaining({ keepRecorded: true }),
      }),
    );
    expect(await q.select().from(drift)).toEqual([]);
    reconcile.mockClear();
    await kernel.reconcileNow(ctx.db, [scope]);
    expect(reconcile).not.toHaveBeenCalled();
    expect(await q.select().from(drift)).toEqual([]);
    expect((await purchases(ctx.db))[0]?.amountMinor).toBe(100);
    expect(
      await q
        .select()
        .from(scopeState)
        .where(eq(scopeState.scopeKey, scope.key)),
    ).toContainEqual(
      expect.objectContaining({
        version: current!.version,
        rules: current!.rules,
        gaps: [],
      }),
    );
  });

  it.each([false, true])(
    "re-derives a dependent field on a self-follow-up (stored-only: %s)",
    async (storedOnly) => {
      const scope = { kind: "fields", key: "synthetic-record" };
      const output = writes(fixturePurchase, [
        "orderRef",
        "amountMinor",
        "merchant",
        "category",
      ]);
      const id = recordIdentity(scope, PURCHASE_TABLE, scope.key);
      const suggestion = defineAsk({
        feature: "fixture.dependentField",
        producer: "model",
        promptVersion: "synthetic-1",
        input: z.string(),
        output: z.string(),
        async produce() {
          throw new Error("Only cached answers may be used");
        },
      });
      const owner = defineReconciler({
        scope: scope.kind,
        lane: "catalog",
        version: 1,
        reads: [source.table(fixturePurchase, ["merchant"])],
        writes: [output],
        asks: [suggestion],
        async load(reads, keys) {
          return new Map(
            await Promise.all(
              keys.map(
                async (key) =>
                  [
                    key,
                    (await reads.for(key).rows(fixturePurchase, [id])).get(id)
                      ?.merchant ?? null,
                  ] as const,
              ),
            ),
          );
        },
        reconcile(merchant, c) {
          const category = merchant ? c.answer(suggestion, "dependent") : null;
          if (merchant && storedOnly) c.answer(suggestion, "uncached");
          c.record(output, scope.key, {
            orderRef: scope.key,
            amountMinor: 100,
            merchant: "Synthetic basis",
            category: category?.status === "answered" ? category.output : null,
          });
          c.emit(scope);
          return c.done();
        },
      });
      const kernel = createKernel([
        defineModule({
          name: "dependentFields",
          asks: [suggestion],
          reconcilers: [owner],
        }),
      ]);
      const q = repositoryQueries(ctx.db);
      await q.insert(answer).values({
        inputHash: await inputHashOf(askEnvelope(suggestion, "dependent")),
        output: "Synthetic dependent",
        feature: suggestion.feature,
        producer: suggestion.producer,
        promptVersion: suggestion.promptVersion,
      });
      if (storedOnly) {
        await markDirty(q, kernel.registry, {
          keys: [],
          discovers: [scope],
          reason: "stored-answer-follow-up",
        });
        const claims = await claimScopes(q, kernel.registry, "catalog", 1, [
          scope,
        ]);
        await runClaimedScopes(ctx.db, kernel.registry, owner, claims, {
          mode: "background",
          releaseBaseline: false,
        });
      } else {
        await kernel.reconcileNow(ctx.db, [scope]);
      }
      expect((await q.select().from(scopeDirty))[0]?.reason).toBe(
        storedOnly ? "self-stored-answer-follow-up" : "self-follow-up",
      );
      expect((await purchases(ctx.db))[0]?.category).toBeNull();
      await settle(kernel);
      expect((await purchases(ctx.db))[0]?.category).toBe(
        "Synthetic dependent",
      );
      expect(await q.select().from(askTable)).toEqual([]);
    },
  );

  it("keeps a newly introduced cached model answer from reopening accepted history", async () => {
    const scope = { kind: "fixture.newModelAnswer", key: "synthetic-record" };
    const output = writes(fixturePurchase, ["orderRef", "amountMinor"]);
    const successor = defineAsk({
      feature: "fixture.reviseAccepted",
      producer: "model",
      promptVersion: "synthetic-new-version",
      input: z.string(),
      output: z.number(),
      async produce() {
        throw new Error("Only the retained cache may be read");
      },
    });
    const build = (version: number) =>
      createKernel([
        defineModule({
          name: "answerGuard",
          asks: [successor],
          reconcilers: [
            defineReconciler<number>({
              scope: scope.kind,
              lane: "money",
              version,
              reads: [],
              writes: [output],
              asks: [successor],
              async load(reads, keys) {
                return new Map(
                  await Promise.all(
                    keys.map(async (key) => {
                      const amount =
                        version === 1
                          ? 100
                          : (
                              await reads
                                .for(key)
                                .answers([{ kind: successor, input: key }])
                            )[0];
                      return [
                        key,
                        typeof amount === "number" ? amount : 100,
                      ] as const;
                    }),
                  ),
                );
              },
              reconcile(amountMinor, c) {
                c.record(output, scope.key, {
                  orderRef: scope.key,
                  amountMinor,
                });
                return c.done();
              },
            }),
          ],
        }),
      ]);
    const q = repositoryQueries(ctx.db);
    await build(1).reconcileNow(ctx.db, [scope]);
    await q.insert(evidenceBinding).values({
      factKind: "manualEntry",
      factId: crypto.randomUUID(),
      eventKey: scope.key,
      basis: "baseline",
      scopeKind: scope.kind,
      scopeKey: scope.key,
    });
    await q.insert(answer).values({
      inputHash: await inputHashOf(askEnvelope(successor, scope.key)),
      output: 200,
      feature: successor.feature,
      producer: successor.producer,
      promptVersion: successor.promptVersion,
      createdAt: new Date(Date.now() + 1000),
    });
    await build(2).reconcileNow(ctx.db, [scope]);
    expect(await q.select().from(drift)).toEqual([]);
    expect(await q.select().from(askTable)).toEqual([]);
    expect((await purchases(ctx.db))[0]?.amountMinor).toBe(100);
  });

  // Taking ownership of an independently recorded row is part of the held
  // change: it must not publish while the Member hold is open.
  it("publishes no new ownership while a baseline holds the change", async () => {
    let attach: string | null = null;
    const { kernel } = kernelWith({ attach: () => attach });
    const [fact] = await kernel.append(ctx.db, [charge("ORD-ATTACH", 1250)]);
    await settle(kernel);
    await repositoryQueries(ctx.db).insert(evidenceBinding).values({
      factKind: fact!.kind,
      factId: fact!.id,
      eventKey: "ORD-ATTACH",
      basis: "baseline",
      scopeKind: PURCHASE_SCOPE,
      scopeKey: "ORD-ATTACH",
    });
    const independent = (
      await insertWithShortcode(ctx.db, "vendor", {
        name: "Synthetic independently recorded seller",
      })
    ).id;
    attach = independent;
    await kernel.append(ctx.db, [
      charge("ORD-ATTACH", 1250, "stmt-ORD-ATTACH-repeat"),
    ]);
    await settle(kernel);
    const owners = () =>
      repositoryQueries(ctx.db)
        .select({ scopeKey: recordKey.scopeKey })
        .from(recordKey)
        .where(eq(recordKey.entityId, independent));
    expect(await owners()).toEqual([]);
    const [held] = await repositoryQueries(ctx.db).select().from(drift);
    expect(held?.scopeKey).toBe("ORD-ATTACH");
    expect(
      await kernel.approveDrift(
        ctx.db,
        ctx.actor,
        { kind: PURCHASE_SCOPE, key: "ORD-ATTACH" },
        held!.proposalHash,
      ),
    ).toMatchObject({ status: "applied" });
    expect(await owners()).toEqual([{ scopeKey: "ORD-ATTACH" }]);
  });

  it("keeps accepted baseline records and reports drift while applying a member's decisions", async () => {
    let disagreement: string | null = null;
    const { kernel } = kernelWith({
      linkedDecision: true,
      emitSelf: true,
      disagreement: () => disagreement,
    });
    const [fact] = await kernel.append(ctx.db, [charge("ORD-BASELINE", 1250)]);
    await settle(kernel);
    const [booked] = await purchases(ctx.db);
    await repositoryQueries(ctx.db).insert(evidenceBinding).values({
      factKind: fact!.kind,
      factId: fact!.id,
      eventKey: "ORD-BASELINE",
      basis: "baseline",
      scopeKind: PURCHASE_SCOPE,
      scopeKey: "ORD-BASELINE",
    });
    await repositoryQueries(ctx.db).execute(
      sql`UPDATE "ScopeState" SET version=0 WHERE "scopeKind"=${PURCHASE_SCOPE} AND "scopeKey"=${"ORD-BASELINE"}`,
    );
    const piActor = {
      ...ctx.actor,
      channel: "mcp" as const,
      agentId: "pi:synthetic-model",
    };
    const subject = recordSubject(PURCHASE_TABLE, booked!.id);
    await kernel.decide(ctx.db, piActor, [
      {
        channel: "assignment",
        kind: "set",
        subject,
        field: "linked",
        value: true,
      },
    ]);
    expect(
      await repositoryQueries(ctx.db)
        .select({ kind: decision.actorKind, id: decision.actorId })
        .from(decision)
        .where(eq(decision.subject, subject)),
    ).toContainEqual({ kind: "agent", id: "pi:synthetic-model" });
    // A pending automatic correction holds the baseline while the member decides.
    await kernel.append(ctx.db, [charge("ORD-BASELINE", 1300)]);
    await settle(kernel);
    await kernel.decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: recordSubject(PURCHASE_TABLE, booked!.id),
        field: "linked",
        value: true,
      },
      {
        channel: "assignment",
        kind: "set",
        subject: recordSubject(PURCHASE_TABLE, booked!.id),
        field: "merchant",
        value: "Member seller",
      },
    ]);
    await settle(kernel);
    expect((await purchases(ctx.db))[0]).toMatchObject({
      amountMinor: 1250,
      merchant: "Member seller",
    });
    expect(
      await repositoryQueries(ctx.db).select().from(fixtureExpense),
    ).toHaveLength(1);
    expect(
      await repositoryQueries(ctx.db).select().from(fixtureAllocation),
    ).toHaveLength(1);
    expect(
      await repositoryQueries(ctx.db)
        .select({ basis: evidenceBinding.basis })
        .from(evidenceBinding)
        .where(eq(evidenceBinding.basis, "decision")),
    ).toHaveLength(2);
    disagreement = "accepted allocation slices do not conserve the movement";
    await kernel.emitWrites(ctx.db, {
      table: fixtureCharge,
      ids: [fact!.id],
      columns: ["amountMinor"],
    });
    await settle(kernel);
    const [unresolved] = await repositoryQueries(ctx.db).select().from(drift);
    expect(unresolved?.difference).toMatchObject({
      disagreements: [disagreement],
    });
    expect(
      await kernel.approveDrift(
        ctx.db,
        ctx.actor,
        { kind: PURCHASE_SCOPE, key: "ORD-BASELINE" },
        unresolved!.proposalHash,
      ),
    ).toMatchObject({ status: "refused", reason: "disagreement" });
    await kernel.decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: recordSubject(PURCHASE_TABLE, booked!.id),
        field: "merchant",
        value: "Member seller during disagreement",
      },
    ]);
    await settle(kernel);
    expect((await purchases(ctx.db))[0]).toMatchObject({
      amountMinor: 1250,
      merchant: "Member seller during disagreement",
    });
    disagreement = null;
    await kernel.append(ctx.db, [charge("ORD-BASELINE", 1400)]);
    await settle(kernel);
    expect((await purchases(ctx.db))[0]).toMatchObject({
      id: booked!.id,
      amountMinor: 1250,
      merchant: "Member seller during disagreement",
    });
    const [proposal] = await repositoryQueries(ctx.db).select().from(drift);
    // The input-triggered proposal shows the baseline released, as approval applies it.
    expect(proposal).toMatchObject({
      scopeKind: PURCHASE_SCOPE,
      scopeKey: "ORD-BASELINE",
      difference: {
        bindings: {
          remove: expect.arrayContaining([
            expect.objectContaining({ basis: "baseline" }),
          ]),
        },
        updates: expect.arrayContaining([
          expect.objectContaining({
            table: PURCHASE_TABLE,
            to: { amountMinor: 1400 },
          }),
        ]),
      },
    });
    expect(
      (
        await kernel.machinery(ctx.db, ctx.actor, {
          entity: PURCHASE_TABLE,
          id: booked!.id,
        })
      ).drift,
    ).not.toBeNull();
    expect(
      await kernel.approveDrift(
        ctx.db,
        ctx.actor,
        { kind: PURCHASE_SCOPE, key: "ORD-BASELINE" },
        proposal!.proposalHash,
      ),
    ).toMatchObject({ status: "applied" });
    expect((await purchases(ctx.db))[0]?.amountMinor).toBe(1400);
    expect(
      await repositoryQueries(ctx.db)
        .select()
        .from(evidenceBinding)
        .where(eq(evidenceBinding.basis, "baseline")),
    ).toEqual([]);
  });

  it("dirties a negative predicate read when an authored row starts matching it", async () => {
    const { kernel } = kernelWith({ predicateReceipts: true });
    await kernel.append(ctx.db, [charge("ORD-PREDICATE", 1250)]);
    await settle(kernel);
    expect((await purchases(ctx.db))[0]?.merchant).toBeNull();
    await repositoryQueries(ctx.db).insert(fixtureReceipt).values({
      sourceRef: "synthetic-authored",
      orderRef: "ORD-PREDICATE",
      amountMinor: 1250,
      merchant: "Synthetic Seller",
    });
    await kernel.emitWrites(ctx.db, {
      table: fixtureReceipt,
      ids: [],
      columns: ["orderRef", "amountMinor", "merchant"],
      created: true,
    });
    await settle(kernel);
    expect((await purchases(ctx.db))[0]?.merchant).toBe("Synthetic Seller");
  });

  it("retains a manual observation once without rewriting its original payload", async () => {
    const kernel = createKernel([
      defineModule({ name: "manual", evidence: [manualTransactionEvidence] }),
    ]);
    const id = crypto.randomUUID();
    expect(
      await kernel.append(ctx.db, [
        evidenceRow(manualTransactionEvidence, {
          id,
          entity: "financialTransaction",
          userId: ctx.actor.userId,
          payload: { amount: 12.5 },
        }),
      ]),
    ).toEqual([{ kind: "manualEntry", id }]);
    expect(
      await kernel.append(ctx.db, [
        evidenceRow(manualTransactionEvidence, {
          id,
          entity: "financialTransaction",
          userId: ctx.actor.userId,
          payload: { amount: 30 },
        }),
      ]),
    ).toEqual([]);
    const [stored] = await repositoryQueries(ctx.db)
      .select()
      .from(manualEntry)
      .where(eq(manualEntry.id, id));
    expect(stored?.payload).toEqual({ amount: 12.5 });
  });

  it("creates linked records with stable ids in dependency order and leaks nothing on a fenced apply", async () => {
    let gateHeld = false;
    const { kernel, fixture } = kernelWith({
      linked: true,
      onRemove: async () => {
        const probe = await repositoryTransactionDatabase(ctx.db, (tx) =>
          repositoryQueries(tx).execute<{ acquired: boolean }>(
            sql`SELECT pg_try_advisory_xact_lock(hashtextextended('cubby:household-write', 0)) AS acquired`,
          ),
        );
        gateHeld = probe.rows[0]?.acquired === false;
      },
    });
    await kernel.append(ctx.db, [charge("ORD-LINKED", 1250)]);
    const q = repositoryQueries(ctx.db);
    const [claim] = await claimScopes(q, kernel.registry, "money", 10);
    const [first] = await computeBatch(
      q,
      kernel.registry,
      fixture.module.reconcilers[0]!,
      [{ kind: claim!.kind, key: claim!.key }],
      { locked: false, hideBaseline: false },
    );
    const [second] = await computeBatch(
      q,
      kernel.registry,
      fixture.module.reconcilers[0]!,
      [{ kind: claim!.kind, key: claim!.key }],
      { locked: false, hideBaseline: false },
    );
    expect(first!.desired?.records.map((record) => record.id)).toEqual(
      second!.desired?.records.map((record) => record.id),
    );
    await kernel.append(ctx.db, [charge("ORD-LINKED", 1400)]);
    expect(
      (
        await applyComputed(
          ctx.db,
          kernel.registry,
          fixture.module.reconcilers[0]!,
          [first!],
          [claim!],
          { releaseBaseline: false, mode: "member" },
        )
      )[0]?.status,
    ).toBe("conflict");
    expect(await purchases(ctx.db)).toEqual([]);
    expect(await q.select().from(fixtureExpense)).toEqual([]);
    expect(await q.select().from(fixtureAllocation)).toEqual([]);
    await settle(kernel);
    const [parent] = await purchases(ctx.db);
    const [line] = await q.select().from(fixtureExpense);
    const [allocation] = await q.select().from(fixtureAllocation);
    expect(line).toMatchObject({ purchaseId: parent!.id, amountMinor: 1400 });
    expect(allocation).toMatchObject({
      purchaseId: parent!.id,
      expenseId: line!.id,
      amountMinor: 1400,
    });
    expect(new Set([parent!.id, line!.id, allocation!.id]).size).toBe(3);
    expect(first!.desired?.records.map((record) => record.id).sort()).toEqual(
      [parent!.id, line!.id, allocation!.id].sort(),
    );
    await kernel.append(ctx.db, [receipt("ORD-LINKED", "Synthetic Grocer")]);
    await settle(kernel);
    expect((await purchases(ctx.db))[0]?.id).toBe(parent!.id);
    expect((await q.select().from(fixtureExpense))[0]?.id).toBe(line!.id);
    expect((await q.select().from(fixtureAllocation))[0]?.id).toBe(
      allocation!.id,
    );
    await kernel.decide(ctx.db, ctx.actor, [
      {
        channel: "rejection",
        kind: "reject",
        subject: `purchaseEvent:${parent!.id}`,
        scopes: [{ kind: PURCHASE_SCOPE, key: "ORD-LINKED" }],
      },
    ]);
    expect((await purchases(ctx.db))[0]?.deletedAt).toBeNull();
    await kernel.decide(ctx.db, ctx.actor, [
      {
        channel: "rejection",
        kind: "reject",
        subject: recordSubject(PURCHASE_TABLE, parent!.id),
      },
    ]);
    expect(gateHeld).toBe(true);
    expect((await purchases(ctx.db))[0]?.deletedAt).not.toBeNull();
  });

  it("reserves entity evidence atomically without leaking identities from a duplicate race", async () => {
    const evidence = defineEvidence({
      kind: "fixture.collection",
      table: transactionImport,
      entity: "transactionImport",
      keys: (row) => [`collection:${row.fingerprint}`],
      discovers: () => [],
    });
    const kernel = createKernel([
      defineModule({ name: "collection", evidence: [evidence] }),
    ]);
    await ensureExternalSources(ctx.db, ["synthetic-statement"]);
    const identities = () =>
      repositoryQueries(ctx.db)
        .select({ id: entityIdentity.id })
        .from(entityIdentity);
    const before = await identities();
    const row = evidenceRow(evidence, {
      source: "synthetic-statement",
      label: "Synthetic statement",
      fingerprint: "synthetic-collection",
    });
    const results = await Promise.all([
      kernel.append(ctx.db, [row]),
      kernel.append(ctx.db, [row]),
    ]);
    expect(results.flat()).toHaveLength(1);
    expect(await identities()).toHaveLength(before.length + 1);
    const [saved] = await repositoryQueries(ctx.db)
      .select()
      .from(transactionImport)
      .where(eq(transactionImport.fingerprint, "synthetic-collection"));
    expect(saved?.shortcode).toMatch(/^TIM-/);
    const [identity] = await repositoryQueries(ctx.db)
      .select()
      .from(entityIdentity)
      .where(eq(entityIdentity.id, saved!.id));
    expect(identity).toMatchObject({
      id: saved!.id,
      shortcode: saved!.shortcode,
      kind: "transactionImport",
    });
    expect(
      await kernel.append(ctx.db, [evidenceRow(evidence, saved!)]),
    ).toEqual([]);
    expect(await identities()).toHaveLength(before.length + 1);
    const [indexed] = (
      await repositoryQueries(ctx.db).execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM "FactKey" WHERE "factKind" = ${evidence.kind} AND "factId" = ${saved!.id}
    `)
    ).rows;
    expect(indexed?.n).toBe(1);
    await expect(
      kernel.append(ctx.db, [
        evidenceRow(evidence, {
          source: "missing-synthetic-source",
          label: "Synthetic invalid statement",
          fingerprint: "synthetic-invalid-collection",
        }),
      ]),
    ).rejects.toThrow(/TransactionImport/);
    expect(await identities()).toHaveLength(before.length + 1);
  });

  it("projects a member gap on its input record before the consumer creates an output", async () => {
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic consumer seller",
    });
    const timerScope = {
      kind: "fixture.vendorConsumer",
      key: "00000000-synthetic-timer",
    };
    const consumer = defineReconciler<string>({
      scope: "fixture.vendorConsumer",
      lane: "money",
      version: 1,
      reads: [source.table(vendor, ["name", "deletedAt"])],
      writes: [],
      async load(reads, keys) {
        await reads.select(vendor, [], sql`true`);
        return new Map(keys.map((key) => [key, key]));
      },
      reconcile(key, c) {
        // A timer before the member action: this scope reads Waiting.
        if (key === timerScope.key)
          c.gap.time("a synthetic timer", new Date("2999-01-01T00:00:00Z"), {
            cause: "fixture.timer",
          });
        expect(c.reference("vendor", seller.shortcode)).toBe(seller.id);
        expect(c.reference("vendor", seller.id, { format: "shortcode" })).toBe(
          seller.shortcode,
        );
        c.gap.hold("a reviewed identity", {
          cause: "fixture.reviewed-identity",
          holdKind: "identity_ambiguity",
          actions: [
            {
              channel: "assignment",
              kind: "set",
              subject: recordSubject("vendor", seller.id),
              field: "name",
              value: "Synthetic reviewed identity",
              label: "Use reviewed name",
            },
          ],
        });
        return c.done();
      },
    });
    const capability = {
      entity: "vendor",
      owning: null,
      scopes: [consumer.scope],
      fields: false,
      quality: false,
    } as const;
    const kernel = createKernel([
      defineModule({
        name: "consumer",
        reconcilers: [consumer],
        machinery: [capability],
      }),
    ]);
    await kernel.emitWrites(ctx.db, {
      table: vendor,
      ids: [seller.id],
      columns: ["name"],
      discovers: [{ kind: consumer.scope, key: seller.id }],
    });
    expect(
      await kernel.machinery(ctx.db, ctx.actor, {
        entity: "vendor",
        id: seller.id,
      }),
    ).toMatchObject({ stage: "waiting" });
    expect(
      (await kernel.listRows(ctx.db, capability, [seller.id])).get(seller.id),
    ).toMatchObject({ stage: "waiting" });
    await settle(kernel);
    const read = await kernel.machinery(ctx.db, ctx.actor, {
      entity: "vendor",
      id: seller.id,
    });
    expect(read).toMatchObject({ stage: "needs_you", nextActor: "you" });
    expect(read.gaps.items[0]).toMatchObject({
      input: "a reviewed identity",
      declaredBy: { scopeKind: consumer.scope, version: consumer.version },
    });
    expect(read.scopes.map((scope) => scope.kind)).toEqual([consumer.scope]);
    expect(
      (await kernel.listRows(ctx.db, capability, [seller.id])).get(seller.id),
    ).toMatchObject({ stage: "needs_you", firstGap: "a reviewed identity" });
    expect((await kernel.needsYou(ctx.db)).items).toEqual([
      expect.objectContaining({
        entity: "vendor",
        shortcode: seller.shortcode,
        firstGap: "a reviewed identity",
      }),
    ]);
    const pairScope = { kind: consumer.scope, key: "synthetic-payment-pair" };
    await kernel.reconcileNow(ctx.db, [pairScope]);
    const withPair = await kernel.machinery(ctx.db, ctx.actor, {
      entity: "vendor",
      id: seller.id,
    });
    expect(withPair.scopes.some((scope) => scope.key === pairScope.key)).toBe(
      true,
    );
    expect(
      (await kernel.listRows(ctx.db, capability, [seller.id])).get(seller.id),
    ).toMatchObject({ stage: "needs_you" });
    expect((await kernel.needsYou(ctx.db)).items).toHaveLength(1);
    // Member scopes tie on priority: every reader takes the first by (kind,
    // key), here the timer scope that sorts before the record's own scope.
    await kernel.reconcileNow(ctx.db, [timerScope]);
    const tied = await kernel.machinery(ctx.db, ctx.actor, {
      entity: "vendor",
      id: seller.id,
    });
    expect(tied).toMatchObject({ stage: "waiting", nextActor: "time" });
    expect(
      (await kernel.listRows(ctx.db, capability, [seller.id])).get(seller.id),
    ).toMatchObject({ stage: "waiting", nextActor: "time" });
    expect(
      (
        await repositoryQueries(ctx.db).execute<{
          stage: string;
          actor: string;
        }>(
          sql`SELECT ${machineryStageSql(capability, sql`${seller.id}::uuid`)} AS stage,
            ${machineryActorSql(capability, sql`${seller.id}::uuid`)} AS actor`,
        )
      ).rows,
    ).toEqual([{ stage: "waiting", actor: "time" }]);

    const otherSeller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic queue seller",
    });
    const additional = [
      {
        entity: "vendor",
        shortcode: otherSeller.shortcode,
        firstGap: "Synthetic queue gap",
        since: "2026-01-01T00:00:00.000Z",
        reconciler: "fixture.vendorQueue",
        gapKind: "decision" as const,
        workClass: "member_hold" as const,
        holdKind: "identity_ambiguity" as const,
        actions: [read.gaps.items[0]!.actions[0]!] as const,
      },
    ];
    const combined = await kernel.needsYou(ctx.db, { additional });
    expect(combined.count).toBe(2);
    expect(
      combined.items.map(({ shortcode, firstGap }) => [shortcode, firstGap]),
    ).toEqual([
      [seller.shortcode, "a reviewed identity"],
      [otherSeller.shortcode, "Synthetic queue gap"],
    ]);
    expect(
      await kernel.needsYou(ctx.db, { additional, limit: 1, offset: 1 }),
    ).toEqual({ count: 2, clusterCount: 2, items: combined.items.slice(1) });
    const summary = await kernel.needsYou(ctx.db, {
      additional,
      summary: true,
    });
    expect(summary).toMatchObject({
      count: 2,
      clusterCount: 2,
      items: [],
      groups: expect.arrayContaining([
        expect.objectContaining({
          key: combined.items[0]?.cluster.key,
          reconciler: consumer.scope,
          holdKind: "identity_ambiguity",
          since: expect.any(String),
          count: 1,
        }),
        expect.objectContaining({
          key: combined.items[1]?.cluster.key,
          reconciler: "fixture.vendorQueue",
          count: 1,
        }),
      ]),
    });
    expect(
      await kernel.needsYou(ctx.db, {
        additional,
        group: { key: combined.items[1]!.cluster.key },
      }),
    ).toEqual({ count: 1, clusterCount: 1, items: combined.items.slice(1) });
    const agent = await kernel.needsYou(ctx.db, {
      actor: "agent",
      additional: additional.map((row) => ({
        ...row,
        workClass: "agent_work",
        holdKind: null,
      })),
    });
    expect(agent.items).toEqual([
      expect.objectContaining({
        shortcode: otherSeller.shortcode,
        stage: "waiting",
      }),
    ]);
  });

  it("keeps the accepted Vendor identity index quiet when booking learns an alias", async () => {
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Field Depot",
    });
    const newAlias = "synthetic statement descriptor";
    const indexes = source.table(
      vendor,
      [
        "name",
        "aliases",
        "itemizationExpectation",
        "orderEvidence",
        "deletedAt",
      ],
      [vendorIdentityRows, vendorMerchants],
    );
    const vendorTarget = writes(vendor, ["name", "aliases"], {
      entity: "vendor",
    });
    const writer = defineReconciler<string>({
      scope: "fixture.bookingAlias",
      version: 1,
      lane: "money",
      reads: [indexes],
      writes: [vendorTarget],
      load: async (_reads, keys) => new Map(keys.map((key) => [key, key])),
      reconcile(key, c) {
        if (key === "rename")
          c.patch(vendorTarget, seller.id, {
            name: "Synthetic Depot and Supply",
          });
        else
          c.patch(vendorTarget, seller.id, {
            aliases: key === "remove" ? [] : [newAlias],
          });
        return c.done();
      },
    });
    const reader = defineReconciler<string>({
      scope: "fixture.vendorProjection",
      version: 1,
      lane: "money",
      reads: [indexes],
      writes: [],
      async load(reads, keys) {
        return new Map(
          await Promise.all(
            keys.map(async (key) => {
              const scoped = reads.for(key);
              if (key === "identity")
                await scoped.lookup(vendor, vendorIdentityRows, [seller.id]);
              else await scoped.lookup(vendor, vendorMerchants, [newAlias]);
              return [key, key] as const;
            }),
          ),
        );
      },
      reconcile(_key, c) {
        return c.done();
      },
    });
    const kernel = createKernel([
      defineModule({ name: "bookingAlias", reconcilers: [writer, reader] }),
    ]);
    const readers = ["identity", "descriptor"].map((key) => ({
      kind: reader.scope,
      key,
    }));
    const q = repositoryQueries(ctx.db);
    const dirtied = async (key: string) => {
      await kernel.reconcileNow(ctx.db, readers);
      await kernel.reconcileNow(ctx.db, [{ kind: writer.scope, key }]);
      return (
        await q
          .select({ key: scopeDirty.scopeKey })
          .from(scopeDirty)
          .where(eq(scopeDirty.scopeKind, reader.scope))
      ).map((row) => row.key);
    };
    expect(await dirtied("add")).toEqual(["descriptor"]);
    expect(await dirtied("rename")).toEqual(["identity"]);
    expect(await dirtied("remove")).toEqual(["descriptor"]);
  });

  it("coalesces declared Catalog creation across scopes and keeps each record's audit provenance", async () => {
    expect(() =>
      writes(vendor, ["name"], {
        createOnly: ["aliases"],
        coalesceCreation: (values) => values[0]!,
      }),
    ).toThrow("Only authored Catalog creations");
    const target = writes(vendor, [], {
      entity: "vendor",
      createOnly: ["name"],
      coalesceCreation: (values) => values[0]!,
    });
    const reconciler = defineReconciler<string>({
      scope: "fixture.sharedCreation",
      lane: "money",
      version: 1,
      reads: [],
      writes: [target],
      load: async (_reads, keys) => new Map(keys.map((key) => [key, key])),
      reconcile(input, c) {
        // Each pair fits alone, but the full batch exceeds the write budget.
        for (let index = 0; index < 2600; index++)
          c.decision("assignment", `synthetic:${input}:${index}`, "value");
        const shared = input === "a" || input === "d";
        c.record(target, shared ? "synthetic-shared" : input, {
          name: shared
            ? "Synthetic shared batch Vendor"
            : `Synthetic Vendor ${input}`,
        });
        return c.done();
      },
    });
    const kernel = createKernel([
      defineModule({ name: "sharedCreation", reconcilers: [reconciler] }),
    ]);
    const scopes = ["a", "d"].map((key) => ({ kind: reconciler.scope, key }));
    await markDirty(repositoryQueries(ctx.db), kernel.registry, {
      keys: [],
      discovers: ["a", "b", "c", "d"].map((key) => ({
        kind: reconciler.scope,
        key,
      })),
      reason: "synthetic shared creation",
    });
    await settle(kernel);
    expect(await dirtyCount(ctx.db)).toBe(0);
    const rows = await repositoryQueries(ctx.db)
      .select()
      .from(vendor)
      .where(eq(vendor.name, "Synthetic shared batch Vendor"));
    expect(rows).toHaveLength(1);
    const metadata = await repositoryQueries(ctx.db).execute<{
      scopeKey: string;
      entityId: string;
    }>(
      sql`SELECT "scopeKey", "entityId" FROM "RecordKey" WHERE "scopeKind" = ${reconciler.scope} AND "entityId" = ${rows[0]!.id}::uuid ORDER BY "scopeKey"`,
    );
    expect(metadata.rows).toEqual(
      scopes.map((scope) => ({ scopeKey: scope.key, entityId: rows[0]!.id })),
    );
    const audit = await repositoryQueries(ctx.db).execute<{
      provenance: { scope: { kind: string; key: string } };
    }>(
      sql`SELECT provenance FROM "AuditLog" WHERE "entityId" = ${rows[0]!.id}::uuid`,
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]?.provenance.scope.kind).toBe(reconciler.scope);
    await repositoryQueries(ctx.db)
      .update(vendor)
      .set({ name: "Synthetic member rename" })
      .where(eq(vendor.id, rows[0]!.id));
    await kernel.reconcileNow(ctx.db, [scopes[1]!, scopes[0]!]);
    expect(
      (
        await repositoryQueries(ctx.db)
          .select()
          .from(vendor)
          .where(eq(vendor.id, rows[0]!.id))
      )[0]?.name,
    ).toBe("Synthetic member rename");
    expect(
      (
        await repositoryQueries(ctx.db).execute<{ id: string }>(
          sql`SELECT id FROM "AuditLog" WHERE "entityId" = ${rows[0]!.id}::uuid`,
        )
      ).rows,
    ).toHaveLength(1);
  });

  it("applies several field patches to one row in a single fenced update", async () => {
    const original = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic original vendor",
    });
    const target = writes(vendor, ["name", "aliases"], { entity: "vendor" });
    const reconciler = defineReconciler({
      scope: "fixture.catalogPatches",
      lane: "catalog",
      version: 1,
      reads: [source.table(vendor, ["name", "aliases"])],
      writes: [target],
      load: (reads, keys) => reads.rows(vendor, keys),
      reconcile(row, c) {
        c.patch(target, row.id, { name: "Synthetic revised vendor" });
        c.patch(target, row.id, { aliases: ["Synthetic vendor alias"] });
        return c.done();
      },
    });
    const kernel = createKernel([
      defineModule({ name: "patches", reconcilers: [reconciler] }),
    ]);
    const scope = { kind: reconciler.scope, key: original.id };
    await kernel.emitWrites(ctx.db, {
      table: vendor,
      ids: [original.id],
      columns: ["name"],
      discovers: [scope],
    });
    expect((await kernel.reconcileNow(ctx.db, [scope]))[0]?.status).toBe(
      "applied",
    );
    expect(
      (
        await repositoryQueries(ctx.db)
          .select()
          .from(vendor)
          .where(eq(vendor.id, original.id))
      )[0],
    ).toMatchObject({
      name: "Synthetic revised vendor",
      aliases: ["Synthetic vendor alias"],
    });
    expect((await kernel.reconcileNow(ctx.db, [scope]))[0]?.status).toBe(
      "applied",
    );
    const audit = await repositoryQueries(ctx.db)
      .select({ provenance: auditLog.provenance, changes: auditLog.changes })
      .from(auditLog)
      .where(eq(auditLog.entityId, original.id));
    expect(audit).toHaveLength(1);
    expect(audit[0]?.changes).toEqual({
      name: {
        from: "Synthetic original vendor",
        to: "Synthetic revised vendor",
      },
      aliases: { from: [], to: ["Synthetic vendor alias"] },
    });
    expect(
      audit.every(
        (entry) =>
          entry.provenance?.scope.kind === scope.kind &&
          entry.provenance.scope.key === scope.key,
      ),
    ).toBe(true);
  });

  it("keeps an unwritten identity reservation local to its scope", async () => {
    const target = writes(vendor, [], {
      entity: "vendor",
      createOnly: ["name"],
    });
    const scope = "fixture.localReservation";
    const reservation = defineReconciler({
      scope,
      lane: "money",
      version: 1,
      reads: [],
      writes: [target],
      async load(_reads, keys) {
        return new Map(keys.map((key) => [key, key]));
      },
      reconcile(key, c) {
        const id = recordIdentity(
          { kind: scope, key: "0-reserve" },
          "Vendor",
          "unwritten",
        );
        if (key === "0-reserve") c.identity(target, "unwritten");
        expect(c.reference("vendor", id)).toBe(key === "0-reserve" ? id : null);
        return c.done();
      },
    });
    const kernel = createKernel([
      defineModule({ name: "reservations", reconcilers: [reservation] }),
    ]);
    const before = await repositoryQueries(ctx.db)
      .select()
      .from(entityIdentity);
    const outcomes = await kernel.reconcileNow(
      ctx.db,
      ["0-reserve", "1-read"].map((key) => ({ kind: scope, key })),
    );
    expect(outcomes.map((outcome) => outcome.status)).toEqual([
      "applied",
      "applied",
    ]);
    expect(
      await repositoryQueries(ctx.db).select().from(entityIdentity),
    ).toEqual(before);
  });

  it("fences and applies snapshot patches through their entity primary key", async () => {
    const id = crypto.randomUUID();
    expect(() =>
      writes(fixtureReadSnapshot, ["summary"], {
        projection: "row",
        entity: "purchase",
      }),
    ).toThrow("Projection targets cannot own entity creation");
    const target = writes(fixtureReadSnapshot, ["summary", "detail"], {
      projection: "row",
    });
    const projection = defineReconciler({
      scope: "fixture.snapshot",
      lane: "catalog",
      version: 1,
      reads: [],
      writes: [target],
      async load(_reads, keys) {
        return new Map(keys.map((key) => [key, key]));
      },
      reconcile(key, c) {
        c.patch(target, key, { summary: "Synthetic snapshot" });
        c.patch(target, key, { detail: "Synthetic detail" });
        return c.done();
      },
    });
    const kernel = createKernel([
      defineModule({ name: "snapshot", reconcilers: [projection] }),
    ]);
    const scopes = [{ kind: projection.scope, key: id }];
    expect((await kernel.reconcileNow(ctx.db, scopes))[0]?.status).toBe(
      "applied",
    );
    expect(
      (await repositoryQueries(ctx.db).select().from(fixtureReadSnapshot))[0],
    ).toEqual({
      entityId: id,
      summary: "Synthetic snapshot",
      detail: "Synthetic detail",
    });
    expect((await kernel.reconcileNow(ctx.db, scopes))[0]?.status).toBe(
      "applied",
    );
  });

  it("resolves ledger-party evidence ownership and hides unresolved owners", async () => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic evidence owner",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const fixture = fixtureModule({ categorize: async () => "Groceries" });
    const unknownOwner = crypto.randomUUID();
    const privateEvidence = {
      ...receiptEvidence,
      ownership: {
        key: sql`${fixtureReceipt.owner}`,
        userId: mailOwnerUserIdSql(sql`${fixtureReceipt.owner}::uuid`),
      },
    };
    const kernel = createKernel([
      defineModule({
        ...fixture.module,
        evidence: [chargeEvidence, privateEvidence],
      }),
    ]);
    await kernel.append(ctx.db, [
      charge("ORD-PRIVATE", 1250),
      ...["a", "b", "c"].map((sourceRef) =>
        evidenceRow(privateEvidence, {
          sourceRef,
          orderRef: "ORD-PRIVATE",
          amountMinor: 1250,
          merchant: "Synthetic Grocer",
          owner: sourceRef === "c" ? unknownOwner : party.id,
        }),
      ),
    ]);
    await settle(kernel);
    const [booked] = await purchases(ctx.db);
    const own = await kernel.machinery(ctx.db, ctx.actor, {
      entity: PURCHASE_TABLE,
      id: booked!.id,
    });
    expect(
      own.inputs.items
        .filter((input) => input.kind === "evidence")
        .filter((input) => input.at === null),
    ).toHaveLength(1);
    await repositoryQueries(ctx.db)
      .update(ledgerParty)
      .set({ userId: null })
      .where(eq(ledgerParty.id, party.id));
    expect(
      own.scopes.some(
        (scope) => scope.kind === CATEGORY_SCOPE && scope.key === booked!.id,
      ),
    ).toBe(true);
    const hidden = await kernel.machinery(ctx.db, ctx.actor, {
      entity: PURCHASE_TABLE,
      id: booked!.id,
    });
    expect(
      hidden.inputs.items.filter(
        (input) => input.kind === "evidence" && input.at === null,
      ),
    ).toHaveLength(3);
  });

  it("converges two pieces of evidence to one record in either arrival order", async () => {
    const { kernel } = kernelWith({ emitSelf: true });
    await kernel.append(ctx.db, [charge("ORD-A", 1250)]);
    await settle(kernel);
    await kernel.append(ctx.db, [receipt("ORD-A", "Synthetic Grocer")]);
    await settle(kernel);

    await kernel.append(ctx.db, [receipt("ORD-B", "Synthetic Grocer")]);
    await settle(kernel);
    await kernel.append(ctx.db, [charge("ORD-B", 1250)]);
    await settle(kernel);

    const rows = await purchases(ctx.db);
    expect(
      rows.map(({ orderRef, amountMinor, merchant, category }) => ({
        orderRef,
        amountMinor,
        merchant,
        category,
      })),
    ).toEqual([
      {
        orderRef: "ORD-A",
        amountMinor: 1250,
        merchant: "Synthetic Grocer",
        category: "Groceries",
      },
      {
        orderRef: "ORD-B",
        amountMinor: 1250,
        merchant: "Synthetic Grocer",
        category: "Groceries",
      },
    ]);
    expect(await dirtyCount(ctx.db)).toBe(0);
  });

  it("writes nothing when an input changes during the load, and reruns the scope", async () => {
    let loads = 0;
    let storedDuringRerun: number | null = null;
    let keptQueueAge = false;
    const { kernel } = kernelWith({
      onLoad: async (scope) => {
        if (scope !== PURCHASE_SCOPE) return;
        loads += 1;
        if (loads === 1) {
          await kernel.append(ctx.db, [
            charge("ORD-C", 900, "stmt-ORD-C-late"),
          ]);
          keptQueueAge = (
            await repositoryQueries(ctx.db).execute<{ kept: boolean }>(
              sql`SELECT "availableAt" = timestamp '2000-01-01' AS kept
                  FROM "ScopeDirty" WHERE "scopeKind" = ${PURCHASE_SCOPE} AND "scopeKey" = 'ORD-C'`,
            )
          ).rows[0]!.kept;
        } else storedDuringRerun = (await purchases(ctx.db)).length;
      },
    });
    await kernel.append(ctx.db, [charge("ORD-C", 400, "stmt-ORD-C-early")]);
    await repositoryQueries(ctx.db).execute(
      sql`UPDATE "ScopeDirty" SET "availableAt" = timestamp '2000-01-01'
          WHERE "scopeKind" = ${PURCHASE_SCOPE} AND "scopeKey" = 'ORD-C'`,
    );

    const outcomes = await kernel.reconcileNow(ctx.db, [
      { kind: PURCHASE_SCOPE, key: "ORD-C" },
    ]);

    expect(outcomes.map((outcome) => outcome.status)).toEqual(["waiting"]);
    expect(keptQueueAge).toBe(true);
    expect(storedDuringRerun).toBe(0);
    const [stored] = await purchases(ctx.db);
    expect(stored?.amountMinor).toBe(900);
  });

  it("publishes a locked fallback with newly created output keys", async () => {
    const { kernel } = kernelWith();
    const scope = { kind: PURCHASE_SCOPE, key: "ORD-LOCKED" };
    await kernel.append(ctx.db, [charge(scope.key, 100)]);
    await repositoryQueries(ctx.db).execute(
      sql`UPDATE "ScopeDirty" SET conflicts=3 WHERE "scopeKind"=${scope.kind}`,
    );
    const claims = await claimScopes(
      repositoryQueries(ctx.db),
      kernel.registry,
      "money",
      1,
      [scope],
    );
    const outcomes = await runClaimedScopes(
      ctx.db,
      kernel.registry,
      kernel.registry.reconcilers.get(scope.kind)!,
      claims,
      { mode: "background", releaseBaseline: false },
    );
    expect(outcomes.map((item) => item.status)).toEqual(["waiting"]);
    expect(await purchases(ctx.db)).toEqual([
      expect.objectContaining({ orderRef: scope.key, amountMinor: 100 }),
    ]);
    expect(
      await repositoryQueries(ctx.db).select().from(fixturePurchase),
    ).toHaveLength(1);
  });

  it("releases a locked-run deadlock without spending an attempt", async () => {
    const reconciler = defineReconciler({
      scope: "fixture.deadlock",
      lane: "money",
      version: 1,
      reads: [],
      writes: [],
      async load() {
        throw Object.assign(new Error("Synthetic deadlock"), { code: "40P01" });
      },
      reconcile(_input, c) {
        return c.done();
      },
    });
    const kernel = createKernel([
      defineModule({ name: "deadlock", reconcilers: [reconciler] }),
    ]);
    const scope = { kind: reconciler.scope, key: "synthetic" };
    await kernel.emitWrites(ctx.db, {
      table: fixturePurchase,
      ids: [],
      columns: [],
      discovers: [scope],
    });
    await repositoryQueries(ctx.db).execute(
      sql`UPDATE "ScopeDirty" SET conflicts=3 WHERE "scopeKind"=${scope.kind}`,
    );
    const claims = await claimScopes(
      repositoryQueries(ctx.db),
      kernel.registry,
      "money",
      1,
      [scope],
    );
    const outcomes = await runClaimedScopes(
      ctx.db,
      kernel.registry,
      reconciler,
      claims,
      { mode: "background", releaseBaseline: false },
    );
    expect(outcomes.map((item) => item.status)).toEqual(["conflict"]);
    expect(
      (
        await repositoryQueries(ctx.db).execute<{
          attempts: number;
          conflicts: number;
          claimToken: string | null;
        }>(
          sql`SELECT attempts,conflicts,"claimToken" FROM "ScopeDirty" WHERE "scopeKind"=${scope.kind}`,
        )
      ).rows,
    ).toEqual([{ attempts: 0, conflicts: 4, claimToken: null }]);
  });

  it.each(["load", "apply", "connection"])(
    "isolates target faults and preserves shared %s failures without charging healthy siblings",
    async (phase) => {
      const target = writes(fixturePurchase, ["orderRef", "amountMinor"]);
      let loads = 0;
      const reconciler = defineReconciler({
        scope: "fixture.poison",
        lane: "money",
        version: 1,
        reads: [],
        writes: [target],
        async load(_reads, keys) {
          loads++;
          if (phase === "connection")
            throw new Error(
              `Failed query: ${"synthetic input ".repeat(2000)}`,
              {
                cause: Object.assign(
                  new Error("Connection terminated unexpectedly"),
                  { code: "08006" },
                ),
              },
            );
          if (phase === "load" && keys.includes("poison"))
            throw new Error("Synthetic malformed evidence");
          return new Map(keys.map((key) => [key, key]));
        },
        reconcile(key, c) {
          c.record(target, "purchase", {
            orderRef: key,
            amountMinor: key === "poison" ? 1e20 : 100,
          });
          return c.done();
        },
      });
      const kernel = createKernel([
        defineModule({ name: "poison", reconcilers: [reconciler] }),
      ]);
      registerOwnedColumns(ownedColumns(kernel.registry));
      const outcomes = await kernel.reconcileNow(
        ctx.db,
        ["healthy-a", "poison", "healthy-b"].map((key) => ({
          kind: reconciler.scope,
          key,
        })),
      );
      expect(loads).toBeLessThanOrEqual(phase === "connection" ? 1 : 5);
      expect(outcomes.filter((item) => item.status === "applied")).toHaveLength(
        phase === "connection" ? 0 : 2,
      );
      expect(await purchases(ctx.db)).toHaveLength(
        phase === "connection" ? 0 : 2,
      );
      const dirty = await repositoryQueries(ctx.db).execute<{
        key: string;
        attempts: number;
        errorClass: string;
      }>(
        sql`SELECT d."scopeKey" AS key, d.attempts, s."errorClass" FROM "ScopeDirty" d JOIN "ScopeState" s USING ("scopeKind", "scopeKey") WHERE d."scopeKind"=${reconciler.scope} ORDER BY d."scopeKey"`,
      );
      expect(dirty.rows).toEqual(
        phase === "connection"
          ? ["healthy-a", "healthy-b", "poison"].map((key) => ({
              key,
              attempts: 0,
              errorClass: "transient",
            }))
          : [
              {
                key: "poison",
                attempts: 1,
                errorClass: phase === "load" ? "failed" : "isolated",
              },
            ],
      );
      const saved = await repositoryQueries(ctx.db).execute<{
        retained: number;
        bytes: number;
      }>(sql`
        SELECT count(*) FILTER (WHERE error LIKE '%08006%'
          AND position('Connection terminated unexpectedly' IN error) < position('Failed query' IN error))::int AS retained,
          max(octet_length(error))::int AS bytes
        FROM "ScopeState" WHERE "scopeKind"=${reconciler.scope}`);
      expect(saved.rows[0]!.retained).toBe(phase === "connection" ? 3 : 0);
      expect(saved.rows[0]!.bytes).toBeLessThanOrEqual(
        MACHINERY_RAW_ERROR_BYTES,
      );
    },
  );

  it("returns waiting without sleeping when a member transaction encounters a held claim", async () => {
    const { kernel } = kernelWith();
    const scope = { kind: PURCHASE_SCOPE, key: "ORD-HELD" };
    await kernel.append(ctx.db, [charge(scope.key, 100)]);
    const claims = await claimScopes(
      repositoryQueries(ctx.db),
      kernel.registry,
      "money",
      1,
      [scope],
    );
    expect(claims).toHaveLength(1);
    const started = performance.now();
    const outcomes = await householdWrite(ctx.db, (tx) =>
      kernel.reconcileNow(tx, [scope]),
    );
    expect(outcomes.map((item) => item.status)).toEqual(["waiting"]);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("serializes a multi-step member write and an append without a deadlock", async () => {
    const { kernel } = kernelWith();
    const scope = { kind: PURCHASE_SCOPE, key: "ORD-ORDER" };
    const other = { kind: PURCHASE_SCOPE, key: "ORD-A" };
    await kernel.append(ctx.db, [charge(scope.key, 100)]);
    await settle(kernel);
    const [booked] = await purchases(ctx.db);
    let decided!: () => void;
    const onDecided = new Promise<void>((resolve) => (decided = resolve));
    let resume!: () => void;
    const onResume = new Promise<void>((resolve) => (resume = resolve));
    // The member dirties the scope, then appends another order's charge and
    // applies the scope. The append carries both orders: without the gate it
    // would hold the other order's key while waiting on this scope.
    const member = householdWrite(ctx.db, async (tx) => {
      await kernel.decide(tx, ctx.actor, [
        {
          channel: "assignment",
          kind: "set",
          subject: recordSubject(PURCHASE_TABLE, booked!.id),
          field: "merchant",
          value: "Member seller",
        },
      ]);
      decided();
      await onResume;
      await kernel.append(tx, [charge(other.key, 50)]);
      return kernel.reconcileNow(tx, [scope]);
    });
    await onDecided;
    const appended = kernel.append(ctx.db, [
      charge(other.key, 70),
      charge(scope.key, 140),
    ]);
    await vi.waitUntil(
      async () =>
        (
          await repositoryQueries(ctx.db).execute<{ n: number }>(
            sql`SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'`,
          )
        ).rows[0]!.n > 0,
      { timeout: 5_000, interval: 20 },
    );
    resume();
    const [outcomes] = await Promise.all([member, appended]);
    expect(outcomes.map((item) => item.status)).not.toContain("failed");
    await settle(kernel);
    expect(await purchases(ctx.db)).toMatchObject([
      { orderRef: other.key },
      { orderRef: scope.key, amountMinor: 140, merchant: "Member seller" },
    ]);
  });

  // Each gated entry point locks its row only after the gate. A member write
  // that takes the gate and then that row waits for it; were the entry to
  // hold the row while it waited for the gate, the two would deadlock.
  const lockOrderAsk = defineAsk({
    feature: "fixture.lock-order",
    producer: "image",
    promptVersion: "1",
    input: z.object({ revision: z.string() }),
    output: z.object({ value: z.string() }),
  });
  const lockOrderPass = { name: "fixture.lock-order", key: "default" };
  const touchPass = sql`UPDATE "Pass" SET "updatedAt" = now()
    WHERE name = ${lockOrderPass.name} AND key = ${lockOrderPass.key}`;
  it.each([
    {
      entry: "a Pass publication",
      async enter(_kernel: Kernel, work: (tx: Database) => Promise<void>) {
        await seedPass(ctx.db, lockOrderPass);
        const claim = await claimPassFixture(ctx.db, lockOrderPass);
        return { row: touchPass, run: () => claim.fenced(work) };
      },
    },
    {
      entry: "a member publication",
      async enter(_kernel: Kernel, work: (tx: Database) => Promise<void>) {
        await seedPass(ctx.db, lockOrderPass);
        return {
          row: touchPass,
          run: () =>
            publishTransaction(ctx.db)(async (tx) => {
              await repositoryQueries(tx).execute(sql`SELECT 1 FROM "Pass"
                WHERE name = ${lockOrderPass.name} AND key = ${lockOrderPass.key} FOR SHARE`);
              await work(tx);
            }),
        };
      },
    },
    {
      entry: "an external Ask settlement",
      async enter(kernel: Kernel, work: (tx: Database) => Promise<void>) {
        const id = await queueAsk(
          ctx.db,
          lockOrderAsk,
          { revision: "synthetic" },
          { record: { entity: "image", id: crypto.randomUUID() } },
        );
        const claim = await claimExternalAsk(ctx.db, lockOrderAsk, {
          id,
          executor: "synthetic-device",
          leaseMs: 60_000,
        });
        return {
          row: sql`UPDATE "Ask" SET "lastError" = "lastError" WHERE id = ${id}::uuid`,
          run: () =>
            settleExternalAsk(
              ctx.db,
              kernel.registry,
              lockOrderAsk,
              claim!,
              { output: { value: "synthetic" } },
              {
                validate: async (tx) => {
                  await work(tx);
                  return true;
                },
                evidence: async () => [charge("ORD-LOCK-ASK", 90)],
              },
            ),
        };
      },
    },
  ])("takes the gate before $entry locks its row", async ({ enter }) => {
    const fixture = fixtureModule();
    const kernel = createKernel([
      fixture.module,
      defineModule({ name: "lock-order", asks: [lockOrderAsk] }),
    ]);
    let held!: () => void;
    const onHeld = new Promise<void>((resolve) => (held = resolve));
    let resume!: () => void;
    const onResume = new Promise<void>((resolve) => (resume = resolve));
    const entry = await enter(kernel, async (tx) => {
      held();
      await onResume;
      await kernel.append(tx, [charge("ORD-LOCK", 80)]);
    });
    const running = entry.run();
    await onHeld;
    const member = householdWrite(ctx.db, async (tx) => {
      await repositoryQueries(tx).execute(entry.row);
    });
    await vi.waitUntil(
      async () =>
        (
          await repositoryQueries(ctx.db).execute<{ n: number }>(
            sql`SELECT count(*)::int AS n FROM pg_stat_activity
                WHERE datname = current_database() AND wait_event_type = 'Lock'`,
          )
        ).rows[0]!.n > 0,
      { timeout: 5_000, interval: 20 },
    );
    resume();
    await expect(Promise.all([running, member])).resolves.toBeDefined();
  });

  it("bounds every gate entry with the write limits, keeping an outer writer's", async () => {
    const { kernel } = kernelWith();
    const limits = async (tx: Database) =>
      (
        await repositoryQueries(tx).execute<{ lock: string; tx: string }>(
          sql`SELECT current_setting('lock_timeout') AS lock, current_setting('transaction_timeout') AS tx`,
        )
      ).rows[0];
    const dirty = (tx: Database) =>
      markDirty(repositoryQueries(tx), kernel.registry, {
        keys: ["synthetic:limits"],
        reason: "synthetic",
      });
    expect(
      await repositoryTransactionDatabase(ctx.db, async (tx) => {
        await dirty(tx);
        return limits(tx);
      }),
    ).toEqual({ lock: "10s", tx: "20s" });
    expect(
      await repositoryTransactionDatabase(ctx.db, async (tx) => {
        await enterWriteTransaction(repositoryQueries(tx), {
          lane: "catalog",
          mode: "background",
        });
        await dirty(tx);
        return limits(tx);
      }),
    ).toEqual({ lock: "500ms", tx: "1500ms" });
    expect(await withWorkContext(() => householdWrite(ctx.db, limits))).toEqual(
      { lock: "500ms", tx: "20s" },
    );
    const timeout = await householdWrite(ctx.db, async (tx) => {
      const q = repositoryQueries(tx);
      await q.execute(sql`SET LOCAL transaction_timeout = 0`);
      await q.execute(sql`SET LOCAL transaction_timeout = '200ms'`);
      await q.execute(sql`SELECT pg_sleep(0.5)`);
    }).then(() => null, translateDatabaseWriteFailure);
    expect(timeout).toMatchObject({
      reason: "DATABASE_WRITE_BUDGET_EXCEEDED",
      message: expect.stringContaining("execution budget"),
    });
  });

  it("reads every write the gate serialized before a money write", async () => {
    const { kernel } = kernelWith();
    let held!: () => void;
    const onHeld = new Promise<void>((resolve) => (held = resolve));
    let release!: () => void;
    const onRelease = new Promise<void>((resolve) => (release = resolve));
    const writer = householdWrite(ctx.db, async (tx) => {
      await kernel.append(tx, [charge("ORD-SNAPSHOT", 60)]);
      held();
      await onRelease;
    });
    await onHeld;
    const reader = withHouseholdWrite(
      ctx.db,
      async (tx) => (await tx.select().from(fixtureCharge)).length,
    );
    await vi.waitUntil(
      async () =>
        (
          await repositoryQueries(ctx.db).execute<{ n: number }>(
            sql`SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'`,
          )
        ).rows[0]!.n > 0,
      { timeout: 5_000, interval: 20 },
    );
    release();
    await writer;
    expect(await reader).toBe(1);
  });

  it("retains Run requester links for queued and already answered scope inputs", async () => {
    const { kernel } = kernelWith();
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "maintenance",
      trigger: "manual",
    });
    await kernel.append(ctx.db, [
      charge("ORD-RUN", 100),
      receipt("ORD-RUN", "Synthetic Grocer"),
    ]);
    await settle(kernel);
    const [stored] = await purchases(ctx.db);
    await kernel.reconcileNow(
      ctx.db,
      [{ kind: CATEGORY_SCOPE, key: stored!.id }],
      { runId },
    );
    const work = await kernel.runWork(ctx.db, runId);
    expect(work.asks).toEqual(
      expect.arrayContaining([expect.objectContaining({ state: "answered" })]),
    );
    const receipts = await repositoryQueries(ctx.db).execute<{
      receipt: unknown;
    }>(
      sql`SELECT receipt FROM "AskScope" WHERE "runId"=${runId}::uuid AND "scopeKind"=${"run"}`,
    );
    expect(receipts.rows).toEqual([
      expect.objectContaining({
        receipt: { answer: { inputHash: expect.any(String) } },
      }),
    ]);
  });

  it("cannot leave a scope clean when a key it read with no rows gains a row before its apply", async () => {
    let raced = false;
    const { kernel, fixture } = kernelWith({
      afterLoad: async (scope) => {
        if (scope !== CATEGORY_SCOPE || raced) return;
        raced = true;
        // The hint discovers only its own order's purchase scope; the category
        // scope reaches it through the merchant key it just read empty.
        await kernel.append(ctx.db, [
          receipt("ORD-OTHER", "Synthetic Grocer", { categoryHint: "Pantry" }),
        ]);
      },
    });
    // The answer exists already, so no ask round trip reruns the scope.
    await kernel.withAsk(ctx.db, fixture.categorize, {
      merchant: "Synthetic Grocer",
    });
    await kernel.append(ctx.db, [
      charge("ORD-D", 1250),
      receipt("ORD-D", "Synthetic Grocer"),
    ]);
    await settle(kernel);

    const [stored] = (await purchases(ctx.db)).filter(
      (row) => row.orderRef === "ORD-D",
    );
    expect(raced).toBe(true);
    expect(stored?.category).toBe("Pantry");
    expect(await dirtyCount(ctx.db)).toBe(0);
  });

  it("reuses scoped Answer reads and fences every consumer at the first read", async () => {
    const produce = vi.fn(async () => ({ output: "unused" }));
    const question = defineAsk({
      feature: "fixture.scopedAnswer",
      producer: "model",
      promptVersion: "1",
      input: z.string(),
      output: z.string(),
      produce,
    });
    const hash = (input: string) => inputHashOf(askEnvelope(question, input));
    const sharedHash = await hash("shared");
    const pendingHash = await hash("pending");
    const otherHash = await hash("other");
    const q = repositoryQueries(ctx.db);
    const seed = (inputHash: string, output: string) =>
      q.insert(answer).values({
        inputHash,
        output,
        feature: question.feature,
        producer: question.producer,
        promptVersion: question.promptVersion,
      });
    await seed(sharedHash, "synthetic shared answer");
    await seed(otherHash, "synthetic distinct answer");
    await q.insert(keyRev).values([
      { key: answerKey(sharedHash), rev: 7 },
      { key: answerKey(otherHash), rev: 3 },
    ]);

    const reconciler = defineReconciler<readonly unknown[]>({
      scope: "fixture.scopedAnswer",
      lane: "catalog",
      version: 1,
      reads: [],
      writes: [],
      asks: [question],
      async load(reads, [first, second, third]) {
        if (!first || !second || !third)
          throw new Error("Missing fixture scope");
        const read = (scope: string, inputs: readonly string[]) =>
          reads
            .for(scope)
            .answers(inputs.map((input) => ({ kind: question, input })));
        const waiting = read(first, ["shared", "pending"]);
        await Promise.resolve();
        const overlapping = read(second, ["shared", "other"]);
        const [firstResult, secondResult] = await Promise.all([
          waiting,
          overlapping,
        ]);
        return new Map([
          [first, firstResult],
          [second, secondResult],
          [third, await read(third, ["shared", "pending"])],
        ]);
      },
      reconcile(_input, c) {
        return c.done();
      },
    });
    const kernel = createKernel([
      defineModule({
        name: "scoped-answer-fixture",
        asks: [question],
        reconcilers: [reconciler],
      }),
    ]);
    const scopes = ["first", "second", "third"].map((key) => ({
      kind: reconciler.scope,
      key,
    }));
    const compute = () =>
      computeBatch(q, kernel.registry, reconciler, scopes, {
        locked: false,
        hideBaseline: false,
      });
    const outcomes = await compute();
    expect(outcomes.map((outcome) => outcome.error)).toEqual([
      null,
      null,
      null,
    ]);
    expect(outcomes.map((outcome) => Object.fromEntries(outcome.keys))).toEqual(
      [
        { [answerKey(sharedHash)]: 7, [answerKey(pendingHash)]: 0 },
        { [answerKey(sharedHash)]: 7, [answerKey(otherHash)]: 3 },
        { [answerKey(sharedHash)]: 7, [answerKey(pendingHash)]: 0 },
      ],
    );

    const refused = await computeBatch(q, kernel.registry, reconciler, scopes, {
      locked: true,
      hideBaseline: false,
      lockedRevisions: new Map(),
    });
    expect(
      refused.every(({ error }) => error instanceof LockedReadChangedError),
    ).toBe(true);

    await seed(pendingHash, "synthetic settled answer");
    await q.insert(keyRev).values({ key: answerKey(pendingHash), rev: 1 });
    const fresh = await compute();
    expect(
      fresh.map((outcome) => outcome.keys.get(answerKey(pendingHash))),
    ).toEqual([1, undefined, 1]);
    expect(produce).not.toHaveBeenCalled();
  });

  it("fences a key read with no revision row and never stores a zero revision", async () => {
    // Two vendor ids no writer has raised: each read finds no row.
    const raised = crypto.randomUUID();
    const untouched = crypto.randomUUID();
    const raisedKey = `row:Vendor:${raised}`;
    const untouchedKey = `row:Vendor:${untouched}`;
    let loads = 0;
    const reconciler = defineReconciler<null>({
      scope: "fixture.unraisedKey",
      lane: "catalog",
      version: 1,
      reads: [source.table(vendor, ["name"])],
      writes: [],
      async load(reads, keys) {
        await reads.for(keys[0]!).rows(vendor, [raised, untouched]);
        loads += 1;
        // A mutation between the load and its apply raises a key from absent;
        // no dependency names it yet, so only the revision fence sees it.
        if (loads === 1)
          await kernel.emitWrites(ctx.db, {
            table: vendor,
            ids: [raised],
            columns: ["name"],
          });
        return new Map(keys.map((key) => [key, null]));
      },
      reconcile(_input, c) {
        return c.done();
      },
    });
    const kernel = createKernel([
      defineModule({ name: "unraisedKey", reconcilers: [reconciler] }),
    ]);
    const scope = { kind: reconciler.scope, key: "synthetic" };
    const q = repositoryQueries(ctx.db);
    const storedRevisions = async () =>
      (
        await q.execute<{ key: string; rev: number }>(
          sql`SELECT key, rev::int AS rev FROM "KeyRev"
              WHERE key IN (${raisedKey}, ${untouchedKey}) ORDER BY key`,
        )
      ).rows;
    expect(await storedRevisions()).toEqual([]);
    await kernel.emitWrites(ctx.db, {
      table: fixturePurchase,
      ids: [],
      columns: [],
      discovers: [scope],
    });
    const run = async () =>
      runClaimedScopes(
        ctx.db,
        kernel.registry,
        reconciler,
        await claimScopes(q, kernel.registry, "catalog", 1, [scope]),
        { mode: "background", releaseBaseline: false },
      );

    const dirty = async () =>
      (
        await q.execute<{ n: number }>(
          sql`SELECT count(*)::int AS n FROM "ScopeDirty" WHERE "scopeKind" = ${scope.kind}`,
        )
      ).rows[0]!.n;

    expect((await run()).map((item) => item.status)).toEqual(["conflict"]);
    expect(await dirty()).toBe(1);

    expect((await run()).map((item) => item.status)).toEqual(["applied"]);
    expect(loads).toBe(2);
    expect(await dirty()).toBe(0);
    expect(await storedRevisions()).toEqual([{ key: raisedKey, rev: 1 }]);
    expect(
      (
        await q.execute<{ key: string }>(
          sql`SELECT key FROM "ScopeDep" WHERE "scopeKind" = ${scope.kind}
              AND key IN (${raisedKey}, ${untouchedKey}) ORDER BY key`,
        )
      ).rows.map((row) => row.key),
    ).toEqual([raisedKey, untouchedKey].sort());
    expect(
      (
        await q.execute<{ n: number }>(
          sql`SELECT count(*)::int AS n FROM "KeyRev" WHERE rev <= 0`,
        )
      ).rows[0]!.n,
    ).toBe(0);
  });

  it("renews a compute batch together without reviving expired scopes", async () => {
    const { kernel } = kernelWith();
    await kernel.append(ctx.db, [
      charge("ORD-renew-a", 700),
      charge("ORD-renew-b", 900),
    ]);
    const q = repositoryQueries(ctx.db);
    const claimed = await claimScopes(q, kernel.registry, "money", 10);
    expect(claimed).toHaveLength(2);
    await q.execute(
      sql`UPDATE "ScopeDirty" SET "claimDeadline" = now() + interval '1 second'`,
    );
    await q.execute(
      sql`UPDATE "ScopeDirty" SET "claimDeadline" = now() - interval '1 second' WHERE "scopeKey" = ${claimed[0]!.key}`,
    );
    await renewScopeClaims(q, claimed);
    const result = await q.execute<{ key: string; renewed: boolean }>(sql`
      SELECT "scopeKey" AS key, "claimDeadline" > now() + interval '60 seconds' AS renewed FROM "ScopeDirty"`);
    expect(result.rows).toEqual(
      expect.arrayContaining([
        { key: claimed[0]!.key, renewed: false },
        { key: claimed[1]!.key, renewed: true },
      ]),
    );
  });

  it("does not publish through a lapsed claim", async () => {
    const { kernel } = kernelWith();
    await kernel.append(ctx.db, [charge("ORD-E", 700)]);
    const q = repositoryQueries(ctx.db);
    const claimed = await claimScopes(q, kernel.registry, "money", 10);
    const reconciler = kernel.registry.reconcilers.get(PURCHASE_SCOPE)!;
    const computed = await computeBatch(
      q,
      kernel.registry,
      reconciler,
      claimed,
      {
        locked: false,
        hideBaseline: false,
      },
    );
    await q.execute(
      sql`UPDATE "ScopeDirty" SET "claimDeadline" = now() - interval '1 second'`,
    );

    const outcomes = await applyComputed(
      ctx.db,
      kernel.registry,
      reconciler,
      computed,
      claimed,
      {
        releaseBaseline: false,
        mode: "background",
      },
    );

    expect(outcomes.map((outcome) => outcome.status)).toEqual(["failed"]);
    expect(await purchases(ctx.db)).toEqual([]);
    expect(await dirtyCount(ctx.db)).toBe(1);
  });

  it("funding release preserves the cursor of a running pass", async () => {
    const pass = definePass({
      name: "fixture.running-funding",
      async run(db) {
        await releaseFundingWaits(db);
        return { cursor: { page: 1 }, done: false };
      },
    });
    const kernel = createKernel([
      defineModule({ name: "passes", passes: [pass] }),
    ]);
    await kernel.startPass(ctx.db, pass, { cursor: { page: 0 } });
    await runOnePass(ctx.db, kernel.registry);
    const result = await repositoryQueries(ctx.db).execute<{ cursor: unknown }>(
      sql`SELECT cursor FROM "Pass" WHERE name = ${pass.name}`,
    );
    expect(result.rows).toEqual([{ cursor: { page: 1 } }]);
  });

  it("coalesces starts during and after a census into one restart at the floor", async () => {
    const pages: unknown[] = [];
    const pass = definePass({
      name: "fixture.restart-census",
      activeStart: "restart",
      restartFloorMs: 15 * 60_000,
      async run(db, cursor) {
        const page =
          cursor && typeof cursor === "object" && "page" in cursor
            ? cursor.page
            : 0;
        pages.push(page);
        if (pages.length === 1) {
          await kernel.startPass(db, pass);
          await kernel.startPass(db, pass);
        }
        return { cursor: { page: 1 }, done: page === 1 };
      },
    });
    const kernel = createKernel([
      defineModule({ name: "passes", passes: [pass] }),
    ]);
    await kernel.startPass(ctx.db, pass);
    expect(await runOnePass(ctx.db, kernel.registry)).toBe(true);
    const q = repositoryQueries(ctx.db);
    const {
      rows: [first],
    } = await q.execute<{ startedAt: string }>(sql`
      SELECT cursor ->> 'censusStartedAt' AS "startedAt" FROM "Pass" WHERE name = ${pass.name}`);
    expect(await runOnePass(ctx.db, kernel.registry)).toBe(true);
    await kernel.startPass(ctx.db, pass);
    expect(await runOnePass(ctx.db, kernel.registry)).toBe(false);
    const { rows } = await q.execute<{ atFloor: boolean }>(sql`
      SELECT "availableAt" = ${first!.startedAt}::timestamp + interval '15 minutes' AS "atFloor"
      FROM "Pass" WHERE name = ${pass.name}`);
    expect(rows).toEqual([{ atFloor: true }]);
    await q.execute(
      sql`UPDATE "Pass" SET "availableAt" = now() WHERE name = ${pass.name}`,
    );
    expect(await runOnePass(ctx.db, kernel.registry)).toBe(true);
    expect(await runOnePass(ctx.db, kernel.registry)).toBe(true);
    expect(await runOnePass(ctx.db, kernel.registry)).toBe(false);
    expect(pages).toEqual([0, 1, 0, 1]);
    await kernel.startPass(ctx.db, pass);
    expect(await runOnePass(ctx.db, kernel.registry)).toBe(false);
  });

  it("gives every due Pass name a turn whatever another name's backlog", async () => {
    const ran: string[] = [];
    const page = (label: string) =>
      definePass({
        name: `fixture.${label}`,
        async run(_db, cursor) {
          ran.push(label);
          return { cursor, done: true };
        },
      });
    const bulk = page("bulk");
    const snapshot = page("snapshot");
    const kernel = createKernel([
      defineModule({ name: "turns", passes: [bulk, snapshot] }),
    ]);
    // An import backlog due long before the snapshot started.
    for (const key of ["a", "b", "c"])
      await seedPass(ctx.db, {
        name: bulk.name,
        key,
        availableAt: new Date(Date.now() - 86_400_000),
      });
    await kernel.startPass(ctx.db, snapshot);
    expect(await runOnePass(ctx.db, kernel.registry)).toBe(true);
    expect(await runOnePass(ctx.db, kernel.registry)).toBe(true);
    expect(ran).toContain("snapshot");
  });

  it("runs a bulk Pass's pages in one claim, each with its cursor", async () => {
    const seen: unknown[] = [];
    const published: number[] = [];
    const pass = definePass({
      name: "fixture.pages",
      run: (_db, cursor, claim) =>
        runClaimedPages(claim, cursor, async (at) => {
          const page = z.object({ page: z.number() }).nullable().parse(at);
          const next = (page?.page ?? 0) + 1;
          seen.push(at);
          return {
            cursor: { page: next },
            done: next === 3,
            publish: async () => {
              published.push(next);
            },
          };
        }),
    });
    const kernel = createKernel([
      defineModule({ name: "pages", passes: [pass] }),
    ]);
    await kernel.startPass(ctx.db, pass);
    expect(await runOnePass(ctx.db, kernel.registry)).toBe(true);
    expect(seen).toEqual([null, { page: 1 }, { page: 2 }]);
    expect(published).toEqual([1, 2, 3]);
    const [row] = (
      await repositoryQueries(ctx.db).execute<{
        cursor: unknown;
        done: boolean;
      }>(
        sql`SELECT cursor, "doneAt" IS NOT NULL AS done FROM "Pass" WHERE name = ${pass.name}`,
      )
    ).rows;
    expect(row).toEqual({ cursor: { page: 3 }, done: true });
  });

  it("admits a waiting member ahead of background and queued gate contenders", async () => {
    const { kernel } = kernelWith();
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = householdWrite(
      ctx.db,
      async (tx) => {
        // Keep the test holder alive while the other clients establish their
        // order. The write-limit test covers the production hold budget.
        await repositoryQueries(tx).execute(sql`
          SET LOCAL transaction_timeout = 0;
          SET LOCAL transaction_timeout = '10s';
          SET LOCAL idle_in_transaction_session_timeout = '10s'
        `);
        held.resolve();
        await release.promise;
      },
      { mode: "background" },
    );
    await held.promise;
    const background = () =>
      repositoryTransactionDatabase(ctx.db, (tx) =>
        enterWriteTransaction(repositoryQueries(tx), {
          lane: "money",
          mode: "background",
        }),
      );
    const mailBackground = () =>
      repositoryTransactionDatabase(ctx.db, (tx) =>
        enterWriteTransaction(repositoryQueries(tx), {
          lane: "mail",
          mode: "background",
        }),
      );
    const catalogBackground = () =>
      repositoryTransactionDatabase(ctx.db, (tx) =>
        enterWriteTransaction(repositoryQueries(tx), {
          lane: "catalog",
          mode: "background",
        }),
      );
    const queued = () =>
      repositoryTransactionDatabase(ctx.db, (tx) =>
        withPassPage(false, 0, () =>
          markDirty(repositoryQueries(tx), kernel.registry, {
            keys: ["synthetic:queued"],
            reason: "synthetic",
          }),
        ),
      );
    const member = householdWrite(ctx.db, async () => {});
    try {
      await vi.waitUntil(
        async () =>
          (
            await repositoryQueries(ctx.db).execute<{ n: number }>(sql`
          SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
            AND objid = (hashtextextended('cubby:household-write', 0) & 4294967295)::oid`)
          ).rows[0]!.n === 1,
      );
      await expect(background()).rejects.toMatchObject({
        name: "HouseholdWriteBusyError",
      });
      await expect(queued()).rejects.toMatchObject({
        name: "QueuedHouseholdGateBusyError",
      });
      // Mail and catalog lanes have independent gates and never block on money.
      await mailBackground();
      await catalogBackground();
    } finally {
      release.resolve();
      await Promise.all([holder, member]);
    }
    await background();
    await queued();
  });

  it("a scheduled start revives a pass that spent its attempts", async () => {
    const seen: unknown[] = [];
    const pass = definePass({
      name: "fixture.revive",
      async run(_db, cursor) {
        seen.push(cursor);
        return { cursor, done: true };
      },
    });
    const kernel = createKernel([
      defineModule({ name: "passes", passes: [pass] }),
    ]);
    await seedPass(ctx.db, {
      name: pass.name,
      key: "default",
      cursor: { page: 3 },
      attempts: 3,
      maxAttempts: 3,
      lastError: "synthetic failure",
    });
    await kernel.startPass(ctx.db, pass);
    expect(await runOnePass(ctx.db, kernel.registry)).toBe(false);
    await kernel.startPass(ctx.db, pass, { revive: true });
    const [revived] = (
      await repositoryQueries(ctx.db).execute<{
        attempts: number;
        lastError: string | null;
      }>(
        sql`SELECT attempts, "lastError" FROM "Pass" WHERE name = ${pass.name}`,
      )
    ).rows;
    expect(revived).toEqual({ attempts: 0, lastError: "synthetic failure" });
    expect(await runOnePass(ctx.db, kernel.registry)).toBe(true);
    expect(seen).toEqual([{ page: 3 }]);
  });

  it("backs off and exhausts a transient Pass page, resetting the streak on success", async () => {
    const name = "fixture.transient-page";
    const q = repositoryQueries(ctx.db);
    let healthy = false;
    const pass = definePass({
      name,
      async run(db, cursor) {
        if (!healthy)
          await repositoryTransactionDatabase(db, async (tx) => {
            const q = repositoryQueries(tx);
            await q.execute(sql`SET LOCAL statement_timeout = '10ms'`);
            await q.execute(sql`SELECT pg_sleep(0.1)`);
          });
        return { cursor, done: false };
      },
    });
    const kernel = createKernel([
      defineModule({ name: "passes", passes: [pass] }),
    ]);
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "maintenance",
      trigger: "manual",
    });
    await seedPass(ctx.db, { name, key: "default", maxAttempts: 2, runId });

    const read = async () =>
      (
        await q.execute<{
          attempts: number;
          transientFailures: number;
          delay: number;
          lastError: string | null;
        }>(sql`
          SELECT attempts, "transientFailures", "lastError",
            ceil(extract(epoch FROM "availableAt" - now()))::int AS delay
          FROM "Pass" WHERE name = ${name}`)
      ).rows[0]!;
    const elapseBackoff = () =>
      q.execute(
        sql`UPDATE "Pass" SET "availableAt" = now() WHERE name = ${name}`,
      );

    expect(await runOnePass(ctx.db, kernel.registry)).toBe(true);
    expect(await runOnePass(ctx.db, kernel.registry)).toBe(false);
    expect(await read()).toMatchObject({ attempts: 0, transientFailures: 1 });
    healthy = true;
    await elapseBackoff();
    expect(await runOnePass(ctx.db, kernel.registry)).toBe(true);
    expect(await read()).toMatchObject({
      attempts: 0,
      transientFailures: 0,
      lastError: null,
    });

    healthy = false;
    const delays = [30, 60, 120, 240, 480, 960, 1920, 3600, 3600, 3600];
    for (const [index, delay] of delays.entries()) {
      expect(await runOnePass(ctx.db, kernel.registry)).toBe(true);
      const row = await read();
      expect(row).toMatchObject({
        attempts: Math.floor((index + 1) / 5),
        transientFailures: index + 1,
        lastError: expect.stringContaining("57014"),
      });
      expect(row.delay).toBeGreaterThan(delay - 5);
      expect(row.delay).toBeLessThanOrEqual(delay);
      await kernel.startPass(ctx.db, pass);
      expect(await runOnePass(ctx.db, kernel.registry)).toBe(false);
      await elapseBackoff();
    }
    expect(await runOnePass(ctx.db, kernel.registry)).toBe(false);
    const exhausted = (await loadRunPasses(q, runId)).find(
      (row) => row.name === name,
    );
    expect(exhausted).toMatchObject({
      stage: "stuck",
      attempts: 2,
      lastError: expect.stringContaining("57014"),
    });
    expect(
      (await readKernelDiagnostics(ctx.db, ctx.actor)).retainedWriteFailures,
    ).toContainEqual({ failureClass: "57014", count: 1 });
  });

  it("releases a queued Pass at its saved checkpoint when the write gate is busy", async () => {
    const name = "fixture.queued-gate";
    const q = repositoryQueries(ctx.db);
    const checkpoint = { page: 3 };
    const syntheticKey = "fixture:busy-page";
    const pass = definePass({
      name,
      async run(db, cursor) {
        expect(cursor).toEqual(checkpoint);
        await repositoryTransactionDatabase(db, async (tx) => {
          const out = repositoryQueries(tx);
          await out.execute(
            sql`INSERT INTO "KeyRev" (key, rev) VALUES (${syntheticKey}, 1)`,
          );
          await markDirty(out, kernel.registry, {
            keys: [syntheticKey],
            reason: "Synthetic probe",
          });
        });
        return { cursor: { page: 4 }, done: true };
      },
    });
    const kernel = createKernel([
      defineModule({ name: "passes", passes: [pass] }),
    ]);
    await seedPass(ctx.db, {
      name,
      key: "default",
      cursor: checkpoint,
      attempts: 1,
    });
    const read = async () =>
      (
        await q.execute<{
          cursor: unknown;
          attempts: number;
          transientFailures: number;
          released: boolean;
          done: boolean;
          shortRetry: boolean;
          lastError: string | null;
          waitCause: string | null;
        }>(sql`SELECT cursor, attempts, "transientFailures", "lastError", "waitCause",
        "claimToken" IS NULL AS released, "doneAt" IS NOT NULL AS done,
        "availableAt" BETWEEN now() AND now() + interval '18 seconds' AS "shortRetry"
        FROM "Pass" WHERE name = ${name}`)
      ).rows[0];

    await householdWrite(ctx.db, async () => {
      expect(await runOnePass(ctx.db, kernel.registry)).toBe(true);
    });
    const written = await q.execute<{ rev: number }>(
      sql`SELECT rev FROM "KeyRev" WHERE key = ${syntheticKey}`,
    );
    expect(written.rows).toEqual([]);
    expect(await read()).toEqual({
      cursor: checkpoint,
      attempts: 1,
      transientFailures: 0,
      released: true,
      done: false,
      shortRetry: true,
      lastError: null,
      waitCause: kernelWaitCause.enum.gate_contention,
    });
    await q.execute(
      sql`UPDATE "Pass" SET "availableAt" = now() WHERE name = ${name}`,
    );
    expect(await runOnePass(ctx.db, kernel.registry)).toBe(true);
    expect(await read()).toMatchObject({ cursor: { page: 4 }, done: true });
  });

  it("exhausts a Pass that repeatedly loses its page lease", async () => {
    const name = RUN_EXECUTE_PASS;
    const key = crypto.randomUUID();
    let pages = 0;
    const pass = definePass({
      name,
      async run(db) {
        pages++;
        if (pages !== 2)
          await repositoryQueries(db).execute(
            sql`UPDATE "Pass" SET "claimDeadline" = now() - interval '1 second' WHERE name = ${name}`,
          );
        return { cursor: { page: 1 }, done: false };
      },
    });
    const kernel = createKernel([
      defineModule({ name: "passes", passes: [pass] }),
    ]);
    await seedPass(ctx.db, { name, key, maxAttempts: 2 });

    const read = async () =>
      (
        await repositoryQueries(ctx.db).execute<{
          attempts: number;
          cursor: unknown;
          claimToken: string | null;
          doneAt: string | null;
        }>(
          sql`SELECT attempts, cursor, "claimToken", "doneAt" FROM "Pass" WHERE name = ${name}`,
        )
      ).rows[0];
    const elapseBackoff = () =>
      repositoryQueries(ctx.db).execute(
        sql`UPDATE "Pass" SET "claimDeadline" = now() - interval '31 seconds' WHERE name = ${name}`,
      );

    expect(await runOnePass(ctx.db, kernel.registry)).toBe(true);
    expect(await runOnePass(ctx.db, kernel.registry)).toBe(false);
    expect(pages).toBe(1);
    expect((await readDuePassPositions(ctx.db, [key])).has(key)).toBe(false);
    await elapseBackoff();
    expect((await readDuePassPositions(ctx.db, [key])).has(key)).toBe(true);
    expect(await runOnePass(ctx.db, kernel.registry)).toBe(true);
    expect(await read()).toEqual({
      attempts: 0,
      cursor: { page: 1 },
      claimToken: null,
      doneAt: null,
    });

    expect(await runOnePass(ctx.db, kernel.registry)).toBe(true);
    expect(await runOnePass(ctx.db, kernel.registry)).toBe(false);
    await elapseBackoff();
    expect(await runOnePass(ctx.db, kernel.registry)).toBe(true);
    expect(await runOnePass(ctx.db, kernel.registry)).toBe(false);
    expect(pages).toBe(4);
    expect(await read()).toEqual({
      attempts: 2,
      cursor: { page: 1 },
      claimToken: null,
      doneAt: null,
    });
  });

  it("cannot publish a cancelled pass holder's cursor after the pass is restarted", async () => {
    const pass = definePass({
      name: "fixture.restart",
      async run(db, _cursor, claim) {
        await repositoryQueries(db)
          .execute(sql`UPDATE "Pass" SET "cancelledAt" = now()
          WHERE name = ${pass.name}`);
        await kernel.startPass(db, pass, { cursor: { page: 0 } });
        await expect(claim.fence(db)).rejects.toBeInstanceOf(ClaimLapsedError);
        return { cursor: { page: 99 }, done: true };
      },
    });
    const kernel = createKernel([
      defineModule({
        name: "passes",
        passes: [pass],
        machinery: [
          { entity: "run", owning: null, fields: false, quality: false },
        ],
      }),
    ]);
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "maintenance",
      trigger: "manual",
    });
    await kernel.startPass(ctx.db, pass, {
      key: "background",
      availableAt: new Date(Date.now() - 60_000),
    });
    await kernel.startPass(ctx.db, pass, { runId });
    await runOnePass(ctx.db, kernel.registry);
    const result = await repositoryQueries(ctx.db).execute<{
      cursor: unknown;
      doneAt: string | null;
      claimToken: string | null;
    }>(
      sql`SELECT cursor, "doneAt", "claimToken" FROM "Pass" WHERE name = ${pass.name} AND key = ${"default"}`,
    );
    expect(result.rows).toEqual([
      { cursor: { page: 0 }, doneAt: null, claimToken: null },
    ]);
    const work = await kernel.runWork(ctx.db, runId);
    expect(
      work.passes.filter((entry) => entry.name === pass.name),
    ).toMatchObject([
      { name: pass.name, key: "default", stage: "waiting", lastError: null },
    ]);
    expect(
      (await kernel.machinery(ctx.db, ctx.actor, { entity: "run", id: runId }))
        .passes,
    ).toEqual(work.passes);
    const next = await claimPass(ctx.db, [pass]);
    expect(next).not.toBeNull();
    await expect(
      fenceClaim(
        repositoryQueries(ctx.db),
        { table: "Pass", name: pass.name, key: "default" },
        next!.token,
      ),
    ).resolves.toBeUndefined();
  });

  it("reacquires a parked Pass with a fresh fence after another Pass uses its slot", async () => {
    const pass = definePass({
      name: "fixture.reacquire",
      claimLimit: { partition: "synthetic.reacquire", slots: 1 },
      run: async (_db, cursor) => ({ cursor, done: true }),
    });
    const kernel = createKernel([
      defineModule({ name: "reacquire", passes: [pass] }),
    ]);
    const q = repositoryQueries(ctx.db);
    await kernel.startPass(ctx.db, pass);
    const prior = await claimPass(ctx.db, [pass]);
    if (!prior) throw new Error("No initial Pass claim");
    const target = { table: "Pass", name: pass.name, key: "default" } as const;
    await q.execute(
      sql`UPDATE "Pass" SET "availableAt" = now() + interval '1 hour' WHERE name = ${pass.name}`,
    );
    await releaseClaim(q, target, prior.token);
    await kernel.startPass(ctx.db, pass, { key: "other" });
    const other = await claimPass(ctx.db, [pass]);
    if (!other) throw new Error("Parked Pass kept its partition slot");
    await releaseClaim(q, { ...target, key: "other" }, other.token);
    await q.execute(
      sql`UPDATE "Pass" SET "availableAt" = CASE WHEN key = ${target.key} THEN now() ELSE now() + interval '1 hour' END WHERE name = ${pass.name}`,
    );
    const resumed = await claimPass(ctx.db, [pass]);
    if (!resumed) throw new Error("No reacquired Pass claim");
    await expect(fenceClaim(q, target, prior.token)).rejects.toBeInstanceOf(
      ClaimLapsedError,
    );
    await expect(fenceClaim(q, target, resumed.token)).resolves.toBeUndefined();
  });

  it("reserves ordinary Run claims and releases the coordinator slot on page failure", async () => {
    const pass = definePass({
      name: "fixture.coordinator",
      claimLimit: {
        partition: "synthetic.coordinator-pages",
        slots: 1,
        cursorFlag: "coordinator",
      },
      run: async () => {
        throw new Error("synthetic ended page");
      },
    });
    const kernel = createKernel([
      defineModule({ name: "coordinator-test", passes: [pass] }),
    ]);
    const q = repositoryQueries(ctx.db);
    const target = { table: "Pass", name: pass.name } as const;
    await startPass(ctx.db, pass, {
      key: "first",
      cursor: { coordinator: true },
      memberRequested: true,
    });
    const occupying = await claimPass(ctx.db, [pass]);
    expect(occupying?.key).toBe("first");
    await startPass(ctx.db, pass, {
      key: "second",
      cursor: { coordinator: true },
      memberRequested: true,
    });
    expect(await claimPass(ctx.db, [pass])).toBeNull();
    await startPass(ctx.db, pass, {
      key: "ordinary",
      memberRequested: true,
    });
    const ordinary = await claimPass(ctx.db, [pass]);
    expect(ordinary?.key).toBe("ordinary");
    await releaseClaim(q, { ...target, key: "ordinary" }, ordinary!.token);
    await q.execute(
      sql`UPDATE "Pass" SET "doneAt"=now() WHERE name=${pass.name} AND key='ordinary'`,
    );
    await releaseClaim(q, { ...target, key: "first" }, occupying!.token);
    // Run the coordinator page through the failure settlement under a fresh token.
    expect(await runOnePass(ctx.db, kernel.registry)).toBe(true);
    expect(
      (
        await q.execute<{ attempts: number }>(sql`
      SELECT attempts FROM "Pass" WHERE name=${pass.name} AND key='first'
    `)
      ).rows,
    ).toEqual([{ attempts: 1 }]);
    await q.execute(
      sql`UPDATE "Pass" SET "availableAt"=now() WHERE name=${pass.name} AND key='second'`,
    );
    expect((await claimPass(ctx.db, [pass]))?.key).toBe("second");
  });

  it("keeps the latest Pass durations only from live settlements without a publish callback", async () => {
    const name = "fixture.pass-duration";
    const at = "2026-01-01T00:00:00.000Z";
    const history = Array.from({ length: 12 }, (_, index) => ({
      ms: index + 1,
      at,
    }));
    const sample = { ms: 20, at };
    let lapse = true;
    const pass = definePass({
      name,
      async run(db) {
        if (lapse) {
          await repositoryQueries(db).execute(
            sql`UPDATE "Pass" SET "claimDeadline" = now() - interval '31 seconds' WHERE name = ${name}`,
          );
        }
        return { cursor: { page: 1 }, done: true, durationSample: sample };
      },
    });
    const kernel = createKernel([
      defineModule({ name: "pass-duration", passes: [pass] }),
    ]);
    const q = repositoryQueries(ctx.db);
    await kernel.startPass(ctx.db, pass);
    await q.execute(
      sql`UPDATE "Pass" SET "durationHistory" = ${JSON.stringify(history)}::jsonb WHERE name = ${name}`,
    );
    const read = async () =>
      (
        await q.execute<{ cursor: unknown; durationHistory: unknown }>(
          sql`SELECT cursor, "durationHistory" FROM "Pass" WHERE name = ${name}`,
        )
      ).rows;

    expect(await runOnePass(ctx.db, kernel.registry)).toBe(true);
    expect(await read()).toEqual([{ cursor: null, durationHistory: history }]);

    lapse = false;
    expect(await runOnePass(ctx.db, kernel.registry)).toBe(true);
    expect(await read()).toEqual([
      { cursor: { page: 1 }, durationHistory: [...history.slice(1), sample] },
    ]);
  });

  it("keeps a wake and its newer cursor when a holder publishes an older completion or wait", async () => {
    let page = 0;
    const pass = definePass({
      name: "fixture.wake-race",
      async run(db, cursor) {
        page++;
        await repositoryQueries(db).execute(
          sql`UPDATE "Pass" SET cursor = '{"page":2}'::jsonb WHERE name = ${pass.name}`,
        );
        await kernel.startPass(db, pass);
        return {
          cursor,
          done: page === 1,
          availableAt: new Date(Date.now() + 60_000),
          waitCause: "funding",
        };
      },
    });
    const kernel = createKernel([
      defineModule({ name: "wake-race", passes: [pass] }),
    ]);
    await kernel.startPass(ctx.db, pass, { cursor: { page: 1 } });
    for (let attempt = 0; attempt < 2; attempt++) {
      await runOnePass(ctx.db, kernel.registry);
      const [row] = (
        await repositoryQueries(ctx.db).execute<{
          cursor: unknown;
          done: boolean;
          due: boolean;
          waitCause: string | null;
        }>(
          sql`SELECT cursor, "doneAt" IS NOT NULL AS done, "availableAt" <= now() AS due, "waitCause" FROM "Pass" WHERE name = ${pass.name}`,
        )
      ).rows;
      expect(row).toEqual({
        cursor: { page: 2 },
        done: false,
        due: true,
        waitCause: null,
      });
    }
  });

  it("keeps a retained host's uncertain request unknown until the member settles it", async () => {
    let calls = 0;
    const ask = defineAsk({
      feature: "fixture.retained-host",
      producer: "model",
      promptVersion: "1",
      input: z.string(),
      output: z.string(),
      includedRoute: () => "subscriber_credit",
      produce: async () => {
        calls++;
        return { output: "Synthetic answer" };
      },
    });
    const kernel = createKernel([
      defineModule({ name: "retained-host", asks: [ask] }),
    ]);
    const options = { initialOutcome: "unknown" as const };
    await expect(
      kernel.withAsk(ctx.db, ask, "synthetic", options),
    ).rejects.toBeInstanceOf(AskUnknownError);
    expect(calls).toBe(0);
    const [row] = (
      await repositoryQueries(ctx.db).execute<{ inputHash: string }>(
        sql`SELECT "inputHash" FROM "Ask" WHERE feature = ${ask.feature}`,
      )
    ).rows;
    await settleAskOutcome(
      ctx.db,
      kernel.registry,
      row!.inputHash,
      "retry",
      "member",
    );
    expect(await kernel.withAsk(ctx.db, ask, "synthetic", options)).toBe(
      "Synthetic answer",
    );
    expect(calls).toBe(1);
  });

  it("cancels a Run's Pass and hosted Ask while retaining a shared scope Ask", async () => {
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "maintenance",
      trigger: "manual",
    });
    const generation = crypto.randomUUID();
    const input = { runId, generation };
    const q = repositoryQueries(ctx.db);
    await q.execute(
      sql`UPDATE "Run" SET "dispatchEventId" = ${generation}::uuid WHERE id = ${runId}::uuid`,
    );
    const pass = definePass({
      name: "fixture.cancel-owned",
      run: async (_db, cursor) => ({ cursor, done: true }),
    });
    const hosted = defineAsk({
      feature: PURCHASE_AGENT_TURN_FEATURE,
      producer: "model",
      hosted: true,
      promptVersion: "1",
      input: z.object({ runId: z.uuid(), generation: z.uuid() }),
      output: z.string(),
      produce: async () => {
        throw new WorkDeferredError(
          "Synthetic wait",
          new Date(Date.now() + 60_000),
          "provider_capacity",
        );
      },
    });
    const shared = { ...hosted, feature: "fixture.shared", hosted: false };
    const kernel = createKernel([
      defineModule({
        name: "cancel-owned",
        asks: [hosted, shared],
        passes: [pass],
      }),
    ]);
    await kernel.startPass(ctx.db, pass, { runId });
    for (const ask of [hosted, shared])
      await expect(
        kernel.withAsk(ctx.db, ask, input, {
          runId,
          pass: { name: pass.name, key: "default" },
        }),
      ).rejects.toBeInstanceOf(WorkDeferredError);
    let sends = 0;
    const racing = defineAsk({
      ...hosted,
      feature: "fixture.cancel-admission",
      admit: async (_db, { askId }) => {
        await q.execute(sql`UPDATE "Ask" SET "cancelledAt" = now()
          WHERE id = ${askId}::uuid`);
      },
      produce: async () => {
        sends++;
        return { output: "Synthetic answer" };
      },
    });
    await expect(
      kernel.withAsk(ctx.db, racing, input, {
        runId,
        pass: { name: pass.name, key: "default" },
      }),
    ).rejects.toThrow("claim lapsed before it was sent");
    expect(sends).toBe(0);
    const {
      rows: [owned],
    } = await q.execute<{ hash: string }>(sql`
      SELECT "inputHash" AS hash FROM "Ask" WHERE feature = ${hosted.feature}`);
    const receipt = await askResponseClaims.claim(owned!.hash);
    if (receipt.kind !== "claimed")
      throw new Error("Expected an unused cache key");
    await askResponseClaims.publish(
      owned!.hash,
      receipt.token,
      JSON.stringify({ output: "Synthetic retained response" }),
    );
    await q.execute(sql`DELETE FROM "AskScope" WHERE "askId" IN (
      SELECT id FROM "Ask" WHERE feature = ${hosted.feature})`);
    await q.execute(
      sql`UPDATE "Run" SET status = ${"paused"} WHERE id = ${runId}::uuid`,
    );
    await stopRunExecution(ctx.db, runId, "pause");
    expect(
      await retireHostedTurnPage(ctx.db, { after: null, retryAt: null }),
    ).toMatchObject({ done: true });
    const rows = (
      await repositoryQueries(ctx.db).execute<{
        feature: string;
        cancelled: boolean;
      }>(
        sql`SELECT feature, "cancelledAt" IS NOT NULL AS cancelled FROM "Ask" WHERE feature <> ${racing.feature} ORDER BY feature`,
      )
    ).rows;
    expect(rows).toEqual([
      { feature: shared.feature, cancelled: false },
      { feature: hosted.feature, cancelled: true },
    ]);
    expect(
      (
        await q.execute<{ retained: boolean; published: boolean }>(sql`
      SELECT a."lastError" LIKE ${"%answer retained in the response cache%"} AS retained,
        EXISTS (SELECT FROM "Answer" b WHERE b."inputHash" = a."inputHash") AS published
      FROM "Ask" a WHERE a.feature = ${hosted.feature}`)
      ).rows,
    ).toEqual([{ retained: true, published: false }]);
    const retired = defineAsk({
      ...hosted,
      feature: "fixture.cancel-answer",
      hosted: false,
      produce: async () => {
        await repositoryQueries(ctx.db).execute(
          sql`UPDATE "Ask" SET "cancelledAt" = now() WHERE feature = ${retired.feature}`,
        );
        return { output: "Synthetic late answer" };
      },
    });
    await expect(kernel.withAsk(ctx.db, retired, input)).rejects.toBeInstanceOf(
      ClaimLapsedError,
    );
    expect(
      (
        await repositoryQueries(ctx.db).execute<{ found: number }>(
          sql`SELECT 1 AS found FROM "Answer" WHERE feature = ${retired.feature}`,
        )
      ).rows,
    ).toEqual([]);
    expect(
      (
        await repositoryQueries(ctx.db).execute<{ cancelled: boolean }>(
          sql`SELECT "cancelledAt" IS NOT NULL AS cancelled FROM "Pass" WHERE name = ${pass.name}`,
        )
      ).rows[0]?.cancelled,
    ).toBe(true);
  });

  it("rolls back a Pass publication and its cursor together", async () => {
    const pass = definePass({
      name: "fixture.atomic-pass",
      run: async () => ({
        cursor: { page: 2 },
        done: true,
        publish: async (tx) => {
          await repositoryQueries(tx).execute(
            sql`INSERT INTO "KeyRev" (key, rev) VALUES ('synthetic:atomic-pass', 1)`,
          );
          throw new Error("Synthetic publication failure");
        },
      }),
    });
    const kernel = createKernel([
      defineModule({ name: "atomic-pass", passes: [pass] }),
    ]);
    await kernel.startPass(ctx.db, pass, { cursor: { page: 1 } });
    await runOnePass(ctx.db, kernel.registry);
    const q = repositoryQueries(ctx.db);
    expect(
      (
        await q.execute<{ key: string }>(
          sql`SELECT key FROM "KeyRev" WHERE key = 'synthetic:atomic-pass'`,
        )
      ).rows,
    ).toEqual([]);
    const [row] = (
      await q.execute<{ cursor: unknown; done: boolean; attempts: number }>(
        sql`SELECT cursor, "doneAt" IS NOT NULL AS done, attempts FROM "Pass" WHERE name = ${pass.name}`,
      )
    ).rows;
    expect(row).toEqual({ cursor: { page: 1 }, done: false, attempts: 1 });
  });

  it.each(["admit", "produce"] as const)(
    "does not restore a funding wait when reset races with %s",
    async (phase) => {
      const until = new Date(Date.now() + 3_600_000);
      // A producer's admission declares that its refusal sent nothing.
      const refuse = async () => {
        await releaseFundingWaits(ctx.db);
        throw refusedBeforeSending(
          new WorkDeferredError(
            "Synthetic refusal",
            until,
            "ai_funding_window",
          ),
        );
      };
      const ask = defineAsk({
        feature: `fixture.funding-${phase}`,
        producer: "model",
        promptVersion: "1",
        input: z.string(),
        output: z.string(),
        ...(phase === "admit" ? { admit: refuse } : {}),
        produce: async () => {
          await refuse();
          return { output: "unreachable" };
        },
      });
      const kernel = createKernel([
        defineModule({ name: "funding", asks: [ask] }),
      ]);
      await expect(
        kernel.withAsk(ctx.db, ask, "synthetic"),
      ).rejects.toBeInstanceOf(WorkDeferredError);
      const [row] = (
        await repositoryQueries(ctx.db).execute<{
          state: string;
          due: boolean;
          waitCause: string | null;
          attempts: number;
        }>(
          sql`SELECT state, "availableAt" <= now() AS due, "waitCause", attempts FROM "Ask" WHERE feature = ${ask.feature}`,
        )
      ).rows;
      expect(row).toEqual({
        state: "queued",
        due: true,
        waitCause: null,
        attempts: 0,
      });
    },
  );

  it("re-queues a batch refused for funding after sent and runs it after the reset", async () => {
    let budget = 2;
    let calls = 0;
    const { kernel, fixture } = kernelWith({
      categorize: async () => {
        if (budget-- <= 0)
          throw refusedBeforeSending(
            new WorkDeferredError(
              "Synthetic paid budget reached",
              new Date(Date.now() + 3_600_000),
              "ai_funding_window",
            ),
          );
        calls++;
        return "Groceries";
      },
    });
    const merchants = ["A", "B", "C", "D", "E"].map(
      (letter) => `Synthetic Budget Shop ${letter}`,
    );
    for (const merchant of merchants)
      await queueAsk(
        ctx.db,
        fixture.categorize,
        { merchant },
        { scopes: [{ kind: CATEGORY_SCOPE, key: merchant }] },
      );
    expect(await runQueuedAsks(ctx.db, kernel.registry, 10)).toBe(5);
    const states = async () =>
      (
        await repositoryQueries(ctx.db).execute<{
          state: string;
          waitCause: string | null;
          attempts: number;
          sentAt: string | null;
        }>(
          sql`SELECT state, "waitCause", attempts, "sentAt" FROM "Ask" WHERE feature = ${fixture.categorize.feature} ORDER BY state`,
        )
      ).rows;
    expect(await states()).toEqual([
      ...Array.from({ length: 2 }, () => ({
        state: "answered",
        waitCause: null,
        attempts: 0,
        sentAt: expect.any(String),
      })),
      ...Array.from({ length: 3 }, () => ({
        state: "queued",
        waitCause: "funding",
        attempts: 0,
        sentAt: null,
      })),
    ]);
    // Each Answer's cost is the charged cost of the usage its call wrote.
    expect(
      (
        await repositoryQueries(ctx.db)
          .select({ costMicros: answer.costMicros })
          .from(answer)
          .where(eq(answer.feature, fixture.categorize.feature))
      ).map((row) => row.costMicros),
    ).toEqual([10, 10]);
    budget = Infinity;
    await releaseFundingWaits(ctx.db);
    expect(await runQueuedAsks(ctx.db, kernel.registry, 10)).toBe(3);
    expect(calls).toBe(5);
    expect(new Set((await states()).map((row) => row.state))).toEqual(
      new Set(["answered"]),
    );
  });

  it("re-queues an ask whose input went stale without spending attempts and reruns its scope", async () => {
    const { kernel, fixture } = kernelWith({
      categorize: async () => {
        throw refusedBeforeSending(
          new WorkEvidenceObsoleteError("Synthetic record changed"),
        );
      },
    });
    const merchant = "Synthetic Churning Shop";
    await queueAsk(
      ctx.db,
      fixture.categorize,
      { merchant },
      { scopes: [{ kind: CATEGORY_SCOPE, key: merchant }] },
    );
    const q = repositoryQueries(ctx.db);
    for (let run = 0; run < 5; run++) {
      await q.execute(sql`DELETE FROM "ScopeDirty"`);
      await q.execute(
        sql`UPDATE "Ask" SET "availableAt" = now() WHERE feature = ${fixture.categorize.feature}`,
      );
      expect(await runQueuedAsks(ctx.db, kernel.registry, 10)).toBe(1);
      expect(
        (
          await q.execute<{ state: string; attempts: number }>(
            sql`SELECT state, attempts FROM "Ask" WHERE feature = ${fixture.categorize.feature}`,
          )
        ).rows,
      ).toEqual([{ state: "queued", attempts: 0 }]);
      expect(
        (
          await q.execute<{ key: string }>(
            sql`SELECT "scopeKey" AS key FROM "ScopeDirty" WHERE "scopeKind" = ${CATEGORY_SCOPE}`,
          )
        ).rows,
      ).toEqual([{ key: merchant }]);
    }
  });

  it("leaves hosted model Asks to their Pass and wakes it when the retained Answer arrives", async () => {
    const ask = defineAsk({
      feature: "fixture.hosted",
      producer: "model",
      hosted: true,
      promptVersion: "1",
      input: z.string(),
      output: z.string(),
    });
    const pass = definePass({
      name: "fixture.hosted",
      run: async (_db, cursor) => ({ cursor, done: true }),
    });
    const kernel = createKernel([
      defineModule({ name: "hosted", asks: [ask], passes: [pass] }),
    ]);
    const q = repositoryQueries(ctx.db);
    const until = new Date(Date.now() + 60 * 60_000);
    await kernel.startPass(ctx.db, pass, { availableAt: until });
    await expect(kernel.withAsk(ctx.db, ask, "synthetic")).rejects.toThrow(
      "must name its waiting Pass",
    );
    const options = { pass: { name: pass.name, key: "default" } };
    await expect(
      kernel.withAsk(
        ctx.db,
        {
          ...ask,
          produce: async () => ({ output: "unreachable" }),
          admit: async () => {
            throw new WorkDeferredError(
              "Synthetic funding",
              until,
              "ai_funding_window",
            );
          },
        },
        "synthetic",
        options,
      ),
    ).rejects.toBeInstanceOf(WorkDeferredError);
    await q.execute(sql`UPDATE "Ask" SET "availableAt" = now()`);
    const [wake] = (
      await q.execute<{ later: boolean }>(
        sql`SELECT ${await nextWakeSql(kernel.registry)} > now() + interval '50 minutes' AS later`,
      )
    ).rows;
    expect(wake?.later).toBe(true);
    expect(await runQueuedAsks(ctx.db, kernel.registry, 10)).toBe(0);
    await q.execute(
      sql`UPDATE "Pass" SET "waitCause" = ${kernelWaitCause.enum.funding} WHERE name = ${pass.name}`,
    );
    await releaseFundingWaits(ctx.db, new Date(Date.now() + 60_000));
    expect(
      (
        await q.execute<{ due: boolean }>(
          sql`SELECT "availableAt" <= now() AS due FROM "Pass" WHERE name = ${pass.name}`,
        )
      ).rows[0]?.due,
    ).toBe(true);
    expect(
      await kernel.withAsk(
        ctx.db,
        { ...ask, produce: async () => ({ output: "Synthetic answer" }) },
        "synthetic",
        options,
      ),
    ).toBe("Synthetic answer");
    const [owner] = (
      await q.execute<{ due: boolean; version: number }>(
        sql`SELECT "availableAt" <= now() AS due, "wakeVersion" AS version FROM "Pass" WHERE name = ${pass.name}`,
      )
    ).rows;
    expect(owner).toEqual({ due: true, version: 2 });
  });

  it("shares a household claim partition across inline Asks, queued Asks and Passes", async () => {
    const limit = { partition: "synthetic.agent-turn", slots: 2 };
    let calls = 0;
    const ask = defineAsk({
      feature: "fixture.partition",
      produce: async () => {
        calls++;
        return { output: "synthetic answer" };
      },
      producer: "model",
      promptVersion: "1",
      input: z.string(),
      output: z.string(),
      claimLimit: limit,
    });
    const pass = definePass({
      name: "fixture.partition",
      claimLimit: limit,
      run: async (_db, cursor) => ({ cursor, done: true }),
    });
    const kernel = createKernel([
      defineModule({ name: "partition", asks: [ask], passes: [pass] }),
    ]);
    const q = repositoryQueries(ctx.db);
    const rows = await q.execute<{
      id: string;
    }>(sql`INSERT INTO "Ask" ("inputHash", feature, producer, "promptVersion", input)
      SELECT 'synthetic-partition-' || n, ${ask.feature}, ${askProducer.enum.model}, '1', '{}'::jsonb FROM generate_series(1, 8) n RETURNING id`);
    const ids = rows.rows.map((row) => row.id);
    await q.execute(
      sql`INSERT INTO "AskScope" ("askId", "scopeKind", "scopeKey") SELECT id, '$run', 'synthetic' FROM "Ask" WHERE feature = ${ask.feature}`,
    );
    await kernel.startPass(ctx.db, pass);
    const first = await claimAsk(ctx.db, ids[0]!, limit);
    const heldPass = await claimPass(ctx.db, [pass]);
    expect(first).not.toBeNull();
    expect(heldPass).not.toBeNull();
    await expect(kernel.withAsk(ctx.db, ask, "blocked")).rejects.toThrow(
      "partition is full",
    );
    expect(calls).toBe(0);
    const recover = vi.spyOn(backgroundTasks, "wakeAt").mockResolvedValue();
    await q.execute(
      sql`UPDATE "Ask" SET "availableAt" = now() WHERE id = ${ids[1]!}::uuid`,
    );
    expect(await claimAsk(ctx.db, ids[1]!, limit)).toBeNull();
    expect(recover).toHaveBeenCalledWith(
      expect.any(Date),
      expect.objectContaining({ source: "kernel.claim-recovery" }),
    );
    const [when] = recover.mock.calls[0]!;
    expect(when.getTime() - Date.now()).toBeGreaterThan(0);
    expect(when.getTime() - Date.now()).toBeLessThanOrEqual(15_000);
    recover.mockRestore();
    expect(await claimAsks(ctx.db, [ask], 8)).toEqual([]);
    const [parked] = (
      await q.execute<{ waitCause: string; attempts: number; future: boolean }>(
        sql`SELECT "waitCause", attempts, "availableAt" > now() AS future FROM "Ask" WHERE id = ${ids[1]!}::uuid`,
      )
    ).rows;
    expect(parked).toEqual({
      waitCause: "provider_capacity",
      attempts: 0,
      future: true,
    });
    await releaseClaim(q, { table: "Ask", id: ids[0]! }, first!.token);
    expect(await kernel.withAsk(ctx.db, ask, "admitted")).toBe(
      "synthetic answer",
    );
    expect(calls).toBe(1);
    await q.execute(
      sql`UPDATE "Ask" SET "availableAt" = now() WHERE feature = ${ask.feature}`,
    );
    const batch = await claimAsks(ctx.db, [ask], 8);
    expect(batch).toHaveLength(1);
    await cancelClaimable(q, {
      table: "Pass",
      name: pass.name,
      key: "default",
    });
    await q.execute(
      sql`UPDATE "Ask" SET "availableAt" = now() WHERE feature = ${ask.feature}`,
    );
    const concurrent = await Promise.all(
      ids.slice(2).map((id) => claimAsk(ctx.db, id, limit)),
    );
    expect(concurrent.filter(Boolean)).toHaveLength(1);
    await q.execute(
      sql`UPDATE "Ask" SET "claimDeadline" = now() - interval '1 second' WHERE id = ${batch[0]!.id}::uuid`,
    );
    await expect(
      fenceClaim(q, { table: "Ask", id: batch[0]!.id }, batch[0]!.token),
    ).rejects.toBeInstanceOf(ClaimLapsedError);
    expect(await claimAsk(ctx.db, batch[0]!.id, limit)).not.toBeNull();
    const live = await q.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM "Ask" WHERE "claimPartition" = ${limit.partition} AND "claimToken" IS NOT NULL AND "claimDeadline" > now()`,
    );
    expect(live.rows[0]?.n).toBe(2);
  });

  it("retains replay requester receipts and withdraws only the cancelled Run's demand", async () => {
    let calls = 0;
    const { kernel, fixture } = kernelWith({
      categorize: async () => {
        calls++;
        return "Groceries";
      },
    });
    const first = await ensureRun(ctx.db, ctx.actor, { purpose: "background" });
    const second = await ensureRun(ctx.db, ctx.actor, {
      purpose: "background",
    });
    let admittedFor: string | null = null;
    await kernel.withAsk(
      ctx.db,
      {
        ...fixture.categorize,
        admit: async (_db, context) => {
          admittedFor = context.runId;
        },
      },
      { merchant: "Synthetic Replay Shop" },
      { runId: first },
    );
    await kernel.withAsk(
      ctx.db,
      fixture.categorize,
      { merchant: "Synthetic Replay Shop" },
      { runId: second },
    );
    const receipts = await repositoryQueries(ctx.db).execute<{
      receipt: { answer: { inputHash: string } };
    }>(
      sql`SELECT receipt FROM "AskScope" WHERE "scopeKind"=${"run"} AND "runId"=${second}::uuid`,
    );
    expect(receipts.rows[0]?.receipt.answer.inputHash).toMatch(
      /^[a-f0-9]{64}$/u,
    );
    expect(admittedFor).toBe(first);
    expect(calls).toBe(1);
    await cancelRunAsks(ctx.db, first);
    const requests = await repositoryQueries(ctx.db).execute<{
      runId: string;
      cancelled: boolean;
    }>(sql`
      SELECT "runId", "cancelledAt" IS NOT NULL AS cancelled FROM "AskScope" WHERE "scopeKind"=${"run"}`);
    expect(requests.rows).toEqual(
      expect.arrayContaining([
        { runId: first, cancelled: true },
        { runId: second, cancelled: false },
      ]),
    );
    const wake = vi.spyOn(backgroundTasks, "wakeKernel").mockResolvedValue();
    await retryRunAsks(ctx.db, first, { wake: true });
    expect(wake).toHaveBeenCalledTimes(1);
    wake.mockRestore();
    expect((await kernel.runWork(ctx.db, first)).asks).toEqual(
      expect.arrayContaining([expect.objectContaining({ state: "answered" })]),
    );
    expect(calls).toBe(1);
  });

  it("replays a completed response after Answer publication fails without another producer call", async () => {
    let calls = 0;
    const { kernel, fixture } = kernelWith({
      categorize: async () => {
        calls++;
        return "Groceries";
      },
    });
    const q = repositoryQueries(ctx.db);
    await q.execute(
      sql`CREATE FUNCTION synthetic_fail_answer() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Synthetic Answer publication failure'; END $$`,
    );
    await q.execute(
      sql`CREATE TRIGGER synthetic_fail_answer BEFORE INSERT ON "Answer" FOR EACH ROW EXECUTE FUNCTION synthetic_fail_answer()`,
    );
    await expect(
      kernel.withAsk(ctx.db, fixture.categorize, {
        merchant: "Synthetic cached result",
      }),
    ).rejects.toThrow("Failed query:");
    expect(calls).toBe(1);
    await q.execute(sql`DROP TRIGGER synthetic_fail_answer ON "Answer"`);
    await q.execute(sql`UPDATE "Ask" SET "availableAt"=now()`);
    expect(
      await kernel.withAsk(ctx.db, fixture.categorize, {
        merchant: "Synthetic cached result",
      }),
    ).toEqual({ category: "Groceries" });
    expect(calls).toBe(1);
  });

  it("rekeys a queued request when its producer's prompt version changes", async () => {
    const { kernel, fixture } = kernelWith();
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "background",
      execution: false,
    });
    const scopes = [
      { kind: "synthetic", key: "source-newer" },
      { kind: "synthetic", key: "destination-newer" },
    ];
    const defer = async () => {
      throw new WorkDeferredError(
        "Synthetic funding",
        new Date(Date.now() + 60_000),
        "ai_funding_window",
      );
    };
    await expect(
      kernel.withAsk(
        ctx.db,
        {
          ...fixture.categorize,
          promptVersion: "synthetic-original",
          admit: defer,
        },
        { merchant: "Synthetic Original Prompt" },
        { runId, scopes },
      ),
    ).rejects.toThrow("Synthetic funding");
    await expect(
      kernel.withAsk(
        ctx.db,
        { ...fixture.categorize, admit: defer },
        { merchant: "Synthetic Original Prompt" },
        { runId, scopes },
      ),
    ).rejects.toThrow("Synthetic funding");
    await repositoryQueries(ctx.db).execute(sql`UPDATE "AskScope" s SET
      sequence = CASE WHEN (s."scopeKey" = ${"source-newer"}) = (a."promptVersion" = ${"synthetic-original"}) THEN 10 ELSE 5 END,
      receipt = jsonb_build_object(${"requester"}::text, a."promptVersion")
      FROM "Ask" a WHERE s."askId" = a.id AND s."scopeKind" = ${"synthetic"}`);
    await repositoryQueries(ctx.db).execute(
      sql`UPDATE "Ask" SET "availableAt"=now() WHERE feature=${fixture.categorize.feature}`,
    );
    expect(await runQueuedAsks(ctx.db, kernel.registry, 10)).toBe(2);
    const receipts = await repositoryQueries(ctx.db).execute<{
      scopeKey: string;
      sequence: number;
      receipt: { requester: string };
    }>(sql`SELECT s."scopeKey", s.sequence, s.receipt
      FROM "AskScope" s JOIN "Ask" a ON a.id = s."askId"
      WHERE a."promptVersion" = ${fixture.categorize.promptVersion} AND s."scopeKind" = ${"synthetic"}
      ORDER BY s."scopeKey"`);
    expect(receipts.rows).toEqual([
      {
        scopeKey: "destination-newer",
        sequence: 10,
        receipt: { requester: fixture.categorize.promptVersion },
      },
      {
        scopeKey: "source-newer",
        sequence: 10,
        receipt: { requester: "synthetic-original" },
      },
    ]);
    expect(await runQueuedAsks(ctx.db, kernel.registry, 10)).toBe(0);
    const answers = await repositoryQueries(ctx.db).execute<{
      promptVersion: string;
    }>(
      sql`SELECT "promptVersion" FROM "Answer" WHERE feature=${fixture.categorize.feature}`,
    );
    expect(answers.rows).toEqual([
      { promptVersion: fixture.categorize.promptVersion },
    ]);
  });

  it("refuses funding before sent without spending an attempt", async () => {
    let calls = 0;
    const { kernel, fixture } = kernelWith({
      categorize: async () => {
        calls++;
        return "Groceries";
      },
    });
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "background",
      trigger: "scheduled",
      execution: false,
    });
    await expect(
      kernel.withAsk(
        ctx.db,
        {
          ...fixture.categorize,
          admit: async () => {
            throw new WorkDeferredError(
              "Synthetic funding stop",
              new Date(Date.now() + 60_000),
              "ai_funding_window",
            );
          },
        },
        { merchant: "Synthetic Funding Shop" },
        { runId },
      ),
    ).rejects.toThrow("Synthetic funding stop");
    const rows = await repositoryQueries(ctx.db).execute<{
      state: string;
      sentAt: string | null;
      waitCause: string;
      attempts: number;
    }>(
      sql`SELECT state, "sentAt", "waitCause", attempts FROM "Ask" WHERE feature=${fixture.categorize.feature}`,
    );
    expect(rows.rows).toEqual([
      { state: "queued", sentAt: null, waitCause: "funding", attempts: 0 },
    ]);
    await repositoryQueries(ctx.db).execute(
      sql`UPDATE "Ask" SET "availableAt"=now() WHERE feature=${fixture.categorize.feature}`,
    );
    await repositoryQueries(ctx.db).execute(
      sql`UPDATE "Run" SET status=${"completed"}, "endedAt"=now() WHERE id=${runId}::uuid`,
    );
    expect(calls).toBe(0);
    await expect(
      kernel.withAsk(
        ctx.db,
        {
          ...fixture.categorize,
          admit: async (_db, context) => {
            expect(context).toMatchObject({ runId: null });
          },
        },
        { merchant: "Synthetic Funding Shop" },
        { runId },
      ),
    ).resolves.toEqual({ category: "Groceries" });
    expect(calls).toBe(1);
  });

  it.each([
    ["failed", "user_cancelled"],
    ["needs_review", "execution_limit"],
  ] as const)(
    "keeps Asks from a %s Run stopped by %s unsent",
    async (status, failureCode) => {
      const categorize = vi.fn(async () => "Groceries");
      const { kernel, fixture } = kernelWith({ categorize });
      const runId = await ensureRun(ctx.db, ctx.actor, {
        purpose: "background",
        trigger: "scheduled",
        execution: false,
      });
      const q = repositoryQueries(ctx.db);
      await q.execute(
        sql`UPDATE "Run" SET status=${status}, "failureCode"=${failureCode}, "endedAt"=now() WHERE id=${runId}::uuid`,
      );
      const admit = vi.fn(async () => {});
      await expect(
        kernel.withAsk(
          ctx.db,
          { ...fixture.categorize, admit },
          { merchant: "Synthetic Stopped Shop" },
          { runId },
        ),
      ).rejects.toThrow("Run is no longer executable");
      expect(admit).not.toHaveBeenCalled();
      expect(categorize).not.toHaveBeenCalled();
      const { rows } = await q.execute<{ state: string; sentAt: Date | null }>(
        sql`SELECT state, "sentAt" FROM "Ask" WHERE feature=${fixture.categorize.feature}`,
      );
      expect(rows).toEqual([{ state: "queued", sentAt: null }]);
    },
  );

  it("retains the original database failure for a transactional field writer", async () => {
    const { kernel } = kernelWith();
    const q = repositoryQueries(ctx.db);
    await q.execute(
      sql`ALTER TABLE kernel_fixture."FixturePurchase" ADD CONSTRAINT fixture_positive_test CHECK ("amountMinor">0)`,
    );
    try {
      await kernel.append(ctx.db, [charge("ORD-CONSTRAINT", -1)]);
      const outcomes = await kernel.reconcileNow(ctx.db, [
        { kind: PURCHASE_SCOPE, key: "ORD-CONSTRAINT" },
      ]);
      const failed = outcomes.find((outcome) => outcome.status === "failed");
      expect(findPgError(failed?.cause)?.code).toBe("23514");
      expect(failed?.error).toContain("fixture_positive_test");
    } finally {
      await q.execute(
        sql`ALTER TABLE kernel_fixture."FixturePurchase" DROP CONSTRAINT fixture_positive_test`,
      );
    }
  });

  it.each(["schema", "provider"])(
    "never repays a sent ask after a %s failure",
    async (failure) => {
      let calls = 0;
      const { kernel, fixture } = kernelWith({
        categorize: async () => {
          calls++;
          if (failure === "provider")
            throw new Error("Synthetic unclassified provider failure");
          return "Groceries";
        },
      });
      const kind = {
        ...fixture.categorize,
        includedRoute: () => null,
        output: z.object({
          category: z
            .string()
            .refine(
              (value) => value === "Synthetic expected response",
              "Synthetic expected response",
            ),
        }),
      };
      const input = { merchant: "Synthetic malformed market" };
      await expect(kernel.withAsk(ctx.db, kind, input)).rejects.toThrow(
        failure === "provider"
          ? "Synthetic unclassified provider failure"
          : "Synthetic expected response",
      );
      await expect(kernel.withAsk(ctx.db, kind, input)).rejects.toBeInstanceOf(
        AskUnknownError,
      );
      expect(await runQueuedAsks(ctx.db, kernel.registry, 10)).toBe(0);
      const rows = await repositoryQueries(ctx.db).execute<{
        state: string;
        attempts: number;
        lastError: string;
      }>(sql`SELECT state,attempts,"lastError" FROM "Ask"`);
      expect(rows.rows).toEqual([
        { state: "unknown", attempts: 0, lastError: expect.any(String) },
      ]);
      expect(calls).toBe(1);
    },
  );

  it.each([0, 3])(
    "releases a gate wait with %i previous conflicts without spending attempts",
    async (conflicts) => {
      await householdWrite(
        ctx.db,
        async (tx) => {
          const limits = sql`SELECT current_setting('lock_timeout') AS lock, current_setting('transaction_timeout') AS transaction`;
          const before = await repositoryQueries(tx).execute<{
            lock: string;
            transaction: string;
          }>(limits);
          await householdWrite(tx, async (nested) => {
            const after = await repositoryQueries(nested).execute<{
              lock: string;
              transaction: string;
            }>(limits);
            expect(after.rows).toEqual(before.rows);
          });
        },
        { mode: "background" },
      );
      const { kernel } = kernelWith();
      const scope = { kind: PURCHASE_SCOPE, key: "ORD-GATE-WAIT" };
      await kernel.append(ctx.db, [charge(scope.key, 100)]);
      const q = repositoryQueries(ctx.db);
      await q.execute(
        sql`UPDATE "ScopeDirty" SET conflicts=${conflicts} WHERE "scopeKind"=${scope.kind}`,
      );
      const claims = await claimScopes(q, kernel.registry, "money", 1, [scope]);
      await repositoryTransactionDatabase(ctx.db, async (tx) => {
        await enterWriteTransaction(repositoryQueries(tx), {
          lane: "money",
          mode: "member",
        });
        const outcomes = await runClaimedScopes(
          ctx.db,
          kernel.registry,
          kernel.registry.reconcilers.get(scope.kind)!,
          claims,
          { mode: "background", releaseBaseline: false },
        );
        expect(outcomes.map((item) => item.status)).toEqual(["conflict"]);
      });
      const dirty = await q.execute<{
        attempts: number;
        conflicts: number;
        delayed: boolean;
      }>(
        sql`SELECT attempts, conflicts, "availableAt" > now() AS delayed FROM "ScopeDirty" WHERE "scopeKind"=${scope.kind}`,
      );
      // A busy gate is not a conflict. A locked run that found it busy waits
      // instead of recomputing at once, and its next claim tries a batch.
      expect(dirty.rows).toEqual([
        {
          attempts: 0,
          conflicts: Math.min(conflicts, 2),
          delayed: conflicts === 3,
        },
      ]);
    },
  );

  it("stops a batch's locked runs at a busy gate", async () => {
    const loaded: string[] = [];
    const reconciler = defineReconciler<string>({
      scope: "fixture.lockedBusy",
      lane: "money",
      version: 1,
      reads: [],
      writes: [],
      async load(_reads, keys) {
        loaded.push(...keys);
        return new Map(keys.map((key) => [key, key]));
      },
      reconcile: (_key, c) => c.done(),
    });
    const kernel = createKernel([
      defineModule({ name: "lockedBusy", reconcilers: [reconciler] }),
    ]);
    const scopes = ["a", "b"].map((key) => ({ kind: reconciler.scope, key }));
    const q = repositoryQueries(ctx.db);
    await markDirty(q, kernel.registry, {
      keys: [],
      discovers: scopes,
      reason: "synthetic locked busy",
    });
    await q.execute(
      sql`UPDATE "ScopeDirty" SET conflicts=3 WHERE "scopeKind"=${reconciler.scope}`,
    );
    const claims = await claimScopes(q, kernel.registry, "money", 2, scopes);
    await repositoryTransactionDatabase(ctx.db, async (tx) => {
      await enterWriteTransaction(repositoryQueries(tx), {
        lane: "money",
        mode: "member",
      });
      const outcomes = await runClaimedScopes(
        ctx.db,
        kernel.registry,
        reconciler,
        claims,
        { mode: "background", releaseBaseline: false },
      );
      expect(outcomes.map((item) => item.status)).toEqual([
        "conflict",
        "conflict",
      ]);
    });
    expect(loaded).toHaveLength(1);
    expect(
      (
        await q.execute<{
          conflicts: number;
          attempts: number;
          claimToken: string | null;
          delayed: boolean;
        }>(sql`SELECT conflicts, attempts, "claimToken", "availableAt" > now() AS delayed
        FROM "ScopeDirty" WHERE "scopeKind" = ${reconciler.scope}`)
      ).rows,
    ).toEqual(
      scopes.map(() => ({
        conflicts: 2,
        attempts: 0,
        claimToken: null,
        delayed: true,
      })),
    );
  });

  it("backs off an ambiguous included send and records a single free replay", async () => {
    let calls = 0;
    const { kernel, fixture } = kernelWith({
      categorize: async () => {
        calls += 1;
        if (calls > 1) return "Groceries";
        throw new Error("synthetic provider timeout");
      },
    });
    // A waiting scope makes the ask the background runner's to run.
    const waiting = {
      scopes: [{ kind: CATEGORY_SCOPE, key: "synthetic-waiter" }],
    };
    await expect(
      kernel.withAsk(
        ctx.db,
        fixture.categorize,
        { merchant: "Synthetic Unknown Market" },
        waiting,
      ),
    ).rejects.toThrow("synthetic provider timeout");

    const q = repositoryQueries(ctx.db);
    expect(await runQueuedAsks(ctx.db, kernel.registry, 10)).toBe(0);
    expect(
      (
        await q.execute<{
          state: string;
          attempts: number;
          includedRoute: string;
          delayed: boolean;
        }>(sql`SELECT state, attempts, "includedRoute",
      "availableAt" > now() AS delayed FROM "Ask"`)
      ).rows,
    ).toEqual([
      {
        state: "queued",
        attempts: 1,
        includedRoute: "workers_ai",
        delayed: true,
      },
    ]);
    expect(
      (
        await q.execute<{ value: unknown }>(
          sql`SELECT value FROM "Decision" WHERE slot='includedRetry' AND "actorKind"=${"system"}`,
        )
      ).rows,
    ).toEqual([{ value: { route: "workers_ai", attempt: 1 } }]);
    await q.execute(sql`UPDATE "Ask" SET "availableAt"=now()`);
    expect(await runQueuedAsks(ctx.db, kernel.registry, 10)).toBe(1);
    expect(
      await kernel.withAsk(
        ctx.db,
        fixture.categorize,
        { merchant: "Synthetic Unknown Market" },
        waiting,
      ),
    ).toEqual({ category: "Groceries" });
    expect(calls).toBe(2);
  });

  it("fences paused mail and recovers or ends failed answers without another send", async () => {
    const produce = vi.fn(async () => ({ output: "Synthetic answer" }));
    const makeAsk = (feature: string, requiresActiveRun = false) =>
      defineAsk({
        feature,
        producer: "model",
        label: "Synthetic question",
        ...(requiresActiveRun && { runOwner: "running" as const }),
        stopAfterAutomaticRetry: true,
        promptVersion: "test",
        input: z.string(),
        output: z.string(),
        produce,
      });
    const mail = makeAsk("synthetic-run-owned", true);
    const field = makeAsk("synthetic-answer");
    const hosted = defineAsk({ ...makeAsk("synthetic-hosted"), hosted: true });
    const ranPass = vi.fn();
    const pass = definePass({
      name: "fixture.ready-pass",
      async run(_db, cursor, claim) {
        ranPass(claim.startAfterSlice);
        return { cursor, done: true };
      },
    });
    const kernel = createKernel([
      defineModule({
        name: "synthetic-answer",
        asks: [mail, field, hosted],
        passes: [pass],
      }),
    ]);
    await kernel.startPass(ctx.db, pass);
    const q = repositoryQueries(ctx.db);
    const paused = await ensureRun(ctx.db, ctx.actor, {
      purpose: "background",
    });
    const ended = await ensureRun(ctx.db, ctx.actor, { purpose: "background" });
    await q.execute(
      sql`UPDATE "Run" SET status = ${"paused"} WHERE id = ${paused}::uuid`,
    );
    await q.execute(
      sql`UPDATE "Run" SET status = ${"completed"}, "endedAt" = now() WHERE id = ${ended}::uuid`,
    );
    const pausedAsk = await queueAsk(ctx.db, mail, "Synthetic paused mail", {
      runId: paused,
    });
    const endedAsk = await queueAsk(ctx.db, mail, "Synthetic finished mail", {
      runId: ended,
    });
    await q.execute(sql`
      WITH extra AS (
        INSERT INTO "Ask" ("inputHash", feature, producer, "promptVersion", input)
        SELECT 'synthetic-terminal-' || n, feature, producer, "promptVersion", input
        FROM "Ask", generate_series(1, 64) n WHERE id = ${endedAsk}::uuid
        RETURNING id
      )
      INSERT INTO "AskScope" ("askId", "scopeKind", "scopeKey", "runId")
      SELECT id, ${"run"}, ${ended}, ${ended}::uuid FROM extra`);
    expect(
      (
        await q.execute<{ due: boolean }>(sql`
      SELECT ${await nextWakeSql(kernel.registry, { only: "routine" })} IS NOT NULL AS due`)
      ).rows[0]?.due,
    ).toBe(true);
    await q.execute(sql`
      INSERT INTO "Ask" ("inputHash", feature, producer, "promptVersion", input, state, attempts, "sentAt", "availableAt")
      SELECT 'synthetic-stranded-' || n, ${field.feature}, ${"model"}, 'test', '{}',
        CASE WHEN n <= 23 THEN ${ASK.unknown} ELSE ${ASK.queued} END,
        CASE WHEN n <= 23 THEN 0 ELSE 3 END, now() - interval '1 day', now()
      FROM generate_series(1, 27) n
    `);
    const protectedAsks = await Promise.all([
      queueAsk(ctx.db, field, "Synthetic live waiter", { runId: ended }),
      queueAsk(ctx.db, mail, "Synthetic unknown paused Run", { runId: paused }),
      queueAsk(ctx.db, hosted, "Synthetic hosted outcome"),
    ]);
    await q.execute(sql`
      UPDATE "Ask" SET state = ${ASK.unknown}, "sentAt" = NULL, "createdAt" = now() - interval '1 day'
      WHERE id IN (${sql.join(
        protectedAsks.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})
    `);
    const missing = await queueAsk(ctx.db, field, "Synthetic failed field");
    const late = await queueAsk(ctx.db, field, "Synthetic late field");
    const expired = await queueAsk(ctx.db, field, "Synthetic expired field");
    await q.execute(sql`
      WITH failed AS (
        UPDATE "Ask" SET state = CASE WHEN id = ${expired}::uuid THEN ${ASK.sent} ELSE ${ASK.unknown} END,
          "claimDeadline" = CASE WHEN id = ${expired}::uuid THEN now() - interval '1 second' END,
          "lastError" = '{"causes":[{"name":"Error","message":"Synthetic expired send"}]}'
        WHERE id IN (${missing}::uuid, ${late}::uuid, ${expired}::uuid) RETURNING "inputHash"
      )
      INSERT INTO "Decision" (channel, subject, slot, kind, value, "actorKind")
      SELECT ${"assignment"}::text, 'ask:' || "inputHash", 'outcome', ${"set"}::text, '"retry"'::jsonb, ${"system"}::text FROM failed`);
    const [receipt] = (
      await q.execute<{ inputHash: string }>(
        sql`SELECT "inputHash" FROM "Ask" WHERE id = ${late}::uuid`,
      )
    ).rows;
    const claim = askResponseClaims.claim.bind(askResponseClaims);
    const now = Date.now.bind(Date);
    let expiredSlice = false;
    const clock = vi
      .spyOn(Date, "now")
      .mockImplementation(() => now() + (expiredSlice ? RUN.budgetMs : 0));
    const restore = vi
      .spyOn(askResponseClaims, "claim")
      .mockImplementation((hash) => {
        expiredSlice = true;
        return hash === receipt?.inputHash
          ? Promise.resolve({
              kind: "hit",
              value: '{"output":"Synthetic late answer"}',
            })
          : claim(hash);
      });
    try {
      await withExplicitDrain(async () => {
        await kernel.run(ctx.db, RUN);
        expect(ranPass).toHaveBeenCalledExactlyOnceWith(true);
        expect(restore).toHaveBeenCalledTimes(1);
        clock.mockRestore();
        expect(
          (await drainWorkState(ctx.db, kernel.registry)).runnable,
        ).toBeGreaterThan(0);
        await kernel.run(ctx.db, RUN);
        await kernel.run(ctx.db, RUN);
      });
    } finally {
      clock.mockRestore();
      restore.mockRestore();
    }
    // The live waiter's unknown outcome takes its one automatic retry.
    expect(produce).toHaveBeenCalledExactlyOnceWith(
      "Synthetic live waiter",
      expect.anything(),
    );
    produce.mockClear();
    const states = (
      await q.execute<{
        id: string;
        inputHash: string;
        state: string;
        attempts: number;
        lastError: string | null;
      }>(sql`SELECT id, "inputHash", state, attempts, "lastError" FROM "Ask"`)
    ).rows;
    const byId = new Map(states.map((row) => [row.id, row]));
    expect(byId.get(pausedAsk)).toMatchObject({
      state: "queued",
      attempts: 0,
      lastError: null,
    });
    expect(settledWithoutAnswer(byId.get(endedAsk)?.lastError ?? null)).toBe(
      true,
    );
    expect(byId.get(endedAsk)?.attempts).toBe(0);
    expect(
      states.filter(
        (row) =>
          row.inputHash.startsWith("synthetic-terminal-") &&
          settledWithoutAnswer(row.lastError),
      ),
    ).toHaveLength(64);
    for (const id of protectedAsks.slice(1))
      expect(byId.get(id)).toMatchObject({ state: "unknown", lastError: null });
    const stranded = states.filter((row) =>
      row.inputHash.startsWith("synthetic-stranded-"),
    );
    expect(stranded).toHaveLength(27);
    expect(stranded.every((row) => settledWithoutAnswer(row.lastError))).toBe(
      true,
    );
    expect(settledWithoutAnswer(byId.get(missing)?.lastError ?? null)).toBe(
      true,
    );
    expect(byId.get(missing)?.lastError).toContain("Synthetic expired send");
    expect(byId.get(expired)?.lastError).toContain(
      "claim lapsed while the call was sent",
    );
    expect(await kernel.withAsk(ctx.db, field, "Synthetic late field")).toBe(
      "Synthetic late answer",
    );
    await q.execute(
      sql`UPDATE "Run" SET status = ${"running"} WHERE id = ${paused}::uuid`,
    );
    await withExplicitDrain(() => kernel.run(ctx.db, RUN));
    // The resumed Run's queued mail sends, and its unknown Ask takes its automatic retry.
    expect(produce).toHaveBeenCalledTimes(2);
    expect(produce).toHaveBeenCalledWith(
      "Synthetic paused mail",
      expect.anything(),
    );
    expect(produce).toHaveBeenCalledWith(
      "Synthetic unknown paused Run",
      expect.anything(),
    );
    await kernel.decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: `ask:${byId.get(missing)!.inputHash}`,
        field: "outcome",
        value: "retry",
      },
    ]);
    expect(await kernel.withAsk(ctx.db, field, "Synthetic failed field")).toBe(
      "Synthetic answer",
    );
  });

  it("settles retained unknown pins once on expiry and prices credits", async () => {
    const { kernel, fixture } = kernelWith();
    const q = repositoryQueries(ctx.db);
    for (const route of ["workers_ai", "subscriber_credit", "openai_credit"]) {
      const id = await queueAsk(ctx.db, fixture.categorize, {
        merchant: route,
      });
      await q.execute(
        sql`UPDATE "Ask" SET state=${ASK.unknown}, "includedRoute"=${route} WHERE id=${id}::uuid`,
      );
    }
    await Promise.all([
      expireAsks(ctx.db, kernel.registry),
      expireAsks(ctx.db, kernel.registry),
    ]);
    expect(
      (
        await q.execute<{
          state: string;
          attempts: number;
          route: string | null;
        }>(sql`
      SELECT state, attempts, "includedRoute" AS route FROM "Ask" ORDER BY state`)
      ).rows,
    ).toEqual([
      { state: "queued", attempts: 1, route: "workers_ai" },
      { state: "unknown", attempts: 0, route: null },
      { state: "unknown", attempts: 0, route: null },
    ]);
    expect(
      (
        await q.execute<{ n: number }>(
          sql`SELECT count(*)::int AS n FROM "Decision" WHERE slot='includedRetry'`,
        )
      ).rows,
    ).toEqual([{ n: 1 }]);
  });

  it("stops uncertain included sends at the retained attempt limit", async () => {
    const timeout = vi.fn().mockRejectedValue(new Error("Synthetic timeout"));
    const { kernel, fixture } = kernelWith({ categorize: timeout });
    const input = { merchant: "Synthetic capped replay" };
    const kind = { ...fixture.categorize, maxAttempts: 2 };
    const q = repositoryQueries(ctx.db);
    for (let attempt = 0; attempt < kind.maxAttempts; attempt++) {
      await expect(kernel.withAsk(ctx.db, kind, input)).rejects.toThrow(
        "Synthetic timeout",
      );
      await q.execute(sql`UPDATE "Ask" SET "availableAt" = now()`);
    }
    await expect(kernel.withAsk(ctx.db, kind, input)).rejects.toThrow(
      "spent its 2 attempts",
    );
    expect(timeout).toHaveBeenCalledTimes(2);
    expect(
      (
        await q.execute<{ n: number }>(
          sql`SELECT count(*)::int AS n FROM "Decision" WHERE slot='includedRetry'`,
        )
      ).rows,
    ).toEqual([{ n: 1 }]);
    const { inputHash } = (
      await q.execute<{ inputHash: string }>(sql`SELECT "inputHash" FROM "Ask"`)
    ).rows[0]!;
    const agentId = "member-session:synthetic-agent";
    await kernel.decide(ctx.db, { ...ctx.actor, channel: "mcp", agentId }, [
      {
        channel: "assignment",
        kind: "set",
        subject: `ask:${inputHash}`,
        field: "outcome",
        value: "retry",
      },
    ]);
    expect(
      (
        await q.execute<{ actorKind: string; actorId: string }>(sql`
      SELECT "actorKind", "actorId" FROM "Decision" WHERE subject=${`ask:${inputHash}`} AND value='"retry"'::jsonb`)
      ).rows,
    ).toEqual([{ actorKind: "agent", actorId: agentId }]);
    timeout.mockImplementationOnce(() => {
      throw refusedBeforeSending(
        new WorkDeferredError(
          "Synthetic funding wait",
          new Date(Date.now() + 3600_000),
          "ai_funding_window",
        ),
      );
    });
    await expect(kernel.withAsk(ctx.db, kind, input)).rejects.toThrow(
      "Synthetic funding wait",
    );
    expect(
      (
        await q.execute<{ route: string | null }>(
          sql`SELECT "includedRoute" AS route FROM "Ask"`,
        )
      ).rows,
    ).toEqual([{ route: "workers_ai" }]);
  });

  it("settles an included replay as unknown if its producer loses the pin", async () => {
    const { kernel, fixture } = kernelWith({
      categorize: vi.fn().mockRejectedValue(new Error("Synthetic timeout")),
    });
    const input = { merchant: "Synthetic route change" };
    await expect(
      kernel.withAsk(ctx.db, fixture.categorize, input),
    ).rejects.toThrow("Synthetic timeout");
    const q = repositoryQueries(ctx.db);
    await q.execute(sql`UPDATE "Ask" SET "availableAt"=now()`);
    const metered = {
      ...fixture.categorize,
      includedRoute: () => null,
      produce: vi.fn(),
    };
    await expect(kernel.withAsk(ctx.db, metered, input)).rejects.toBeInstanceOf(
      AskUnknownError,
    );
    expect(metered.produce).not.toHaveBeenCalled();
    expect(
      (
        await q.execute<{ state: string; includedRoute: string | null }>(
          sql`SELECT state, "includedRoute" FROM "Ask"`,
        )
      ).rows,
    ).toEqual([{ state: "unknown", includedRoute: null }]);
  });

  it("adopts the first committed Answer when a lapsed included call returns after its replay", async ({
    onTestFinished,
  }) => {
    const started = Promise.withResolvers<void>();
    const late = Promise.withResolvers<string>();
    const categorize = vi
      .fn(async () => "New answer")
      .mockImplementationOnce(async () => {
        started.resolve();
        return late.promise;
      });
    const { kernel, fixture } = kernelWith({ categorize });
    const input = { merchant: "Synthetic delayed reply" };
    const options = {
      scopes: [{ kind: CATEGORY_SCOPE, key: "synthetic-late" }],
    };
    const original = kernel.withAsk(ctx.db, fixture.categorize, input, options);
    onTestFinished(() => {
      late.resolve("Late answer");
    });
    await started.promise;
    const q = repositoryQueries(ctx.db);
    await q.execute(
      sql`UPDATE "Ask" SET "claimDeadline"=now()-interval '1 second'`,
    );
    await expireAsks(ctx.db, kernel.registry);
    await q.execute(sql`UPDATE "Ask" SET "availableAt"=now()`);
    // Advance only the local response-cache lease. The database owns the Ask claim.
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 100_000);
    try {
      expect(
        await kernel.withAsk(ctx.db, fixture.categorize, input, options),
      ).toEqual({ category: "New answer" });
      late.resolve("Late answer");
      expect(await original).toEqual({ category: "New answer" });
    } finally {
      clock.mockRestore();
    }
    expect(await q.select().from(answer)).toHaveLength(1);
    expect(categorize).toHaveBeenCalledTimes(2);
  });

  it("settles an Ask the provider rejected for its content without Stuck or a member gap", async () => {
    let calls = 0;
    const { kernel } = kernelWith({
      askMerchant: () => true,
      categorize: async () => {
        calls += 1;
        recordProviderResponse(400, "Synthetic attachment is encrypted");
        throw new Error("synthetic rejected request");
      },
    });
    await kernel.append(ctx.db, [
      receipt("ORD-REJECTED", "Synthetic Locked Seller"),
    ]);
    await settle(kernel);
    const q = repositoryQueries(ctx.db);
    expect(calls).toBe(1);
    expect(
      (
        await q.execute<{ rejected: boolean; stuck: boolean }>(sql`
          SELECT ${askRejectedSql(sql`a`)} AS rejected, ${askStuckSql(sql`a`)} AS stuck
          FROM "Ask" a WHERE feature = 'fixture.categorize'`)
      ).rows,
    ).toEqual([{ rejected: true, stuck: false }]);
    expect(
      (
        await q.execute<{ stage: string; nextActor: string | null }>(sql`
          SELECT stage, "nextActor" FROM "ScopeState"
          WHERE "scopeKind" = ${PURCHASE_SCOPE} AND "scopeKey" = 'ORD-REJECTED'`)
      ).rows,
    ).toEqual([{ stage: "done", nextActor: null }]);
  });

  it("keeps an Ask a member gave up off the record's member gaps", async () => {
    const { kernel } = kernelWith({
      askMerchant: () => true,
      categorize: async () => {
        throw new Error("synthetic provider timeout");
      },
    });
    await kernel.append(ctx.db, [
      receipt("ORD-GIVEN-UP", "Synthetic Quiet Seller"),
    ]);
    await settle(kernel);
    const q = repositoryQueries(ctx.db);
    const state = async () =>
      (
        await q.execute<{ nextActor: string | null; gaps: unknown }>(sql`
          SELECT "nextActor", gaps FROM "ScopeState"
          WHERE "scopeKind" = ${PURCHASE_SCOPE} AND "scopeKey" = 'ORD-GIVEN-UP'`)
      ).rows[0];
    expect(await state()).toMatchObject({ nextActor: "cubby" });
    const [ask] = (
      await q.execute<{ inputHash: string }>(
        sql`SELECT "inputHash" FROM "Ask" WHERE feature = 'fixture.categorize'`,
      )
    ).rows;
    await kernel.decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: `ask:${ask!.inputHash}`,
        field: "outcome",
        value: "abandoned",
      },
    ]);
    await settle(kernel);
    expect(await state()).toEqual({ nextActor: null, gaps: [] });
  });

  it("retries three exhausted Asks once automatically, then leaves the uncertain one to an agent", async () => {
    const produce = vi.fn(async (input: string) => {
      if (input === "synthetic claim 2")
        throw new Error("Synthetic ambiguous replay");
      return { output: "synthetic answer" };
    });
    const metered = defineAsk({
      feature: "fixture.automatic-retry",
      producer: "model",
      promptVersion: "synthetic",
      input: z.string(),
      output: z.string(),
      maxAttempts: 1,
      produce,
    });
    const ordinaryPage = vi.fn(async () => ({ cursor: null, done: true }));
    const ordinary = definePass({
      name: "fixture.automatic-retry-neighbor",
      continuation: true,
      run: ordinaryPage,
    });
    const { run, needsYou, startPass } = createKernel([
      defineModule({
        name: "automaticRetry",
        asks: [metered],
        passes: [ordinary],
      }),
    ]);
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic automatic retry target",
    });
    const q = repositoryQueries(ctx.db);
    await q.execute(sql`
      WITH filed AS (
        INSERT INTO "Ask" ("inputHash", feature, producer, "promptVersion", input, state, attempts)
        SELECT 'synthetic-exhausted-' || n, ${metered.feature}, ${metered.producer}, ${metered.promptVersion},
          jsonb_build_object('input', 'synthetic claim ' || n, 'promptVersion', 'synthetic'),
          ${ASK.queued}, 1 FROM generate_series(1, 3) n
        RETURNING id
      )
      INSERT INTO "AskScope" ("askId", "scopeKind", "scopeKey")
      SELECT id, ${"record"}, ${`vendor:${vendor.id}`} FROM filed
    `);
    await q.execute(sql`
      UPDATE "Ask" SET "maxAttempts" = 1 WHERE feature = ${metered.feature};
    `);
    const drain = () => withExplicitDrain(() => run(ctx.db, RUN));
    await startPass(ctx.db, ordinary);
    const read = vi
      .spyOn(askRetryWork, "readAskRetryWork")
      .mockRejectedValueOnce(
        Object.assign(new Error("Synthetic origin disconnect"), {
          code: "08006",
        }),
      );
    try {
      await drain();
      expect(ordinaryPage).toHaveBeenCalledTimes(1);
      expect(produce).not.toHaveBeenCalled();
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      read.mockRestore();
    }
    await drain();
    expect(produce).toHaveBeenCalledTimes(3);
    await drain();
    expect(produce).toHaveBeenCalledTimes(3);
    expect(
      (await needsYou(ctx.db, { actor: "agent", memberPartyId: null })).items,
    ).toContainEqual(
      expect.objectContaining({
        firstGap: `${metered.label}: the request was sent and its outcome is unknown`,
      }),
    );
  });

  it("fences a shared decision first requested by another scope in an earlier round", async () => {
    const shared = "synthetic:shared";
    const trigger = "synthetic:trigger";
    const reconciler = defineReconciler({
      scope: "fixture.sharedDecision",
      lane: "money",
      version: 1,
      reads: [],
      writes: [],
      async load(_reads, keys) {
        return new Map(keys.map((key) => [key, key]));
      },
      reconcile(key, c) {
        if (key === "a" || c.decision("assignment", trigger, "ready"))
          c.decision("assignment", shared, "value");
        return c.done();
      },
    });
    const kernel = createKernel([
      defineModule({ name: "sharedDecision", reconcilers: [reconciler] }),
    ]);
    await kernel.decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        subject: trigger,
        field: "ready",
        kind: "set",
        value: true,
      },
    ]);
    const computed = await computeBatch(
      repositoryQueries(ctx.db),
      kernel.registry,
      reconciler,
      [
        { kind: reconciler.scope, key: "a" },
        { kind: reconciler.scope, key: "b" },
      ],
      { locked: false, hideBaseline: false },
    );
    expect(computed.map((item) => [...item.keys.keys()])).toEqual([
      expect.arrayContaining([`decision:${shared}`]),
      expect.arrayContaining([`decision:${shared}`]),
    ]);
  });

  it("publishes later pages and reruns only the scopes dirtied by a sibling", async () => {
    const target = writes(vendor, ["name"], { entity: "vendor" });
    let publish = false;
    const external = "synthetic:split:external";
    const reconciler = defineReconciler<string>({
      scope: "fixture.splitPublication",
      lane: "money",
      version: 1,
      reads: [source.table(vendor, ["name"])],
      writes: [target],
      async load(reads, keys) {
        await Promise.all(
          keys
            .filter((key) => key === "b")
            .map((key) => reads.for(key).prepare([vendor], async () => null)),
        );
        return new Map(keys.map((key) => [key, key]));
      },
      reconcile(key, c) {
        if (publish) {
          if (key === "c") c.decision("assignment", external, "value");
          else if (key !== "d")
            for (let i = 0; i < 5100; i++)
              c.decision("assignment", `synthetic:split:${key}:${i}`, "value");
          if (key === "a")
            c.record(target, key, { name: "Synthetic split seller" });
        }
        return c.done();
      },
    });
    const kernel = createKernel([
      defineModule({ name: "splitPublication", reconcilers: [reconciler] }),
    ]);
    const scopes = ["a", "b", "c", "d"].map((key) => ({
      kind: reconciler.scope,
      key,
    }));
    const q = repositoryQueries(ctx.db);
    const dirty = () =>
      markDirty(q, kernel.registry, {
        keys: [],
        discovers: scopes,
        reason: "synthetic split",
      });
    await dirty();
    await settle(kernel);
    publish = true;
    await dirty();
    const claimed = (
      await claimScopes(q, kernel.registry, "money", scopes.length)
    ).sort((a, b) => a.key.localeCompare(b.key));
    const computed = await computeBatch(
      q,
      kernel.registry,
      reconciler,
      scopes,
      {
        db: ctx.db,
        locked: false,
        hideBaseline: false,
      },
    );
    await q.execute(sql`UPDATE "ScopeDirty" SET attempts = 5, "lastError" = 'synthetic exhaustion'
      WHERE "scopeKind" = ${reconciler.scope} AND "scopeKey" IN ('b', 'c')`);
    await markDirty(q, kernel.registry, {
      keys: [`decision:${external}`],
      reason: "synthetic other writer",
    });
    const outcomes = await applyComputed(
      ctx.db,
      kernel.registry,
      reconciler,
      computed,
      claimed,
      {
        releaseBaseline: false,
        mode: "background",
      },
    );
    expect(outcomes.map(({ status }) => status)).toEqual([
      "applied",
      "applied",
      "conflict",
      "applied",
    ]);
    expect(
      (
        await q.execute<{
          scopeKey: string;
          conflicts: number;
          attempts: number;
          claimToken: string | null;
          due: boolean;
        }>(sql`SELECT "scopeKey", conflicts, attempts, "claimToken", "availableAt" <= now() AS due
        FROM "ScopeDirty" WHERE "scopeKind" = ${reconciler.scope} ORDER BY "scopeKey"`)
      ).rows,
    ).toEqual([
      { scopeKey: "b", conflicts: 0, attempts: 0, claimToken: null, due: true },
      { scopeKey: "c", conflicts: 1, attempts: 5, claimToken: null, due: true },
    ]);
  });

  it("reports the final outcome once when a synchronous batch invalidates a sibling scope", async () => {
    const { kernel } = kernelWith();
    await kernel.append(ctx.db, [
      charge("ORD-BATCH-A", 100),
      charge("ORD-BATCH-B", 200),
    ]);
    const outcomes = await kernel.reconcileNow(ctx.db, [
      { kind: PURCHASE_SCOPE, key: "ORD-BATCH-A" },
      { kind: PURCHASE_SCOPE, key: "ORD-BATCH-B" },
    ]);
    expect(outcomes).toHaveLength(2);
    expect(outcomes.map((outcome) => outcome.status)).not.toContain("conflict");
    expect(await purchases(ctx.db)).toHaveLength(2);
  });

  it("previews an ownership-only attach and retires it when the evidence no longer calls for it", async () => {
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic existing seller",
    });
    const scope = { kind: "fixture.reviewedAttach", key: seller.id };
    const target = writes(vendor, [], { entity: "vendor" });
    const kept = { kind: "orderObservation", id: crypto.randomUUID() };
    let attach = false;
    const kernelAt = (version: number) =>
      createKernel([
        defineModule({
          name: "reviewedAttach",
          reconcilers: [
            defineReconciler({
              scope: scope.kind,
              lane: "money",
              version,
              reads: [source.table(vendor, ["name"])],
              writes: [target, bindingWrites],
              load: async (_reads, keys) =>
                new Map(keys.map((key) => [key, key])),
              reconcile(key, c) {
                c.keepBaselineBinding(kept, key);
                if (attach) c.attach(target, "seller", key);
                return c.done();
              },
            }),
          ],
        }),
      ]);
    const initial = kernelAt(1);
    await initial.emitWrites(ctx.db, {
      table: vendor,
      ids: [seller.id],
      columns: ["name"],
      discovers: [scope],
    });
    await settle(initial);
    await repositoryQueries(ctx.db).insert(evidenceBinding).values({
      factKind: kept.kind,
      factId: kept.id,
      eventKey: scope.key,
      basis: "baseline",
      scopeKind: scope.kind,
      scopeKey: scope.key,
    });
    const proposals = () =>
      repositoryQueries(ctx.db)
        .select()
        .from(drift)
        .where(eq(drift.scopeKind, scope.kind));
    const owners = () =>
      repositoryQueries(ctx.db)
        .select()
        .from(recordKey)
        .where(eq(recordKey.scopeKind, scope.kind));
    attach = true;
    const second = kernelAt(2);
    await sweep(second, scope.key, scope.kind);
    const [proposal] = await proposals();
    expect(proposal?.difference).toMatchObject({
      inserts: [],
      updates: [],
      bindings: { add: [], remove: [] },
      ownership: { add: [{ entityId: seller.id, minted: false }] },
    });
    expect(await owners()).toEqual([]);
    attach = false;
    await expect(
      second.approveDrift(ctx.db, ctx.actor, scope, proposal!.proposalHash),
    ).resolves.toMatchObject({ status: "superseded" });
    expect(await proposals()).toEqual([]);
    expect(await owners()).toEqual([]);

    attach = true;
    const third = kernelAt(3);
    await sweep(third, scope.key, scope.kind);
    const [current] = await proposals();
    await expect(
      third.approveDrift(ctx.db, ctx.actor, scope, current!.proposalHash),
    ).resolves.toMatchObject({ status: "applied" });
    expect(await owners()).toMatchObject([
      { entityId: seller.id, minted: false },
    ]);
    expect(
      await repositoryQueries(ctx.db)
        .select()
        .from(evidenceBinding)
        .where(eq(evidenceBinding.factId, kept.id)),
    ).toMatchObject([{ basis: "baseline", eventKey: scope.key }]);
  });

  it("stamps accepted history and reuses paid answers when one order receives new evidence", async () => {
    const orders = ["ORD-ACCEPTED-NEW", "ORD-ACCEPTED-UNCHANGED"];
    const signals: string[] = [];
    const reconciled = new Set<string>();
    const first = kernelWith({ linked: true });
    await first.kernel.append(
      ctx.db,
      orders.flatMap((order) => [
        charge(order, 1250),
        receipt(order, "SYNTHETIC GROCER"),
      ]),
    );
    await settle(first.kernel);
    const q = repositoryQueries(ctx.db);
    const snapshot = async () => ({
      purchases: await purchases(ctx.db),
      expenses: await q
        .select()
        .from(fixtureExpense)
        .orderBy(fixtureExpense.id),
      allocations: await q
        .select()
        .from(fixtureAllocation)
        .orderBy(fixtureAllocation.id),
      ownership: await q.select().from(recordKey).orderBy(recordKey.entityId),
      bindings: await q
        .select()
        .from(evidenceBinding)
        .orderBy(evidenceBinding.factId),
      asks: await q.select().from(askTable).orderBy(askTable.id),
      answers: await q.select().from(answer).orderBy(answer.inputHash),
    });
    const before = await snapshot();
    expect(before.purchases.map((row) => row.category)).toEqual([
      "Groceries",
      "Groceries",
    ]);
    expect(before.asks).toHaveLength(1);
    expect(before.answers).toHaveLength(1);
    const { kernel: next } = kernelWith({
      linked: true,
      purchaseVersion: 2,
      askPolicyRevision: "fixture-current",
      onReconcile: (_scope, key) => reconciled.add(key),
      categorize: async (merchant) => {
        signals.push(merchant);
        return "Synthetic revision";
      },
    });
    const scope = (key: string) => ({ kind: PURCHASE_SCOPE, key });
    await settle(next);
    expect(await dirtyCount(ctx.db)).toBe(0);
    // One predecessor scope predates semantic acceptance bases.
    await q
      .update(scopeState)
      .set({ reconciliationBasis: null })
      .where(
        and(
          eq(scopeState.scopeKind, PURCHASE_SCOPE),
          eq(scopeState.scopeKey, orders[1]!),
        ),
      );
    await next.reconcileNow(ctx.db, orders.map(scope));
    await next.append(ctx.db, [
      receipt(orders[0]!, "SYNTHETIC GROCER", {
        sourceRef: "synthetic-recapture",
      }),
    ]);
    await settle(next);
    expect(await snapshot()).toEqual(before);
    expect(await q.select().from(drift)).toEqual([]);
    expect(signals).toEqual([]);
    expect(reconciled.size).toBe(0);
    const stamped = await q
      .select()
      .from(scopeState)
      .where(eq(scopeState.scopeKind, PURCHASE_SCOPE));
    expect(stamped.map(({ version }) => version)).toEqual([2, 2]);

    await next.append(ctx.db, [charge(orders[0]!, 1500)]);
    await settle(next);
    const after = await snapshot();
    expect([...reconciled]).toEqual([orders[0]]);
    expect(after.purchases[0]).toMatchObject({
      amountMinor: 1500,
      category: "Groceries",
    });
    expect(after.purchases[1]).toEqual(before.purchases[1]);
    expect(after.ownership).toEqual(before.ownership);
    expect(after.bindings).toEqual(expect.arrayContaining(before.bindings));
    expect(after.bindings).toHaveLength(before.bindings.length + 1);
    expect(after.asks).toEqual(before.asks);
    expect(after.answers).toEqual(before.answers);
    expect(await q.select().from(drift)).toEqual([]);
    expect(signals).toEqual([]);
  });

  it("refreshes stale selected proposals and rolls back an expired claim or failed approval receipt", async () => {
    const { kernel } = kernelWith();
    const orders = ["ORD-F", "ORD-F-X", "ORD-F-Y"];
    await kernel.append(
      ctx.db,
      orders.flatMap((order) => [
        charge(order, 1250),
        receipt(order, "Synthetic Grocer"),
      ]),
    );
    await settle(kernel);
    const { kernel: next } = kernelWith({ purchaseVersion: 2 });
    for (const order of orders) await sweep(next, order);

    const [stored] = await purchases(ctx.db);
    expect(stored?.merchant).toBe("Synthetic Grocer");
    expect(await dirtyCount(ctx.db)).toBe(0);
    const proposals = (
      await repositoryQueries(ctx.db).execute<{
        proposalHash: string;
        scopeKey: string;
      }>(
        sql`SELECT "proposalHash", "scopeKey" FROM "Drift" ORDER BY "scopeKey"`,
      )
    ).rows;
    expect(proposals.map((row) => row.scopeKey)).toEqual([...orders].sort());
    const proposal = proposals[0];
    expect(proposal?.scopeKey).toBe("ORD-F");
    // A swept proposal is held as a held apply is; a change to neither money
    // nor ownership is the agent's to approve.
    const held = async () =>
      (
        await repositoryQueries(ctx.db).execute<{
          stage: string;
          firstGap: string | null;
        }>(
          sql`SELECT stage, "firstGap" FROM "ScopeState" WHERE "scopeKind" = ${PURCHASE_SCOPE} AND "scopeKey" = 'ORD-F'`,
        )
      ).rows[0];
    expect(await held()).toEqual({
      stage: "waiting",
      firstGap: "approval of the change to accepted records",
    });

    const q = repositoryQueries(ctx.db);
    const approvalScope = { kind: PURCHASE_SCOPE, key: "ORD-F" };
    const dirtyForApproval = async () =>
      (
        await q.execute<{ row: unknown }>(
          sql`SELECT to_jsonb(d) AS row FROM "ScopeDirty" d
            WHERE "scopeKind" = ${approvalScope.kind} AND "scopeKey" = ${approvalScope.key}`,
        )
      ).rows;
    await q.execute(sql`
      CREATE FUNCTION synthetic_expire_drift_claim() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW."claimToken" IS NOT NULL THEN
          NEW."claimDeadline" := now() - interval '1 second';
        END IF;
        RETURN NEW;
      END $$`);
    await q.execute(sql`
      CREATE TRIGGER synthetic_expire_drift_claim BEFORE INSERT OR UPDATE ON "ScopeDirty"
      FOR EACH ROW EXECUTE FUNCTION synthetic_expire_drift_claim()`);
    const approveCurrent = () =>
      next.approveDrift(
        ctx.db,
        ctx.actor,
        approvalScope,
        proposal!.proposalHash,
      );
    try {
      expect(await dirtyForApproval()).toEqual([]);
      await expect(approveCurrent()).resolves.toMatchObject({
        status: "refused",
        reason: "lease-lapsed",
      });
      expect(await dirtyForApproval()).toEqual([]);

      await q.execute(sql`
        INSERT INTO "ScopeDirty" ("scopeKind", "scopeKey", lane, seq, reason, "admittedAt")
        VALUES (${approvalScope.kind}, ${approvalScope.key}, ${next.registry.laneOf(approvalScope.kind)}, 9, 'synthetic independent work', NULL)`);
      const independentlyPending = await dirtyForApproval();
      expect(independentlyPending).toHaveLength(1);
      await expect(approveCurrent()).resolves.toMatchObject({
        status: "refused",
        reason: "lease-lapsed",
      });
      expect(await dirtyForApproval()).toEqual(independentlyPending);
      expect((await purchases(ctx.db))[0]).toEqual(stored);
      expect(await held()).toMatchObject({ stage: "waiting" });
    } finally {
      await q.execute(
        sql`DROP TRIGGER synthetic_expire_drift_claim ON "ScopeDirty"`,
      );
      await q.execute(sql`DROP FUNCTION synthetic_expire_drift_claim()`);
    }

    const beforeFailedReceipt = await dirtyForApproval();
    await q.execute(sql`
      CREATE FUNCTION synthetic_fail_drift_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.subject LIKE 'drift:%' THEN
          RAISE EXCEPTION 'Synthetic Drift receipt failure';
        END IF;
        RETURN NEW;
      END $$`);
    await q.execute(sql`
      CREATE TRIGGER synthetic_fail_drift_receipt BEFORE INSERT ON "Decision"
      FOR EACH ROW EXECUTE FUNCTION synthetic_fail_drift_receipt()`);
    try {
      await expect(approveCurrent()).rejects.toThrow("Failed query:");
      expect(await dirtyForApproval()).toEqual(beforeFailedReceipt);
      expect((await purchases(ctx.db))[0]).toEqual(stored);
      expect(await held()).toMatchObject({ stage: "waiting" });
    } finally {
      await q.execute(
        sql`DROP TRIGGER synthetic_fail_drift_receipt ON "Decision"`,
      );
      await q.execute(sql`DROP FUNCTION synthetic_fail_drift_receipt()`);
    }

    await expect(
      next.approveDrift(
        ctx.db,
        ctx.actor,
        { kind: PURCHASE_SCOPE, key: "ORD-F" },
        proposal!.proposalHash,
      ),
    ).resolves.toMatchObject({ status: "applied" });
    const [approved] = await purchases(ctx.db);
    expect(approved?.merchant).toBe("SYNTHETIC GROCER");
    expect(await held()).toEqual({ stage: "done", firstGap: null });

    // A proposal stored under older rules is replaced, never applied.
    const { kernel: later } = kernelWith({ purchaseVersion: 3 });
    const [older] = proposals.slice(1);
    const beforeRefusal = await dirtyCount(ctx.db);
    const wake = vi.spyOn(backgroundTasks, "wakeKernel").mockResolvedValue();
    await expect(
      later.approveDrift(
        ctx.db,
        ctx.actor,
        { kind: PURCHASE_SCOPE, key: older!.scopeKey },
        older!.proposalHash,
      ),
    ).resolves.toMatchObject({ status: "superseded" });
    expect(await dirtyCount(ctx.db)).toBe(beforeRefusal);
    expect(wake).not.toHaveBeenCalled();
    wake.mockRestore();
    const [current] = await repositoryQueries(ctx.db)
      .select()
      .from(drift)
      .where(eq(drift.scopeKey, older!.scopeKey));
    expect(current?.rules).toBe(
      later.registry.reconcilers.get(PURCHASE_SCOPE)!.rules,
    );
    expect(current?.proposalHash).not.toBe(older!.proposalHash);
    expect(
      (await purchases(ctx.db)).find((row) => row.orderRef === older!.scopeKey)
        ?.merchant,
    ).toBe("Synthetic Grocer");
    await expect(
      later.approveDrift(
        ctx.db,
        ctx.actor,
        { kind: PURCHASE_SCOPE, key: older!.scopeKey },
        current!.proposalHash,
      ),
    ).resolves.toMatchObject({ status: "applied" });
    expect(
      (await purchases(ctx.db)).find((row) => row.orderRef === older!.scopeKey)
        ?.merchant,
    ).toBe("synthetic grocer");

    const [shown] = await next.previewDrift(
      ctx.db,
      { kind: PURCHASE_SCOPE, key: proposals[2]!.scopeKey },
      proposals[2]!.proposalHash,
      null,
      false,
    );
    expect(shown?.difference).toMatchObject({
      updates: [{ to: { merchant: "SYNTHETIC GROCER" } }],
    });
    const [unshown] = await purchases(ctx.db);
    const beforeClass = await dirtyCount(ctx.db);
    const { kernel: latest } = kernelWith({ purchaseVersion: 4 });
    expect(
      await latest.approveReviewedDrift(
        ctx.db,
        ctx.actor,
        [shown!.review],
        true,
      ),
    ).toMatchObject({
      counts: {
        applied: 0,
        kept: 0,
        stale: 1,
        busy: 0,
        missing: 0,
        refused: 0,
      },
    });
    expect(await dirtyCount(ctx.db)).toBe(beforeClass);
    expect((await purchases(ctx.db))[0]).toEqual(unshown);
  });

  it("applies only previewed Drift writes and skips a proposal with changed evidence", async () => {
    const orders = [
      "ORD-PREVIEW-APPLY",
      "ORD-PREVIEW-STALE",
      "ORD-PREVIEW-UNSHOWN",
    ];
    const { kernel: first } = kernelWith();
    await first.append(
      ctx.db,
      orders.flatMap((order, index) => [
        charge(order, 1250 + index),
        receipt(order, `Synthetic shop ${index}`),
      ]),
    );
    await settle(first);
    const { kernel } = kernelWith({ purchaseVersion: 2 });
    const q = repositoryQueries(ctx.db);
    const shown = [];
    for (const key of orders.slice(0, 2)) {
      await sweep(kernel, key);
      const [stored] = await q
        .select()
        .from(drift)
        .where(eq(drift.scopeKey, key));
      const [preview] = await kernel.previewDrift(
        ctx.db,
        { kind: PURCHASE_SCOPE, key },
        stored!.proposalHash,
        null,
        false,
      );
      shown.push(preview!.review);
    }
    expect(new Set(shown.map((item) => item.proposalHash)).size).toBe(2);
    await sweep(kernel, orders[2]!);
    await kernel.append(ctx.db, [charge(orders[1]!, 2500)]);
    expect(
      await kernel.approveReviewedDrift(ctx.db, ctx.actor, shown, true),
    ).toMatchObject({
      counts: {
        applied: 1,
        kept: 0,
        stale: 1,
        busy: 0,
        missing: 0,
        refused: 0,
      },
    });
    expect(
      (await purchases(ctx.db)).map(({ merchant, amountMinor }) => ({
        merchant,
        amountMinor,
      })),
    ).toEqual([
      { merchant: "SYNTHETIC SHOP 0", amountMinor: 1250 },
      { merchant: "Synthetic shop 1", amountMinor: 1251 },
      { merchant: "Synthetic shop 2", amountMinor: 1252 },
    ]);
  });

  it("lets Cubby approve a money-conserving rewrite and holds one whose money reads back changed", async () => {
    const state = async (key: string) =>
      (
        await repositoryQueries(ctx.db).execute<{
          firstGap: string | null;
          gaps: { actions: { label: string; field: string | null }[] }[];
          drift: boolean;
        }>(sql`
          SELECT s."firstGap", s.gaps, EXISTS (SELECT 1 FROM "Drift" p
            WHERE p."scopeKind" = s."scopeKind" AND p."scopeKey" = s."scopeKey") AS drift
          FROM "ScopeState" s WHERE s."scopeKind" = ${PURCHASE_SCOPE} AND s."scopeKey" = ${key}`)
      ).rows[0];
    const merchant = async (key: string) =>
      (await purchases(ctx.db)).find((row) => row.orderRef === key)?.merchant;

    // The amount reads back unchanged: Cubby applies the rewrite itself.
    await kernelWith({ conserved: "amount" }).kernel.append(ctx.db, [
      charge("ORD-KEEP", 1250),
      receipt("ORD-KEEP", "Synthetic Grocer"),
    ]);
    await settle(kernelWith({ conserved: "amount" }).kernel);
    const second = kernelWith({
      purchaseVersion: 2,
      conserved: "amount",
    }).kernel;
    await sweep(second, "ORD-KEEP");
    await settle(second);
    expect(await merchant("ORD-KEEP")).toBe("SYNTHETIC GROCER");
    expect(await state("ORD-KEEP")).toMatchObject({
      firstGap: null,
      drift: false,
    });

    // The read-back covers the merchant too, so the same rewrite moves a
    // conserved fact: it rolls back and waits on a member with an approval.
    const { kernel: third } = kernelWith({
      purchaseVersion: 3,
      conserved: "merchant",
    });
    await sweep(third, "ORD-KEEP");
    await settle(third);
    expect(await merchant("ORD-KEEP")).toBe("SYNTHETIC GROCER");
    const held = await state("ORD-KEEP");
    expect(held).toMatchObject({
      firstGap: "approval of the change to accepted records",
      drift: true,
    });
    expect(held?.gaps[0]?.actions).toEqual([
      expect.objectContaining({
        label: "Approve the change",
        field: "approval",
      }),
      expect.objectContaining({ label: "Keep as recorded" }),
    ]);
    expect(await dirtyCount(ctx.db)).toBe(0);
  });

  it("keeps a held proposal when a normal run reruns a scope with no baseline", async () => {
    const { kernel: first } = kernelWith();
    await first.append(ctx.db, [
      charge("ORD-HOLD", 1250),
      receipt("ORD-HOLD", "Synthetic Grocer"),
    ]);
    await settle(first);
    const { kernel } = kernelWith({ purchaseVersion: 2 });
    await sweep(kernel, "ORD-HOLD");
    const proposal = async () =>
      (
        await repositoryQueries(ctx.db).execute<{ hash: string }>(
          sql`SELECT "proposalHash" AS hash FROM "Drift" WHERE "scopeKey" = 'ORD-HOLD'`,
        )
      ).rows[0]?.hash;
    const swept = await proposal();
    expect(swept).toBeDefined();
    // An unrelated input change reruns the scope; the proposed rewrite is the same.
    await markDirty(repositoryQueries(ctx.db), kernel.registry, {
      keys: [],
      discovers: [{ kind: PURCHASE_SCOPE, key: "ORD-HOLD" }],
      reason: "synthetic-roster-change",
    });
    await settle(kernel);
    expect(
      (await purchases(ctx.db)).find((row) => row.orderRef === "ORD-HOLD")
        ?.merchant,
    ).toBe("Synthetic Grocer");
    expect(await proposal()).toBe(swept);
  });

  it("corrects its own proof only where a current decision names the same event", async () => {
    const scope = { kind: PURCHASE_SCOPE, key: "ORD-PROOF" };
    const kernelAt = (version: number, event: string) =>
      createKernel([
        defineModule({
          name: "proofCorrection",
          evidence: [chargeEvidence],
          reconcilers: [
            defineReconciler({
              scope: scope.kind,
              lane: "money",
              version,
              reads: [source.evidence(chargeEvidence), source.bindings],
              writes: [bindingWrites],
              async load(reads, keys) {
                return new Map(
                  await Promise.all(
                    keys.map(
                      async (key) =>
                        [
                          key,
                          [
                            ...(
                              await reads
                                .for(key)
                                .facts(chargeEvidence, [`order:${key}`])
                            ).values(),
                          ].flat(),
                        ] as const,
                    ),
                  ),
                );
              },
              reconcile(facts, c) {
                for (const fact of facts)
                  c.bind({ kind: chargeEvidence.kind, id: fact.id }, event);
                return c.done();
              },
            }),
          ],
        }),
      ]);
    const q = repositoryQueries(ctx.db);
    const first = kernelAt(1, "EVENT-OLD");
    await first.append(ctx.db, [charge(scope.key, 1250)]);
    await settle(first);
    const bindings = async () =>
      (
        await q
          .select({
            basis: evidenceBinding.basis,
            eventKey: evidenceBinding.eventKey,
            scopeKey: evidenceBinding.scopeKey,
          })
          .from(evidenceBinding)
          .where(eq(evidenceBinding.factKind, chargeEvidence.kind))
      ).sort((a, b) => a.basis.localeCompare(b.basis));
    const [own] = await q
      .select()
      .from(evidenceBinding)
      .where(eq(evidenceBinding.factKind, chargeEvidence.kind));
    expect(own).toMatchObject({ basis: "proven", eventKey: "EVENT-OLD" });
    // Another scope's accepted binding names a different event than the proof.
    await q.insert(evidenceBinding).values({
      factKind: own!.factKind,
      factId: own!.factId,
      eventKey: "EVENT-ELSEWHERE",
      basis: "baseline",
      scopeKind: scope.kind,
      scopeKey: "EVENT-ELSEWHERE",
    });
    const state = async () =>
      (
        await q
          .select({ firstGap: scopeState.firstGap, gaps: scopeState.gaps })
          .from(scopeState)
          .where(eq(scopeState.scopeKey, scope.key))
      )[0];
    const next = kernelAt(2, "EVENT-NEW");
    await sweep(next, scope.key, scope.kind);
    await settle(next);
    expect(await bindings()).toEqual([
      {
        basis: "baseline",
        eventKey: "EVENT-ELSEWHERE",
        scopeKey: "EVENT-ELSEWHERE",
      },
      { basis: "proven", eventKey: "EVENT-OLD", scopeKey: scope.key },
    ]);
    const held = await state();
    expect(held?.firstGap).toBe("approval of the change to accepted records");
    expect(held?.gaps[0]?.actions).toEqual([
      expect.objectContaining({
        field: "approval",
        label: "Approve the change",
      }),
      expect.objectContaining({ field: "approval", label: "Keep as recorded" }),
    ]);

    // The accepted binding now names the proof's exact destination.
    await q
      .update(evidenceBinding)
      .set({ eventKey: "EVENT-NEW", scopeKey: "EVENT-NEW" })
      .where(eq(evidenceBinding.basis, "baseline"));
    await q.insert(evidenceBinding).values({
      factKind: own!.factKind,
      factId: own!.factId,
      eventKey: "EVENT-OLD",
      basis: "decision",
      scopeKind: scope.kind,
      scopeKey: scope.key,
    });
    await sweep(next, scope.key, scope.kind);
    await settle(next);
    expect(
      (await bindings()).find((binding) => binding.basis === "proven"),
    ).toMatchObject({ eventKey: "EVENT-OLD" });
    expect((await state())?.firstGap).toBe(held?.firstGap);
    await q
      .update(evidenceBinding)
      .set({ eventKey: "EVENT-NEW", scopeKey: "EVENT-NEW" })
      .where(eq(evidenceBinding.basis, "decision"));
    await sweep(next, scope.key, scope.kind);
    await settle(next);
    expect(await bindings()).toEqual([
      { basis: "baseline", eventKey: "EVENT-NEW", scopeKey: "EVENT-NEW" },
      { basis: "decision", eventKey: "EVENT-NEW", scopeKey: "EVENT-NEW" },
      { basis: "proven", eventKey: "EVENT-NEW", scopeKey: scope.key },
    ]);
    expect(await state()).toMatchObject({ firstGap: null, gaps: [] });
    expect(
      await q.select().from(drift).where(eq(drift.scopeKey, scope.key)),
    ).toEqual([]);
    expect(
      await q
        .select({ actorKind: decision.actorKind, value: decision.value })
        .from(decision)
        .where(eq(decision.subject, `drift:${scope.kind}:${scope.key}`)),
    ).toEqual([
      {
        actorKind: "system",
        value: expect.objectContaining({
          rule: "corroborated proof correction",
        }),
      },
    ]);
  });

  it("refuses an approved removal when the removed record changed after review", async () => {
    let remove = false;
    const removeAll = () => remove;
    const { kernel: first } = kernelWith({ removeAll });
    await first.append(ctx.db, [
      charge("ORD-RM", 1250),
      receipt("ORD-RM", "Synthetic Grocer"),
    ]);
    await settle(first);
    // A swept proposal holds the scope; the later removal joins it.
    const { kernel } = kernelWith({ purchaseVersion: 2, removeAll });
    remove = true;
    await sweep(kernel, "ORD-RM");
    const [shown] = (
      await repositoryQueries(ctx.db).execute<{ hash: string }>(
        sql`SELECT "proposalHash" AS hash FROM "Drift" WHERE "scopeKey" = 'ORD-RM'`,
      )
    ).rows;
    expect(shown).toBeDefined();
    expect(
      (await purchases(ctx.db)).find((row) => row.orderRef === "ORD-RM"),
    ).toBeDefined();
    // The member reviewed a 1,250 removal; the row now holds 2,500.
    await householdWrite(ctx.db, (tx) =>
      withKernelApply(null, async () => {
        await repositoryQueries(tx).execute(
          sql`UPDATE ${fixturePurchase} SET "amountMinor" = 2500 WHERE "orderRef" = 'ORD-RM'`,
        );
      }),
    );
    await expect(
      kernel.approveDrift(
        ctx.db,
        ctx.actor,
        { kind: PURCHASE_SCOPE, key: "ORD-RM" },
        shown!.hash,
      ),
    ).resolves.toMatchObject({ status: "superseded" });
    expect(
      (await purchases(ctx.db)).find((row) => row.orderRef === "ORD-RM")
        ?.amountMinor,
    ).toBe(2500);
  });

  it("holds a first booking under an empty cutover baseline", async () => {
    const emptyBaseline = (key: string) =>
      repositoryQueries(ctx.db)
        .insert(evidenceBinding)
        .values({
          factKind: "manualEntry",
          factId: crypto.randomUUID(),
          basis: "baseline",
          eventKey: `baseline:empty:${PURCHASE_SCOPE}:${key}`,
          scopeKind: PURCHASE_SCOPE,
          scopeKey: key,
        });
    const proposed = async (key: string) =>
      (
        await repositoryQueries(ctx.db).execute<{ found: number }>(
          sql`SELECT 1 AS found FROM "Drift" WHERE "scopeKind" = ${PURCHASE_SCOPE} AND "scopeKey" = ${key}`,
        )
      ).rows.length > 0;
    // A scope with no records at cutover books its first records only on approval.
    await emptyBaseline("ORD-FIRST");
    const { kernel } = kernelWith();
    await kernel.append(ctx.db, [
      charge("ORD-FIRST", 1250),
      receipt("ORD-FIRST", "Synthetic Grocer"),
    ]);
    await settle(kernel);
    expect(
      (await purchases(ctx.db)).filter((row) => row.orderRef === "ORD-FIRST"),
    ).toEqual([]);
    expect(await proposed("ORD-FIRST")).toBe(true);
  });

  it("reruns a scope that already owns its attachment without inserting ownership again", async () => {
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic attached seller",
    });
    const { kernel } = kernelWith({ attach: () => seller.id });
    await kernel.append(ctx.db, [
      charge("ORD-ATTACH", 1250),
      receipt("ORD-ATTACH", "Synthetic Grocer"),
    ]);
    await settle(kernel);
    const owners = () =>
      repositoryQueries(ctx.db)
        .select()
        .from(recordKey)
        .where(eq(recordKey.entityId, seller.id));
    expect(await owners()).toHaveLength(1);
    await markDirty(repositoryQueries(ctx.db), kernel.registry, {
      keys: [],
      discovers: [{ kind: PURCHASE_SCOPE, key: "ORD-ATTACH" }],
      reason: "synthetic-rerun",
    });
    const [outcome] = await kernel.reconcileNow(ctx.db, [
      { kind: PURCHASE_SCOPE, key: "ORD-ATTACH" },
    ]);
    expect(outcome?.error).toBeUndefined();
    expect(outcome?.status).not.toBe("failed");
    expect(await owners()).toHaveLength(1);
  });

  it("records no approval receipt when the approved merge is refused", async () => {
    const { kernel: first } = kernelWith({ authored: true, linked: true });
    await first.append(ctx.db, [
      charge("ORD-MERGE-1", 100),
      charge("ORD-MERGE-2", 100),
    ]);
    await settle(first);
    const [one, two] = await purchases(ctx.db);
    // Authored Purchases are not minted, so the merge writer refuses a proof merge.
    const { kernel } = kernelWith({
      authored: true,
      linked: true,
      purchaseVersion: 2,
      merge: (key) =>
        key === "ORD-MERGE-1"
          ? { a: one!.id, b: two!.id, basis: "proof" }
          : null,
    });
    await sweep(kernel, "ORD-MERGE-1");
    const [proposal] = (
      await repositoryQueries(ctx.db).execute<{ hash: string }>(
        sql`SELECT "proposalHash" AS hash FROM "Drift" WHERE "scopeKey" = 'ORD-MERGE-1'`,
      )
    ).rows;
    expect(proposal).toBeDefined();
    await expect(
      kernel.approveDrift(
        ctx.db,
        ctx.actor,
        { kind: PURCHASE_SCOPE, key: "ORD-MERGE-1" },
        proposal!.hash,
      ),
    ).resolves.not.toMatchObject({ status: "applied" });
    expect(
      (
        await repositoryQueries(ctx.db).execute<{ found: number }>(
          sql`SELECT 1 AS found FROM "Decision" WHERE subject LIKE 'drift:%'`,
        )
      ).rows,
    ).toEqual([]);
    expect(
      (
        await repositoryQueries(ctx.db).execute<{ hash: string }>(
          sql`SELECT "proposalHash" AS hash FROM "Drift" WHERE "scopeKey" = 'ORD-MERGE-1'`,
        )
      ).rows,
    ).toEqual([proposal]);
    expect(
      (await purchases(ctx.db)).filter((row) => !row.deletedAt),
    ).toHaveLength(2);
  });

  it("holds an ownership-only proposal through a normal rerun of a scope with no baseline", async () => {
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic pending owner",
    });
    const { kernel: first } = kernelWith();
    await first.append(ctx.db, [charge("ORD-OWN", 1250)]);
    await settle(first);
    // The revised rules take ownership of an existing record: a proposal.
    const { kernel } = kernelWith({
      purchaseVersion: 2,
      attach: () => seller.id,
    });
    await sweep(kernel, "ORD-OWN");
    const proposal = async () =>
      (
        await repositoryQueries(ctx.db).execute<{ hash: string }>(
          sql`SELECT "proposalHash" AS hash FROM "Drift" WHERE "scopeKey" = 'ORD-OWN'`,
        )
      ).rows[0]?.hash;
    const swept = await proposal();
    expect(swept).toBeDefined();
    await markDirty(repositoryQueries(ctx.db), kernel.registry, {
      keys: [],
      discovers: [{ kind: PURCHASE_SCOPE, key: "ORD-OWN" }],
      reason: "synthetic-rerun",
    });
    await settle(kernel);
    expect(
      await repositoryQueries(ctx.db)
        .select()
        .from(recordKey)
        .where(eq(recordKey.entityId, seller.id)),
    ).toEqual([]);
    expect(await proposal()).toBe(swept);
  });

  it("keeps a scope's other gaps when a refresh replaces its proposal's gaps", async () => {
    const sellers = await Promise.all(
      ["Synthetic first owner", "Synthetic second owner"].map((name) =>
        insertWithShortcode(ctx.db, "vendor", { name }),
      ),
    );
    let owner = sellers[0]!.id;
    const { kernel: first } = kernelWith();
    // No receipt yet: the scope waits on the mailbox.
    await first.append(ctx.db, [charge("ORD-WAIT", 1250)]);
    await settle(first);
    const { kernel } = kernelWith({ purchaseVersion: 2, attach: () => owner });
    await sweep(kernel, "ORD-WAIT");
    const state = async () =>
      (
        await repositoryQueries(ctx.db).execute<{
          hash: string;
          gaps: { input: string; actions: { value: unknown }[] }[];
        }>(sql`
          SELECT p."proposalHash" AS hash, s.gaps FROM "Drift" p JOIN "ScopeState" s
            ON s."scopeKind" = p."scopeKind" AND s."scopeKey" = p."scopeKey"
          WHERE p."scopeKey" = 'ORD-WAIT'`)
      ).rows[0];
    const swept = await state();
    expect(swept?.gaps.map((gap) => gap.input)).toEqual([
      "approval of the change to accepted records",
      "the order receipt",
    ]);
    owner = sellers[1]!.id;
    await expect(
      kernel.approveDrift(
        ctx.db,
        ctx.actor,
        { kind: PURCHASE_SCOPE, key: "ORD-WAIT" },
        swept!.hash,
      ),
    ).resolves.toMatchObject({ status: "superseded" });
    const refreshed = await state();
    expect(refreshed?.hash).not.toBe(swept!.hash);
    expect(refreshed?.gaps).toEqual([
      expect.objectContaining({
        input: "approval of the change to accepted records",
        actions: [
          expect.objectContaining({
            value: { proposalHash: refreshed!.hash },
          }),
          expect.objectContaining({
            value: { proposalHash: refreshed!.hash, keepRecorded: true },
          }),
        ],
      }),
      expect.objectContaining({ input: "the order receipt" }),
    ]);
  });

  it("retires a held proposal once a member decision supplies its last change", async () => {
    const { kernel: first } = kernelWith();
    await first.append(ctx.db, [
      charge("ORD-DECIDED", 1250),
      receipt("ORD-DECIDED", "Synthetic Grocer"),
    ]);
    await settle(first);
    const drifts = () =>
      repositoryQueries(ctx.db)
        .select({ key: drift.scopeKey })
        .from(drift)
        .where(eq(drift.scopeKey, "ORD-DECIDED"));
    // A first booking with neither a proposal nor a baseline is a normal run.
    const [booked] = await purchases(ctx.db);
    expect(booked?.merchant).toBe("Synthetic Grocer");
    expect(await drifts()).toEqual([]);
    const { kernel } = kernelWith({ purchaseVersion: 2 });
    await sweep(kernel, "ORD-DECIDED");
    expect(await drifts()).toHaveLength(1);
    // The member assigns exactly the proposed value: nothing is left to approve.
    await kernel.decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: recordSubject(PURCHASE_TABLE, booked!.id),
        field: "merchant",
        value: "SYNTHETIC GROCER",
      },
    ]);
    await settle(kernel);
    expect((await purchases(ctx.db))[0]?.merchant).toBe("SYNTHETIC GROCER");
    expect(await drifts()).toEqual([]);
    const [scope] = (
      await repositoryQueries(ctx.db).execute<{ firstGap: string | null }>(
        sql`SELECT "firstGap" FROM "ScopeState" WHERE "scopeKind" = ${PURCHASE_SCOPE} AND "scopeKey" = 'ORD-DECIDED'`,
      )
    ).rows;
    expect(scope?.firstGap).toBeNull();
  });

  it("routes a disagreement to Agent work when a dirty scope's Cubby check refreshes to a disagreement", async () => {
    let contradiction: string | null = null;
    const hooks = {
      conserved: "amount" as const,
      disagreement: () => contradiction,
    };
    const { kernel: first } = kernelWith(hooks);
    await first.append(ctx.db, [
      charge("ORD-DISAGREE", 1250),
      receipt("ORD-DISAGREE", "Synthetic Grocer"),
    ]);
    await settle(first);
    const { kernel } = kernelWith({ ...hooks, purchaseVersion: 2 });
    await sweep(kernel, "ORD-DISAGREE");
    const stored = async () =>
      (
        await repositoryQueries(ctx.db).execute<{
          hash: string;
          gaps: {
            input: string;
            actor: string;
            actions: { value: unknown }[];
          }[];
        }>(sql`
          SELECT p."proposalHash" AS hash, s.gaps FROM "Drift" p JOIN "ScopeState" s
            ON s."scopeKind" = p."scopeKind" AND s."scopeKey" = p."scopeKey"
          WHERE p."scopeKey" = 'ORD-DISAGREE'`)
      ).rows[0];
    const checked = await stored();
    expect(checked?.gaps.map((gap) => gap.input)).toEqual([
      "Cubby's check that the change keeps recorded money",
    ]);
    // An input dirties the scope and now contradicts it.
    await markDirty(repositoryQueries(ctx.db), kernel.registry, {
      keys: [],
      discovers: [{ kind: PURCHASE_SCOPE, key: "ORD-DISAGREE" }],
      reason: "synthetic-contradiction",
    });
    contradiction = "synthetic accepted inputs contradict each other";
    await expect(
      approveByCubby(
        ctx.db,
        kernel.registry,
        { kind: PURCHASE_SCOPE, key: "ORD-DISAGREE" },
        checked!.hash,
      ),
    ).resolves.not.toMatchObject({ status: "applied" });
    const refreshed = await stored();
    expect(refreshed?.hash).not.toBe(checked!.hash);
    const own = refreshed!.gaps.filter((gap) =>
      [
        "Cubby's check that the change keeps recorded money",
        "approval of the change to accepted records",
      ].includes(gap.input),
    );
    expect(own).toEqual([]);
    expect(refreshed!.gaps).toContainEqual(
      expect.objectContaining({ input: contradiction, actor: "agent" }),
    );
  });

  it("keeps the agent wait a settled scope's refresh to an itemization disagreement computes", async () => {
    let contradiction: string | null = null;
    const hooks = {
      disagreement: () => contradiction,
      disagreementWait: true,
    };
    const { kernel: first } = kernelWith(hooks);
    await first.append(ctx.db, [
      charge("ORD-ITEMIZE", 1250),
      receipt("ORD-ITEMIZE", "Synthetic Grocer"),
    ]);
    await settle(first);
    const { kernel } = kernelWith({ ...hooks, purchaseVersion: 2 });
    await sweep(kernel, "ORD-ITEMIZE");
    const stored = async () =>
      (
        await repositoryQueries(ctx.db).execute<{
          hash: string;
          gaps: {
            input: string;
            actor: string;
            actions: { value: unknown }[];
          }[];
        }>(sql`
          SELECT p."proposalHash" AS hash, s.gaps FROM "Drift" p JOIN "ScopeState" s
            ON s."scopeKind" = p."scopeKind" AND s."scopeKey" = p."scopeKey"
          WHERE p."scopeKey" = 'ORD-ITEMIZE'`)
      ).rows[0];
    const held = await stored();
    expect(held?.gaps.map((gap) => gap.input)).toEqual([
      "approval of the change to accepted records",
    ]);
    // The new itemization contradicts the recorded lines with equal totals.
    contradiction = "synthetic lines contradict the recorded itemization";
    await expect(
      kernel.approveDrift(
        ctx.db,
        ctx.actor,
        { kind: PURCHASE_SCOPE, key: "ORD-ITEMIZE" },
        held!.hash,
      ),
    ).resolves.toMatchObject({ status: "superseded" });
    const refreshed = await stored();
    expect(refreshed?.hash).not.toBe(held!.hash);
    expect(refreshed?.gaps).toEqual([
      expect.objectContaining({
        input: "the line correspondence",
        actor: "agent",
      }),
    ]);
  });

  it("never lets Cubby approve a refreshed proposal that now needs a member", async () => {
    let asks = false;
    const hooks = {
      conserved: "amount" as const,
      askMerchant: () => asks,
    };
    const { kernel: first } = kernelWith(hooks);
    await first.append(ctx.db, [
      charge("ORD-ASK", 1250),
      receipt("ORD-ASK", "Synthetic Grocer"),
    ]);
    await settle(first);
    const { kernel } = kernelWith({ ...hooks, purchaseVersion: 2 });
    await sweep(kernel, "ORD-ASK");
    const stored = async () =>
      (
        await repositoryQueries(ctx.db).execute<{
          hash: string;
          gaps: { input: string; actions: { value: unknown }[] }[];
        }>(sql`
          SELECT p."proposalHash" AS hash, s.gaps FROM "Drift" p JOIN "ScopeState" s
            ON s."scopeKind" = p."scopeKind" AND s."scopeKey" = p."scopeKey"
          WHERE p."scopeKind" = ${PURCHASE_SCOPE} AND p."scopeKey" = ${"ORD-ASK"}`)
      ).rows[0];
    const ruled = await stored();
    expect(ruled?.gaps.map((gap) => gap.input)).toEqual([
      "Cubby's check that the change keeps recorded money",
    ]);

    // The rewrite now also needs a non-fill ask, which only a member may admit.
    asks = true;
    const scope = { kind: PURCHASE_SCOPE, key: "ORD-ASK" };
    await expect(
      approveByCubby(ctx.db, kernel.registry, scope, ruled!.hash),
    ).resolves.not.toMatchObject({ status: "applied" });
    const refreshed = await stored();
    expect(refreshed?.hash).not.toBe(ruled!.hash);
    expect(refreshed?.gaps).toEqual([
      expect.objectContaining({
        input: "approval of the change to accepted records",
        actions: [
          expect.objectContaining({
            value: { proposalHash: refreshed!.hash },
          }),
          expect.objectContaining({
            value: { proposalHash: refreshed!.hash, keepRecorded: true },
          }),
        ],
      }),
    ]);
    await expect(
      approveByCubby(ctx.db, kernel.registry, scope, refreshed!.hash),
    ).resolves.not.toMatchObject({ status: "applied" });
    expect(
      (await purchases(ctx.db)).find((row) => row.orderRef === "ORD-ASK")
        ?.merchant,
    ).toBe("Synthetic Grocer");
    expect((await stored())?.hash).toBe(refreshed!.hash);
  });

  // A member approves exact proposals; a remembered cluster answer must never
  // approve a later money change the conservation check left to a member.
  it("exposes a Member hold only with its current offered approval", async () => {
    // Needs you names a record: the held scope reads as a Vendor here.
    const orderRef = crypto.randomUUID();
    await repositoryQueries(ctx.db).insert(entityIdentity).values({
      id: orderRef,
      kind: "vendor",
      shortcode: "VEN-HELD",
    });
    const heldKernel = (purchaseVersion: number) => {
      const fixture = fixtureModule({
        categorize: async () => "Groceries",
        purchaseVersion,
        conserved: "merchant",
      });
      const kernel = createKernel([
        fixture.module,
        defineModule({
          name: "probe",
          machinery: [
            {
              entity: "vendor",
              owning: null,
              scopes: [PURCHASE_SCOPE],
              fields: false,
              quality: false,
            },
          ],
        }),
      ]);
      registerOwnedColumns(ownedColumns(kernel.registry));
      return kernel;
    };
    const first = heldKernel(1);
    await first.append(ctx.db, [
      charge(orderRef, 1250),
      receipt(orderRef, "Synthetic Grocer"),
    ]);
    await settle(first);
    const later = heldKernel(2);
    await sweep(later, orderRef);
    await settle(later);
    const held = (await later.needsYou(ctx.db, { actor: "agent" })).items.find(
      (item) => item.firstGap === "approval of the change to accepted records",
    );
    expect(held?.actions).toEqual([
      expect.objectContaining({
        field: "approval",
        label: "Approve the change",
      }),
      expect.objectContaining({ field: "approval", label: "Keep as recorded" }),
    ]);
    const q = repositoryQueries(ctx.db);
    const selectedScope = and(
      eq(scopeState.scopeKind, PURCHASE_SCOPE),
      eq(scopeState.scopeKey, orderRef),
    );
    const [state] = await q
      .select({ gaps: scopeState.gaps })
      .from(scopeState)
      .where(selectedScope);
    await q
      .update(scopeState)
      .set({ gaps: state!.gaps.map((gap) => ({ ...gap, actions: [] })) })
      .where(selectedScope);
    expect((await later.needsYou(ctx.db, {})).items).toEqual([]);
    await q.update(scopeState).set({ gaps: state!.gaps }).where(selectedScope);
  });

  // A recompute that drops a scope's last link to a queued Ask deletes that
  // Stranded Ask; a cancelled Run's link or a live claim keeps it.
  it("deletes an Ask a recompute strands and keeps one a Run link or a claim holds", async () => {
    const sellers = await Promise.all(
      ["stranded", "run-linked", "claimed"].map((name) =>
        insertWithShortcode(ctx.db, "vendor", { name: `Synthetic ${name}` }),
      ),
    );
    const duplicate = new Set<string>();
    const named = defineAsk({
      feature: "fixture.strandedName",
      producer: "model",
      promptVersion: "1",
      input: z.object({ name: z.string() }),
      output: z.object({ value: z.string() }),
      policy: { tier: "fast" },
      async produce({ name }) {
        const output = { value: "Synthetic Answer" };
        if (duplicate.has(name)) {
          const q = repositoryQueries(ctx.db);
          const [pending] = await q
            .select()
            .from(askTable)
            .where(sql`${askTable.input}->'input'->>'name' = ${name}`);
          if (!pending) throw new Error("Missing in-flight fixture Ask");
          await q.insert(answer).values({
            inputHash: pending.inputHash,
            feature: pending.feature,
            promptVersion: pending.promptVersion,
            producer: pending.producer,
            output,
            askId: pending.id,
          });
        }
        return { output };
      },
    });
    const kernel = createKernel([
      defineModule({
        name: "strandedAsks",
        asks: [named],
        reconcilers: [
          defineReconciler<string>({
            scope: "fixture.strandedName",
            lane: "catalog",
            version: 1,
            reads: [source.table(vendor, ["name"])],
            writes: [],
            asks: [named],
            async load(reads, keys) {
              const rows = await Promise.all(
                keys.map(async (key) =>
                  (await reads.for(key).rows(vendor, [key])).get(key),
                ),
              );
              return new Map(keys.map((key, i) => [key, rows[i]!.name]));
            },
            reconcile(name, c) {
              c.answer(named, { name });
              return c.done();
            },
          }),
        ],
      }),
    ]);
    const scopes = sellers.map((seller) => ({
      kind: "fixture.strandedName",
      key: seller.id,
    }));
    await kernel.reconcileNow(ctx.db, scopes);
    const asked = await repositoryQueries(ctx.db)
      .select({ id: askTable.id, input: askTable.input })
      .from(askTable)
      .where(eq(askTable.feature, "fixture.strandedName"));
    const askFor = (name: string) =>
      asked.find((row) => JSON.stringify(row.input).includes(name))!.id;
    const runLinked = askFor("Synthetic run-linked");
    const claimed = askFor("Synthetic claimed");
    await repositoryQueries(ctx.db).execute(sql`
      INSERT INTO "AskScope" ("askId", "scopeKind", "scopeKey", "cancelledAt")
      VALUES (${runLinked}::uuid, ${"run"}, ${crypto.randomUUID()}, now())`);
    await repositoryQueries(ctx.db).execute(sql`
      UPDATE "Ask" SET "claimToken" = gen_random_uuid(), "claimDeadline" = now() + interval '5 minutes',
        state = ${ASK.sent}, "sentAt" = now()
      WHERE id = ${claimed}::uuid`);
    await householdWrite(ctx.db, (tx) =>
      withKernelApply(null, async () => {
        await repositoryQueries(tx).execute(
          sql`UPDATE "Vendor" SET name = name || ' renamed' WHERE id IN (${sql.join(
            sellers.map((row) => sql`${row.id}::uuid`),
            sql`, `,
          )})`,
        );
      }),
    );
    await kernel.reconcileNow(ctx.db, scopes);
    const remaining = new Set(
      (
        await repositoryQueries(ctx.db)
          .select({ id: askTable.id })
          .from(askTable)
          .where(eq(askTable.feature, "fixture.strandedName"))
      ).map((row) => row.id),
    );
    expect(remaining.has(askFor("Synthetic stranded"))).toBe(false);
    expect(remaining.has(runLinked)).toBe(true);
    expect(remaining.has(claimed)).toBe(true);
    expect(remaining.size).toBe(5);
    const q = repositoryQueries(ctx.db);
    expect(
      (
        await q.execute<{ scopeKey: string }>(sql`
      SELECT "scopeKey" FROM "AskScope" WHERE "askId" = ${claimed}::uuid
    `)
      ).rows,
    ).toEqual([]);
    const name = "Synthetic claimed renamed";
    duplicate.add(name);
    const dirty = () => q.select().from(scopeDirty);
    const before = await dirty();
    await kernel.withAsk(ctx.db, named, { name });
    expect(await dirty()).toEqual(before);
  });

  it("prices a Drift proposal's asks from answer history and marks a missing history unknown", async () => {
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic priced input",
    });
    const scope = { kind: "fixture.pricedDrift", key: seller.id };
    const ask = (feature: string) =>
      defineAsk({
        feature,
        producer: "model",
        promptVersion: "1",
        input: z.object({ id: z.string() }),
        output: z.object({ value: z.string() }),
        policy: { tier: "fast" },
      });
    const asks = [ask("fixture.pricedA"), ask("fixture.pricedB")];
    let askInput: string = scope.key;
    const target = writes(vendor, ["name"], { entity: "vendor" });
    const module = (version: number) =>
      defineModule({
        name: "pricedDrift",
        asks,
        reconcilers: [
          defineReconciler<null>({
            scope: scope.kind,
            lane: "catalog",
            version,
            reads: [source.table(vendor, ["name"])],
            writes: [target],
            asks,
            async load(reads, keys) {
              await Promise.all(
                keys.map((key) => reads.for(key).rows(vendor, [key])),
              );
              return new Map(keys.map((key) => [key, null]));
            },
            reconcile(_input, c) {
              // A substantive proposal still prices its unfiled Asks.
              if (version >= 2)
                c.patch(target, seller.id, { name: "Synthetic reviewed name" });
              if (version > 1)
                for (const kind of asks) c.answer(kind, { id: askInput });
              return c.done();
            },
          }),
        ],
      });
    const priced = (feature: string, costs: readonly number[], tier = "fast") =>
      repositoryQueries(ctx.db)
        .insert(answer)
        .values(
          costs.map((costMicros, index) => ({
            inputHash: `synthetic-${feature}-${tier}-${index}`,
            feature,
            producer: "model" as const,
            promptVersion: "1",
            output: { value: "synthetic" },
            tier,
            costMicros,
          })),
        );
    const proposal = async () =>
      (
        await repositoryQueries(ctx.db)
          .select({
            askCount: drift.askCount,
            estimatedCostMicros: drift.estimatedCostMicros,
          })
          .from(drift)
          .where(eq(drift.scopeKey, scope.key))
      )[0];
    const first = createKernel([module(1)]);
    await first.emitWrites(ctx.db, {
      table: vendor,
      ids: [seller.id],
      columns: ["name"],
      discovers: [scope],
    });
    await settle(first);

    // One of the two asks has priced history; the other has none.
    await priced("fixture.pricedA", [30, 90, 50]);
    await priced("fixture.pricedB", [5_000], "quality");
    await sweep(createKernel([module(2)]), scope.key, scope.kind);
    expect(await proposal()).toEqual({
      askCount: 2,
      estimatedCostMicros: null,
    });

    await priced("fixture.pricedB", [20]);
    const third = createKernel([module(3)]);
    await sweep(third, scope.key, scope.kind);
    expect(await proposal()).toEqual({ askCount: 2, estimatedCostMicros: 70 });
    const readProposal = () =>
      repositoryQueries(ctx.db)
        .select()
        .from(drift)
        .where(eq(drift.scopeKey, scope.key));
    const [before] = await readProposal();
    const readDirty = async () =>
      (
        await repositoryQueries(ctx.db).execute<{ seq: string }>(
          sql`SELECT seq, reason, "claimToken" FROM "ScopeDirty"
        WHERE "scopeKind" = ${scope.kind} AND "scopeKey" = ${scope.key}`,
        )
      ).rows;
    expect(await readDirty()).toEqual([]);
    askInput = "replacement input with the same ask count";
    await expect(
      third.approveDrift(ctx.db, ctx.actor, scope, before!.proposalHash),
    ).resolves.toMatchObject({ status: "superseded" });
    const [after] = await readProposal();
    expect(after?.askCount).toBe(before?.askCount);
    expect(after?.proposalHash).not.toBe(before?.proposalHash);
    expect(await readDirty()).toEqual([]);
    const pending = await repositoryQueries(ctx.db).execute<{ id: string }>(
      sql`SELECT id FROM "Ask" WHERE feature IN ('fixture.pricedA', 'fixture.pricedB')`,
    );
    expect(pending.rows).toHaveLength(0);
  });

  it("keeps a member's decision through recomputation", async () => {
    let calls = 0;
    const { kernel, fixture } = kernelWith({
      categorize: async () => {
        calls++;
        return "Groceries";
      },
    });
    await kernel.append(ctx.db, [
      charge("ORD-G", 1250),
      receipt("ORD-G", "Synthetic Grocer"),
    ]);
    await settle(kernel);
    const [booked] = await purchases(ctx.db);
    const callsBeforeDecision = calls;

    await kernel.decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: recordSubject(PURCHASE_TABLE, booked!.id),
        field: "merchant",
        value: "Corner Market",
      },
      {
        channel: "assignment",
        kind: "set",
        subject: recordSubject(PURCHASE_TABLE, booked!.id),
        field: "category",
        value: "Household",
      },
    ]);
    await settle(kernel);
    // Only the kernel's apply step writes an owned column.
    const refused = await repositoryQueries(ctx.db)
      .update(fixturePurchase)
      .set({ merchant: "Direct Write" })
      .where(eq(fixturePurchase.id, booked!.id))
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(
      String(refused instanceof Error ? (refused.cause ?? refused) : refused),
    ).toContain("reconciler-owned");
    await kernel.append(ctx.db, [receipt("ORD-G", "Synthetic Grocer Revised")]);
    await settle(kernel);

    const [stored] = await repositoryQueries(ctx.db)
      .select()
      .from(fixturePurchase)
      .where(eq(fixturePurchase.id, booked!.id));
    expect(stored?.merchant).toBe("Corner Market");
    expect(stored?.category).toBe("Household");
    // A decision discovered after the first computation round must suppress its paid ask.
    expect(calls).toBe(callsBeforeDecision);
    const owed = await repositoryQueries(ctx.db).execute<{ id: string }>(
      sql`SELECT id FROM "Ask" WHERE input->${"input"}->>${"merchant"} = ${"Corner Market"}`,
    );
    expect(owed.rows).toEqual([]);

    const [originalReceipt] = await repositoryQueries(ctx.db)
      .select()
      .from(fixtureReceipt)
      .where(eq(fixtureReceipt.sourceRef, "mail-ORD-G-Synthetic Grocer"));
    const rosterRev = async () =>
      (
        await repositoryQueries(ctx.db).execute<{ rev: number }>(
          sql`SELECT coalesce(max(rev), 0)::int AS rev FROM "KeyRev" WHERE key=${`table:${PURCHASE_TABLE}`}`,
        )
      ).rows[0]!.rev;
    // A scope whose index lookup found no purchase for the original receipt.
    const byReceipt = defineReadIndex(fixturePurchase, {
      name: "fixture.purchase.receipt",
      values: (row) => (row.receiptId ? [row.receiptId] : []),
      where: (values) => inArray(fixturePurchase.receiptId, [...values]),
    });
    const watcher = defineReconciler<number>({
      scope: "fixture.receipt-purchases",
      lane: "catalog",
      version: 1,
      reads: [source.table(fixturePurchase, ["receiptId"], [byReceipt])],
      writes: [],
      async load(reads, keys) {
        return new Map(
          await Promise.all(
            keys.map(
              async (key) =>
                [
                  key,
                  (
                    await reads
                      .for(key)
                      .lookup(fixturePurchase, byReceipt, [key])
                  ).length,
                ] as const,
            ),
          ),
        );
      },
      reconcile(_input, c) {
        return c.done();
      },
    });
    const watching = createKernel([
      fixture.module,
      defineModule({ name: "watch", reconcilers: [watcher] }),
    ]);
    const watched = { kind: watcher.scope, key: originalReceipt!.id };
    await watching.reconcileNow(ctx.db, [watched]);
    expect(await dirtyCount(ctx.db)).toBe(0);
    const beforeRepoint = await rosterRev();
    const changed = await repositoryTransactionDatabase(ctx.db, (tx) =>
      watching.repointOwnedReference(tx, {
        table: fixturePurchase,
        column: "receiptId",
        fromIds: [stored!.receiptId!],
        toId: originalReceipt!.id,
      }),
    );
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic repoint seller",
    });
    const parent = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: seller.id,
    });
    const child = await createPurchaseEventRecord(ctx.db, "expense", {
      name: "Synthetic repoint line",
      costType: "materials",
      purchaseId: parent.id,
    });
    const detached = await repositoryTransactionDatabase(ctx.db, async (tx) => {
      const count = await repointOwnedReference(tx, {
        table: expense,
        column: "purchaseId",
        fromIds: [parent.id],
        toId: null,
        liveOnly: true,
      });
      const probe = await repositoryTransactionDatabase(ctx.db, (other) =>
        repositoryQueries(other).execute<{ acquired: boolean }>(
          sql`SELECT pg_try_advisory_xact_lock(hashtextextended('cubby:household-write', 0)) AS acquired`,
        ),
      );
      expect(probe.rows[0]?.acquired).toBe(false);
      return count;
    });
    expect(detached).toBe(1);
    expect(
      (
        await repositoryQueries(ctx.db)
          .select()
          .from(expense)
          .where(eq(expense.id, child.id))
      )[0]?.purchaseId,
    ).toBeNull();
    expect(changed).toBe(1);
    expect(await rosterRev()).toBe(beforeRepoint + 1);
    expect(
      (
        await repositoryQueries(ctx.db).execute<{ key: string }>(
          sql`SELECT "scopeKey" AS key FROM "ScopeDirty" WHERE "scopeKind" = ${watcher.scope}`,
        )
      ).rows,
    ).toEqual([{ key: watched.key }]);
    expect(
      await repositoryTransactionDatabase(ctx.db, (tx) =>
        kernel.repointOwnedReference(tx, {
          table: fixturePurchase,
          column: "receiptId",
          fromIds: [originalReceipt!.id],
          toId: stored!.receiptId!,
          where: eq(fixturePurchase.id, crypto.randomUUID()),
        }),
      ),
    ).toBe(0);
    expect(await rosterRev()).toBe(beforeRepoint + 1);
    const [repointed] = await purchases(ctx.db);
    expect(repointed?.receiptId).toBe(originalReceipt!.id);
    await expect(
      repositoryTransactionDatabase(ctx.db, (tx) =>
        kernel.repointOwnedReference(tx, {
          table: fixturePurchase,
          column: "merchant",
          fromIds: ["Corner Market"],
          toId: null,
        }),
      ),
    ).rejects.toThrow("not a reconciler-owned foreign key");
  });

  it("merges identities across scopes during apply and honors an explicit member survivor", async () => {
    let selected: { a: string; b: string; keepId: string } | null = null;
    const { kernel, fixture } = kernelWith({
      linked: true,
      merge: (key) => (key === "ORD-SURVIVOR-OLD" ? selected : null),
    });
    await kernel.append(ctx.db, [charge("ORD-SURVIVOR-OLD", 100)]);
    await settle(kernel);
    await kernel.append(ctx.db, [charge("ORD-SURVIVOR-NEW", 200)]);
    await settle(kernel);
    const stored = await purchases(ctx.db);
    const older = stored.find((row) => row.orderRef === "ORD-SURVIVOR-OLD")!,
      newer = stored.find((row) => row.orderRef === "ORD-SURVIVOR-NEW")!;
    selected = { a: older.id, b: newer.id, keepId: newer.id };
    await kernel.append(ctx.db, [charge("ORD-SURVIVOR-OLD", 101)]);
    const result = await kernel.reconcileNow(ctx.db, [
      { kind: PURCHASE_SCOPE, key: "ORD-SURVIVOR-OLD" },
    ]);
    expect(result.filter((row) => row.error)).toEqual([]);
    selected = null;
    expect(
      (await purchases(ctx.db))
        .filter((row) => !row.deletedAt)
        .map((row) => row.id),
    ).toEqual([newer!.id]);
    await expect(
      kernel.merge(ctx.db, {
        target: fixture.purchaseWrites,
        a: older!.id,
        b: newer!.id,
        basis: "proof",
        keepId: newer!.id,
      }),
    ).rejects.toThrow("Only a member identity decision");
    const states = await repositoryQueries(ctx.db).execute<{
      stage: string;
      mergedIntoKey: string | null;
    }>(
      sql`SELECT stage,"mergedIntoKey" FROM "ScopeState" WHERE "scopeKind"=${PURCHASE_SCOPE} AND "scopeKey"='ORD-SURVIVOR-OLD'`,
    );
    expect(states.rows[0]).toMatchObject({
      stage: "ended",
      mergedIntoKey: "ORD-SURVIVOR-NEW",
    });
  });

  it("hands a merged record to the survivor's scope and ends the absorbed scope", async () => {
    const { kernel, fixture } = kernelWith();
    await kernel.append(ctx.db, [charge("ORD-M1", 100)]);
    await settle(kernel);
    await kernel.append(ctx.db, [charge("ORD-M2", 200)]);
    await settle(kernel);
    const [older, newer] = await purchases(ctx.db);
    // A reader of the absorbed scope's owned records, by scope rather than
    // record: its RecordKey now names the survivor.
    const ownerReader = await dependentScope(
      ctx.db,
      CATEGORY_SCOPE,
      scopeOwnerKey({ kind: PURCHASE_SCOPE, key: "ORD-M2" }),
    );

    const verdict = await kernel.merge(ctx.db, {
      target: fixture.purchaseWrites,
      a: newer!.id,
      b: older!.id,
      basis: "decision",
      actor: ctx.actor,
    });
    expect(verdict).toMatchObject({
      merged: true,
      keepId: older!.id,
      loserId: newer!.id,
    });
    expect(await ownerReader.dirty()).toBe(true);
    await ownerReader.release();
    await settle(kernel);
    // Evidence that still reaches the absorbed scope reruns the survivor; the
    // absorbed scope writes nothing again.
    await kernel.append(ctx.db, [charge("ORD-M2", 300, "stmt-ORD-M2-late")]);
    await settle(kernel);

    const live = (await purchases(ctx.db)).filter(
      (row) => row.deletedAt === null,
    );
    expect(
      live.map(({ id, orderRef, amountMinor }) => ({
        id,
        orderRef,
        amountMinor,
      })),
    ).toEqual([{ id: older!.id, orderRef: "ORD-M1", amountMinor: 200 }]);
    const states = await repositoryQueries(ctx.db).execute<{
      key: string;
      stage: string;
      into: string | null;
    }>(
      sql`SELECT "scopeKey" AS key, stage, "mergedIntoKey" AS into FROM "ScopeState"
        WHERE "scopeKind" = ${PURCHASE_SCOPE} ORDER BY "scopeKey"`,
    );
    expect(states.rows).toEqual([
      { key: "ORD-M1", stage: "waiting", into: null },
      { key: "ORD-M2", stage: "ended", into: "ORD-M1" },
    ]);
    const bindings = await repositoryQueries(ctx.db).execute<{
      eventKey: string;
    }>(sql`SELECT DISTINCT "eventKey" FROM "EvidenceBinding"`);
    expect(bindings.rows).toEqual([{ eventKey: "ORD-M1" }]);
  });

  it("keeps member-authored creations out of automatic merges", async () => {
    const { kernel, fixture } = kernelWith({ authored: true });
    await kernel.append(ctx.db, [charge("ORD-AUTHORED-1", 100)]);
    await settle(kernel);
    await kernel.append(ctx.db, [charge("ORD-AUTHORED-2", 100)]);
    await settle(kernel);
    const rows = await purchases(ctx.db);
    expect(rows).toHaveLength(2);
    expect(
      await kernel.merge(ctx.db, {
        target: fixture.purchaseWrites,
        a: rows[0]!.id,
        b: rows[1]!.id,
        basis: "proof",
      }),
    ).toEqual({ merged: false, reason: "not-minted" });
    expect(
      (await purchases(ctx.db)).filter((row) => !row.deletedAt),
    ).toHaveLength(2);
  });

  it("transfers linked records with a merged scope and retires children in foreign-key order", async () => {
    const { kernel, fixture } = kernelWith({ linked: true });
    await kernel.append(ctx.db, [charge("ORD-LINK-M1", 100)]);
    await settle(kernel);
    await kernel.append(ctx.db, [charge("ORD-LINK-M2", 100)]);
    await settle(kernel);
    const rows = await purchases(ctx.db);
    const verdict = await kernel.merge(ctx.db, {
      target: fixture.purchaseWrites,
      a: rows[0]!.id,
      b: rows[1]!.id,
      basis: "proof",
    });
    expect(verdict.merged).toBe(true);
    await settle(kernel);
    const live = (await purchases(ctx.db)).filter((row) => !row.deletedAt);
    const expenses = await repositoryQueries(ctx.db)
      .select()
      .from(fixtureExpense);
    const allocations = await repositoryQueries(ctx.db)
      .select()
      .from(fixtureAllocation);
    expect(live).toHaveLength(1);
    expect(expenses).toHaveLength(1);
    expect(allocations).toHaveLength(1);
    expect(expenses[0]?.purchaseId).toBe(live[0]?.id);
    expect(allocations[0]?.expenseId).toBe(expenses[0]?.id);
    const owned = await repositoryQueries(ctx.db)
      .select()
      .from(recordKey)
      .where(eq(recordKey.scopeKind, PURCHASE_SCOPE));
    expect(
      owned
        .filter((row) => row.entity !== PURCHASE_TABLE)
        .every((row) => row.scopeKey === live[0]?.orderRef),
    ).toBe(true);
  });

  it("keeps a veto in force after a later assignment is released", async () => {
    const { kernel } = kernelWith();
    await kernel.append(ctx.db, [
      charge("ORD-H", 1250),
      receipt("ORD-H", "Synthetic Grocer"),
    ]);
    await settle(kernel);
    const [booked] = await purchases(ctx.db);
    const subject = recordSubject(PURCHASE_TABLE, booked!.id);

    await kernel.decide(ctx.db, ctx.actor, [
      {
        channel: "veto",
        kind: "veto",
        subject,
        field: "category",
        value: "Groceries",
      },
      {
        channel: "assignment",
        kind: "set",
        subject,
        field: "category",
        value: "Dining",
      },
      { channel: "assignment", kind: "release", subject, field: "category" },
    ]);
    await settle(kernel);

    const [stored] = await purchases(ctx.db);
    expect(stored?.category).toBeNull();
  });

  it("skips empty Ask and Pass claim scans across multi-batch scope drains and resets when a scope enqueues an Ask", async () => {
    const ask = defineAsk({
      feature: "fixture.empty-class-ask",
      producer: "model",
      promptVersion: "1",
      input: z.object({ key: z.string() }),
      output: z.object({ ok: z.boolean() }),
      produce: async () => ({ output: { ok: true } }),
    });
    const pass = definePass({
      name: "fixture.empty-class-pass",
      run: async (_db, cursor) => ({ cursor, done: true }),
    });
    let enqueueAskOnKey: string | null = null;
    const reconciler = defineReconciler<string>({
      scope: "fixture.empty-class-scope",
      lane: "money",
      version: 1,
      reads: [],
      writes: [],
      asks: [ask],
      async load(_reads, keys) {
        return new Map(keys.map((key) => [key, key]));
      },
      reconcile(key, c) {
        if (enqueueAskOnKey === key) c.answer(ask, { key });
        return c.done();
      },
    });
    const kernel = createKernel([
      defineModule({
        name: "emptyClassSkip",
        reconcilers: [reconciler],
        asks: [ask],
        passes: [pass],
      }),
    ]);

    // Dirty 40 scopes (> SCOPE_BATCH = 32 -> 2 scope batches, 0 asks, 0 passes).
    await markDirty(repositoryQueries(ctx.db), kernel.registry, {
      keys: [],
      discovers: Array.from({ length: 40 }, (_, i) => ({
        kind: reconciler.scope,
        key: `syn-batch-${String(i).padStart(2, "0")}`,
      })),
      reason: "synthetic-batch",
    });

    const askModule = await import("./ask");
    const passModule = await import("./pass");
    const askSpy = vi.spyOn(askModule, "runQueuedAsks");
    const passSpy = vi.spyOn(passModule, "runOnePass");
    try {
      const drained = await kernel.run(ctx.db, { budgetMs: 10_000 });
      expect(drained).toEqual({ ran: 40, exhausted: false });
      // Round 0 discovers asksEmpty and passesEmpty; round 1 (second scope batch)
      // and round 2 (final empty scope batch) skip both Ask and Pass claim scans.
      expect(askSpy).toHaveBeenCalledTimes(1);
      expect(passSpy).toHaveBeenCalledTimes(1);

      askSpy.mockClear();
      passSpy.mockClear();

      // Now dirty 40 scopes where the final batch enqueues an Ask: asksEmpty must reset.
      enqueueAskOnKey = "syn-ask-39";
      await markDirty(repositoryQueries(ctx.db), kernel.registry, {
        keys: [],
        discovers: Array.from({ length: 40 }, (_, i) => ({
          kind: reconciler.scope,
          key: `syn-ask-${String(i).padStart(2, "0")}`,
        })),
        reason: "synthetic-batch-with-ask",
        routine: false,
      });
      const withAsk = await kernel.run(ctx.db, { budgetMs: 10_000 });
      expect(withAsk.exhausted).toBe(false);
      // The enqueued Ask ran in the same delivery and re-reconciled its scope.
      expect(withAsk.ran).toBe(42);
      expect(askSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally {
      askSpy.mockRestore();
      passSpy.mockRestore();
    }
  });

  it("retires legacy needs-you.decide Pass rows cleanly and drains Cubby drift checks inline", async () => {
    const q = repositoryQueries(ctx.db);
    await q.execute(sql`
      INSERT INTO "Pass" (name, key, cursor, "availableAt")
      VALUES ('needs-you.decide', ${"default"}, 'null'::jsonb, now())
    `);

    await kernelWith({ conserved: "amount" }).kernel.append(ctx.db, [
      charge("ORD-INLINE-DRIFT", 1500),
      receipt("ORD-INLINE-DRIFT", "Synthetic Grocer"),
    ]);
    await settle(kernelWith({ conserved: "amount" }).kernel);

    const next = kernelWith({
      purchaseVersion: 2,
      conserved: "amount",
    }).kernel;
    await sweep(next, "ORD-INLINE-DRIFT");
    await settle(next);

    // Money-conserving rewrite was approved directly by the runner without
    // scheduling any new needs-you.decide Pass, and the legacy row was
    // cancelled cleanly rather than marked as an unregistered failure.
    expect(
      (await purchases(ctx.db)).find(
        (row) => row.orderRef === "ORD-INLINE-DRIFT",
      )?.merchant,
    ).toBe("SYNTHETIC GROCER");
    const passes = (
      await q.execute<{
        name: string;
        cancelledAt: string | null;
        lastError: string | null;
      }>(sql`
        SELECT name, "cancelledAt"::text AS "cancelledAt", "lastError"
        FROM "Pass"
        WHERE name = 'needs-you.decide'
      `)
    ).rows;
    expect(passes).toHaveLength(1);
    expect(passes[0]?.cancelledAt).not.toBeNull();
    expect(passes[0]?.lastError).toBeNull();
  });
});
