import { type ActorContext, systemActor } from "@cubby/schemas/context";
/**
 * The kernel runner (ADR 0029 section 7): drains dirty scopes in batches,
 * kinds taking turns in claim order; runs queued asks; runs due passes; and
 * expires lapsed ask claims. Queue permits and daytime checks wake it.
 * A delivery offers the earliest eligible deadline for each work class.
 */
import { kernelLane } from "@cubby/schemas/kernel/machinery";
import { sleep } from "@cubby/shared/retry";
import { createLogger } from "@cubby/worker-tracing";
import { sql } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import {
  repositoryParentDatabase,
  repositoryQueries,
} from "~/server/db/repository-access.boundary";
import { withTrace } from "~/server/observability/tracing";

import { runClaimedScopes } from "./apply";
import { expireAsks, runQueuedAsks } from "./ask";
import { ASK_OUTCOME_FIELD, askSubject, readAskRetryWork } from "./ask-gap";
import {
  collectAskRetryPublications,
  publishOwedAskRetries,
} from "./ask-retry-publication";
import {
  claimScopeBatch,
  claimScopes,
  rawError,
  scopeClaimOrder,
  stopUnregisteredWork,
  type ClaimedScope,
} from "./claim";
import {
  inExplicitDrain,
  kernelSliceDeadline,
  kernelSliceExpired,
  withKernelRoundActivity,
  withWorkContext,
} from "./context";
import { decide } from "./decide";
import { drainCubbyDriftChecks } from "./drift";
import { householdWrite } from "./gate";

export { nextWakeSql as kernelNextSql } from "./claim";
import type { Outcome, ScopeRef } from "./define";
import { markDirty } from "./dirty";
import { runOnePass, withPassPageTransaction } from "./pass";
import type { KernelRegistry } from "./registry";
import { wakeAfterCommit, wakeAtDeadline, wakeClaimRecovery } from "./wake";

export const KERNEL_SLICE_MS = 20_000;
const SCOPE_BATCH = 32;
const ASK_BATCH = 4;
const RETRY_READ_STATEMENT_MS = 1_500;
const RETRY_READ_TRANSACTION_MS = 2_000;
const RETRY_READ_BACKOFF_MS = 30_000;
const log = createLogger("kernel.ask-retry");
/** Where each isolate's next scope batch starts in the claim order. */
const nextKind = new WeakMap<KernelRegistry, number>();

/**
 * One dirty-scope batch. Kinds take turns in claim order across both lanes,
 * continuing after the kind served last, so a kind or lane that never empties
 * cannot hold the others back. A new isolate starts at a random kind: the
 * budget cuts invocations short, and a fixed start would favour its kind.
 */
async function runScopeBatch(
  db: Database,
  registry: KernelRegistry,
): Promise<{
  ran: number;
  charged: boolean;
  enqueuedAsks: boolean;
  startedPass: boolean;
  queuedDrifts: boolean;
}> {
  const order = scopeClaimOrder(registry);
  const start =
    nextKind.get(registry) ?? Math.floor(Math.random() * order.length);
  let chargedKind: string | undefined;
  const claimed = await claimScopeBatch(
    repositoryQueries(db),
    [...order.slice(start), ...order.slice(0, start)],
    SCOPE_BATCH,
    undefined,
    {
      onLapse: (kind) => {
        chargedKind = kind;
      },
    },
  );
  const kind = claimed[0]?.kind ?? chargedKind;
  if (!kind)
    return {
      ran: 0,
      charged: false,
      enqueuedAsks: false,
      startedPass: false,
      queuedDrifts: false,
    };
  const served = order.findIndex((reconciler) => reconciler.scope === kind);
  nextKind.set(registry, (served + 1) % order.length);
  if (!claimed.length)
    return {
      ran: 0,
      charged: true,
      enqueuedAsks: false,
      startedPass: false,
      queuedDrifts: false,
    };
  const activity = { asks: false, passes: false, drifts: false };
  await withKernelRoundActivity(activity, () =>
    runClaimedScopes(db, registry, order[served]!, claimed, {
      releaseBaseline: false,
      mode: "background",
    }),
  );
  return {
    ran: claimed.length,
    charged: chargedKind !== undefined,
    enqueuedAsks: activity.asks,
    startedPass: activity.passes,
    queuedDrifts: activity.drifts,
  };
}

/**
 * How a runner invocation ended: `ran` counts scopes, asks and pass pages;
 * `exhausted` means the budget ended it, not an empty round.
 */
export type KernelRun = { ran: number; exhausted: boolean };

/** One automatic retry for each stuck Ask the read offers, rechecked under the gate. */
async function admitAutomaticRetries(db: Database, registry: KernelRegistry) {
  const { automatic } = await withPassPageTransaction(
    db,
    (tx) => readAskRetryWork(tx, registry, undefined),
    undefined,
    RETRY_READ_STATEMENT_MS,
    RETRY_READ_TRANSACTION_MS,
  );
  if (!automatic.length) return 0;
  return householdWrite(
    db,
    async (tx) => {
      const current = (await readAskRetryWork(tx, registry, undefined))
        .automatic;
      if (!current.length) return 0;
      await decide(
        tx,
        registry,
        systemActor(),
        current.map(({ inputHash }) => ({
          channel: "assignment",
          kind: "set",
          subject: askSubject(inputHash),
          field: ASK_OUTCOME_FIELD,
          value: "retry",
        })),
      );
      return current.length;
    },
    { mode: "background" },
  );
}

async function attemptAskRetries<T>(db: Database, work: () => Promise<T>) {
  try {
    return await work();
  } catch (error) {
    log.error("Ask retry work deferred", { error: rawError(error) });
    await wakeAtDeadline(
      db,
      new Date(Date.now() + RETRY_READ_BACKOFF_MS),
      "kernel.ask-retry",
    ).catch((wakeError: unknown) =>
      log.error("Ask retry wake unavailable", {
        error: rawError(wakeError),
      }),
    );
    return null;
  }
}

/** Run kernel work until a round finds nothing to claim or the budget is spent. */
export async function runKernel(
  db: Database,
  registry: KernelRegistry,
  options: { budgetMs: number },
): Promise<KernelRun> {
  const enclosing = kernelSliceDeadline.getStore();
  const deadline = Math.min(
    Date.now() + options.budgetMs,
    enclosing ?? Infinity,
  );
  return kernelSliceDeadline.run(deadline, () =>
    collectAskRetryPublications((pending) =>
      withWorkContext(async () => {
        await stopUnregisteredWork(db, registry);
        const outer = enclosing === undefined;
        const retryCandidates =
          (outer || inExplicitDrain()) &&
          (await withTrace("kernel.ask.expire", () =>
            expireAsks(db, registry),
          ));
        let admitted: number | null | undefined;
        let exhausted = true;
        let ran = 0;
        let independentPages = 0;
        let ranDrain = false;
        const onPage = (name: string, trackedByDrain: boolean) => {
          ranDrain = name === "household.drain";
          if (inExplicitDrain() && !trackedByDrain) independentPages++;
        };
        // Recovery before the first round can exhaust the whole slice.
        // Preserve one ordinary Pass turn even when no round could start.
        if (outer && kernelSliceExpired()) {
          if (await runOnePass(db, registry, onPage, { startAfterSlice: true }))
            ran++;
        }
        let scopesEmpty = false;
        let asksEmpty = false;
        let passesEmpty = false;
        let driftsEmpty = false;
        let roundIndex = 0;
        while (Date.now() < deadline) {
          const scopes = scopesEmpty
            ? {
                ran: 0,
                charged: false,
                enqueuedAsks: false,
                startedPass: false,
                queuedDrifts: false,
              }
            : await runScopeBatch(db, registry);
          ran += scopes.ran;
          if (scopes.ran === 0 && !scopes.charged) {
            scopesEmpty = true;
          } else if (scopes.ran > 0) {
            if (scopes.enqueuedAsks) asksEmpty = false;
            if (scopes.startedPass) passesEmpty = false;
            if (scopes.queuedDrifts) driftsEmpty = false;
          }
          if (roundIndex > 0 && Date.now() >= deadline) break;
          const asks = asksEmpty
            ? 0
            : await runQueuedAsks(db, registry, ASK_BATCH);
          ran += asks;
          if (asks === 0) {
            asksEmpty = true;
          } else {
            scopesEmpty = false;
            passesEmpty = false;
          }
          if (roundIndex > 0 && Date.now() >= deadline) break;
          ranDrain = false;
          const passes = passesEmpty
            ? 0
            : (await runOnePass(
                  db,
                  registry,
                  onPage,
                  roundIndex === 0 && outer
                    ? { startAfterSlice: true }
                    : undefined,
                ))
              ? 1
              : 0;
          ran += passes;
          if (passes === 0) {
            passesEmpty = true;
          } else {
            scopesEmpty = false;
            asksEmpty = false;
          }
          if (roundIndex > 0 && Date.now() >= deadline) break;
          const drifts = driftsEmpty
            ? 0
            : await drainCubbyDriftChecks(db, registry);
          ran += drifts;
          if (drifts === 0) {
            driftsEmpty = true;
          } else {
            scopesEmpty = false;
            asksEmpty = false;
          }
          if (roundIndex > 0 && Date.now() >= deadline) break;
          let retries = 0;
          if (
            outer &&
            admitted === undefined &&
            (retryCandidates || pending.owed)
          ) {
            admitted = await attemptAskRetries(db, () =>
              admitAutomaticRetries(db, registry),
            );
            retries = admitted ?? 0;
            ran += retries;
            if (retries > 0) {
              scopesEmpty = false;
              asksEmpty = false;
            }
          }
          const round = scopes.ran + asks + passes + drifts + retries;
          if (!round && !scopes.charged) {
            exhausted = false;
            break;
          }
          if (ranDrain && !inExplicitDrain()) break;
          roundIndex++;
        }
        if (outer && admitted !== null && (retryCandidates || pending.owed)) {
          await attemptAskRetries(db, () =>
            withPassPageTransaction(
              db,
              (tx) => publishOwedAskRetries(tx, registry),
              undefined,
              RETRY_READ_STATEMENT_MS,
              RETRY_READ_TRANSACTION_MS,
            ),
          );
        }
        return {
          ran,
          exhausted:
            exhausted && (independentPages === 0 || ran > independentPages),
        };
      }),
    ),
  );
}

/**
 * Run these scopes now for a waiting member: dirty them, claim them as they
 * become free (up to `waitMs`), and apply with the member lock timeout. A
 * scope another worker still holds when the wait ends reports `waiting`.
 * The dirtied scopes wake the runner after the caller's commit whatever
 * happens next, so a failed claim or apply cannot strand them.
 */
export async function reconcileNow(
  db: Database,
  registry: KernelRegistry,
  scopes: readonly ScopeRef[],
  options: {
    waitMs?: number;
    runId?: string;
    sweep?: boolean;
    followUp?: boolean;
    revive?: ActorContext;
  } = {},
): Promise<Outcome[]> {
  if (!scopes.length) return [];
  const actor = options.revive;
  const revive =
    !!actor &&
    actor.channel !== "system" &&
    !actor.runId &&
    !actor.agentId?.startsWith("pi:");
  await markDirty(repositoryQueries(db), registry, {
    keys: [],
    discovers: scopes,
    reason: "reconcile-now",
    revive,
    routine: false,
  });
  const transactional = repositoryParentDatabase(db) !== undefined;
  // Inside a transaction the wake follows the commit. On a pool handle a wake
  // sent now would hand the fresh scopes to the runner ahead of this call's
  // own claim, so it is sent when the call fails or leaves work behind.
  if (transactional) await wakeAfterCommit(db);
  try {
    return await reconcileDirtied(
      db,
      registry,
      scopes,
      options,
      transactional,
      revive,
    );
  } catch (error) {
    if (!transactional) await wakeAfterCommit(db);
    throw error;
  }
}

async function reconcileDirtied(
  db: Database,
  registry: KernelRegistry,
  scopes: readonly ScopeRef[],
  options: {
    waitMs?: number;
    runId?: string;
    sweep?: boolean;
    followUp?: boolean;
  },
  transactional: boolean,
  revive: boolean,
): Promise<Outcome[]> {
  const deadline = Date.now() + (transactional ? 0 : (options.waitMs ?? 5_000));
  const pending = new Map(
    scopes.map((scope) => [`${scope.kind}\u0000${scope.key}`, scope]),
  );
  const outcomes = new Map<string, Outcome>();
  while (pending.size) {
    let claimed: ClaimedScope[] = [];
    for (const lane of kernelLane.options) {
      claimed = await claimScopes(
        repositoryQueries(db),
        registry,
        lane,
        Math.min(pending.size, SCOPE_BATCH),
        [...pending.values()],
        revive,
      );
      if (claimed.length) break;
    }
    if (claimed.length) {
      await wakeClaimRecovery(claimed[0]!.deadline, db);
      const reconciler = registry.reconcilers.get(claimed[0]!.kind)!;
      for (const outcome of await runClaimedScopes(
        db,
        registry,
        reconciler,
        claimed,
        {
          releaseBaseline: false,
          mode: "member",
          sweep: options.sweep,
          followUp: options.followUp,
        },
      )) {
        outcomes.set(
          `${outcome.scope.kind}\u0000${outcome.scope.key}`,
          outcome,
        );
        if (outcome.status !== "conflict")
          pending.delete(`${outcome.scope.kind}\u0000${outcome.scope.key}`);
      }
      continue;
    }
    if (Date.now() >= deadline) break;
    await sleep(100);
  }
  for (const scope of pending.values())
    outcomes.set(`${scope.kind}\u0000${scope.key}`, {
      scope,
      status: "waiting",
      gaps: [],
    });
  // On a pool handle no wake has gone out yet. Work this call leaves for the
  // runner (a scope still dirty or backing off, or an Ask it queued) needs one.
  if (
    !transactional &&
    [...outcomes.values()].some(
      (outcome) =>
        outcome.status === "conflict" ||
        outcome.status === "failed" ||
        (outcome.status === "waiting" &&
          (!outcome.gaps.length ||
            outcome.gaps.some((gap) => gap.askState === "queued"))),
    )
  )
    await wakeAfterCommit(db);
  if (options.runId) {
    const q = repositoryQueries(db);
    await q.execute(sql`
      INSERT INTO "AskScope" ("askId", "scopeKind", "scopeKey", "runId", receipt)
      SELECT DISTINCT a.id, ${"run"}, ${options.runId}, ${options.runId}::uuid,
        (SELECT jsonb_build_object(${"answer"}::text, jsonb_build_object(${"inputHash"}::text, saved."inputHash")) FROM "Answer" saved WHERE saved."inputHash"=a."inputHash")
      FROM jsonb_to_recordset(${JSON.stringify(scopes)}::jsonb) AS wanted(kind text, key text)
      JOIN "ScopeState" state ON state."scopeKind" = wanted.kind AND state."scopeKey" = wanted.key
      JOIN "Ask" a ON EXISTS (
        SELECT 1 FROM "AskScope" waiting WHERE waiting."askId" = a.id
          AND waiting."scopeKind" = wanted.kind AND waiting."scopeKey" = wanted.key
      ) OR EXISTS (
        SELECT 1 FROM jsonb_array_elements(state.inputs) used
        WHERE used->>${"kind"} = ${"answer"} AND used->>${"inputHash"} = a."inputHash"
      )
      ON CONFLICT DO NOTHING`);
  }
  return [...outcomes.values()];
}
