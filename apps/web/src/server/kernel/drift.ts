/**
 * Changes that would rewrite history (ADR 0029 section 11). The
 * `version.sweep` pass visits each scope derived under older rules and
 * computes its output from existing answers only; the ruling of the
 * difference decides who acts on it (`drift-ruling.ts`): clean scopes advance,
 * fills and asks-only scopes run normally under their kept baseline, a
 * rewrite Cubby approves itself under the reconciler's money read-back, and
 * any other change becomes a `Drift` proposal that waits on a member.
 * Approval is a decision bound to the proposal hash; it applies the
 * difference, files the asks and releases the scope's baseline bindings.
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
import { CLAIM_LEASE_MS, releaseClaim, type ClaimedScope } from "./claim";
import {
  computeBatch,
  recordEntity,
  usedInputs,
  type Computed,
} from "./compute";
import { decide } from "./decide";
import {
  definePass,
  type Json,
  type Pass,
  type PassResult,
  type Reconciler,
  type ScopeRef,
} from "./define";
import { describeDifference, difference, type Difference } from "./diff";
import { markDirty, readGatedKeyRevs } from "./dirty";
import { driftRuling, newAttachments, type DriftRuling } from "./drift-ruling";
import { householdWrite, type WriteMode } from "./gate";
import {
  CUBBY_DRIFT_CHECK_INPUT,
  cubbyDriftCheckGap,
  disagreementGaps,
  heldBaselineGap,
} from "./held-gap";
import {
  canonicalJson,
  driftSubject,
  hashCanonical,
  recordSubject,
} from "./keys";
import { startPass } from "./pass";
import { KernelContractError } from "./reads";
import type { KernelRegistry } from "./registry";
import {
  scopeDependencyChanges,
  scopeDependencyPages,
} from "./scope-dependencies";
import { wakeAfterCommit, wakeClaimRecovery } from "./wake";

type Q = Pick<RepositoryQueryClient, "execute" | "insert" | "select">;

export const VERSION_SWEEP = "version.sweep";
/** The one-shot sweep that re-classifies every stored proposal under current rules. */
export const DRIFT_RECLASSIFY = "drift.reclassify";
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

const scopeId = (scope: ScopeRef) => `${scope.kind}\u0000${scope.key}`;

/**
 * The baseline-held computation of each scope whose baseline-released one
 * only adds asks: what a normal run would derive, read before the publishing
 * transaction.
 */
async function heldComputations(
  db: Database,
  registry: KernelRegistry,
  computed: readonly Computed[],
): Promise<ReadonlyMap<string, Computed>> {
  const asks = computed.filter(
    (entry) =>
      entry.error === null &&
      !!entry.desired &&
      driftRuling(entry, difference(entry, { releaseBaseline: true })) ===
        "asks",
  );
  if (!asks.length) return new Map();
  const held = await computeBatch(
    repositoryQueries(db),
    registry,
    asks[0]!.reconciler,
    asks.map((entry) => entry.scope),
    { db, locked: false, hideBaseline: false },
  );
  return new Map(held.map((entry) => [scopeId(entry.scope), entry]));
}

/**
 * Fence one page's input revisions, then publish it by ruling (ADR 0029
 * section 11): clean scopes advance with their dependencies and stale
 * proposals cleared; a scope whose newer derivation only adds asks advances
 * under its baseline-held computation without filing them, since a rules
 * revision alone never re-asks accepted history (ADR 0028 item 6); fills go
 * dirty so a normal run fills under the kept baseline; the rest become
 * proposals. Sweep tables hold no money-lane column; the caller's
 * transaction opens with the write gate, before any row this page locks, so
 * the revision read here follows it.
 */
async function proposeOrAdvance(
  tx: Database,
  registry: KernelRegistry,
  computed: readonly Computed[],
  held: ReadonlyMap<string, Computed>,
): Promise<void> {
  const q = repositoryQueries(tx);
  const plans = computed.flatMap((entry) => {
    if (entry.error !== null || !entry.desired) return [];
    const diff = difference(entry, { releaseBaseline: true });
    const ruling = driftRuling(entry, diff);
    if (ruling !== "asks")
      return [{ computed: entry, diff, ruling, advance: entry }];
    const kept = held.get(scopeId(entry.scope));
    const keptRuling =
      kept && kept.error === null && kept.desired
        ? driftRuling(kept, difference(kept, { releaseBaseline: false }))
        : null;
    return [
      keptRuling === "clean" || keptRuling === "asks"
        ? { computed: entry, diff, ruling: "clean" as const, advance: kept! }
        : keptRuling === "fill"
          ? { computed: entry, diff, ruling: "fill" as const, advance: entry }
          : { computed: entry, diff, ruling: "hold" as const, advance: entry },
    ];
  });
  const keys = [
    ...new Set(
      plans.flatMap((plan) => [
        ...plan.computed.keys.keys(),
        ...plan.advance.keys.keys(),
      ]),
    ),
  ].sort();
  const revisions = await readGatedKeyRevs(q, keys);
  const fenced = plans.filter((plan) =>
    [...plan.computed.keys, ...plan.advance.keys].every(
      ([key, rev]) => revisions.get(key) === rev,
    ),
  );
  const clean = fenced
    .filter((plan) => plan.ruling === "clean")
    .map(({ advance: entry }) => {
      // Asks a rules revision would add are not filed, so they are not gaps.
      const unfiled = new Set(
        entry.missing.map((missing) => missing.inputHash),
      );
      const gaps = entry.desired!.gaps.filter(
        (gap) => !gap.inputHash || !unfiled.has(gap.inputHash),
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
  const fills = fenced.filter((plan) => plan.ruling === "fill");
  if (fills.length) {
    const dirtied = await markDirty(q, registry, {
      keys: [],
      discovers: fills.map((plan) => plan.computed.scope),
      reason: "sweep:fill",
    });
    if (dirtied.count) await wakeAfterCommit(tx, dirtied);
  }
  const drifts = fenced.filter(
    (plan) =>
      plan.ruling === "rewrite" ||
      plan.ruling === "hold" ||
      plan.ruling === "disagreement",
  );
  await recordDrifts(q, drifts, { hold: true });
  if (drifts.some((plan) => plan.ruling === "rewrite"))
    await startCubbyDriftDecisions(tx, registry);
}

/** Recent answers per feature and tier that set a proposal's cost estimate. */
const COST_HISTORY = 100;

/**
 * What a member approves: the exact difference with the baseline released,
 * the disagreements and the ask count. Storage and approval derive the hash
 * here so an approval applies only the difference it was shown.
 */
export async function proposalOf(computed: Computed, diff: Difference) {
  // Publication writes ownership outside the difference; the proposal names
  // it so an approval covers it (an empty list keeps older hashes).
  const ownership = {
    attach: newAttachments(computed).map((entry) => ({
      table: entry.target.name,
      naturalKey: entry.naturalKey,
      id: entry.id,
    })),
    reject: diff.rejections.map((entry) => ({
      table: entry.target.name,
      id: entry.id,
    })),
  };
  const proposal = {
    difference: Object.assign(
      {},
      describeDifference(diff),
      { disagreements: computed.desired?.disagreements ?? [] },
      ownership.attach.length || ownership.reject.length ? { ownership } : {},
    ),
    askCount: computed.missing.length,
  };
  return { ...proposal, proposalHash: await hashCanonical(proposal) };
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
 * `hold`, the same statement gives each scope's state the gaps of its
 * proposal's ruling, as a held apply writes them: the scope keeps its version
 * and dependencies until an approval or a later run replaces its gaps. A
 * scope that went dirty keeps its state. Each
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
      const proposal = await proposalOf(computed, diff);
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
      UPDATE "ScopeState" s SET gaps = incoming.gaps, stage = incoming.stage,
        "nextActor" = incoming."nextActor", "firstGap" = incoming."firstGap"
      FROM incoming
      WHERE ${options.hold === true} AND s."scopeKind" = incoming."scopeKind" AND s."scopeKey" = incoming."scopeKey"
        AND NOT EXISTS (SELECT 1 FROM "ScopeDirty" d
          WHERE d."scopeKind" = s."scopeKind" AND d."scopeKey" = s."scopeKey")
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
    const held = await heldComputations(db, current, computed);
    return {
      cursor: { kind: reconciler.scope, after: rows.rows.at(-1)!.key },
      done: false,
      // The page publishes with its cursor, in the pass's fenced transaction.
      publish: (tx) =>
        withDatabaseOperationPhase("apply", () =>
          proposeOrAdvance(tx, current, computed, held),
        ),
    };
  }
  return null;
}

/** The kernel's own pass: visit every scope derived under older rules. */
export function versionSweepPass(registry: () => KernelRegistry): Pass {
  return definePass({
    name: VERSION_SWEEP,
    window: "routine",
    run: async (db, cursor) =>
      (await sweepPage(
        db,
        registry(),
        (reconciler) => stale(reconciler),
        cursor,
      )) ?? {
        cursor: null,
        done: true,
      },
  });
}

const reclassifyCursor = z
  .object({
    phase: z.enum(["drift", "member"]),
    at: z.json().nullable(),
  })
  .nullable();

/**
 * Re-derive Needs you once under the current Drift rules, inside routine
 * windows: every stored proposal goes through the Drift rules, then every
 * other scope with a member gap runs normally, so gaps Cubby now routes to
 * itself or an agent leave Needs you. Pages stay at the sweep's size.
 */
export function driftReclassifyPass(registry: () => KernelRegistry): Pass {
  return definePass({
    name: DRIFT_RECLASSIFY,
    window: "routine",
    async run(db, cursor) {
      const current = registry();
      const position = reclassifyCursor.parse(cursor) ?? {
        phase: "drift" as const,
        at: null,
      };
      if (position.phase === "drift") {
        const page = await sweepPage(db, current, proposed, position.at);
        if (page)
          return { ...page, cursor: { phase: "drift", at: page.cursor } };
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
        cursor: { phase: "member", at: { kind: last.kind, key: last.key } },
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
    },
  });
}

/** Start {@link driftReclassifyPass}; its pages wait for routine windows. */
export async function reclassifyDrifts(
  db: Database,
  registry: KernelRegistry,
): Promise<{ proposals: number }> {
  const pass = registry.passes.get(DRIFT_RECLASSIFY);
  if (!pass)
    throw new KernelContractError("Drift re-classification is not registered");
  const [count] = await repositoryQueries(db)
    .select({ proposals: sql<number>`count(*)::int` })
    .from(drift);
  await startPass(db, pass);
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
): Promise<(ClaimedScope & { inserted: boolean }) | null> {
  const token = crypto.randomUUID();
  const result = await q.execute<{
    seq: string | number;
    attempts: number;
    conflicts: number;
    updatedAt: string;
    deadline: string;
    inserted: boolean;
  }>(sql`
    INSERT INTO "ScopeDirty" ("scopeKind", "scopeKey", lane, seq, reason, "claimToken", "claimDeadline", "claimedSeq")
    VALUES (${scope.kind}, ${scope.key}, ${registry.laneOf(scope.kind)}, 1, ${"drift-approved"},
      ${token}::uuid, now() + make_interval(secs => ${CLAIM_LEASE_MS / 1000}), 1)
    ON CONFLICT ("scopeKind", "scopeKey") DO UPDATE SET routine = false, "claimToken" = excluded."claimToken",
      "claimDeadline" = excluded."claimDeadline", "claimedSeq" = "ScopeDirty".seq
    WHERE "ScopeDirty"."claimToken" IS NULL OR "ScopeDirty"."claimDeadline" <= now()
    RETURNING seq, attempts, conflicts, ${isoText(sql`"updatedAt"`)} AS "updatedAt", ${isoText(sql`"claimDeadline"`)} AS deadline,
      (xmax = 0) AS inserted`);
  const row = result.rows[0];
  if (row) await wakeClaimRecovery(new Date(row.deadline));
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
        inserted: row.inserted,
      }
    : null;
}

/**
 * Settle the dirty row an approval claimed without applying: one the approval
 * itself created is deleted unless something dirtied the scope since, so a
 * refused approval leaves no run that could publish what it refused; an
 * existing one is released for its own run.
 */
async function settleApprovalClaim(
  q: Q,
  scope: ScopeRef,
  claimed: ClaimedScope & { inserted: boolean },
): Promise<void> {
  if (claimed.inserted)
    await q.execute(sql`
      DELETE FROM "ScopeDirty"
      WHERE "scopeKind" = ${scope.kind} AND "scopeKey" = ${scope.key}
        AND seq = ${claimed.seq} AND reason = ${"drift-approved"}
        AND ("claimToken" IS NULL OR "claimToken" = ${claimed.token}::uuid)`);
  else
    await releaseClaim(
      q,
      { table: "ScopeDirty", kind: scope.kind, key: scope.key },
      claimed.token,
    );
}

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
 * Approval wakes the runner after commit however it ends: its decision
 * dirties the scopes that read it, its publication can file queued Asks
 * without dirtying anything, and a stale, conflicting or failed approval
 * releases or backs off the dirty row it claimed. None of those wakes on its
 * own outside a delivery.
 */
export async function approveDrift(
  db: Database,
  registry: KernelRegistry,
  actor: ActorContext,
  scope: ScopeRef,
  proposalHash: string,
): Promise<ApprovalOutcome> {
  try {
    return await approveOne(db, registry, actor, scope, proposalHash, {
      recorded: false,
      mode: "member",
    });
  } finally {
    await wakeAfterCommit(db);
  }
}

async function approveOne(
  db: Database,
  registry: KernelRegistry,
  actor: ActorContext,
  scope: ScopeRef,
  proposalHash: string,
  options: { recorded: boolean; mode: WriteMode; guard?: ApplyGuard },
): Promise<ApprovalOutcome> {
  const q = repositoryQueries(db);
  const [proposal] = await q
    .select()
    .from(drift)
    .where(
      sql`${drift.scopeKind} = ${scope.kind} AND ${drift.scopeKey} = ${scope.key}`,
    );
  if (!proposal) return "missing";
  if (proposal.proposalHash !== proposalHash) return "stale";
  // Evidence or a decision resolves a disagreement; approval cannot.
  if (disagreementsOf(proposal.difference).length) return "stale";
  if (!options.recorded)
    await decide(db, registry, actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: driftSubject(scope),
        field: "approval",
        value: { proposalHash },
        proposalHash,
      },
    ]);
  const claimed = await claimForApproval(q, registry, scope);
  if (!claimed) return "busy";
  const reconciler = registry.reconcilers.get(scope.kind)!;
  const [computed] = await computeBatch(q, registry, reconciler, [scope], {
    db,
    locked: false,
    hideBaseline: true,
  });
  if (
    proposal.rules !== reconciler.rules ||
    computed!.error !== null ||
    !computed!.desired ||
    !!computed!.desired.disagreements.length ||
    (
      await proposalOf(
        computed!,
        difference(computed!, { releaseBaseline: true }),
      )
    ).proposalHash !== proposalHash
  ) {
    await settleApprovalClaim(q, scope, claimed);
    const held = await heldComputations(db, registry, [computed!]);
    await householdWrite(db, (tx) =>
      proposeOrAdvance(tx, registry, [computed!], held),
    );
    return "stale";
  }
  const [outcome] = await applyComputed(
    db,
    registry,
    reconciler,
    [computed!],
    [claimed],
    {
      releaseBaseline: true,
      mode: options.mode,
      guard: options.guard,
    },
  );
  if (outcome!.status === "applied" || outcome!.status === "waiting")
    return "applied";
  await settleApprovalClaim(q, scope, claimed);
  return "stale";
}

/** The rule a Cubby approval cites on its Decision. */
const MONEY_CONSERVING_RULE = "money-conserving rewrite";

/**
 * Cubby approves a rewrite itself (ADR 0029 section 11): a Cubby-authored
 * Decision citing the rule, then the approval applies under the reconciler's
 * money read-back. A proposal Cubby already tried, or one whose money facts
 * read back changed, becomes a Member hold with its approve action.
 */
export async function approveByCubby(
  db: Database,
  registry: KernelRegistry,
  scope: ScopeRef,
  proposalHash: string,
): Promise<ApprovalOutcome | "held"> {
  const q = repositoryQueries(db);
  const tried = await q.execute<{ found: number }>(sql`
    SELECT 1 AS found FROM "Decision"
    WHERE subject = ${driftSubject(scope)} AND field = ${"approval"}
      AND "proposalHash" = ${proposalHash} AND "actorKind" = ${"system"}
    LIMIT 1`);
  const outcome = tried.rows.length
    ? "stale"
    : await (async () => {
        await decide(db, registry, systemActor(), [
          {
            channel: "assignment",
            kind: "set",
            subject: driftSubject(scope),
            field: "approval",
            value: { proposalHash, rule: MONEY_CONSERVING_RULE },
            proposalHash,
          },
        ]);
        return approveOne(db, registry, systemActor(), scope, proposalHash, {
          recorded: true,
          mode: "background",
          guard: conservationGuard,
        });
      })();
  if (outcome === "applied" || outcome === "missing") return outcome;
  const gaps = [heldBaselineGap(scope, proposalHash)];
  // Only a proposal still waiting on Cubby's check becomes a Member hold.
  const held = await q.execute<{ found: number }>(sql`
    UPDATE "ScopeState" s SET gaps = ${JSON.stringify(gaps)}::jsonb,
      stage = ${resolveStage({ ended: false, stuck: false, working: false, gaps })},
      "nextActor" = ${nextActor(gaps)}, "firstGap" = ${gaps[0]!.input}
    WHERE s."scopeKind" = ${scope.kind} AND s."scopeKey" = ${scope.key}
      AND s.gaps @> ${JSON.stringify([{ input: CUBBY_DRIFT_CHECK_INPUT }])}::jsonb
      AND EXISTS (SELECT 1 FROM "Drift" p WHERE p."scopeKind" = s."scopeKind"
        AND p."scopeKey" = s."scopeKey" AND p."proposalHash" = ${proposalHash})
      AND NOT EXISTS (SELECT 1 FROM "ScopeDirty" d
        WHERE d."scopeKind" = s."scopeKind" AND d."scopeKey" = s."scopeKey")
    RETURNING 1 AS found`);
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

/** Approve every current proposal of one scope kind: one decision, each proposal applied, one wake. */
export async function approveDriftClass(
  db: Database,
  registry: KernelRegistry,
  actor: ActorContext,
  kind: string,
): Promise<Record<ApprovalOutcome, number>> {
  try {
    return await approveClass(db, registry, actor, kind);
  } finally {
    await wakeAfterCommit(db);
  }
}

async function approveClass(
  db: Database,
  registry: KernelRegistry,
  actor: ActorContext,
  kind: string,
): Promise<Record<ApprovalOutcome, number>> {
  const proposals = await repositoryQueries(db)
    .select({ key: drift.scopeKey, proposalHash: drift.proposalHash })
    .from(drift)
    .where(sql`${drift.scopeKind} = ${kind}`)
    .limit(50);
  await decide(db, registry, actor, [
    {
      channel: "assignment",
      kind: "set",
      subject: driftSubject({ kind }),
      field: "approval",
      value: {
        proposalHashes: proposals.map((proposal) => proposal.proposalHash),
      },
    },
  ]);
  const counts = { applied: 0, stale: 0, busy: 0, missing: 0 } satisfies Record<
    ApprovalOutcome,
    number
  >;
  for (const proposal of proposals)
    counts[
      await approveOne(
        db,
        registry,
        actor,
        { kind, key: proposal.key },
        proposal.proposalHash,
        { recorded: true, mode: "member" },
      )
    ]++;
  return counts;
}
