/**
 * Changes that would rewrite history (ADR 0029 section 11). The
 * `version.sweep` pass visits each scope derived under older rules and
 * computes its output from existing answers only. Unchanged scopes advance
 * and defer new non-fill Asks. Fills run under the kept baseline and Cubby
 * checks rewrites that declare a money read-back and corrections of its own
 * proofs. Other changes wait on a member. Approval recomputes the recorded plan under the household gate
 * and applies the reviewed outcome with its claim and receipt.
 */
import { systemActor, type ActorContext } from "@cubby/schemas/context";
import type { BindingBasis } from "@cubby/schemas/kernel/machinery";
import {
  resolveStage,
  nextActor,
  type KernelGap,
} from "@cubby/schemas/kernel/stage";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import { withDatabaseOperationPhase } from "~/server/db/db-observability";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { drift } from "~/server/db/kernel-schema";
import {
  repositoryQueries,
  type RepositoryQueryClient,
} from "~/server/db/repository-access.boundary";
import { unchangedOrderPurchasesSql } from "~/server/domains/purchase-import/repo/accepted-order-read";
import { fromIso, isoText } from "~/server/kernel/sql-time";

import { applyComputed, KernelRefusal, type ApplyGuard } from "./apply";
import { CLAIM_LEASE_MS, type ClaimedScope } from "./claim";
import {
  computeBatch,
  recordEntity,
  usedInputs,
  type Computed,
} from "./compute";
import { decide } from "./decide";
import {
  definePass,
  type ColumnRef,
  type Json,
  type Pass,
  type PassResult,
  type Reconciler,
  type ScopeRef,
} from "./define";
import { addedOwnership, describeDifference, type Difference } from "./diff";
import { markDirty } from "./dirty";
import {
  allMissing,
  canDeferDriftAsks,
  canReclassifyStoredGaps,
  coverLegacyEmits,
  driftStates,
  evidenceChanged,
  hasNewEmits,
  hasUncoveredEmits,
  noChangeAsks,
  keptGaps,
  keepsStuckAsk,
  nonDriftGaps,
  preservesIndependentWaits,
  pruneDeferrals,
  scopeEvidence,
  type DriftState,
} from "./drift-deferral";
import {
  driftPlan,
  isolatedInsert,
  noChangeDrift,
  proofCorrections,
  type DriftPlan,
  type DriftRuling,
  type ProofCorrection,
} from "./drift-ruling";
import { householdWrite, type WriteMode } from "./gate";
import {
  CUBBY_DRIFT_CHECK_INPUT,
  DRIFT_GAP_INPUTS,
  MEMBER_WORK_GAP_PATH,
  cubbyDriftCheckGap,
  heldBaselineGap,
  disagreementGaps,
} from "./held-gap";
import {
  canonicalJson,
  driftSubject,
  hashCanonical,
  recordSubject,
  scopeDecisionKey,
  scopeId,
} from "./keys";
import { runClaimedPages, startPass } from "./pass";
import { KernelContractError } from "./reads";
import type { KernelRegistry } from "./registry";
import {
  scopeDependencyChanges,
  scopeDependencyPages,
} from "./scope-dependencies";
import { wakeAfterCommit } from "./wake";

type Q = Pick<RepositoryQueryClient, "execute" | "insert" | "select">;

export const VERSION_SWEEP = "version.sweep";
/** The one-shot sweep that re-classifies every stored proposal under current rules. */
const DRIFT_RECLASSIFY = "drift.reclassify";
/** Cubby's routine decisions on Needs you: its own rewrites and member precedents. */
export const NEEDS_YOU_DECIDE = "needs-you.decide";
const SWEEP_PAGE = 20;

const sweepCursor = z
  .object({ kind: z.string(), after: z.string() })
  .nullable();

const versionSweepCursor = z.union([
  z.object({
    phase: z.literal("member"),
    at: sweepCursor,
    resume: sweepCursor,
    rules: z.string(),
  }),
  z.object({ phase: z.literal("all"), at: sweepCursor, rules: z.string() }),
  sweepCursor.transform((at) => ({
    phase: "all" as const,
    at,
    rules: null,
  })),
]);

const rulesVector = (reconcilers: Iterable<Reconciler>) =>
  Object.fromEntries(
    Array.from(reconcilers, ({ scope, rules }) => [scope, rules]),
  );

/**
 * The stale-scope predicate the sweep and its trigger share. The trigger asks
 * with `<` and `>` separately so each probe is one index range.
 */
const stale = (reconciler: Reconciler, differs: SQL = sql`<>`) => sql`
  s."scopeKind" = ${reconciler.scope} AND s.rules ${differs} ${reconciler.rules}
  AND NOT EXISTS (SELECT 1 FROM "ScopeDirty" d
    WHERE d."scopeKind" = s."scopeKind" AND d."scopeKey" = s."scopeKey")
  AND NOT EXISTS (SELECT 1 FROM "Drift" p
    WHERE p."scopeKind" = s."scopeKind" AND p."scopeKey" = s."scopeKey"
      AND p.rules = ${reconciler.rules})`;

/** A stored proposal of this kind whose scope is not already queued. */
const proposed = (reconciler: Reconciler) => sql`
  s."scopeKind" = ${reconciler.scope}
  AND EXISTS (SELECT 1 FROM "Drift" p
    WHERE p."scopeKind" = s."scopeKind" AND p."scopeKey" = s."scopeKey")
  AND NOT EXISTS (SELECT 1 FROM "ScopeDirty" d
    WHERE d."scopeKind" = s."scopeKind" AND d."scopeKey" = s."scopeKey")`;

/** Start Cubby's routine decisions after a rewrite it approves is recorded. */
export async function startCubbyDriftDecisions(
  tx: Database,
  registry: KernelRegistry,
): Promise<void> {
  const pass = registry.passes.get(NEEDS_YOU_DECIDE);
  if (pass) await startPass(tx, pass);
}

const historicalScope = (entry: Computed) =>
  !entry.owned.length &&
  entry.storedBindings.length === 1 &&
  entry.storedBindings[0]?.basis === "baseline" &&
  entry.storedBindings[0]?.fact.kind === "manualEntry" &&
  entry.storedBindings[0]?.eventKey ===
    `baseline:empty:${entry.scope.kind}:${entry.scope.key}` &&
  entry.missing.some((missing) => missing.historical);

/**
 * An empty legacy baseline can keep its evidence without opening fresh work,
 * while that evidence is what it was deferred on: changed evidence is new
 * work for the ordinary path, which holds the baseline for a member. A scope
 * that owes a linked Ask or holds a Drift proposal under the current rules
 * defers nothing.
 */
export async function historicalDeferrals(q: Q, computed: readonly Computed[]) {
  const candidates = computed.filter(historicalScope);
  if (!candidates.length) return new Set<string>();
  const stored = await q.execute<{
    kind: string;
    key: string;
    blocked: boolean;
    version: number | null;
    evidence: string[];
  }>(sql`
    SELECT h.kind, h.key,
      EXISTS (SELECT 1 FROM "AskScope" a WHERE a."scopeKind" = h.kind AND a."scopeKey" = h.key)
        OR EXISTS (SELECT 1 FROM "Drift" p WHERE p."scopeKind" = h.kind AND p."scopeKey" = h.key
          AND p.rules = h.rules) AS blocked,
      s.version,
      coalesce((SELECT array_agg((i->'fact'->>'kind') || ':' || (i->'fact'->>'id'))
        FROM jsonb_array_elements(s.inputs) i WHERE i->>'kind' = ${"evidence"}), '{}') AS evidence
    FROM jsonb_to_recordset(${JSON.stringify(candidates.map(({ scope, reconciler }) => ({ ...scope, rules: reconciler.rules })))}::jsonb)
      AS h(kind text, key text, rules text)
    LEFT JOIN "ScopeState" s ON s."scopeKind" = h.kind AND s."scopeKey" = h.key`);
  const byScope = new Map(
    candidates.map((entry) => [scopeId(entry.scope), entry]),
  );
  const deferred = new Set<string>();
  for (const row of stored.rows) {
    if (row.blocked) continue;
    // Before its first run, the cutover state is what it was deferred on.
    const facts = new Set(
      byScope.get(scopeId(row))!.facts.map((fact) => `${fact.kind}:${fact.id}`),
    );
    const previous = new Set(row.evidence);
    if (
      !row.version ||
      (facts.size === previous.size &&
        [...facts].every((fact) => previous.has(fact)))
    )
      deferred.add(scopeId(row));
  }
  return deferred;
}

type DriftPair = { visible: Computed; hidden: Computed };

/**
 * A current decision binding independently authorizes the destination. A
 * baseline can originate from the same allocation as the proposed proof.
 */
async function corroboratedProofs(
  tx: Database,
  computed: Computed,
  corrections: readonly ProofCorrection[],
): Promise<boolean> {
  if (!corrections.length) return false;
  const result = await repositoryQueries(tx).execute<{
    index: number;
    current: boolean | null;
  }>(sql`
    SELECT c.index, CASE WHEN b."factId" IS NULL THEN NULL ELSE
        b."eventKey" = c.destination
        AND NOT EXISTS (SELECT 1 FROM "ScopeDirty" d
          WHERE (d."scopeKind", d."scopeKey") = (b."scopeKind", b."scopeKey"))
        AND NOT EXISTS (SELECT 1 FROM "Drift" p
          WHERE (p."scopeKind", p."scopeKey") = (b."scopeKind", b."scopeKey"))
      END AS current
    FROM jsonb_to_recordset(${JSON.stringify(
      corrections.map(({ fact, to }, index) => ({
        ...fact,
        index,
        destination: to,
      })),
    )}::jsonb) AS c(index int, kind text, id text, destination text)
    LEFT JOIN "EvidenceBinding" b ON b."factKind" = c.kind AND b."factId" = c.id
      AND b.basis = ${"decision" satisfies BindingBasis}`);
  if (
    result.rows.length !== corrections.length ||
    result.rows.some((row) => row.current === false)
  )
    return false;
  const unbound = result.rows.flatMap((row) =>
    row.current === null ? [corrections[row.index]!] : [],
  );
  return (
    !unbound.length ||
    (await computed.reconciler.drift?.provesCorrections?.(tx, unbound)) === true
  );
}

/** Publish an automatic proof check only when its current evidence supports it. */
export async function currentDriftPlan(
  tx: Database,
  plan: DriftPlan,
): Promise<DriftPlan> {
  if (plan.ruling !== "rewrite" || plan.computed.reconciler.drift?.conserved)
    return plan;
  const insert = isolatedInsert(plan.computed, plan.diff);
  if (insert && plan.computed.reconciler.drift?.provesInsert)
    return (await plan.computed.reconciler.drift.provesInsert(
      tx,
      plan.computed.scope,
      insert,
      false,
    )) !== null
      ? plan
      : { ...plan, ruling: "hold" };
  const proofs = proofCorrections(plan.computed, plan.diff);
  return proofs && (await corroboratedProofs(tx, plan.computed, proofs))
    ? plan
    : { ...plan, ruling: "hold" };
}

const noWrites = z.array(z.unknown()).length(0);
const observationId = z.uuid();
const bookkeepingDifference = z.object({
  inserts: noWrites,
  updates: noWrites,
  removals: noWrites,
  merges: noWrites,
  rejections: noWrites,
  disagreements: noWrites,
  ownership: z.object({ add: noWrites, remove: noWrites }),
  bindings: z.object({
    add: noWrites,
    remove: z.array(
      z.object({
        basis: z.literal("baseline"),
        fact: z.object({ kind: z.string(), id: z.string() }),
        eventKey: z.string(),
      }),
    ),
  }),
  emits: z.array(z.object({ kind: z.string(), key: z.string() })),
  asks: noWrites.optional(),
  followups: noWrites.optional(),
});

/** A stored baseline release is neutral only while its order still resolves to the same live owner. */
async function neutralProposals(
  q: Q,
  scopes: readonly ScopeRef[],
  states: ReadonlyMap<string, DriftState>,
) {
  if (!scopes.length) return new Set<string>();
  const proposals = await q.execute<ScopeRef & { difference: Json }>(sql`
    SELECT s.kind, s.key, p.difference
    FROM jsonb_to_recordset(${JSON.stringify(scopes)}::jsonb) AS s(kind text, key text)
    JOIN "Drift" p ON p."scopeKind" = s.kind AND p."scopeKey" = s.key`);
  const candidates = [];
  for (const proposal of proposals.rows) {
    const id = scopeId(proposal);
    const parsed = bookkeepingDifference.safeParse(proposal.difference);
    if (
      !parsed.success ||
      hasUncoveredEmits(proposal, parsed.data.emits, states.get(id))
    )
      continue;
    const releases = parsed.data.bindings.remove;
    if (
      releases.some(
        ({ fact, eventKey }) =>
          fact.kind !== "manualEntry" &&
          fact.kind !== "orderObservation" &&
          !eventKey.startsWith("baseline:empty:") &&
          !eventKey.startsWith("baseline:snapshot:"),
      )
    )
      continue;
    const orders = releases.filter(
      ({ fact }) => fact.kind === "orderObservation",
    );
    if (
      orders.length &&
      (proposal.kind !== "purchaseEvent" ||
        orders.some(({ fact }) => !observationId.safeParse(fact.id).success))
    )
      continue;
    candidates.push({ scope: proposal, orders });
  }
  const ids = [
    ...new Set(
      candidates.flatMap(({ orders }) => orders.map(({ fact }) => fact.id)),
    ),
  ];
  const unchanged = new Map(
    ids.length
      ? (
          await q.execute<{ id: string; scopeKey: string; eventKey: string }>(
            unchangedOrderPurchasesSql(ids),
          )
        ).rows.map((order) => [order.id, order])
      : [],
  );
  return new Set(
    candidates
      .filter(({ scope, orders }) =>
        orders.every(({ fact, eventKey }) => {
          const proof = unchanged.get(fact.id);
          return proof?.scopeKey === scope.key && proof.eventKey === eventKey;
        }),
      )
      .map(({ scope }) => scopeId(scope)),
  );
}

async function computeDriftPairs(
  db: Database,
  registry: KernelRegistry,
  reconciler: Reconciler,
  scopes: readonly ScopeRef[],
): Promise<DriftPair[]> {
  const q = repositoryQueries(db);
  const [visible, hidden] = await Promise.all([
    computeBatch(q, registry, reconciler, scopes, {
      db,
      locked: false,
      hideBaseline: false,
    }),
    computeBatch(q, registry, reconciler, scopes, {
      db,
      locked: false,
      hideBaseline: true,
    }),
  ]);
  return visible.map((item, index) => ({
    visible: item,
    hidden: hidden[index]!,
  }));
}

type DriftMode = "sweep" | "refresh" | "reclassify";

function scopeAdvance({
  visible,
  hidden,
  state,
  mode,
  historical,
  decisionRevision,
  ruling,
}: DriftPair & {
  state: DriftState | undefined;
  mode: DriftMode;
  historical: boolean;
  decisionRevision: number;
  ruling: DriftRuling;
}) {
  const scope = visible.scope;
  const evidence = scopeEvidence(visible, decisionRevision);
  const newEmits = hasNewEmits(visible, state) || hasNewEmits(hidden, state);
  const preserveWaits =
    mode === "reclassify" && preservesIndependentWaits(visible, hidden, state);
  const deferred = noChangeAsks(
    visible,
    hidden,
    state,
    evidence,
    preserveWaits,
  );
  if (!canReclassifyStoredGaps(mode, visible, state, deferred?.deferred))
    return null;
  const basis = state?.reconciliationBasis;
  const defer =
    deferred &&
    !deferred.lifted.size &&
    ((preserveWaits && !deferred.missing.length) ||
      (canDeferDriftAsks(state, evidence, preserveWaits) &&
        (!preserveWaits ||
          !basis?.evidence ||
          (canonicalJson(basis.evidence) === canonicalJson(evidence) &&
            !evidenceChanged(
              basis.evidence,
              scopeEvidence(hidden, decisionRevision),
            )))));
  const historicalClean =
    noChangeDrift(visible, hidden) &&
    historical &&
    hidden.missing.every((ask) => ask.historical);
  const staysClean =
    !visible.missing.length && !hidden.missing.length && ruling === "clean";
  if (
    !defer &&
    (mode === "reclassify" || newEmits || (!historicalClean && !staysClean))
  )
    return null;
  const kept =
    mode === "reclassify" || (defer && deferred.missing.length)
      ? nonDriftGaps(state?.gaps ?? []).filter(
          (gap) => !gap.inputHash || !deferred?.deferred.has(gap.inputHash),
        )
      : keptGaps(
          state,
          visible.desired!.gaps.filter(
            (gap) =>
              !historicalClean ||
              !gap.inputHash ||
              !hidden.missing.some((ask) => ask.inputHash === gap.inputHash),
          ),
          true,
        );
  return {
    ...scope,
    version: visible.reconciler.version,
    rules: visible.reconciler.rules,
    gaps: kept,
    inputs: usedInputs(visible),
    stage: resolveStage({
      ended: false,
      stuck: keepsStuckAsk(state, kept),
      working: false,
      gaps: kept,
    }),
    nextActor: nextActor(kept),
    firstGap: kept[0]?.input ?? null,
    inputsHash: visible.inputsHash,
    durationMs: Math.round(visible.durationMs),
    keys: [...new Set([...visible.keys.keys(), ...hidden.keys.keys()])],
    preserveWaits,
    deferredAsks: defer
      ? deferred.added
      : pruneDeferrals(state, allMissing(visible, hidden)),
    reconciliationBasis: {
      evidence: preserveWaits ? (basis?.evidence ?? evidence) : evidence,
      emits: basis?.emits ?? state?.legacyCoveredEmits ?? [],
    },
  };
}

/**
 * Classify one page under the write gate. A reclassification retires
 * no-change proposals and hands Cubby the stored holds that only correct its
 * own proofs where a current decision binding corroborates them.
 */
async function proposeOrAdvance(
  tx: Database,
  registry: KernelRegistry,
  pairs: readonly DriftPair[],
  mode: DriftMode = "sweep",
) {
  const q = repositoryQueries(tx);
  const ready = pairs.filter(
    ({ visible, hidden }) => visible.desired && hidden.desired,
  );
  const keys = [
    ...new Set(
      ready.flatMap(({ visible, hidden }) => [
        ...visible.keys.keys(),
        ...hidden.keys.keys(),
        scopeDecisionKey(visible.scope),
      ]),
    ),
  ].sort();
  const { states, revisions } = await driftStates(
    q,
    ready.map(({ visible }) => visible.scope),
    keys,
  );
  const fenced = ready.filter(({ visible, hidden }) =>
    [...visible.keys, ...hidden.keys].every(
      ([key, rev]) => revisions.get(key) === rev,
    ),
  );
  await coverLegacyEmits(q, fenced, states);
  const historical =
    mode === "reclassify"
      ? new Set<string>()
      : await historicalDeferrals(
          q,
          fenced.map(({ hidden }) => hidden),
        );
  const clean = [];
  const fills: ScopeRef[] = [];
  const drifts: DriftPlan[] = [];
  const pruned = new Map<string, ReturnType<typeof pruneDeferrals>>();
  for (const { visible, hidden } of fenced) {
    const scope = visible.scope;
    const state = states.get(scopeId(scope));
    const plan = await currentDriftPlan(tx, driftPlan(visible, hidden));
    const advance = scopeAdvance({
      visible,
      hidden,
      state,
      mode,
      historical: historical.has(scopeId(scope)),
      decisionRevision: revisions.get(scopeDecisionKey(scope)) ?? 0,
      ruling: plan.ruling,
    });
    if (advance) {
      clean.push(advance);
    } else if (
      mode === "sweep" &&
      (plan.ruling === "fill" ||
        (hasNewEmits(visible, state) && noChangeDrift(visible, hidden)))
    ) {
      fills.push(scope);
    } else if (mode !== "reclassify") {
      if (state?.deferredAsks)
        pruned.set(
          scopeId(scope),
          pruneDeferrals(state, allMissing(visible, hidden)),
        );
      drifts.push({
        ...plan,
        ruling:
          plan.ruling === "clean" || plan.ruling === "fill"
            ? "hold"
            : plan.ruling,
      });
    } else if (
      plan.ruling === "rewrite" &&
      !plan.computed.reconciler.drift?.conserved &&
      !state?.gaps.some((gap) => gap.input === CUBBY_DRIFT_CHECK_INPUT)
    ) {
      drifts.push(plan);
    }
  }
  // A scope that went dirty keeps its version, dependencies and proposal.
  // Dependencies are replaced by difference so the delete and insert touch
  // disjoint rows within the one statement.
  const neutral = await neutralProposals(
    q,
    clean
      .filter(({ preserveWaits }) => preserveWaits)
      .map(({ kind, key }) => ({ kind, key })),
    states,
  );
  let retired = 0;
  for (const page of scopeDependencyPages(
    clean.filter((row) => !row.preserveWaits || neutral.has(scopeId(row))),
  )) {
    const result = await q.execute<{ retired: number }>(sql`
      WITH incoming AS (
        SELECT * FROM jsonb_to_recordset(${JSON.stringify(page)}::jsonb) AS incoming(
          kind text, key text, version int, rules text, gaps jsonb, inputs jsonb, stage text,
          "nextActor" text, "firstGap" text, "inputsHash" text, "durationMs" int, keys jsonb, "deferredAsks" jsonb, "reconciliationBasis" jsonb)
      ), advanced AS (
        UPDATE "ScopeState" s SET version = incoming.version, rules = incoming.rules,
          gaps = incoming.gaps, inputs = incoming.inputs, stage = incoming.stage,
          "deferredAsks" = nullif(incoming."deferredAsks", '[]'::jsonb),
          "reconciliationBasis" = incoming."reconciliationBasis",
          "nextActor" = incoming."nextActor", "firstGap" = incoming."firstGap",
          "inputsHash" = incoming."inputsHash", "durationMs" = incoming."durationMs",
          "reconciledAt" = now(), "errorClass" = NULL, error = NULL
        FROM incoming
        WHERE s."scopeKind" = incoming.kind AND s."scopeKey" = incoming.key
          AND s."mergedIntoKey" IS NULL
          AND NOT EXISTS (SELECT 1 FROM "ScopeDirty" d WHERE d."scopeKind" = s."scopeKind" AND d."scopeKey" = s."scopeKey")
        RETURNING s."scopeKind" AS kind, s."scopeKey" AS key, incoming.keys
      ), ${scopeDependencyChanges("advanced")}
      DELETE FROM "Drift" p USING advanced
      WHERE p."scopeKind" = advanced.kind AND p."scopeKey" = advanced.key
      RETURNING 1 AS retired`);
    retired += result.rows.length;
  }
  if (fills.length) {
    const dirtied = await markDirty(q, registry, {
      keys: [],
      discovers: fills,
      reason: "sweep:fill",
    });
    if (dirtied.count) await wakeAfterCommit(tx, dirtied);
  }
  // A refresh replaces the proposal's gaps too: a gap never names, or lets
  // Cubby approve, a proposal hash that is no longer stored.
  await recordDrifts(q, drifts, { hold: true, pruned });
  if (drifts.some((plan) => plan.ruling === "rewrite"))
    await startCubbyDriftDecisions(tx, registry);
  return retired;
}

/**
 * A scope's gaps other than a Drift proposal's own and other than those the
 * same computation just produced (`fresh`), in order: replacing a proposal's
 * gaps keeps member Ask gaps, retries and Evidence waits.
 */
const otherGaps = (gaps: SQL, fresh: SQL = sql`'[]'::jsonb`) => sql`coalesce((
  SELECT jsonb_agg(e.gap ORDER BY e.position)
  FROM jsonb_array_elements(${gaps}) WITH ORDINALITY AS e(gap, position)
  WHERE NOT (e.gap->>'input' = ANY(${textArrayParam([...DRIFT_GAP_INPUTS])}))
    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(${fresh}) n
      WHERE n->>'input' = e.gap->>'input')
), '[]'::jsonb)`;

/** Recent answers per feature and tier that set a proposal's cost estimate. */
const COST_HISTORY = 100;

/**
 * The stored values of every record a proposal removes, rejects or merges,
 * read under the caller's snapshot: an approval covers those rows as they
 * were, so a row changed since it was shown changes the hash.
 */
async function reviewedRows(q: Q, computed: Computed, diff: Difference) {
  const owned = new Map(
    computed.owned.map((record) => [
      `${record.target.name}:${record.entityId}`,
      record.stored ?? null,
    ]),
  );
  const merged = new Map<
    string,
    { table: ColumnRef["table"]; ids: string[] }
  >();
  for (const entry of diff.merges) {
    const group = merged.get(entry.target.name) ?? {
      table: entry.target.table,
      ids: [],
    };
    group.ids.push(entry.survivorId, entry.absorbedId);
    merged.set(entry.target.name, group);
  }
  const mergedRows = await Promise.all(
    [...merged].map(async ([name, group]) =>
      (
        await q.execute<{ id: string; row: Json }>(sql`
          -- includes-deleted: a merge reviews each participant as stored.
          SELECT t.id::text AS id, to_jsonb(t) AS row FROM ${group.table} t
          WHERE t.id::text = ANY(${textArrayParam([...new Set(group.ids)])})`)
      ).rows.map((row) => ({ table: name, id: row.id, row: row.row })),
    ),
  );
  return [
    ...diff.removals.map((entry) => ({
      table: entry.target.name,
      id: entry.id,
      row: entry.row,
    })),
    ...diff.rejections.map((entry) => ({
      table: entry.target.name,
      id: entry.id,
      row: owned.get(`${entry.target.name}:${entry.id}`) ?? null,
    })),
    ...mergedRows.flat(),
  ].sort((a, b) => `${a.table}:${a.id}`.localeCompare(`${b.table}:${b.id}`));
}

/**
 * What a member approves: the exact difference with the baseline released,
 * the disagreements, the stored rows it removes, rejects or merges, and the
 * exact asks. Storage and approval derive the hash here so an approval
 * applies only the difference it was shown.
 */
export async function proposalOf(
  q: Q,
  {
    computed,
    diff,
    releaseBaseline,
  }: Pick<DriftPlan, "computed" | "diff" | "releaseBaseline">,
) {
  const asks = computed.missing
    .map(({ envelope, inputHash }) => ({
      feature: envelope.feature,
      inputHash,
    }))
    .sort((a, b) => a.inputHash.localeCompare(b.inputHash));
  const proposal = {
    difference: Object.assign({}, describeDifference(diff), {
      ...(!releaseBaseline && { keepsBaseline: true }),
      disagreements: computed.desired?.disagreements ?? [],
      ownership: {
        add: addedOwnership(computed, diff),
        remove: diff.removals.map((entry) => ({
          scope: computed.scope,
          entity: entry.target.entity ?? entry.target.name,
          id: entry.id,
        })),
      },
      // SAFETY: canonical JSON of plain rows parses back to JSON values.
      reviewed: JSON.parse(
        canonicalJson(await reviewedRows(q, computed, diff)),
      ) as Json,
      emits: computed.desired?.emits ?? [],
      followups: computed.desired?.changeFollowups ?? [],
      asks,
    }),
    askCount: computed.missing.length,
  };
  return {
    ...proposal,
    proposalHash: await hashCanonical(proposal),
  };
}

/** The gaps a held scope shows for a proposal of this ruling. */
export function driftGaps(
  computed: Computed,
  ruling: DriftRuling,
  proposalHash: string,
): KernelGap[] {
  if (ruling === "disagreement")
    return disagreementGaps(
      computed.desired?.gaps ?? [],
      computed.desired?.disagreements ?? [],
    );
  if (ruling === "rewrite") return [cubbyDriftCheckGap()];
  return [heldBaselineGap(computed.scope, proposalHash)];
}

/**
 * Store exact proposals in one statement; no producer calls are owed. With
 * `hold`, the same statement replaces each scope's proposal gaps with the
 * one gap of its new proposal, first, and keeps its other gaps, also on a
 * scope that went dirty, so the gap always names the stored hash: the scope
 * keeps its version and dependencies until an approval or a later run
 * replaces its gaps. Each
 * ask a proposal would file costs the median of the last {@link COST_HISTORY}
 * priced Answers for its feature and requested tier, else the ask kind's
 * declared estimate; a source ask is free. A proposal with any ask of unknown
 * cost stores a NULL estimate. The estimate is not part of the proposal hash:
 * new answers move it without invalidating an approval of the same change.
 */
export async function recordDrifts(
  q: Q,
  proposals: readonly DriftPlan[],
  options: {
    hold?: boolean;
    pruned?: ReadonlyMap<string, ReturnType<typeof pruneDeferrals>>;
  } = {},
): Promise<void> {
  if (!proposals.length) return;
  const rows = await Promise.all(
    proposals.map(async (plan) => {
      const { computed, ruling } = plan;
      const proposal = await proposalOf(q, plan);
      const gaps = driftGaps(computed, ruling, proposal.proposalHash);
      return {
        scopeKind: computed.scope.kind,
        scopeKey: computed.scope.key,
        version: computed.reconciler.version,
        rules: computed.reconciler.rules,
        inputsHash: computed.inputsHash,
        deferredAsks: options.pruned?.get(scopeId(computed.scope)),
        gaps,
        stage: resolveStage({
          ended: false,
          stuck: false,
          working: false,
          gaps,
        }),
        nextActor: nextActor(gaps),
        firstGap: gaps[0]?.input ?? null,
        ...proposal,
        asks: computed.missing.map((missing) => ({
          feature: missing.envelope.feature,
          tier: missing.envelope.tier,
          declared:
            missing.kind.estimateCostMicros?.(missing.envelope.input) ??
            (missing.kind.producer === "source" ? 0 : null),
        })),
      };
    }),
  );
  await q.execute(sql`
    WITH incoming AS (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS incoming(
        "scopeKind" text, "scopeKey" text, version int, rules text, "proposalHash" text,
        "inputsHash" text, difference jsonb, "askCount" int, asks jsonb, gaps jsonb, "deferredAsks" jsonb,
        stage text, "nextActor" text, "firstGap" text)
    ), filed AS (
      SELECT incoming."scopeKind", incoming."scopeKey", ask.feature, ask.tier, ask.declared
      FROM incoming CROSS JOIN LATERAL jsonb_to_recordset(incoming.asks) AS ask(feature text, tier text, declared bigint)
    ), history AS (
      SELECT wanted.feature, wanted.tier, (
        SELECT percentile_disc(0.5) WITHIN GROUP (ORDER BY recent."costMicros")
        FROM (SELECT a."costMicros" FROM "Answer" a
          WHERE a.feature = wanted.feature AND a."costMicros" IS NOT NULL
            AND (wanted.tier IS NULL OR a.tier = wanted.tier)
          ORDER BY a."createdAt" DESC LIMIT ${COST_HISTORY}) recent
      ) AS median
      FROM (SELECT DISTINCT feature, tier FROM filed) wanted
    ), cost AS (
      SELECT filed."scopeKind", filed."scopeKey",
        CASE WHEN bool_and(coalesce(history.median, filed.declared) IS NOT NULL)
          THEN sum(coalesce(history.median, filed.declared)) END AS micros
      FROM filed JOIN history
        ON history.feature = filed.feature AND history.tier IS NOT DISTINCT FROM filed.tier
      GROUP BY filed."scopeKind", filed."scopeKey"
    ), held AS (
      UPDATE "ScopeState" s SET gaps = incoming.gaps || ${otherGaps(sql`s.gaps`, sql`incoming.gaps`)},
        stage = CASE WHEN s.stage = ${"stuck"} THEN s.stage ELSE incoming.stage END,
        "nextActor" = incoming."nextActor", "firstGap" = incoming."firstGap",
        "deferredAsks" = nullif(coalesce(incoming."deferredAsks", s."deferredAsks"), '[]'::jsonb)
      FROM incoming
      WHERE ${options.hold === true} AND s."scopeKind" = incoming."scopeKind" AND s."scopeKey" = incoming."scopeKey"
    )
    INSERT INTO "Drift" ("scopeKind", "scopeKey", version, rules, "proposalHash", "inputsHash",
      difference, "askCount", "estimatedCostMicros")
    SELECT incoming."scopeKind", incoming."scopeKey", incoming.version, incoming.rules,
      incoming."proposalHash", incoming."inputsHash", incoming.difference, incoming."askCount",
      CASE WHEN incoming."askCount" = 0 THEN 0 ELSE cost.micros::bigint END
    FROM incoming LEFT JOIN cost USING ("scopeKind", "scopeKey")
    ORDER BY incoming."scopeKind", incoming."scopeKey"
    ON CONFLICT ("scopeKind", "scopeKey") DO UPDATE SET
      version = excluded.version, rules = excluded.rules, "proposalHash" = excluded."proposalHash",
      "inputsHash" = excluded."inputsHash", difference = excluded.difference,
      "askCount" = excluded."askCount", "estimatedCostMicros" = excluded."estimatedCostMicros",
      "updatedAt" = now()`);
}

/**
 * One page of the scopes `select` names, kind by kind from `position`, through
 * the Drift rules; null once every kind is exhausted.
 */
async function sweepPage(
  db: Database,
  current: KernelRegistry,
  select: (reconciler: Reconciler) => SQL,
  cursor: Json | null,
  mode: "sweep" | "reclassify" = "sweep",
): Promise<PassResult | null> {
  const kinds = [...current.reconcilers.keys()].sort();
  let position = sweepCursor.parse(cursor) ?? {
    kind: kinds[0] ?? "",
    after: "",
  };
  for (
    let index = kinds.indexOf(position.kind);
    index >= 0 && index < kinds.length;
    index++
  ) {
    const reconciler = current.reconcilers.get(kinds[index]!)!;
    if (position.kind !== reconciler.scope)
      position = { kind: reconciler.scope, after: "" };
    const rows = await repositoryQueries(db).execute<{ key: string }>(sql`
      SELECT s."scopeKey" AS key FROM "ScopeState" s
      WHERE ${select(reconciler)} AND s."scopeKey" > ${position.after}
      ORDER BY s."scopeKey" LIMIT ${SWEEP_PAGE}`);
    if (!rows.rows.length) continue;
    const computed = await computeDriftPairs(
      db,
      current,
      reconciler,
      rows.rows.map((row) => ({ kind: reconciler.scope, key: row.key })),
    );
    return {
      cursor: { kind: reconciler.scope, after: rows.rows.at(-1)!.key },
      done: false,
      // The page publishes with its cursor, in the pass's fenced transaction.
      publish: (tx) =>
        withDatabaseOperationPhase("apply", async () => {
          await proposeOrAdvance(tx, current, computed, mode);
        }),
    };
  }
  return null;
}

/**
 * The kernel's own pass: visit every scope derived under older rules. Its
 * pages are deterministic and spend nothing, so like the derived snapshot
 * they queue for the write gate and one claim runs many of them.
 */
export function versionSweepPass(registry: () => KernelRegistry): Pass {
  return definePass({
    name: VERSION_SWEEP,
    window: "routine",
    gate: "queued",
    async run(db, cursor, claim) {
      const current = registry();
      const rules = await hashCanonical(
        rulesVector(current.reconcilers.values()),
      );
      return runClaimedPages(claim, cursor, async (cursor) => {
        const saved = versionSweepCursor.parse(cursor);
        const resume = saved.phase === "member" ? saved.resume : saved.at;
        const position =
          saved.rules === rules
            ? saved
            : { phase: "member" as const, at: null, resume, rules };
        if (position.phase === "member") {
          const page = await sweepPage(
            db,
            current,
            // A proposal stored under older rules holds its scope's gaps for
            // whoever they name, so it is revisited with the member gaps.
            (reconciler) => sql`${stale(reconciler)}
              AND s."mergedIntoKey" IS NULL
              AND s."scopeKey" IN (
                SELECT m."scopeKey" FROM "ScopeState" m
                WHERE m."scopeKind" = ${reconciler.scope}
                  AND m.gaps @> '[{"actor":"you"}]'::jsonb
                  AND jsonb_path_exists(m.gaps, ${MEMBER_WORK_GAP_PATH}::jsonpath)
                UNION ALL
                SELECT p."scopeKey" FROM "Drift" p
                WHERE p."scopeKind" = ${reconciler.scope})`,
            position.at,
          );
          if (page)
            return { ...page, cursor: { ...position, at: page.cursor } };
        }
        const page = await sweepPage(
          db,
          current,
          (reconciler) => stale(reconciler),
          resume,
        );
        return page
          ? { ...page, cursor: { phase: "all", at: page.cursor, rules } }
          : { cursor: null, done: true };
      });
    },
  });
}

const reclassifyCursor = z
  .object({
    phase: z.enum(["drift", "member"]),
    at: z.json().nullable(),
    rerunMemberGaps: z.boolean().default(false),
  })
  .nullable();

/** Re-evaluate stored Drifts, with an optional second scan of other member gaps. */
export function driftReclassifyPass(registry: () => KernelRegistry): Pass {
  return definePass({
    name: DRIFT_RECLASSIFY,
    window: "routine",
    gate: "queued",
    run: (db, cursor, claim) =>
      runClaimedPages(claim, cursor, async (cursor) => {
        const current = registry();
        const position = reclassifyCursor.parse(cursor) ?? {
          phase: "drift" as const,
          at: null,
          rerunMemberGaps: false,
        };
        if (position.phase === "drift") {
          const page = await sweepPage(
            db,
            current,
            proposed,
            position.at,
            "reclassify",
          );
          if (page)
            return { ...page, cursor: { ...position, at: page.cursor } };
        }
        if (!position.rerunMemberGaps) return { cursor: null, done: true };
        const after = z
          .object({ kind: z.string(), key: z.string() })
          .nullable()
          .catch(null)
          .parse(position.phase === "member" ? position.at : null);
        const kinds = [...current.reconcilers.keys()];
        const rows = await repositoryQueries(db).execute<{
          kind: string;
          key: string;
        }>(sql`
        SELECT s."scopeKind" AS kind, s."scopeKey" AS key FROM "ScopeState" s
        WHERE s."scopeKind" = ANY(${textArrayParam(kinds)}) AND s."mergedIntoKey" IS NULL
          AND s.gaps @> '[{"actor":"you"}]'::jsonb
          AND (s."scopeKind", s."scopeKey") > (${after?.kind ?? ""}, ${after?.key ?? ""})
          AND NOT EXISTS (SELECT 1 FROM "Drift" p
            WHERE p."scopeKind" = s."scopeKind" AND p."scopeKey" = s."scopeKey")
          AND NOT EXISTS (SELECT 1 FROM "ScopeDirty" d
            WHERE d."scopeKind" = s."scopeKind" AND d."scopeKey" = s."scopeKey")
        ORDER BY s."scopeKind", s."scopeKey" LIMIT ${SWEEP_PAGE}`);
        if (!rows.rows.length) return { cursor: null, done: true };
        const last = rows.rows.at(-1)!;
        return {
          cursor: {
            ...position,
            phase: "member",
            at: { kind: last.kind, key: last.key },
          },
          done: false,
          publish: async (tx) => {
            const dirtied = await markDirty(repositoryQueries(tx), current, {
              keys: [],
              discovers: rows.rows,
              reason: "drift-reclassify",
            });
            if (dirtied.count) await wakeAfterCommit(tx, dirtied);
          },
        };
      }),
  });
}

/** Start {@link driftReclassifyPass}; its pages wait for routine windows. */
export async function reclassifyDrifts(
  db: Database,
  registry: KernelRegistry,
  { rerunMemberGaps = false }: { rerunMemberGaps?: boolean } = {},
): Promise<{ proposals: number }> {
  const pass = registry.passes.get(DRIFT_RECLASSIFY);
  if (!pass)
    throw new KernelContractError("Drift re-classification is not registered");
  return householdWrite(db, async (tx) => {
    const q = repositoryQueries(tx);
    const [active] = (
      await q.execute<{ cursor: Json }>(sql`
      SELECT cursor FROM "Pass" WHERE name = ${pass.name} AND key = ${"default"}
        AND "doneAt" IS NULL AND "cancelledAt" IS NULL FOR UPDATE`)
    ).rows;
    if (
      active &&
      (reclassifyCursor.parse(active.cursor)?.rerunMemberGaps ?? false) !==
        rerunMemberGaps
    )
      throw new KernelRefusal(
        "A Drift scan is already running with a different member-gap option.",
      );
    const [count] = await q
      .select({ proposals: sql<number>`count(*)::int` })
      .from(drift);
    await startPass(tx, pass, {
      cursor: { phase: "drift", at: null, rerunMemberGaps },
    });
    return { proposals: count?.proposals ?? 0 };
  });
}

/** Whether any eligible scope was derived under different rules. */
export async function hasStaleScopes(
  db: Database,
  registry: KernelRegistry,
): Promise<boolean> {
  const reconcilers = [...registry.reconcilers.values()];
  if (!reconcilers.length) return false;
  const q = repositoryQueries(db);
  const rules = JSON.stringify(rulesVector(reconcilers));
  const token = crypto.randomUUID();
  const check = await q.execute<{ scan: boolean }>(sql`
    SELECT CASE WHEN EXISTS (
      SELECT 1 FROM "Pass" WHERE name = ${VERSION_SWEEP} AND key = 'eligibility'
        AND cursor = jsonb_build_object('rules', ${rules}::jsonb)
    ) THEN false ELSE cubby_begin_sweep_check(${rules}::jsonb, ${token}::uuid) END AS scan`);
  if (!check.rows[0]?.scan) return false;

  const result = await q.execute<{ stale: boolean }>(sql`
    SELECT ${sql.join(
      reconcilers.flatMap((reconciler) =>
        [sql`<`, sql`>`].map(
          (range) =>
            sql`EXISTS (SELECT 1 FROM "ScopeState" s WHERE ${stale(reconciler, range)})`,
        ),
      ),
      sql` OR `,
    )} AS stale`);
  const staleScopes = result.rows[0]?.stale ?? false;
  if (!staleScopes)
    await q.execute(sql`
      UPDATE "Pass" SET cursor = jsonb_build_object('rules', ${rules}::jsonb)
      WHERE name = ${VERSION_SWEEP} AND key = 'eligibility'
        AND cursor->>'token' = ${token}`);
  return staleScopes;
}

/** Claim a scope for an approval, dirtying it if it was clean. */
async function claimForApproval(
  q: Q,
  registry: KernelRegistry,
  scope: ScopeRef,
): Promise<ClaimedScope | null> {
  const token = crypto.randomUUID();
  const result = await q.execute<{
    seq: string | number;
    attempts: number;
    conflicts: number;
    updatedAt: string;
    deadline: string;
  }>(sql`
    INSERT INTO "ScopeDirty" ("scopeKind", "scopeKey", lane, seq, reason, "claimToken", "claimDeadline", "claimedSeq")
    VALUES (${scope.kind}, ${scope.key}, ${registry.laneOf(scope.kind)}, 1, ${"drift-approved"},
      ${token}::uuid, now() + make_interval(secs => ${CLAIM_LEASE_MS / 1000}), 1)
    ON CONFLICT ("scopeKind", "scopeKey") DO UPDATE SET routine = false, "claimToken" = excluded."claimToken",
      "claimDeadline" = excluded."claimDeadline", "claimedSeq" = "ScopeDirty".seq
    WHERE "ScopeDirty"."claimToken" IS NULL OR "ScopeDirty"."claimDeadline" <= now()
    RETURNING seq, attempts, conflicts, ${isoText(sql`"updatedAt"`)} AS "updatedAt", ${isoText(sql`"claimDeadline"`)} AS deadline`);
  const row = result.rows[0];
  return row
    ? {
        kind: scope.kind,
        key: scope.key,
        seq: Number(row.seq),
        attempts: row.attempts,
        conflicts: row.conflicts,
        dirtiedAt: fromIso(row.updatedAt) ?? new Date(),
        deadline: new Date(row.deadline),
        token,
      }
    : null;
}

class RefusedApproval extends Error {}

export type ApprovalOutcome =
  | "applied"
  | "advanced"
  | "stale"
  | "busy"
  | "missing";

const disagreementsOf = (difference: unknown): unknown[] =>
  z
    .object({ disagreements: z.array(z.unknown()).default([]) })
    .catch({ disagreements: [] })
    .parse(difference).disagreements;

/**
 * Approve one scope's proposal by its hash. Approval recomputes the scope
 * under the current rules with the baseline released; a proposal stored under
 * other rules, or whose re-derived proposal hash moved, is replaced and must
 * be approved again. A matching one applies exactly that difference under the
 * input fence and files the asks it counted.
 *
 * The claim, publication and decision share a transaction. A lost or failed
 * claim cannot expose synthetic dirty work to the runner.
 */
export async function approveDrift(
  db: Database,
  registry: KernelRegistry,
  actor: ActorContext,
  scope: ScopeRef,
  proposalHash: string,
): Promise<ApprovalOutcome> {
  const result = await approveOne(db, registry, actor, scope, proposalHash, {
    approvalScope: "item",
    mode: "member",
  });
  if (result === "applied") await wakeAfterCommit(db);
  return result;
}

async function approveOne(
  db: Database,
  registry: KernelRegistry,
  actor: ActorContext,
  scope: ScopeRef,
  proposalHash: string,
  options: {
    approvalScope: "item" | "class";
    mode: WriteMode;
    /** Cubby's rewrite approval: the money read-back that must hold. */
    guard?: ApplyGuard;
    /** The rule a Cubby approval cites on its Decision. */
    rule?: (plan: DriftPlan) => string;
  },
): Promise<ApprovalOutcome> {
  try {
    return await householdWrite(db, async (tx) => {
      const writes = repositoryQueries(tx);
      const [current] = await writes
        .select()
        .from(drift)
        .where(
          sql`${drift.scopeKind} = ${scope.kind} AND ${drift.scopeKey} = ${scope.key}`,
        );
      if (!current) return "missing";
      // Evidence or a decision resolves a disagreement.
      if (disagreementsOf(current.difference).length) return "stale";
      const reconciler = registry.reconcilers.get(scope.kind)!;
      // Ownership and liveness are implicit inputs to publication. Load them
      // under the same gate as the write, including rows the reconciler never reads.
      const [pair] = await computeDriftPairs(tx, registry, reconciler, [scope]);
      if (!pair?.visible.desired || !pair.hidden.desired) return "stale";
      if (current.proposalHash !== proposalHash) {
        return (await proposeOrAdvance(tx, registry, [pair], "reclassify"))
          ? "advanced"
          : "stale";
      }
      const plan = driftPlan(pair.visible, pair.hidden);
      const candidate = await proposalOf(writes, plan);
      if (
        current.rules !== reconciler.rules ||
        candidate.proposalHash !== proposalHash ||
        (options.guard && plan.ruling === "clean")
      ) {
        return (await proposeOrAdvance(tx, registry, [pair], "refresh"))
          ? "advanced"
          : "stale";
      }
      if (options.guard && plan.ruling !== "rewrite") {
        await recordDrifts(
          writes,
          [
            {
              ...plan,
              ruling: plan.ruling === "disagreement" ? "disagreement" : "hold",
            },
          ],
          { hold: true },
        );
        return "stale";
      }
      const claimed = await claimForApproval(writes, registry, scope);
      if (!claimed) return "busy";
      const [outcome] = await applyComputed(
        tx,
        registry,
        reconciler,
        [plan.computed],
        [claimed],
        {
          approval: plan,
          releaseBaseline: plan.releaseBaseline,
          mode: options.mode,
          guard: options.guard,
        },
      );
      if (outcome?.status !== "applied" && outcome?.status !== "waiting")
        throw new RefusedApproval();
      const lease = await writes.execute<{ live: boolean }>(
        sql`SELECT clock_timestamp() < ${claimed.deadline.toISOString()}::timestamptz AS live`,
      );
      if (!lease.rows[0]?.live) throw new RefusedApproval();
      await decide(tx, registry, actor, [
        {
          channel: "assignment",
          kind: "set",
          subject: driftSubject(scope),
          field: "approval",
          value: {
            proposalHash,
            scope: options.approvalScope,
            ...(options.rule ? { rule: options.rule(plan) } : {}),
          },
          proposalHash,
        },
      ]);
      return "applied";
    });
  } catch (error) {
    if (error instanceof RefusedApproval) return "stale";
    throw error;
  }
}

/** The rules a Cubby approval cites on its Decision. */
const MONEY_CONSERVING_RULE = "money-conserving rewrite";
const CORROBORATED_PROOF_RULE = "corroborated proof correction";
const PROVEN_INSERT_RULE = "independently proven insert";

/**
 * Cubby approves a rewrite itself (ADR 0029 section 11) through the same
 * gated approval, recording a Cubby-authored Decision citing the rule: under
 * the reconciler's money read-back where it declares one, else only as a
 * corroborated correction of the scope's own proofs. A proposal the guard
 * refuses, or that changed since it was ruled, becomes a Member hold with
 * its approve action.
 */
export async function approveByCubby(
  db: Database,
  registry: KernelRegistry,
  scope: ScopeRef,
  proposalHash: string,
): Promise<ApprovalOutcome | "held"> {
  const guard: ApplyGuard = async (tx, computed, diff) => {
    if (computed.reconciler.drift?.conserved)
      return conservationGuard(tx, computed, diff);
    const insert = isolatedInsert(computed, diff);
    const prove = computed.reconciler.drift?.provesInsert;
    if (insert && prove) {
      const before = await prove(tx, computed.scope, insert, false);
      if (before === null)
        throw new KernelRefusal("Current evidence does not prove the insert");
      return async () => {
        const after = await prove(tx, computed.scope, insert, true);
        if (after === null || canonicalJson(after) !== canonicalJson(before))
          throw new KernelRefusal("The insert did not preserve its read-back");
      };
    }
    return proofCorrectionGuard(tx, computed, diff);
  };
  const outcome = await approveOne(
    db,
    registry,
    systemActor(),
    scope,
    proposalHash,
    {
      approvalScope: "item",
      mode: "background",
      guard,
      rule: ({ computed, diff }) => {
        if (computed.reconciler.drift?.conserved) return MONEY_CONSERVING_RULE;
        if (
          computed.reconciler.drift?.provesInsert &&
          isolatedInsert(computed, diff)
        )
          return PROVEN_INSERT_RULE;
        return CORROBORATED_PROOF_RULE;
      },
    },
  );
  if (outcome !== "stale") return outcome;
  const gaps = [heldBaselineGap(scope, proposalHash)];
  // Only a proposal still waiting on Cubby's check becomes a Member hold;
  // the scope's other gaps stay. The write gate orders it with any refresh,
  // so it never names a hash a refresh has replaced.
  const held = await householdWrite(db, (tx) =>
    repositoryQueries(tx).execute<{ found: number }>(sql`
    UPDATE "ScopeState" s SET gaps = ${JSON.stringify(gaps)}::jsonb || ${otherGaps(sql`s.gaps`)},
      stage = ${resolveStage({ ended: false, stuck: false, working: false, gaps })},
      "nextActor" = ${nextActor(gaps)}, "firstGap" = ${gaps[0]!.input}
    WHERE s."scopeKind" = ${scope.kind} AND s."scopeKey" = ${scope.key}
      AND s.gaps @> ${JSON.stringify([{ input: CUBBY_DRIFT_CHECK_INPUT }])}::jsonb
      AND EXISTS (SELECT 1 FROM "Drift" p WHERE p."scopeKind" = s."scopeKind"
        AND p."scopeKey" = s."scopeKey" AND p."proposalHash" = ${proposalHash})
    RETURNING 1 AS found`),
  );
  return held.rows.length ? "held" : outcome;
}

/**
 * The money read-back of a Cubby approval. Before the writes it refuses a
 * rewrite that removes or changes a record a member's current Decision holds,
 * and reads the reconciler's money facts for every row the scope owns or
 * would write; after them the same read must be equal, or the approval rolls
 * back.
 */
const conservationGuard: ApplyGuard = async (tx, computed, diff) => {
  const conserved = computed.reconciler.drift?.conserved;
  if (!conserved)
    throw new KernelRefusal(
      `${computed.scope.kind} declares no money read-back`,
    );
  const subjects = [
    ...diff.removals.map((entry) => ({ target: entry.target, id: entry.id })),
    ...diff.updates.map((entry) => ({ target: entry.target, id: entry.id })),
  ]
    .filter((entry) => !entry.target.projection)
    .map((entry) => recordSubject(recordEntity(entry.target), entry.id));
  if (subjects.length) {
    const held = await repositoryQueries(tx).execute<{ found: number }>(sql`
      SELECT 1 AS found FROM (
        SELECT DISTINCT ON (subject, channel, slot) kind, "actorKind"
        FROM "Decision" WHERE subject = ANY(${textArrayParam([...new Set(subjects)])})
        ORDER BY subject, channel, slot, at DESC, id DESC
      ) current WHERE current.kind <> ${"release"} AND current."actorKind" = ${"member"}
      LIMIT 1`);
    if (held.rows.length)
      throw new KernelRefusal(
        "A member decision holds a record this change rewrites",
      );
  }
  const rows = [
    ...computed.owned.flatMap((record) =>
      record.stored
        ? [
            {
              table: record.target.name,
              id: record.entityId,
              values: record.stored,
            },
          ]
        : [],
    ),
    ...diff.inserts.map((entry) => ({
      table: entry.target.name,
      id: entry.id,
      values: entry.values,
    })),
    ...diff.updates.map((entry) => ({
      table: entry.target.name,
      id: entry.id,
      values: entry.row,
    })),
  ];
  const before = canonicalJson(await conserved(tx, rows));
  return async () => {
    const after = canonicalJson(await conserved(tx, rows));
    if (after !== before)
      throw new KernelRefusal(
        `${computed.scope.kind} ${computed.scope.key}: money read back changed`,
      );
  };
};

/**
 * The owner rule of a Cubby approval without a money read-back. The change
 * may only replace the scope's own proofs, and each fact's accepted binding
 * must already name the event its proof moves to, read inside the approval's
 * write transaction. Anything else rolls back and waits on a member.
 */
const proofCorrectionGuard: ApplyGuard = async (tx, computed, diff) => {
  const proofs = proofCorrections(computed, diff);
  if (!proofs || !(await corroboratedProofs(tx, computed, proofs)))
    throw new KernelRefusal(
      `${computed.scope.kind} ${computed.scope.key}: no current decision binding corroborates the corrected proof`,
    );
  return async () => {};
};

/** Approve current proposals with the same exact reviewed effect. */
export async function approveDriftClass(
  db: Database,
  registry: KernelRegistry,
  actor: ActorContext,
  kind: string,
  proposalHash: string,
): Promise<Record<ApprovalOutcome, number>> {
  const proposals = await repositoryQueries(db)
    .select({ key: drift.scopeKey })
    .from(drift)
    .where(
      sql`${drift.scopeKind} = ${kind} AND ${drift.proposalHash} = ${proposalHash}`,
    )
    .orderBy(drift.scopeKey)
    .limit(50);
  const counts = {
    applied: 0,
    advanced: 0,
    stale: 0,
    busy: 0,
    missing: 0,
  } satisfies Record<ApprovalOutcome, number>;
  for (const proposal of proposals) {
    const result = await approveOne(
      db,
      registry,
      actor,
      { kind, key: proposal.key },
      proposalHash,
      { approvalScope: "class", mode: "member" },
    );
    counts[result]++;
    if (result === "applied") await wakeAfterCommit(db);
  }
  return counts;
}
