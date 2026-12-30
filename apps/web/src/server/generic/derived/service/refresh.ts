import { z } from "zod";

import type { Database } from "~/server/db/database";
import type { StoredInput } from "~/server/db/derived-declarations";
import {
  isDerivedSink,
  preparationBatchSize,
  type DerivedComputes,
  type DerivedPublishOptions,
} from "~/server/generic/derived/repo/compute";
import {
  contributingCaptureTables,
  enumerateSnapshotPage,
  publishRebuiltValues,
  publishSnapshotPage,
  rebuildDeclarations,
  reconciledDeclarations,
} from "~/server/generic/derived/repo/rebuild";
import { SNAPSHOT_FOLLOW_UP_LIMIT } from "~/server/generic/derived/repo/snapshot-state";
import {
  acquireDrainLease,
  assertSourceRevisionCommitFence,
  capturedWritesPending,
  captureSourceRevisionFence,
  DRAIN_LEASE_MS,
  DrainLeaseLost,
  enumerateRequestedIds,
  isSourceRevisionFresh,
  oldestSweepMarkerDirtyAt,
  readSweepRequest,
  releaseDrainLease,
  renewDrainLease,
  requestedIdsUpTo,
  requestTargetSweep,
  settleSweepMarkers,
  StaleSourceRevision,
  wakeDerivedDrain,
  type CapturedSourceRow,
  type SourceRevisionFenceMode,
} from "~/server/generic/derived/repo/write-capture";
import {
  BroadDerivedWrite,
  inputLabel,
  resolveDependentTargets,
  resolveInputTargets,
  resolvePeerTargets,
  writeReadBy,
  type DerivedWrite,
} from "~/server/generic/derived/repo/write-targets";
import { createLogger } from "~/server/observability/log";
import type {
  DirectPageResult,
  PageJson,
} from "~/server/workflows/background-tasks/direct-page";

const log = createLogger("derived-refresh");

/** Past this many dependents a write hands its declaration to a sweep chain instead of refreshing inline. */
const REFRESH_TARGET_LIMIT = 250;
/**
 * Up to this many dependents the chain refreshes just those records; past it,
 * the whole table. One drain reads at most 1,000 captured rows, so this allows
 * five dependents per row. A longer list saves little: refreshing by ID also
 * recomputes each record's siblings, and every listed record holds a queue row
 * until its chain completes.
 */
export const SWEEP_ID_LIMIT = 5_000;
/**
 * Reconcilers have no keyset sweep fallback (dropping a batch leaves rows stale
 * until the daily pass), so allow bounded bursts up to 500 IDs (e.g., routine
 * mail discovery batches) to reconcile by exact ID.
 */
const RECONCILE_TARGET_LIMIT = 500;

/** A check run inside each publish transaction before it writes. */
type PublishFence = (tx: Database) => Promise<void>;

type SourceRevisionContext = {
  readonly capturedRows: readonly CapturedSourceRow[];
  readonly broadBaseline?: ReadonlyMap<string, string>;
};

type RefreshDeclarationResult = {
  readonly publishedIds: readonly string[];
  readonly fenced: boolean;
  readonly contributingTables: readonly string[];
};

const logHandoffs = (
  writes: readonly DerivedWrite[],
  handoffs: readonly DerivedHandoff[],
) => {
  if (!handoffs.length) return;
  log.info("derived write too broad for a targeted refresh", {
    tables: [...new Set(writes.map((write) => write.table))],
    targets: handoffs.map(({ target, ids, input, resolved }) => ({
      target,
      input,
      resolved,
      sweep: ids ? "ids" : "table",
    })),
  });
};

/** Recompute and publish one declaration for `ids`, a batch per transaction, fenced on source revisions. */
async function refreshDeclaration(
  db: Database,
  computes: DerivedComputes,
  declaration: ReturnType<typeof rebuildDeclarations>[number],
  ids: readonly string[],
  fence?: PublishFence,
  sourceRevision?: SourceRevisionContext,
  options: DerivedPublishOptions & {
    fenceMode?: SourceRevisionFenceMode;
    /** Refuse a publication still uncommitted at this time (epoch ms). */
    publishBy?: number;
  } = {},
): Promise<RefreshDeclarationResult> {
  const compute = computes[declaration.compute];
  if (!compute)
    throw new Error(`Rebuild compute missing: ${declaration.compute}`);
  const contributingTables = contributingCaptureTables(declaration);
  const size = preparationBatchSize(compute);
  const publishedIds: string[] = [];
  let fenced = false;
  // Last in the transaction, so time spent waiting on its locks counts too.
  const assertInTime = () => {
    if (options.publishBy !== undefined && Date.now() > options.publishBy)
      throw new StaleSourceRevision();
  };
  for (let offset = 0; offset < ids.length; offset += size) {
    const chunk = ids.slice(offset, offset + size);
    const revisionFence = await captureSourceRevisionFence(
      db,
      contributingTables,
      sourceRevision?.capturedRows ?? [],
      sourceRevision?.broadBaseline,
      { mode: options.fenceMode },
    );
    if (revisionFence.staleAtCapture) {
      // The publication this skips would still have proved and renewed the lease.
      await fence?.(db);
      fenced = true;
      break;
    }
    if (isDerivedSink(compute)) {
      const prepared = await compute.prepare(db, chunk);
      let published: boolean;
      try {
        published = await publishSnapshotPage(db, async (tx) => {
          await fence?.(tx);
          if (!(await isSourceRevisionFresh(tx, revisionFence))) return false;
          await compute.publish(tx, chunk, prepared, SNAPSHOT_FOLLOW_UP_LIMIT, {
            exhaustivePass: options.exhaustivePass,
          });
          // Acquire non-blocking exclusive source-table advisory locks and
          // re-verify freshness right before commit (zero deadlock risk).
          await assertSourceRevisionCommitFence(tx, revisionFence);
          assertInTime();
          return true;
        });
      } catch (error) {
        if (error instanceof StaleSourceRevision) published = false;
        else throw error;
      }
      if (!published) {
        fenced = true;
        break;
      }
      publishedIds.push(...chunk);
    } else {
      const values = await compute(db, chunk);
      let published: boolean;
      try {
        published = await publishSnapshotPage(db, async (tx) => {
          await fence?.(tx);
          await publishRebuiltValues(tx, declaration, chunk, values, {
            sourceRevisionFence: revisionFence,
          });
          assertInTime();
          return true;
        });
      } catch (error) {
        if (error instanceof StaleSourceRevision) published = false;
        else throw error;
      }
      if (!published) {
        fenced = true;
        break;
      }
      publishedIds.push(...chunk);
    }
  }
  return { publishedIds, fenced, contributingTables };
}

/** Reconcilers by the name a declaration's `reconciler` gives, each taking record IDs. */
export type DerivedReconcilers = Readonly<
  Record<string, (db: Database, ids: readonly string[]) => Promise<void>>
>;

/** The records of one declaration a batch of writes or refreshed values reaches. */
type DerivedReach = {
  /** Null when only the whole table covers them. */
  readonly ids: readonly string[] | null;
  /** The input that reached the most records, or the one that was too broad to list. */
  readonly input: string;
  /** Records resolved, at least; null when the write listed no records to resolve from. */
  readonly resolved: number | null;
};

/** A declaration left to its sweep chain, and why. */
export type DerivedHandoff = DerivedReach & { readonly target: string };

export type DerivedRefreshOutcome = {
  /** Records refreshed, summed across declarations. */
  refreshed: number;
  /** Declarations with too many dependents to refresh inline, and the records each owes. */
  handoffs: DerivedHandoff[];
  /** The declarations `handoffs` names. */
  broad: string[];
  /** Declarations skipped because a contributing source row or broad sentinel advanced before publish. */
  fenced: string[];
  /** Source tables whose captured rows must stay queued because a declaration reading them was fenced. */
  fencedTables: string[];
};

/**
 * Resolve the records of `declaration` that `writes` and the `refreshed`
 * values of other declarations reach, then every record above them through a
 * self-dependency. A write resolves through each input separately, from only
 * the captured rows that input reads.
 */
export async function resolveReach(
  db: Database,
  computes: DerivedComputes,
  declaration: ReturnType<typeof rebuildDeclarations>[number],
  from: {
    writes?: readonly DerivedWrite[];
    refreshed?: ReadonlyMap<string, readonly string[]>;
  },
  limit: number,
): Promise<DerivedReach> {
  const byTarget = new Map(
    rebuildDeclarations().map((entry) => [entry.target, entry]),
  );
  const ids = new Set<string>();
  let widest = { input: "", resolved: 0 };
  let resolving = "";
  let listed = true;
  const add = (found: readonly string[]) => {
    if (found.length > widest.resolved)
      widest = { input: resolving, resolved: found.length };
    for (const id of found) ids.add(id);
    if (ids.size > limit) throw new BroadDerivedWrite(declaration.target);
  };
  const selfDependencies: (typeof declaration.dependsOn)[number][] = [];
  try {
    for (const dependency of declaration.dependsOn) {
      const source = byTarget.get(`${dependency.entity}.${dependency.key}`);
      if (source?.target === declaration.target) {
        selfDependencies.push(dependency);
        continue;
      }
      const refreshed = source && from.refreshed?.get(source.target);
      if (!source || !refreshed?.length) continue;
      resolving = source.target;
      add(
        await resolveDependentTargets(
          db,
          declaration,
          source,
          dependency,
          refreshed,
          limit,
        ),
      );
    }
    // Every `peers` input of a declaration shares one `targetWhere`.
    let peerInput: StoredInput | undefined;
    const peerWrites: DerivedWrite[] = [];
    for (const input of declaration.inputs) {
      const write = writeReadBy(input, from.writes ?? []);
      if (!write) continue;
      resolving = inputLabel(input);
      if (write.broad) {
        listed = false;
        throw new BroadDerivedWrite(declaration.target);
      }
      if (input.peers) {
        peerInput ??= input;
        peerWrites.push(write);
        continue;
      }
      add(await resolveInputTargets(db, declaration, input, write, limit));
    }
    if (peerInput) {
      resolving = inputLabel(peerInput);
      const adapter = computes[declaration.compute];
      const peers =
        adapter && isDerivedSink(adapter) && adapter.peers
          ? await adapter.peers(db, peerWrites, limit)
          : null;
      add(await resolvePeerTargets(db, declaration, peerInput, peers, limit));
    }
    // Fixed point across every self-dependency path so alternating edges
    // (e.g. option sub-recipe -> primary sub-recipe) reach transitive parents.
    let frontier = selfDependencies.length ? [...ids] : [];
    resolving = `${declaration.target} (itself)`;
    while (frontier.length) {
      const next = new Set<string>();
      for (const dependency of selfDependencies)
        for (const id of await resolveDependentTargets(
          db,
          declaration,
          declaration,
          dependency,
          frontier,
          limit,
        ))
          if (!ids.has(id)) next.add(id);
      add([...next]);
      frontier = [...next];
    }
  } catch (error) {
    if (!(error instanceof BroadDerivedWrite)) throw error;
    return {
      ids: null,
      // Past the limit only in sum: name the largest contributor.
      input: ids.size > limit ? widest.input : resolving,
      resolved: listed ? Math.max(ids.size, limit + 1) : null,
    };
  }
  return { ids: [...ids], input: widest.input, resolved: ids.size };
}

/**
 * Refresh the derived values writes can change, for just the records they
 * reach: each declaration that reads a written table resolves its dependent
 * IDs through the declared match and path, then recomputes those once.
 * Declarations run in rebuild order; a dependent of a refreshed value
 * refreshes the records its `dependsOn` match reaches after it, and a
 * self-dependency (a parent's subtree rollup) follows every record above.
 * A declaration with too many dependents to refresh here is returned as a
 * handoff, by ID or, when a write listed no rows or reaches too many, for its
 * whole table; its dependents follow when its chain ends. A reconciler-owned
 * declaration is reconciled for the records the writes reach, and `fence`
 * runs in every publish transaction.
 */
export async function refreshDerivedForWrite(
  db: Database,
  computes: DerivedComputes,
  writes: readonly DerivedWrite[],
  options: {
    fence?: PublishFence;
    /** Report each fenced declaration (and its unpublished IDs) before later refresh work can fail. */
    onFenced?: (
      target: string,
      tables: readonly string[],
      remainingIds: readonly string[],
    ) => void;
    reconcilers?: DerivedReconcilers;
    capturedRows?: readonly CapturedSourceRow[];
    broadBaseline?: ReadonlyMap<string, string>;
  } = {},
): Promise<DerivedRefreshOutcome> {
  const outcome: DerivedRefreshOutcome = {
    refreshed: 0,
    handoffs: [],
    broad: [],
    fenced: [],
    fencedTables: [],
  };
  const fencedTablesSet = new Set<string>();
  const sourceRevision: SourceRevisionContext | undefined =
    options.capturedRows || options.broadBaseline
      ? {
          capturedRows: options.capturedRows ?? [],
          broadBaseline: options.broadBaseline,
        }
      : undefined;
  const declarations = rebuildDeclarations();
  const refreshedIds = new Map<string, readonly string[]>();
  for (const declaration of declarations) {
    const reach = await resolveReach(
      db,
      computes,
      declaration,
      { writes, refreshed: refreshedIds },
      SWEEP_ID_LIMIT,
    );
    if (!reach.ids || reach.ids.length > REFRESH_TARGET_LIMIT) {
      outcome.handoffs.push({ ...reach, target: declaration.target });
      continue;
    }
    if (!reach.ids.length) continue;
    const selected = reach.ids;
    const result = await refreshDeclaration(
      db,
      computes,
      declaration,
      selected,
      options.fence,
      sourceRevision,
    );
    if (result.fenced) {
      const published = new Set(result.publishedIds);
      const remainingIds = selected.filter((id) => !published.has(id));
      outcome.fenced.push(declaration.target);
      for (const table of result.contributingTables) fencedTablesSet.add(table);
      options.onFenced?.(
        declaration.target,
        result.contributingTables,
        remainingIds,
      );
      log.info(
        "skipped stale derived publication after source revision advanced",
        {
          target: declaration.target,
          tables: result.contributingTables,
        },
      );
      if (result.publishedIds.length > 0) {
        refreshedIds.set(declaration.target, result.publishedIds);
        outcome.refreshed += result.publishedIds.length;
      }
      continue;
    }
    refreshedIds.set(declaration.target, selected);
    outcome.refreshed += selected.length;
  }
  for (const declaration of reconciledDeclarations()) {
    const reconcile =
      declaration.reconciler && options.reconcilers?.[declaration.reconciler];
    if (!reconcile) continue;
    const reach = await resolveReach(
      db,
      computes,
      declaration,
      { writes },
      RECONCILE_TARGET_LIMIT,
    );
    if (!reach.ids) {
      // A reconciler has no keyset sweep; its writers and the daily
      // reconciliation own a write this broad.
      log.warn("derived write too broad to reconcile by ID", {
        target: declaration.target,
        input: reach.input,
        resolved: reach.resolved,
        tables: [...new Set(writes.map((write) => write.table))],
        writeIds: writes.reduce((sum, write) => sum + write.ids.length, 0),
      });
      continue;
    }
    if (!reach.ids.length) continue;
    await options.fence?.(db);
    await reconcile(db, reach.ids);
    outcome.refreshed += reach.ids.length;
  }
  outcome.broad = outcome.handoffs.map(({ target }) => target);
  logHandoffs(writes, outcome.handoffs);
  outcome.fencedTables = [...fencedTablesSet].sort();
  return outcome;
}

const targetSweepCursor = z
  .object({
    afterId: z.uuid().nullable().default(null),
    /** The newest sweep marker pending when this sweep started. */
    upTo: z.number().int().nullable().default(null),
    /**
     * This chain refreshes only the records requested by ID, fixed on its
     * first page. A cursor without it covers the whole table.
     */
    ids: z.boolean().optional(),
    /**
     * An ID chain's position, apart from `afterId`: a Worker from before ID
     * chains reads only `afterId`, so it restarts a whole-table pass instead
     * of finishing one from the middle and settling records it never visited.
     */
    afterRequestedId: z.uuid().nullable().optional(),
    /** Pages refused for outliving `SWEEP_PAGE_MAX_MS`; each halves the page size. */
    latePages: z.number().int().nonnegative().optional(),
    /** Records refreshed so far, for the chain's progress. */
    processed: z.number().int().nonnegative().default(0),
    /** Consecutive source-revision fence retries on the current page. */
    fenceRetries: z.number().int().nonnegative().default(0),
  })
  .catch({ afterId: null, upTo: null, processed: 0, fenceRetries: 0 });

const SWEEP_FENCE_BACKOFF_BASE_MS = 1_000;
const SWEEP_FENCE_BACKOFF_MAX_MS = 30_000;
const SWEEP_LEASE_ESCALATION_RETRIES = 2;
const SWEEP_LEASE_BUSY_DELAY_MS = 2_000;
/**
 * How long after it starts a page may still publish. Its chain's slot lasts at
 * least 50 seconds more when a page starts (`SWEEP_SLOT_LEASE_MS` less
 * `SWEEP_MULTI_PAGE_BUDGET_MS`); once that lapses, another chain may publish
 * newer values and settle, which a stalled page would overwrite. The remaining
 * 20 seconds cover the commit after this is checked.
 */
export const SWEEP_PAGE_MAX_MS = 30_000;

/**
 * One keyset page of a single declaration, for a write with too many
 * dependents to refresh in the drain. The chain's first page fixes what it
 * covers: the whole table when any pending request asks for that, else only
 * the records requested by ID. A whole-table chain visits every live record
 * before it settles, so its pages publish as part of an exhaustive pass; an ID
 * chain does not, so its pages also publish the records theirs affect.
 */
export async function sweepDerivedTargetPage(
  db: Database,
  computes: DerivedComputes,
  target: string,
  raw: PageJson | null,
): Promise<DirectPageResult> {
  const publishBy = Date.now() + SWEEP_PAGE_MAX_MS;
  const declaration = rebuildDeclarations().find(
    (entry) => entry.target === target,
  );
  if (!declaration) return { cursor: null, done: true };
  const parsed = targetSweepCursor.parse(raw ?? {});
  let { upTo } = parsed;
  let byId = parsed.ids === true;
  if (upTo === null) {
    const request = await readSweepRequest(db, target);
    // Every request queues a kickoff, and one chain can serve several, so a
    // kickoff that finds nothing pending has nothing left to do.
    if (!request.upTo) return { cursor: null, done: true };
    upTo = request.upTo;
    byId = !request.wholeTable;
  }
  const cursor = { ...parsed, upTo, ...(byId ? { ids: true } : {}) };
  const after = (byId ? cursor.afterRequestedId : cursor.afterId) ?? null;
  // Halved per late page, so a page that is slow rather than stalled gets through.
  const size = Math.max(
    1,
    Math.floor(
      preparationBatchSize(computes[declaration.compute]) /
        2 ** (cursor.latePages ?? 0),
    ),
  );
  const listed = byId
    ? await enumerateRequestedIds(
        db,
        { target, entity: declaration.entity, upTo },
        after,
        size,
      )
    : (await enumerateSnapshotPage(db, declaration, after, size)).map((id) => ({
        id,
        live: true,
      }));
  const ids = listed.filter((row) => row.live).map((row) => row.id);
  const exhaustivePass = !byId;
  if (ids.length) {
    let result: RefreshDeclarationResult;
    let fenceMode: SourceRevisionFenceMode = "drain_xmin";
    if (cursor.fenceRetries >= SWEEP_LEASE_ESCALATION_RETRIES) {
      fenceMode = "lease_only";
      // `DerivedDrain.holder` is a PostgreSQL `uuid` column.
      const holder = crypto.randomUUID();
      const acquired = await acquireDrainLease(db, holder, DRAIN_LEASE_MS);
      if (!acquired) {
        log.info(
          "deferring escalated derived target sweep page while drain lease is held",
          {
            target,
            after,
            fenceRetries: cursor.fenceRetries,
            delayMs: SWEEP_LEASE_BUSY_DELAY_MS,
          },
        );
        return {
          cursor,
          availableAt: new Date(Date.now() + SWEEP_LEASE_BUSY_DELAY_MS),
          done: false,
        };
      }
      let succeeded = false;
      let cleanupError: Error | undefined;
      try {
        result = await refreshDeclaration(
          db,
          computes,
          declaration,
          ids,
          async (tx) => {
            try {
              await renewDrainLease(tx, holder, DRAIN_LEASE_MS);
            } catch (error) {
              if (error instanceof DrainLeaseLost) {
                throw new StaleSourceRevision();
              }
              throw error;
            }
          },
          undefined,
          { fenceMode, exhaustivePass, publishBy },
        );
        succeeded = true;
      } finally {
        let released = false;
        try {
          await releaseDrainLease(db, holder);
          released = true;
        } catch (error) {
          log.warn(
            "failed to release derived drain lease after escalated sweep",
            {
              target,
              error,
            },
          );
          if (succeeded) {
            cleanupError =
              error instanceof Error ? error : new Error(String(error));
          }
        }
        if (released) {
          try {
            if (await capturedWritesPending(db)) {
              await wakeDerivedDrain();
            }
          } catch (error) {
            log.warn("failed to wake derived drain after escalated sweep", {
              target,
              error,
            });
            if (succeeded) {
              cleanupError ??=
                error instanceof Error ? error : new Error(String(error));
            }
          }
        }
      }
      if (cleanupError) throw cleanupError;
    } else {
      result = await refreshDeclaration(
        db,
        computes,
        declaration,
        ids,
        undefined,
        undefined,
        { fenceMode, exhaustivePass, publishBy },
      );
    }
    if (result.fenced) {
      const late = Date.now() > publishBy;
      // Nothing smaller is left to try. Failing hands the page to the queue's
      // bounded retries and frees the slot; the requests stay pending, so
      // their values read stale and stranded-sweep recovery starts over.
      if (late && size === 1)
        throw new Error(
          `Refreshing one ${target} record took over ${SWEEP_PAGE_MAX_MS} ms.`,
        );
      const nextFenceRetries = cursor.fenceRetries + (late ? 0 : 1);
      const latePages = (cursor.latePages ?? 0) + (late ? 1 : 0);
      const backoffMs = Math.min(
        SWEEP_FENCE_BACKOFF_MAX_MS,
        SWEEP_FENCE_BACKOFF_BASE_MS * 2 ** Math.min(cursor.fenceRetries, 5),
      );
      log.info(
        late
          ? "retrying derived target sweep page that ran too long to publish"
          : "retrying derived target sweep page after source revision advanced",
        {
          target,
          after,
          records: ids.length,
          fenceMode,
          fenceRetries: nextFenceRetries,
          backoffMs,
        },
      );
      return {
        cursor: {
          ...cursor,
          fenceRetries: nextFenceRetries,
          ...(latePages ? { latePages } : {}),
        },
        availableAt: new Date(Date.now() + backoffMs),
        done: false,
      };
    }
  }
  const last = listed.at(-1);
  if (listed.length === size && last)
    return {
      cursor: {
        ...cursor,
        ...(byId ? { afterRequestedId: last.id } : { afterId: last.id }),
        processed: cursor.processed + listed.length,
        fenceRetries: 0,
      },
      done: false,
    };
  // A sweep publishes without capture, so the values that depend on this one
  // sweep after it; their markers land before this one settles, so they never
  // read fresh in between, and carry forward the parent sweep's oldest dirtyAt.
  const parentDirtyAt = await oldestSweepMarkerDirtyAt(db, target);
  const dependents = rebuildDeclarations().filter(
    (dependent) =>
      dependent.target !== target &&
      dependent.dependsOn.some(
        (dependency) => `${dependency.entity}.${dependency.key}` === target,
      ),
  );
  if (byId && dependents.length) {
    const refreshed = new Map([
      [target, await requestedIdsUpTo(db, target, upTo)],
    ]);
    for (const dependent of dependents) {
      const { ids: reached } = await resolveReach(
        db,
        computes,
        dependent,
        { refreshed },
        SWEEP_ID_LIMIT,
      );
      await requestTargetSweep(
        db,
        dependent.target,
        parentDirtyAt,
        reached ?? undefined,
      );
    }
  } else
    for (const dependent of dependents)
      await requestTargetSweep(db, dependent.target, parentDirtyAt);
  await settleSweepMarkers(db, target, upTo, { idsOnly: byId });
  return { cursor: null, done: true };
}
