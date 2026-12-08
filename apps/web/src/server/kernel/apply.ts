/**
 * Apply (ADR 0029 section 6). Loading and computing happen before the
 * transaction opens; the apply transaction takes the household write gate in
 * its first statement, then locks the scope's `ScopeDirty` row and writes
 * nothing for a scope whose `seq` moved since its claim: every input
 * mutation raises the `seq` of each scope its keys reach. A conflict spends
 * no attempt; after three in a row the scope runs locked: load, compute and
 * apply in one bounded transaction.
 */
import { sql } from "drizzle-orm";
import { z } from "zod";

import type { UnparsedError } from "~/lib/error-utils";
import type { Database } from "~/server/db/database";
import { orderedTextArrayParam } from "~/server/db/helpers/array-param";
import { PiCohortEvidenceWait } from "~/server/db/pi-write-context";
import {
  repositoryParentDatabase,
  repositoryQueries,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import {
  findPgError,
  isTransientConnectionError,
} from "~/server/errors/db-errors";
import {
  classifyWorkFailure,
  databaseBudgetExpired,
  type WorkFailure,
} from "~/server/kernel/failure";
import { decodeRows, int8 } from "~/server/kernel/sql-scalars";
import { WorkTargetError } from "~/server/kernel/work-errors";
import { call, leased, runEffect } from "~/server/lib/effect-runtime";
import { withTrace } from "~/server/observability/tracing";

import { applyBatch, applyOne } from "./apply-batch";
import {
  advanceSiblingFences,
  heldProposals,
  releaseClaims,
  settleBatchFailure,
  settleTransientBatch,
  siblingFences,
  type SiblingFences,
} from "./apply-planning";
import {
  admitApply,
  conflictOutcome,
  gateBusyAtAdmission,
  isConflict,
  KernelRefusal,
  outcome,
  publicationConflict,
  type ApplyGuard,
  type ApplyOptions,
  type PendingPublication,
  type Proposals,
} from "./apply-writes";
import {
  applyBackgroundStatementTimeout,
  LOCKED_RUN_AFTER_CONFLICTS,
  rawError,
  renewScopeClaims,
  type ClaimedScope,
} from "./claim";
import { computeBatch, type Computed } from "./compute";
import { withScopeWorkClass } from "./context";
import type { Outcome, Reconciler } from "./define";
import { markDirty } from "./dirty";
import {
  HOUSEHOLD_GATE_RETRY_MS,
  HouseholdWriteBusyError,
  requireGate,
  type WriteMode,
} from "./gate";
import { bindingFactKey, rowKey, scopeId } from "./keys";
import { visitsFollowUps } from "./publication-intent";
import { reconcilerGate, type KernelRegistry } from "./registry";
import { wakeAfterCommit } from "./wake";

export {
  KernelRefusal,
  publicationConflict,
  type ApplyGuard,
  type ApplyOptions,
};

/**
 * A scope whose record merged into another scope's survivor is Ended: it
 * writes nothing again and its runs become the survivor's, so evidence that
 * still reaches it dirties the survivor.
 */
async function redirectMergedScopes(
  db: Database,
  registry: KernelRegistry,
  reconciler: Reconciler,
  claimed: readonly ClaimedScope[],
  mode: WriteMode,
): Promise<Map<string, Outcome>> {
  const ended = new Map<string, Outcome>();
  if (!claimed.length) return ended;
  const rows = await repositoryQueries(db).execute<{
    key: string;
    into: string;
  }>(sql`
    SELECT "scopeKey" AS key, "mergedIntoKey" AS into FROM "ScopeState"
    WHERE "scopeKind" = ${reconciler.scope} AND "mergedIntoKey" IS NOT NULL
      AND "scopeKey" IN (SELECT value FROM jsonb_array_elements_text(${JSON.stringify(claimed.map((scope) => scope.key))}::jsonb))`);
  if (!rows.rows.length) return ended;
  const absorbed = rows.rows.map((row) =>
    claimed.find((entry) => entry.key === row.key)!,
  );
  try {
    await repositoryTransactionDatabase(db, async (tx) => {
      const q = repositoryQueries(tx);
      await applyBackgroundStatementTimeout(q);
      await markDirty(q, registry, {
        keys: [],
        discovers: rows.rows.map((row) => ({
          kind: reconciler.scope,
          key: row.into,
        })),
        memberDecided: absorbed.some((entry) => entry.memberDecided),
        reason: `merged:${reconciler.scope}`,
        routine: false,
      });
      await q.execute(sql`
        DELETE FROM "ScopeDirty" d USING unnest(${orderedTextArrayParam(absorbed.map((scope) => scope.kind))}, ${orderedTextArrayParam(absorbed.map((scope) => scope.key))}, ${orderedTextArrayParam(absorbed.map((scope) => scope.token))}) AS wanted(kind, key, token)
        WHERE d."scopeKind" = wanted.kind AND d."scopeKey" = wanted.key AND d."claimToken" = wanted.token::uuid`);
      for (const row of rows.rows)
        ended.set(
          row.key,
          outcome({ kind: reconciler.scope, key: row.key }, "clean"),
        );
      await wakeAfterCommit(tx);
    });
  } catch (error) {
    if (error instanceof HouseholdWriteBusyError && mode !== "member") {
      await releaseClaims(
        repositoryQueries(db),
        absorbed,
        "unlock",
        HOUSEHOLD_GATE_RETRY_MS,
      );
      for (const row of rows.rows)
        ended.set(
          row.key,
          outcome({ kind: reconciler.scope, key: row.key }, "conflict"),
        );
      return ended;
    }
    throw error;
  }
  return ended;
}

/**
 * Compute claimed scopes outside any transaction, then apply them. Scopes
 * past three conflicts run locked, one per transaction, until one finds the
 * gate busy.
 */
export async function runClaimedScopes(
  db: Database,
  registry: KernelRegistry,
  reconciler: Reconciler,
  claimedScopes: readonly ClaimedScope[],
  options: ApplyOptions & { mode: WriteMode; hideBaseline?: boolean },
): Promise<Outcome[]> {
  return runEffect(
    leased(
      20_000,
      call(() => renewScopeClaims(repositoryQueries(db), claimedScopes)),
      call(() =>
        withScopeWorkClass(
          options.mode === "background" && claimedScopes[0]?.routine === true,
          () => runHeldScopes(db, registry, reconciler, claimedScopes, options),
        ),
      ),
    ),
  );
}

function ordinaryVisit(options: ApplyOptions, claims: readonly ClaimedScope[]) {
  const visit = visitsFollowUps(options.intent);
  if (!visit) return undefined;
  return {
    followups: new Set(
      claims
        .filter(
          (claim) =>
            visit.passFollowUp ||
            claim.memberDecided ||
            claim.reason === "self-follow-up" ||
            claim.reason === "self-stored-answer-follow-up" ||
            (claim.reason === "stored-answer-follow-up" &&
              claim.kind !== "fields"),
        )
        .map((claim) => claim.key),
    ),
    writes: new Set(
      claims
        .filter(
          ({ reason }) =>
            reason === "decision" ||
            reason === "identity" ||
            reason === "merge" ||
            reason === "reference-repoint" ||
            reason?.startsWith("merged:") ||
            reason?.startsWith("write:") ||
            reason?.startsWith("output:"),
        )
        .map(({ key }) => key),
    ),
    storedAnswersOnly: new Set(
      claims
        .filter(
          ({ reason }) =>
            reason === "stored-answer-follow-up" ||
            reason === "self-stored-answer-follow-up",
        )
        .map((claim) => claim.key),
    ),
  };
}

async function runHeldScopes(
  db: Database,
  registry: KernelRegistry,
  reconciler: Reconciler,
  claimedScopes: readonly ClaimedScope[],
  options: ApplyOptions & { mode: WriteMode; hideBaseline?: boolean },
): Promise<Outcome[]> {
  const ended = await redirectMergedScopes(
    db,
    registry,
    reconciler,
    claimedScopes,
    options.mode,
  );
  const claimed = claimedScopes.filter((scope) => !ended.has(scope.key));
  const locked = claimed.filter(
    (scope) => scope.conflicts >= LOCKED_RUN_AFTER_CONFLICTS,
  );
  const loose = claimed.filter(
    (scope) => scope.conflicts < LOCKED_RUN_AFTER_CONFLICTS,
  );
  const outcomes: Outcome[] = [...ended.values()];
  // A busy gate ends the batch's locked runs: the rest would find it busy
  // too. Each released scope drops to one conflict short of the locked path,
  // so its next claim publishes in a batch whose bounded gate wait queues
  // behind the holder. A scope that still loses its race there returns to the
  // locked path on that conflict, so it gets a locked attempt at least every
  // other claim, and each one fails only while another apply holds the gate.
  const busy: ClaimedScope[] = [];
  for (const scope of locked) {
    const result = busy.length
      ? GATE_BUSY
      : await runLocked(db, registry, reconciler, scope, options);
    if (result === GATE_BUSY) busy.push(scope);
    else outcomes.push(result);
  }
  if (busy.length) {
    await releaseClaims(
      repositoryQueries(db),
      busy,
      "unlock",
      // A waiting member retries within its own deadline.
      options.mode === "background" ? HOUSEHOLD_GATE_RETRY_MS : 0,
    );
    outcomes.push(
      ...busy.map(({ kind, key }) => outcome({ kind, key }, "conflict")),
    );
  }
  if (!loose.length) return outcomes;
  const computed = await computeBatch(
    repositoryQueries(db),
    registry,
    reconciler,
    loose.map((scope) => ({ kind: scope.kind, key: scope.key })),
    {
      db,
      locked: false,
      hideBaseline: options.hideBaseline ?? false,
      visit: ordinaryVisit(options, loose),
    },
  );
  return [
    ...outcomes,
    ...(await applyComputed(
      db,
      registry,
      reconciler,
      computed,
      loose,
      options,
    )),
  ];
}

/** A locked run that never got the gate; its caller releases it. */
const GATE_BUSY = Symbol("gate busy");

// Leave room under the background deadline for fences, output writes and gate admission.
const BACKGROUND_PUBLICATION_WEIGHT = 10_000;

function backgroundPublicationPages(computed: readonly Computed[]) {
  const weights = computed.map(
    ({ keys, desired }) =>
      keys.size +
      16 *
        ((desired?.records.length ?? 0) +
          (desired?.patches.length ?? 0) +
          (desired?.retired.length ?? 0) +
          (desired?.attachments?.length ?? 0) +
          (desired?.merges.length ?? 0) +
          (desired?.bindings.length ?? 0)),
  );
  if (
    weights.reduce((total, weight) => total + weight, 0) <=
    BACKGROUND_PUBLICATION_WEIGHT
  )
    return [];

  const parents = computed.map((_, index) => index);
  const rootOf = (index: number) => {
    while (parents[index] !== index) index = parents[index]!;
    return index;
  };
  const ownerByOutput = new Map<string, number>();
  const touch = (index: number, key: string) => {
    const previous = ownerByOutput.get(key);
    if (previous === undefined) ownerByOutput.set(key, index);
    else parents[rootOf(index)] = rootOf(previous);
  };
  for (const [
    index,
    { desired, owned, storedBindings },
  ] of computed.entries()) {
    if (!desired) continue;
    // A shared creation or attachment can be referenced by several scopes.
    for (const row of [
      ...desired.records,
      ...desired.patches,
      ...(desired.attachments ?? []),
    ])
      touch(index, rowKey(row.target.name, row.id));
    for (const row of owned)
      touch(index, rowKey(row.target.name, row.entityId));
    for (const entry of desired.merges) {
      touch(index, rowKey(entry.target.name, entry.survivor));
      touch(index, rowKey(entry.target.name, entry.absorbed));
    }
    for (const binding of [...storedBindings, ...desired.bindings])
      touch(index, bindingFactKey(binding.fact));
  }

  const components = new Map<number, number[]>();
  for (const index of computed.keys()) {
    const root = rootOf(index);
    const component = components.get(root) ?? [];
    component.push(index);
    components.set(root, component);
  }
  const pages: number[][] = [];
  let page: number[] = [];
  let weight = 0;
  for (const component of components.values()) {
    const next = component.reduce((total, index) => total + weights[index]!, 0);
    if (page.length && weight + next > BACKGROUND_PUBLICATION_WEIGHT) {
      pages.push(page);
      page = [];
      weight = 0;
    }
    page.push(...component);
    weight += next;
  }
  if (page.length) pages.push(page);
  return pages.length > 1 ? pages : [];
}

/**
 * Apply one coherent, bounded batch under one write gate and revision fence.
 * `claimed[i]` is `computed[i]`'s claim.
 */
export async function applyComputed(
  db: Database,
  registry: KernelRegistry,
  reconciler: Reconciler,
  computed: readonly Computed[],
  claimed: readonly ClaimedScope[],
  options: ApplyOptions & { mode: WriteMode; proposals?: Proposals },
): Promise<Outcome[]> {
  if (!computed.length) return [];
  const proposals =
    options.proposals ??
    (await heldProposals(db, registry, reconciler, computed, options));
  const pending = computed.map((item, index) => ({
    computed: item,
    claim: claimed[index]!,
  }));
  const pageIndexes =
    options.mode === "background" && !repositoryParentDatabase(db)
      ? backgroundPublicationPages(computed)
      : [];
  if (!pageIndexes.length)
    return applyPage(db, registry, reconciler, pending, [], options, proposals);

  const pages = pageIndexes.map((page) => page.map((index) => pending[index]!));
  const outcomes = new Map<string, Outcome>();
  let transient: { cause: UnparsedError } | undefined;
  for (const [index, page] of pages.entries()) {
    const results = transient
      ? await settleTransientBatch(
          repositoryQueries(db),
          reconciler,
          page.map(({ claim }) => claim),
          transient.cause,
        )
      : await applyPage(
          db,
          registry,
          reconciler,
          page,
          pages.slice(index + 1).flat(),
          options,
          proposals,
        );
    for (const result of results) {
      outcomes.set(scopeId(result.scope), result);
      if (
        result.status === "failed" &&
        classifyWorkFailure(result.cause).kind === "transient"
      )
        transient = { cause: result.cause };
    }
  }
  return computed.map((item) => outcomes.get(scopeId(item.scope))!);
}

/**
 * The transaction budget of a background or queued publication (matching
 * `gate.ts`'s `TRANSACTION_TIMEOUT_MS`). PostgreSQL ends such a transaction at
 * this deadline; no healthy one outlives it.
 */
const BACKGROUND_PUBLICATION_BUDGET_MS = 25_000;

/**
 * A publication transaction PostgreSQL ended at its budget. Behind a pooler
 * the expiry often arrives as a dropped connection (08006 or a code-less
 * driver drop) rather than 25P04, so a background publication that lost its
 * connection only after its whole budget elapsed is treated as an expiry too.
 * Retrying the same work at the same budget fails the same way: unlike a
 * network blip, it must not be retried forever without spending attempts.
 */
const publicationBudgetExpired = (
  error: UnparsedError,
  mode: WriteMode,
  heldMs: number | undefined,
) =>
  databaseBudgetExpired(error) ||
  (mode !== "member" &&
    heldMs !== undefined &&
    heldMs >= BACKGROUND_PUBLICATION_BUDGET_MS &&
    isTransientConnectionError(error));

async function applyPage(
  db: Database,
  registry: KernelRegistry,
  reconciler: Reconciler,
  page: readonly PendingPublication[],
  siblings: readonly PendingPublication[],
  options: ApplyOptions & { mode: WriteMode },
  proposals: Proposals,
): Promise<Outcome[]> {
  const computed = page.map((item) => item.computed);
  const claimed = page.map((item) => item.claim);
  let before: SiblingFences | undefined;
  let after: SiblingFences | undefined;
  let began: number | undefined;
  try {
    const results = await repositoryTransactionDatabase(db, async (tx) => {
      began ??= performance.now();
      const q = repositoryQueries(tx);
      const lane = reconcilerGate(reconciler);
      await admitApply(q, {
        lane,
        mode: options.mode,
      });
      if (siblings.length) before = await siblingFences(q, siblings, lane);
      try {
        return await repositoryTransactionDatabase(tx, (nested) =>
          applyBatch(
            nested,
            registry,
            page,
            options,
            proposals,
            siblings.length
              ? async () => {
                  after = await siblingFences(
                    repositoryQueries(nested),
                    siblings,
                    lane,
                  );
                }
              : undefined,
          ),
        );
      } catch (error) {
        if (!isConflict(error)) throw error;
        after = undefined;
        await releaseClaims(q, claimed, "conflict");
        return computed.map((item) => conflictOutcome(item.scope, error));
      }
    });
    if (before && after) advanceSiblingFences(siblings, before, after);
    return results;
  } catch (error) {
    if (error instanceof PiCohortEvidenceWait) throw error;
    if (gateBusyAtAdmission(error)) {
      await releaseClaims(repositoryQueries(db), claimed, "busy");
      return computed.map((item) => conflictOutcome(item.scope, error));
    }
    if (isConflict(error)) {
      await releaseClaims(repositoryQueries(db), claimed, "conflict");
      return computed.map((item) => conflictOutcome(item.scope, error));
    }
    const classified = classifyWorkFailure(error, { publication: true });
    // An expired budget is the page's own size or cost, not the network: a
    // page splits so each scope publishes in its own budget, and a lone scope
    // spends an attempt (and its error names the budget) instead of settling
    // as transient, which would also short-circuit every later page.
    const expired =
      classified.kind === "transient" &&
      repositoryParentDatabase(db) === undefined &&
      publicationBudgetExpired(
        error,
        options.mode,
        began === undefined ? undefined : performance.now() - began,
      );
    // A background page that lost its connection before its budget elapsed
    // splits too: one scope's publication can exhaust the database (memory,
    // a dependents resolution) and drop the session without naming a budget.
    // Settling the whole page transient would retry the same page together
    // forever; alone, each scope publishes or fails on its own.
    const lostPage =
      !expired &&
      classified.kind === "transient" &&
      computed.length > 1 &&
      options.mode !== "member" &&
      repositoryParentDatabase(db) === undefined &&
      findPgError(error)?.code !== "58000" &&
      isTransientConnectionError(error);
    const failure: WorkFailure =
      expired || lostPage ? { kind: "isolated" } : classified;
    if (
      computed.length > 1 &&
      (failure.kind === "isolated" || failure.kind === "failed")
    ) {
      const isolated: Outcome[] = [];
      for (let i = 0; i < computed.length; i++)
        isolated.push(
          ...(await applyPage(
            db,
            registry,
            reconciler,
            [page[i]!],
            siblings,
            options,
            proposals,
          )),
        );
      return isolated;
    }
    const surfaced = expired
      ? new WorkTargetError(
          "Publication exceeded its transaction write budget",
          { cause: error },
        )
      : failure.kind === "failed" || failure.kind === "isolated"
        ? new WorkTargetError(rawError(error), { cause: error })
        : error;
    return settleBatchFailure(db, reconciler, claimed, surfaced, options.mode);
  }
}

/**
 * The fallback after three conflicts: take the gate, read the scope's `seq`
 * behind it, then load, compute and apply against that `seq`, all in one
 * bounded transaction. Every statement after the `seq` read sees each
 * mutation committed before it, and a later one raises the `seq` the apply
 * fences on. Producer calls never happen here: a missing answer is filed as
 * an ask.
 */
async function runLocked(
  db: Database,
  registry: KernelRegistry,
  reconciler: Reconciler,
  claimed: ClaimedScope,
  options: ApplyOptions & { mode: WriteMode; hideBaseline?: boolean },
): Promise<Outcome | typeof GATE_BUSY> {
  const scope = { kind: claimed.kind, key: claimed.key };
  const [prepared] = await computeBatch(
    repositoryQueries(db),
    registry,
    reconciler,
    [scope],
    {
      db,
      locked: false,
      hideBaseline: options.hideBaseline ?? false,
      visit: ordinaryVisit(options, [claimed]),
    },
  );
  const proposals = await heldProposals(
    db,
    registry,
    reconciler,
    [prepared!],
    options,
  );
  try {
    const traced = await withTrace(
      "kernel.scope.locked_retry",
      async (span) => {
        span.setAttribute("kernel.scope.kind", scope.kind);
        span.setAttribute("kernel.scope.mode", options.mode);
        let phase = "begin";
        let started = performance.now();
        const advance = (next: string) => {
          const now = performance.now();
          span.setAttribute(`kernel.scope.phase.${phase}_ms`, now - started);
          phase = next;
          started = now;
        };
        try {
          const result = await repositoryTransactionDatabase(db, async (tx) => {
            const q = repositoryQueries(tx);
            const lane = reconcilerGate(reconciler);
            advance("gate");
            await admitApply(q, {
              lane,
              mode: options.mode,
              nonblockingGate: options.mode === "background",
            });
            advance("seq");
            await requireGate(q, lane);
            const [current] = decodeRows(
              await q.execute(
                sql`SELECT seq FROM "ScopeDirty" WHERE "scopeKind"=${scope.kind} AND "scopeKey"=${scope.key}`,
              ),
              z.object({ seq: int8 }),
            );
            advance("compute");
            const [computed] = await computeBatch(
              q,
              registry,
              reconciler,
              [scope],
              {
                db: tx,
                locked: true,
                visit: ordinaryVisit(options, [claimed]),
                hideBaseline: options.hideBaseline ?? false,
              },
            );
            if (computed!.error !== null) throw computed!.error;
            advance("publish");
            const result = await applyOne(
              tx,
              registry,
              computed!,
              { ...claimed, seq: current?.seq ?? claimed.seq },
              options,
              proposals,
            );
            advance("commit");
            return result;
          });
          span.setAttribute("kernel.scope.outcome", result.status);
          return { result };
        } catch (error) {
          span.setAttribute("kernel.scope.failure_phase", phase);
          span.setAttribute(
            "kernel.scope.outcome",
            gateBusyAtAdmission(error)
              ? "gate_busy"
              : isConflict(error)
                ? "conflict"
                : "error",
          );
          const code = findPgError(error)?.code;
          if (code) span.setAttribute("kernel.scope.sqlstate", code);
          // Keep errors handled by the retry path out of the span's raw payload.
          return { error };
        } finally {
          advance("finished");
        }
      },
    );
    if ("error" in traced) throw traced.error;
    return traced.result;
  } catch (error) {
    if (gateBusyAtAdmission(error)) return GATE_BUSY;
    if (isConflict(error) || error instanceof HouseholdWriteBusyError) {
      // A busy error raised after admission retries this one scope after
      // other applies, counted as the lost race it is.
      await releaseClaims(
        repositoryQueries(db),
        [claimed],
        "conflict",
        error instanceof HouseholdWriteBusyError ? HOUSEHOLD_GATE_RETRY_MS : 0,
      );
      return conflictOutcome(scope, error);
    }
    const [failed] = await settleBatchFailure(
      db,
      reconciler,
      [claimed],
      error,
      options.mode,
    );
    return failed!;
  }
}
