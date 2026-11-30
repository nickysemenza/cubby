/**
 * Changes that would rewrite history (ADR 0029 section 11). The
 * `version.sweep` pass visits each scope derived under older rules and
 * computes its output from existing answers only; the ruling of the
 * difference decides who acts on it (`drift-ruling.ts`): clean and asks-only
 * scopes advance with their asks deferred, fills run normally under their
 * kept baseline, a rewrite Cubby approves itself under the reconciler's money
 * read-back, and
 * any other change becomes a `Drift` proposal that waits on a member.
 * Approval is a decision bound to the proposal hash, recomputed and applied
 * under the household gate with its claim and receipt in one transaction; it
 * applies the difference, files the asks and releases the scope's baseline
 * bindings.
 */
import { systemActor, type ActorContext } from "@cubby/schemas/context";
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
import {
  addedOwnership,
  describeDifference,
  difference,
  type Difference,
} from "./diff";
import { markDirty, readGatedKeyRevs } from "./dirty";
import {
  driftRuling,
  semanticallyEmpty,
  type DriftRuling,
} from "./drift-ruling";
import { householdWrite, type WriteMode } from "./gate";
import {
  CUBBY_DRIFT_CHECK_INPUT,
  DRIFT_GAP_INPUTS,
  cubbyDriftCheckGap,
  heldBaselineGap,
} from "./held-gap";
import {
  canonicalJson,
  driftSubject,
  hashCanonical,
  recordSubject,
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

/** What a scope last published, read for deferring its asks. */
export type DeferralState = {
  /** Its evidence fact set is the one its state last published, or it never ran. */
  sameEvidence: boolean;
  /** It has published, and nothing it read has changed since (`inputsHash`). */
  sameInputs: boolean;
  /** Asks already linked to it; they are owed whatever is deferred. */
  linked: ReadonlySet<string>;
  /** A Drift proposal under the current rules holds it. */
  drifted: boolean;
  /** Its stored gaps. */
  gaps: readonly KernelGap[];
};

const sameSet = (current: readonly string[], previous: readonly string[]) => {
  const before = new Set(previous);
  const now = new Set(current);
  return now.size === before.size && [...now].every((item) => before.has(item));
};

/** {@link DeferralState} for each computed scope, keyed by scope id. */
export async function deferralStates(
  q: Q,
  computed: readonly Computed[],
): Promise<Map<string, DeferralState>> {
  if (!computed.length) return new Map();
  const stored = await q.execute<{
    kind: string;
    key: string;
    version: number | null;
    evidence: string[];
    inputsHash: string | null;
    linked: string[];
    drifted: boolean;
    gaps: KernelGap[] | null;
  }>(sql`
    SELECT h.kind, h.key, s.version, s.gaps, s."inputsHash",
      coalesce((SELECT array_agg((i->'fact'->>'kind') || ':' || (i->'fact'->>'id'))
        FROM jsonb_array_elements(s.inputs) i WHERE i->>'kind' = ${"evidence"}), '{}') AS evidence,
      coalesce((SELECT array_agg(a."inputHash") FROM "AskScope" l JOIN "Ask" a ON a.id = l."askId"
        WHERE l."scopeKind" = h.kind AND l."scopeKey" = h.key), '{}') AS linked,
      EXISTS (SELECT 1 FROM "Drift" p WHERE p."scopeKind" = h.kind AND p."scopeKey" = h.key
        AND p.rules = h.rules) AS drifted
    FROM jsonb_to_recordset(${JSON.stringify(computed.map(({ scope, reconciler }) => ({ ...scope, rules: reconciler.rules })))}::jsonb)
      AS h(kind text, key text, rules text)
    LEFT JOIN "ScopeState" s ON s."scopeKind" = h.kind AND s."scopeKey" = h.key`);
  const byScope = new Map(
    computed.map((entry) => [scopeId(entry.scope), entry]),
  );
  return new Map(
    stored.rows.map((row) => {
      const entry = byScope.get(scopeId(row))!;
      const evidence = sameSet(
        entry.facts.map((fact) => `${fact.kind}:${fact.id}`),
        row.evidence,
      );
      return [
        scopeId(row),
        {
          // Before its first run, the cutover state is what it last published.
          sameEvidence: !row.version || evidence,
          sameInputs: !!row.version && row.inputsHash === entry.inputsHash,
          linked: new Set(row.linked),
          drifted: row.drifted,
          gaps: row.gaps ?? [],
        },
      ];
    }),
  );
}

/**
 * The asks a rerun does not file (ADR 0029 section 11): while nothing a scope
 * read has changed since it last published, a required question its last
 * publication did not link stays unasked, whether a sweep deferred it or a
 * rules revision added it. Changed inputs file it. Fills and optional asks
 * keep their own rules.
 */
export const deferredAsks = (
  entry: Computed,
  state: DeferralState | undefined,
): Set<string> =>
  new Set(
    state?.sameInputs
      ? entry.missing
          .filter(
            (missing) =>
              !missing.fill &&
              !missing.optional &&
              !state.linked.has(missing.inputHash),
          )
          .map((missing) => missing.inputHash)
      : [],
  );

/**
 * An empty legacy baseline can keep its evidence without opening fresh work,
 * while that evidence is what it was deferred on: changed evidence is new
 * work for the ordinary path, which files the asks of a difference that
 * changes nothing and holds any other for a member. A scope
 * that owes a linked Ask or holds a Drift proposal under the current rules
 * defers nothing.
 */
export const historicalDeferral = (
  entry: Computed,
  state: DeferralState | undefined,
): boolean =>
  historicalScope(entry) &&
  !!state?.sameEvidence &&
  !state.linked.size &&
  !state.drifted;

/**
 * Fence one page's input revisions, then publish it by ruling (ADR 0029
 * section 11): clean scopes advance with their dependencies and stale
 * proposals cleared; optional asks, the historical asks of an empty legacy
 * baseline and every ask of a difference that changes nothing are deferred
 * rather than opened; in a sweep, fills go dirty so a normal run fills under
 * the kept baseline; the rest become proposals. A `refresh` (an approval found
 * its proposal changed) admits no work: it records the proposal with the gaps
 * of its new ruling, or retires one that is now clean. A `reclassify` only
 * advances clean scopes and leaves every other stored proposal as stored.
 * Sweep tables hold no money-lane column; the caller's transaction opens with
 * the write gate, before any row this page locks, so the revision read here
 * follows it.
 */
async function proposeOrAdvance(
  tx: Database,
  registry: KernelRegistry,
  computed: readonly Computed[],
  mode: "sweep" | "refresh" | "reclassify" = "sweep",
): Promise<void> {
  const q = repositoryQueries(tx);
  // Only a scope with asks to defer or keep needs what it last published.
  const states = await deferralStates(
    q,
    computed.filter((entry) => entry.desired && entry.missing.length),
  );
  type Outcome = "clean" | "fill" | DriftRuling;
  const plans = computed.flatMap((entry) => {
    if (entry.error !== null || !entry.desired) return [];
    const diff = difference(entry, { releaseBaseline: true });
    // A clean sweep publishes no work. Routine triggers still belong in the
    // approval hash when another effect makes publication necessary.
    const unchanged =
      semanticallyEmpty(diff) &&
      !entry.desired.disagreements.length &&
      !entry.desired.attachments?.length;
    // A rules sweep can leave accepted values in place without re-asking for
    // enrichment. Blank fills still run through their reconciler.
    const state = states.get(scopeId(entry.scope));
    const deferHistorical = historicalDeferral(entry, state);
    const deferred = new Set(
      entry.missing
        .filter(
          (missing) =>
            (missing.optional && !missing.fill) ||
            (deferHistorical && missing.historical),
        )
        .map((missing) => missing.inputHash),
    );
    const needed = entry.missing.filter(
      (missing) => !deferred.has(missing.inputHash),
    );
    const plan = (outcome: Outcome, unfiled = deferred) => ({
      computed: entry,
      diff,
      outcome,
      unfiled,
    });
    if (unchanged && !needed.length) return [plan("clean")];
    if (
      mode === "sweep" &&
      unchanged &&
      !deferred.size &&
      needed.every((missing) => missing.fill)
    )
      return [plan("fill")];
    // A difference that changes nothing advances, and its asks wait until
    // its evidence changes: nothing is spent or held. Asks already linked
    // stay owed.
    const everyAsk = () =>
      new Set(
        entry.missing
          .filter((missing) => !state?.linked.has(missing.inputHash))
          .map((missing) => missing.inputHash),
      );
    if (unchanged) return [plan("clean", everyAsk())];
    const ruling = driftRuling(entry, diff);
    if (ruling === "clean") return [plan("clean", everyAsk())];
    // A re-classification only clears what now changes nothing; every other
    // stored proposal stays as it is, so it spends nothing and writes no record.
    if (mode === "reclassify") return [];
    if (ruling === "fill") return [plan(mode === "sweep" ? "fill" : "hold")];
    return [plan(ruling)];
  });
  const keys = [
    ...new Set(plans.flatMap((plan) => [...plan.computed.keys.keys()])),
  ].sort();
  const revisions = await readGatedKeyRevs(q, keys);
  const fenced = plans.filter((plan) =>
    [...plan.computed.keys].every(([key, rev]) => revisions.get(key) === rev),
  );
  const clean = fenced
    .filter((plan) => plan.outcome === "clean")
    .map(({ computed: entry, unfiled }) => {
      // An ask still owed keeps the gap its scope stored for it; only the
      // Drift's own gap goes.
      const stored = states.get(scopeId(entry.scope))?.gaps ?? [];
      const gaps = entry
        .desired!.gaps.filter(
          (gap) => gap.inputHash === null || !unfiled.has(gap.inputHash),
        )
        .map(
          (gap) =>
            (gap.inputHash &&
              stored.find((kept) => kept.inputHash === gap.inputHash)) ||
            gap,
        );
      return {
        kind: entry.scope.kind,
        key: entry.scope.key,
        version: entry.reconciler.version,
        rules: entry.reconciler.rules,
        gaps,
        inputs: usedInputs(entry),
        stage: resolveStage({
          ended: false,
          stuck: false,
          working: false,
          gaps,
        }),
        nextActor: nextActor(gaps),
        firstGap: gaps[0]?.input ?? null,
        inputsHash: entry.inputsHash,
        durationMs: Math.round(entry.durationMs),
        keys: [...entry.keys.keys()],
      };
    });
  // A scope that went dirty keeps its version, dependencies and proposal.
  // Dependencies are replaced by difference so the delete and insert touch
  // disjoint rows within the one statement.
  for (const page of scopeDependencyPages(clean))
    await q.execute(sql`
      WITH incoming AS (
        SELECT * FROM jsonb_to_recordset(${JSON.stringify(page)}::jsonb) AS incoming(
          kind text, key text, version int, rules text, gaps jsonb, inputs jsonb, stage text,
          "nextActor" text, "firstGap" text, "inputsHash" text, "durationMs" int, keys jsonb)
      ), advanced AS (
        UPDATE "ScopeState" s SET version = incoming.version, rules = incoming.rules,
          gaps = incoming.gaps, inputs = incoming.inputs, stage = incoming.stage,
          "nextActor" = incoming."nextActor", "firstGap" = incoming."firstGap",
          "inputsHash" = incoming."inputsHash", "durationMs" = incoming."durationMs",
          "reconciledAt" = now(), "errorClass" = NULL, error = NULL
        FROM incoming
        WHERE s."scopeKind" = incoming.kind AND s."scopeKey" = incoming.key
          AND NOT EXISTS (SELECT 1 FROM "ScopeDirty" d WHERE d."scopeKind" = s."scopeKind" AND d."scopeKey" = s."scopeKey")
        RETURNING s."scopeKind" AS kind, s."scopeKey" AS key, incoming.keys
      ), ${scopeDependencyChanges("advanced")}
      DELETE FROM "Drift" p USING advanced
      WHERE p."scopeKind" = advanced.kind AND p."scopeKey" = advanced.key`);
  const fills = fenced.filter((plan) => plan.outcome === "fill");
  if (fills.length) {
    const dirtied = await markDirty(q, registry, {
      keys: [],
      discovers: fills.map((plan) => plan.computed.scope),
      reason: "sweep:fill",
    });
    if (dirtied.count) await wakeAfterCommit(tx, dirtied);
  }
  const drifts = fenced.flatMap((plan) =>
    plan.outcome === "rewrite" ||
    plan.outcome === "hold" ||
    plan.outcome === "disagreement"
      ? [{ computed: plan.computed, diff: plan.diff, ruling: plan.outcome }]
      : [],
  );
  // A refresh replaces the proposal's gaps too: a gap never names, or lets
  // Cubby approve, a proposal hash that is no longer stored.
  await recordDrifts(q, drifts, { hold: true });
  if (drifts.some((plan) => plan.ruling === "rewrite"))
    await startCubbyDriftDecisions(tx, registry);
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
export async function proposalOf(q: Q, computed: Computed, diff: Difference) {
  const asks = computed.missing
    .map(({ envelope, inputHash }) => ({
      feature: envelope.feature,
      inputHash,
    }))
    .sort((a, b) => a.inputHash.localeCompare(b.inputHash));
  const proposal = {
    difference: Object.assign({}, describeDifference(diff), {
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
  // A disagreement leads with the gaps that resolve it; its hold follows
  // with nothing to approve, since approval cannot bypass it.
  if (ruling === "disagreement")
    return [
      ...(computed.desired?.gaps ?? []),
      { ...heldBaselineGap(computed.scope, proposalHash), actions: [] },
    ];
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
  proposals: readonly {
    computed: Computed;
    diff: Difference;
    ruling: DriftRuling;
  }[],
  options: { hold?: boolean } = {},
): Promise<void> {
  if (!proposals.length) return;
  const rows = await Promise.all(
    proposals.map(async ({ computed, diff, ruling }) => {
      const proposal = await proposalOf(q, computed, diff);
      const gaps = driftGaps(computed, ruling, proposal.proposalHash);
      return {
        scopeKind: computed.scope.kind,
        scopeKey: computed.scope.key,
        version: computed.reconciler.version,
        rules: computed.reconciler.rules,
        inputsHash: computed.inputsHash,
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
        "inputsHash" text, difference jsonb, "askCount" int, asks jsonb, gaps jsonb,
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
        "nextActor" = incoming."nextActor", "firstGap" = incoming."firstGap"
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
    const computed = await computeBatch(
      repositoryQueries(db),
      current,
      reconciler,
      rows.rows.map((row) => ({ kind: reconciler.scope, key: row.key })),
      { db, locked: false, hideBaseline: true },
    );
    return {
      cursor: { kind: reconciler.scope, after: rows.rows.at(-1)!.key },
      done: false,
      // The page publishes with its cursor, in the pass's fenced transaction.
      publish: (tx) =>
        withDatabaseOperationPhase("apply", () =>
          proposeOrAdvance(tx, current, computed, mode),
        ),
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
    run: (db, cursor, claim) =>
      runClaimedPages(
        claim,
        cursor,
        async (page) =>
          (await sweepPage(
            db,
            registry(),
            (reconciler) => stale(reconciler),
            page,
          )) ?? { cursor: null, done: true },
      ),
  });
}

const reclassifyCursor = z
  .object({
    phase: z.enum(["drift", "member"]),
    at: z.json().nullable(),
    /** Whether the member phase runs; it can file paid asks. Absent means no. */
    member: z.boolean().optional(),
  })
  .nullable();

/**
 * Re-derive Needs you once under the current Drift rules, inside routine
 * windows. Every stored proposal goes through the Drift rules: one whose
 * difference now changes no record, ownership or binding advances, its asks
 * deferred, and its hold clears; every other proposal stays as stored. This
 * phase writes no record and files no ask. With `member`, every other scope
 * with a member gap then runs normally, which can file paid asks and fill
 * empty values. Pages stay at the sweep's size and queue for the write gate.
 */
export function driftReclassifyPass(registry: () => KernelRegistry): Pass {
  return definePass({
    name: DRIFT_RECLASSIFY,
    window: "routine",
    gate: "queued",
    run: (db, cursor, claim) =>
      runClaimedPages(claim, cursor, (page) =>
        reclassifyPage(db, registry(), page),
      ),
  });
}

async function reclassifyPage(
  db: Database,
  current: KernelRegistry,
  cursor: Json | null,
): Promise<PassResult> {
  const position = reclassifyCursor.parse(cursor) ?? {
    phase: "drift" as const,
    at: null,
  };
  // Only a start that asked for it reruns member-gap scopes.
  if (position.member !== true && position.phase === "member")
    return { cursor: null, done: true };
  if (position.phase === "drift") {
    const page = await sweepPage(
      db,
      current,
      proposed,
      position.at,
      "reclassify",
    );
    if (page)
      return {
        ...page,
        cursor: {
          phase: "drift",
          at: page.cursor,
          member: position.member === true,
        },
      };
    if (position.member !== true) return { cursor: null, done: true };
  }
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
      phase: "member",
      at: { kind: last.kind, key: last.key },
      member: true,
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
}

/**
 * Start {@link driftReclassifyPass}; its pages wait for routine windows.
 * `rerunMemberGaps` adds its member phase. A start while one runs with the
 * other choice is refused rather than merged into it.
 */
export async function reclassifyDrifts(
  db: Database,
  registry: KernelRegistry,
  options: { rerunMemberGaps?: boolean } = {},
): Promise<{ proposals: number }> {
  const pass = registry.passes.get(DRIFT_RECLASSIFY);
  if (!pass)
    throw new KernelContractError("Drift re-classification is not registered");
  const rerun = options.rerunMemberGaps ?? false;
  const [active] = (
    await repositoryQueries(db).execute<{ cursor: Json | null }>(sql`
      SELECT cursor FROM "Pass" WHERE name = ${DRIFT_RECLASSIFY} AND key = ${"default"}
        AND "doneAt" IS NULL AND "cancelledAt" IS NULL`)
  ).rows;
  if (
    active &&
    (reclassifyCursor.catch(null).parse(active.cursor)?.member === true) !==
      rerun
  )
    throw new KernelContractError(
      `Drift re-classification is already running ${rerun ? "without" : "with"} rerunMemberGaps; start again once it finishes.`,
    );
  const [count] = await repositoryQueries(db)
    .select({ proposals: sql<number>`count(*)::int` })
    .from(drift);
  await startPass(db, pass, {
    cursor: {
      phase: "drift",
      at: null,
      member: rerun,
    },
  });
  return { proposals: count?.proposals ?? 0 };
}

/** Whether any eligible scope was derived under different rules. */
export async function hasStaleScopes(
  db: Database,
  registry: KernelRegistry,
): Promise<boolean> {
  const reconcilers = [...registry.reconcilers.values()];
  if (!reconcilers.length) return false;
  const q = repositoryQueries(db);
  const rules = JSON.stringify(
    Object.fromEntries(reconcilers.map(({ scope, rules }) => [scope, rules])),
  );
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

export type ApprovalOutcome = "applied" | "stale" | "busy" | "missing";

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
    rule?: string;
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
      if (current.proposalHash !== proposalHash) return "stale";
      // Evidence or a decision resolves a disagreement.
      if (disagreementsOf(current.difference).length) return "stale";
      const reconciler = registry.reconcilers.get(scope.kind)!;
      // Ownership and liveness are implicit inputs to publication. Load them
      // under the same gate as the write, including rows the reconciler never reads.
      const [computed] = await computeBatch(
        writes,
        registry,
        reconciler,
        [scope],
        {
          db: tx,
          locked: false,
          hideBaseline: true,
        },
      );
      if (!computed?.desired || computed.error !== null) return "stale";
      const diff = difference(computed, { releaseBaseline: true });
      const candidate = await proposalOf(writes, computed, diff);
      if (
        current.rules !== reconciler.rules ||
        candidate.proposalHash !== proposalHash
      ) {
        // Refresh without admitting work, or retire a proposal that is now clean.
        await proposeOrAdvance(tx, registry, [computed], "refresh");
        return "stale";
      }
      // Cubby approves only what still rules a money-conserving rewrite;
      // anything else waits on a member under this same hash, and a proposal
      // with nothing left is retired.
      const ruling = driftRuling(computed, diff);
      if (options.guard && ruling === "clean") {
        await proposeOrAdvance(tx, registry, [computed], "refresh");
        return "stale";
      }
      if (options.guard && ruling !== "rewrite") {
        await recordDrifts(
          writes,
          [
            {
              computed,
              diff,
              ruling: ruling === "disagreement" ? ruling : "hold",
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
        [computed],
        [claimed],
        {
          releaseBaseline: true,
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
            ...(options.rule ? { rule: options.rule } : {}),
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

/** The rule a Cubby approval cites on its Decision. */
const MONEY_CONSERVING_RULE = "money-conserving rewrite";

/**
 * Cubby approves a rewrite itself (ADR 0029 section 11) through the same
 * gated approval, under the reconciler's money read-back, recording a
 * Cubby-authored Decision citing the rule. A proposal whose money facts read
 * back changed, or that changed since it was ruled, becomes a Member hold
 * with its approve action.
 */
export async function approveByCubby(
  db: Database,
  registry: KernelRegistry,
  scope: ScopeRef,
  proposalHash: string,
): Promise<ApprovalOutcome | "held"> {
  const outcome = await approveOne(
    db,
    registry,
    systemActor(),
    scope,
    proposalHash,
    {
      approvalScope: "item",
      mode: "background",
      guard: conservationGuard,
      rule: MONEY_CONSERVING_RULE,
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
  const counts = { applied: 0, stale: 0, busy: 0, missing: 0 } satisfies Record<
    ApprovalOutcome,
    number
  >;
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
