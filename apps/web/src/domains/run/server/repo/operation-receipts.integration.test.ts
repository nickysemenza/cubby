import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { run as runTable, runOperation } from "~/server/db/schema";

import { ensureRun } from "./ensure-run";
import { executeAtomicOperation, executeLeasedOperation } from "./operation";
import {
  claimOperation,
  completeOperation,
  failOperation,
  readOperation,
  reclaimOperation,
} from "./run-operation";

const resultSchema = z.object({ outcome: z.string() });

function deferred<T = void>() {
  let resolveDeferred!: (value: T | PromiseLike<T>) => void;
  let rejectDeferred!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    resolveDeferred = resolve;
    rejectDeferred = reject;
  });
  return { promise, resolve: resolveDeferred, reject: rejectDeferred };
}

describe("RunOperation receipt hardening", () => {
  const ctx = withTestDb();

  const createRun = () =>
    ensureRun(ctx.db, ctx.actor, {
      purpose: "ai_suggest",
      trigger: "manual",
    });

  const stored = async (
    runId: typeof runOperation.$inferSelect.runId,
    operationId: string,
  ) => {
    const [row] = await getDb(ctx.db)
      .select()
      .from(runOperation)
      .where(
        and(
          eq(runOperation.runId, runId),
          eq(runOperation.operationId, operationId),
        ),
      );
    return row;
  };

  it("replays exact completed receipts without re-running work", async () => {
    const runId = await createRun();
    const payload = { item: "synthetic-a", count: 2 };

    let leasedCalls = 0;
    const leasedInput = {
      runId,
      operationId: "receipt:leased-replay",
      kind: "leased_step",
      payload,
    };
    const leasedFirst = await executeLeasedOperation(
      ctx.db,
      leasedInput,
      async () => {
        leasedCalls += 1;
        return { outcome: "leased-original" };
      },
    );
    const leasedReplay = await executeLeasedOperation(
      ctx.db,
      leasedInput,
      async () => {
        leasedCalls += 1;
        return { outcome: "leased-duplicate" };
      },
    );
    expect(leasedFirst).toEqual({ outcome: "leased-original" });
    expect(leasedReplay).toEqual({ outcome: "leased-original" });
    expect(leasedCalls).toBe(1);

    let atomicCalls = 0;
    const runAtomic = () =>
      executeAtomicOperation(
        ctx.db,
        {
          runId,
          operationId: "receipt:atomic-replay",
          kind: "atomic_step",
          payload,
          subject: "Atomic step",
        },
        (ledger) =>
          withTransactionDatabase(ctx.db, async (txDb) => {
            const tx = getDb(txDb);
            const replayed = await ledger.replay(tx, resultSchema, {
              forUpdate: true,
            });
            if (replayed) return replayed;
            await ledger.start(tx);
            atomicCalls += 1;
            const output = { outcome: `atomic-${atomicCalls}` };
            await ledger.complete(tx, output);
            return output;
          }),
      );

    expect(await runAtomic()).toEqual({ outcome: "atomic-1" });
    expect(await runAtomic()).toEqual({ outcome: "atomic-1" });
    expect(atomicCalls).toBe(1);
  });

  it("rejects cross-kind replay with an identical payload and refuses cross-kind failed takeover", async () => {
    const runId = await createRun();
    const payload = { shared: "identical-payload", version: 1 };

    // 1. Leased completed row replayed under a different kind with identical payload.
    await executeLeasedOperation(
      ctx.db,
      {
        runId,
        operationId: "receipt:cross-kind-leased",
        kind: "kind_alpha",
        payload,
      },
      async () => ({ outcome: "alpha-result" }),
    );
    let leasedWrongKindCalls = 0;
    await expect(
      executeLeasedOperation(
        ctx.db,
        {
          runId,
          operationId: "receipt:cross-kind-leased",
          kind: "kind_beta",
          payload,
        },
        async () => {
          leasedWrongKindCalls += 1;
          return { outcome: "beta-result" };
        },
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      reason: "RUN_OPERATION_REPLAY_CONFLICT",
    });
    expect(leasedWrongKindCalls).toBe(0);

    // 2. Atomic completed row replayed under a different kind with identical payload.
    await executeAtomicOperation(
      ctx.db,
      {
        runId,
        operationId: "receipt:cross-kind-atomic",
        kind: "atomic_alpha",
        payload,
        subject: "Alpha",
      },
      (ledger) =>
        withTransactionDatabase(ctx.db, async (txDb) => {
          const tx = getDb(txDb);
          await ledger.complete(tx, { outcome: "atomic-alpha" });
          return { outcome: "atomic-alpha" };
        }),
    );
    let atomicWrongKindCalls = 0;
    await expect(
      executeAtomicOperation(
        ctx.db,
        {
          runId,
          operationId: "receipt:cross-kind-atomic",
          kind: "atomic_beta",
          payload,
          subject: "Beta",
        },
        (ledger) =>
          withTransactionDatabase(ctx.db, async (txDb) => {
            const tx = getDb(txDb);
            const replayed = await ledger.replay(tx, resultSchema);
            if (replayed) return replayed;
            atomicWrongKindCalls += 1;
            return { outcome: "atomic-beta" };
          }),
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      reason: "RUN_OPERATION_REPLAY_CONFLICT",
    });
    expect(atomicWrongKindCalls).toBe(0);

    // 3. Failed leased row cannot be taken over by a different kind even when
    // retryFailedWithChangedInput opts in.
    await expect(
      executeLeasedOperation(
        ctx.db,
        {
          runId,
          operationId: "receipt:cross-kind-failed",
          kind: "kind_alpha",
          payload,
        },
        async () => {
          throw new Error("synthetic alpha failure");
        },
      ),
    ).rejects.toThrow("synthetic alpha failure");
    const failedBefore = await stored(runId, "receipt:cross-kind-failed");

    let takeoverChecks = 0;
    await expect(
      executeLeasedOperation(
        ctx.db,
        {
          runId,
          operationId: "receipt:cross-kind-failed",
          kind: "kind_beta",
          payload: { shared: "changed-payload", version: 2 },
          retryFailedWithChangedInput: async () => {
            takeoverChecks += 1;
            return true;
          },
        },
        async () => ({ outcome: "should-not-run" }),
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      reason: "RUN_OPERATION_REPLAY_CONFLICT",
    });
    expect(takeoverChecks).toBe(0);
    expect(await stored(runId, "receipt:cross-kind-failed")).toEqual(
      failedBefore,
    );
  });

  it("rejects same-kind replay with a different payload", async () => {
    const runId = await createRun();

    await executeLeasedOperation(
      ctx.db,
      {
        runId,
        operationId: "receipt:same-kind-leased-conflict",
        kind: "same_kind",
        payload: { step: 1 },
      },
      async () => ({ outcome: "first" }),
    );
    await expect(
      executeLeasedOperation(
        ctx.db,
        {
          runId,
          operationId: "receipt:same-kind-leased-conflict",
          kind: "same_kind",
          payload: { step: 2 },
        },
        async () => ({ outcome: "second" }),
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      reason: "RUN_OPERATION_REPLAY_CONFLICT",
    });

    await executeAtomicOperation(
      ctx.db,
      {
        runId,
        operationId: "receipt:same-kind-atomic-conflict",
        kind: "same_atomic_kind",
        payload: { step: 1 },
        subject: "Same atomic",
      },
      (ledger) =>
        withTransactionDatabase(ctx.db, async (txDb) => {
          const tx = getDb(txDb);
          await ledger.complete(tx, { outcome: "first" });
          return { outcome: "first" };
        }),
    );
    await expect(
      executeAtomicOperation(
        ctx.db,
        {
          runId,
          operationId: "receipt:same-kind-atomic-conflict",
          kind: "same_atomic_kind",
          payload: { step: 2 },
          subject: "Same atomic",
        },
        (ledger) =>
          withTransactionDatabase(ctx.db, async (txDb) =>
            ledger.replay(getDb(txDb), resultSchema),
          ),
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      reason: "RUN_OPERATION_REPLAY_CONFLICT",
    });
  });

  it("fences stale completion and stale failure after another attempt reclaims an expired lease", async () => {
    const runId = await createRun();
    const baseNow = Date.now();
    let virtualNow = baseNow;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => virtualNow);

    try {
      // Case A: Attempt 1 stalls past LEASE_MS, Attempt 2 reclaims, Attempt 1
      // tries to complete with a stale result, then Attempt 2 completes cleanly.
      const completeInput = {
        runId,
        operationId: "receipt:expired-lease-complete",
        kind: "leased_work",
        payload: { batch: "complete-race" },
      };
      const attempt1Entered = deferred();
      const attempt1Release = deferred();
      const attempt2Entered = deferred();
      const attempt2Release = deferred();

      const attempt1 = executeLeasedOperation(
        ctx.db,
        completeInput,
        async () => {
          attempt1Entered.resolve();
          await attempt1Release.promise;
          return { winner: "stale-attempt-1" };
        },
      );
      await attempt1Entered.promise;
      const lease1Row = await stored(runId, completeInput.operationId);
      expect(lease1Row?.state).toBe("started");

      // Advance clock past the 5-minute lease window without mutating the DB row.
      virtualNow = baseNow + 6 * 60_000;

      const attempt2 = executeLeasedOperation(
        ctx.db,
        completeInput,
        async () => {
          attempt2Entered.resolve();
          await attempt2Release.promise;
          return { winner: "attempt-2" };
        },
      );
      await attempt2Entered.promise;
      const lease2Row = await stored(runId, completeInput.operationId);
      expect(lease2Row?.state).toBe("started");
      expect(lease2Row?.updatedAt.getTime()).toBeGreaterThan(
        lease1Row!.updatedAt.getTime(),
      );

      // Attempt 1 finishes while Attempt 2 owns the live lease: Attempt 1 must
      // fail on lost lease and leave Attempt 2's live lease completely untouched.
      attempt1Release.resolve();
      await expect(attempt1).rejects.toThrow(/reclaimed/i);
      const afterStaleComplete = await stored(runId, completeInput.operationId);
      expect(afterStaleComplete).toMatchObject({
        state: "started",
        result: null,
        error: null,
        updatedAt: lease2Row?.updatedAt,
      });

      // Attempt 2 finishes and commits its result.
      attempt2Release.resolve();
      await expect(attempt2).resolves.toEqual({ winner: "attempt-2" });
      expect(await stored(runId, completeInput.operationId)).toMatchObject({
        state: "completed",
        result: { winner: "attempt-2" },
        error: null,
      });

      // Case B: Attempt 1 stalls past LEASE_MS, Attempt 2 reclaims, Attempt 1
      // throws an error; Attempt 1's failOperation must not clobber Attempt 2.
      const failInput = {
        runId,
        operationId: "receipt:expired-lease-fail",
        kind: "leased_work",
        payload: { batch: "fail-race" },
      };
      const fail1Entered = deferred();
      const fail1Release = deferred();
      const fail2Entered = deferred();
      const fail2Release = deferred();

      const failingAttempt1 = executeLeasedOperation(
        ctx.db,
        failInput,
        async () => {
          fail1Entered.resolve();
          await fail1Release.promise;
          throw new Error("stale attempt 1 crashed");
        },
      );
      await fail1Entered.promise;

      virtualNow += 6 * 60_000;

      const survivingAttempt2 = executeLeasedOperation(
        ctx.db,
        failInput,
        async () => {
          fail2Entered.resolve();
          await fail2Release.promise;
          return { winner: "attempt-2-survived" };
        },
      );
      await fail2Entered.promise;
      const liveLease2 = await stored(runId, failInput.operationId);

      fail1Release.resolve();
      await expect(failingAttempt1).rejects.toThrow("stale attempt 1 crashed");
      expect(await stored(runId, failInput.operationId)).toMatchObject({
        state: "started",
        result: null,
        error: null,
        updatedAt: liveLease2?.updatedAt,
      });

      fail2Release.resolve();
      await expect(survivingAttempt2).resolves.toEqual({
        winner: "attempt-2-survived",
      });
      expect(await stored(runId, failInput.operationId)).toMatchObject({
        state: "completed",
        result: { winner: "attempt-2-survived" },
        error: null,
      });

      // Case C: Same-millisecond reclaim guarantees a strictly distinct lease
      // timestamp so the prior lease owner cannot match the reclaimed row.
      const database = getDb(ctx.db);
      const key = { runId, operationId: "receipt:same-ms-reclaim" };
      const fingerprint = await sha256Hex(JSON.stringify({ sameMs: true }));
      const leaseA = await claimOperation(database, {
        ...key,
        kind: "leased_work",
        inputFingerprint: fingerprint,
      });
      expect(leaseA).toBeInstanceOf(Date);
      const readBefore = await readOperation(database, key);
      expect(readBefore).toBeDefined();

      // Keep virtualNow equal to readBefore.updatedAt so Date.now() collides.
      virtualNow = readBefore!.updatedAt.getTime();
      const leaseB = await reclaimOperation(database, key, {
        read: readBefore!,
        inputFingerprint: fingerprint,
      });
      expect(leaseB).toBeInstanceOf(Date);
      expect(leaseB!.getTime()).toBeGreaterThan(leaseA!.getTime());

      // Stale leaseA cannot complete or fail leaseB; leaseB completes cleanly.
      expect(
        await completeOperation(
          database,
          key,
          { winner: "stale-A" },
          fingerprint,
          leaseA!,
        ),
      ).toBe(false);
      expect(
        await failOperation(
          database,
          key,
          "stale error A",
          undefined,
          fingerprint,
          leaseA!,
        ),
      ).toBe(false);
      expect(
        await completeOperation(
          database,
          key,
          { winner: "fresh-B" },
          fingerprint,
          leaseB!,
        ),
      ).toBe(true);
      expect(await stored(runId, key.operationId)).toMatchObject({
        state: "completed",
        result: { winner: "fresh-B" },
      });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("refuses stale completion and reclaim after a Run is retired", async () => {
    const runId = await createRun();
    const database = getDb(ctx.db);
    const key = { runId, operationId: "receipt:retired-fence" };
    const fingerprint = await sha256Hex(JSON.stringify({ retired: true }));

    const leaseAt = await claimOperation(database, {
      ...key,
      kind: "leased_work",
      inputFingerprint: fingerprint,
    });
    expect(leaseAt).toBeInstanceOf(Date);
    const readBeforeRetire = await readOperation(database, key);
    expect(readBeforeRetire).toBeDefined();

    await database
      .update(runTable)
      .set({ retiredAt: new Date() })
      .where(eq(runTable.id, runId));

    // Stale completion with previously acquired lease is refused.
    await expect(
      completeOperation(
        database,
        key,
        { outcome: "late-write" },
        fingerprint,
        leaseAt!,
      ),
    ).rejects.toThrow(/retired/i);

    // Reclaim with an already-read row is refused once the Run is retired.
    await expect(
      reclaimOperation(database, key, {
        read: readBeforeRetire!,
        inputFingerprint: fingerprint,
      }),
    ).rejects.toThrow(/retired/i);

    // Late failure does not mutate the retired Run's receipt row.
    expect(
      await failOperation(
        database,
        key,
        "late failure",
        undefined,
        fingerprint,
        leaseAt!,
      ),
    ).toBe(false);

    // Retry via executeLeasedOperation is refused without running work.
    let retryCalls = 0;
    await expect(
      executeLeasedOperation(
        ctx.db,
        {
          runId,
          operationId: key.operationId,
          kind: "leased_work",
          payload: { retired: true },
        },
        async () => {
          retryCalls += 1;
          return { outcome: "renewed-authority" };
        },
      ),
    ).rejects.toThrow(/retired/i);
    expect(retryCalls).toBe(0);

    expect(await stored(runId, key.operationId)).toMatchObject({
      state: "started",
      result: null,
      error: null,
      updatedAt: leaseAt,
    });
  });
});
