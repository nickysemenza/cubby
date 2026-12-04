/** Exact review and atomic approval of material changes to accepted records. */
import { systemActor, type ActorContext } from "@cubby/schemas/context";
import type { BindingBasis } from "@cubby/schemas/kernel/machinery";
import {
  resolveStage,
  kernelStage,
  nextActor,
  type KernelGap,
} from "@cubby/schemas/kernel/stage";
import { getTableColumns, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { drift } from "~/server/db/kernel-schema";
import {
  repositoryQueries,
  type RepositoryQueryClient,
} from "~/server/db/repository-access.boundary";
import { isoInstant, int8, decodeRows } from "~/server/kernel/sql-scalars";
import { isoText } from "~/server/kernel/sql-time";

import { applyComputed, KernelRefusal, type ApplyGuard } from "./apply";
import { CLAIM_LEASE_MS, type ClaimedScope } from "./claim";
import { computeBatch, recordEntity, type Computed } from "./compute";
import { decide } from "./decide";
import {
  definePass,
  type Pass,
  type ColumnRef,
  type Json,
  type Reconciler,
  type ScopeRef,
} from "./define";
import { addedOwnership, describeDifference, type Difference } from "./diff";
import {
  driftPlan,
  isolatedInsert,
  proofCorrections,
  type DriftPlan,
  type DriftRuling,
  type ProofCorrection,
} from "./drift-ruling";
import { householdWrite, type WriteMode } from "./gate";
import {
  CUBBY_DRIFT_CHECK_INPUT,
  DRIFT_GAP_INPUTS,
  cubbyDriftCheckGap,
  heldBaselineGap,
  disagreementGaps,
} from "./held-gap";
import {
  canonicalJson,
  driftSubject,
  hashCanonical,
  recordSubject,
} from "./keys";
import { checkPassPageTime, startPass } from "./pass";
import { idColumn } from "./reads";
import type { KernelRegistry } from "./registry";
import { acceptanceBasis } from "./scope-history";
import { wakeAfterCommit } from "./wake";
import { scopeGapRecordsSql } from "./work";

type Q = Pick<RepositoryQueryClient, "execute" | "insert" | "select">;

/** Cubby's routine rewrite approvals. */
export const NEEDS_YOU_DECIDE = "needs-you.decide";
export async function startCubbyDriftDecisions(
  tx: Database,
  registry: KernelRegistry,
): Promise<void> {
  const pass = registry.passes.get(NEEDS_YOU_DECIDE);
  if (pass) await startPass(tx, pass);
}

const PAGE = 20;

/** Runs Cubby's checked rewrite approvals in routine windows. */
export function needsYouDecidePass(registry: () => KernelRegistry): Pass {
  return definePass({
    name: NEEDS_YOU_DECIDE,
    async run(db, _cursor, claim) {
      try {
        const pending = await repositoryQueries(db).execute<{
          kind: string;
          key: string;
          proposalHash: string;
        }>(sql`
          SELECT p."scopeKind" AS kind, p."scopeKey" AS key, p."proposalHash"
          FROM "Drift" p JOIN "ScopeState" s USING ("scopeKind", "scopeKey")
          WHERE s.gaps @> ${JSON.stringify([{ input: CUBBY_DRIFT_CHECK_INPUT }])}::jsonb
          ORDER BY p."scopeKind", p."scopeKey" LIMIT ${PAGE}`);
        for (const row of pending.rows) {
          checkPassPageTime(claim);
          await approveByCubby(
            db,
            registry(),
            { kind: row.kind, key: row.key },
            row.proposalHash,
          );
        }
        return { cursor: null, done: !pending.rows.length };
      } finally {
        await wakeAfterCommit(db);
      }
    },
  });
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
    memberSweep?: boolean;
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
      incoming."proposalHash", incoming."inputsHash",
      incoming.difference || jsonb_build_object('memberSweep', ${options.memberSweep === true}::boolean),
      incoming."askCount",
      CASE WHEN incoming."askCount" = 0 THEN 0 ELSE cost.micros::bigint END
    FROM incoming LEFT JOIN cost USING ("scopeKind", "scopeKey")
    ORDER BY incoming."scopeKind", incoming."scopeKey"
    ON CONFLICT ("scopeKind", "scopeKey") DO UPDATE SET
      version = excluded.version, rules = excluded.rules, "proposalHash" = excluded."proposalHash",
      "inputsHash" = excluded."inputsHash", difference = CASE
        WHEN ${options.memberSweep !== undefined}
          OR ("Drift"."proposalHash", "Drift"."inputsHash", "Drift".rules)
            IS DISTINCT FROM (excluded."proposalHash", excluded."inputsHash", excluded.rules)
          THEN excluded.difference
        WHEN "Drift".difference ? 'memberSweep' THEN
          excluded.difference || jsonb_build_object('memberSweep', "Drift".difference->'memberSweep')
        ELSE excluded.difference - 'memberSweep' END,
      "askCount" = excluded."askCount", "estimatedCostMicros" = excluded."estimatedCostMicros",
      "updatedAt" = now()`);
}

/** A changed preview requires fresh consent. Retiring it leaves independent gaps in place. */
async function refreshProposal(
  tx: Database,
  registry: KernelRegistry,
  scope: ScopeRef,
  preview: DriftPlan,
) {
  const q = repositoryQueries(tx);
  const plan = await currentDriftPlan(tx, preview);
  if (plan.ruling !== "clean" && plan.ruling !== "fill") {
    await recordDrifts(q, [plan], { hold: true });
    if (plan.ruling === "rewrite") await startCubbyDriftDecisions(tx, registry);
    return;
  }
  await retireProposal(q, scope);
}

async function retireProposal(
  q: Q,
  scope: ScopeRef,
  basis?: ReturnType<typeof acceptanceBasis>,
) {
  await q.execute(sql`
    WITH retired AS (
      DELETE FROM "Drift" WHERE "scopeKind" = ${scope.kind} AND "scopeKey" = ${scope.key}
      RETURNING "scopeKind", "scopeKey"
    ), kept AS (
      SELECT s."scopeKind", s."scopeKey", ${otherGaps(sql`s.gaps`)} AS gaps
      FROM "ScopeState" s JOIN retired r USING ("scopeKind", "scopeKey")
    )
    UPDATE "ScopeState" s SET gaps = kept.gaps,
      "reconciliationBasis" = coalesce(${basis ? JSON.stringify(basis) : null}::jsonb, s."reconciliationBasis"),
      "reconciledAt" = CASE WHEN ${basis !== undefined} THEN now() ELSE s."reconciledAt" END,
      stage = CASE WHEN s.stage IN (${kernelStage.enum.stuck}, ${kernelStage.enum.ended}) THEN s.stage
        WHEN EXISTS (SELECT 1 FROM "ScopeDirty" d WHERE (d."scopeKind", d."scopeKey") = (kept."scopeKind", kept."scopeKey")) THEN ${kernelStage.enum.working}
        WHEN kept.gaps->0->>'actor' = 'you' OR kept.gaps->0->>'kind' = ${"decision" satisfies KernelGap["kind"]} THEN ${kernelStage.enum.needs_you}
        WHEN jsonb_array_length(kept.gaps) > 0 THEN ${kernelStage.enum.waiting} ELSE ${kernelStage.enum.done} END,
      "nextActor" = kept.gaps->0->>'actor', "firstGap" = kept.gaps->0->>'input'
    FROM kept WHERE (s."scopeKind", s."scopeKey") = (kept."scopeKind", kept."scopeKey")`);
}

/** The approval claim always sets a lease, so its deadline is never null. */
const approvalClaimRow = z.object({
  seq: int8,
  attempts: z.number().int(),
  conflicts: z.number().int(),
  updatedAt: isoInstant,
  deadline: isoInstant,
});

async function claimForApproval(
  q: Q,
  registry: KernelRegistry,
  scope: ScopeRef,
): Promise<ClaimedScope | null> {
  const token = crypto.randomUUID();
  const result = await q.execute(sql`
    INSERT INTO "ScopeDirty" ("scopeKind", "scopeKey", lane, seq, reason, "claimToken", "claimDeadline", "claimedSeq", "admittedAt")
    VALUES (${scope.kind}, ${scope.key}, ${registry.laneOf(scope.kind)}, 1, ${"drift-approved"},
      ${token}::uuid, now() + make_interval(secs => ${CLAIM_LEASE_MS / 1000}), 1, now())
    ON CONFLICT ("scopeKind", "scopeKey") DO UPDATE SET "admittedAt" = now(), "claimToken" = excluded."claimToken",
      "claimDeadline" = excluded."claimDeadline", "claimedSeq" = "ScopeDirty".seq
    WHERE "ScopeDirty"."claimToken" IS NULL OR "ScopeDirty"."claimDeadline" <= now()
    RETURNING seq, attempts, conflicts, ${isoText(sql`"updatedAt"`)} AS "updatedAt", ${isoText(sql`"claimDeadline"`)} AS deadline`);
  const [row] = decodeRows(result, approvalClaimRow);
  return row
    ? {
        kind: scope.kind,
        key: scope.key,
        seq: row.seq,
        attempts: row.attempts,
        conflicts: row.conflicts,
        dirtiedAt: row.updatedAt,
        deadline: row.deadline,
        token,
      }
    : null;
}

class RefusedApproval extends Error {}

export type ApprovalOutcome = "applied" | "kept" | "stale" | "busy" | "missing";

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
    reviewed?: Pick<ReviewedDrift, "inputsHash" | "rules">;
    keepRecorded?: boolean;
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
      if (!current) return options.reviewed ? "stale" : "missing";
      const reconciler = registry.reconcilers.get(scope.kind)!;
      // Ownership and liveness are implicit inputs to publication. Load them
      // under the same gate as the write, including rows the reconciler never reads.
      const [pair] = await computeDriftPairs(tx, registry, reconciler, [scope]);
      if (!pair?.visible.desired || !pair.hidden.desired) return "stale";
      let plan = driftPlan(pair.visible, pair.hidden);
      const candidate = await proposalOf(writes, plan);
      if (
        current.rules !== reconciler.rules ||
        current.proposalHash !== proposalHash ||
        candidate.proposalHash !== proposalHash ||
        (options.reviewed &&
          (current.inputsHash !== options.reviewed.inputsHash ||
            plan.computed.inputsHash !== options.reviewed.inputsHash ||
            current.rules !== options.reviewed.rules)) ||
        (options.guard && plan.ruling === "clean")
      ) {
        await refreshProposal(tx, registry, scope, plan);
        return "stale";
      }
      if (options.keepRecorded) {
        const queued = await writes.execute<{ active: boolean }>(sql`
          SELECT coalesce("claimDeadline" > clock_timestamp(), false) AND "claimToken" IS NOT NULL AS active
          FROM "ScopeDirty" WHERE ("scopeKind", "scopeKey") = (${scope.kind}, ${scope.key})
          FOR UPDATE`);
        if (queued.rows[0]?.active) return "busy";
        await decide(tx, registry, actor, [
          {
            channel: "assignment",
            kind: "set",
            subject: driftSubject(scope),
            field: "approval",
            value: {
              proposalHash,
              scope: options.approvalScope,
              keepRecorded: true,
            },
            proposalHash,
          },
        ]);
        await retireProposal(writes, scope, acceptanceBasis(pair.visible));
        return "kept";
      }
      if (
        disagreementsOf(current.difference).length ||
        plan.ruling === "disagreement"
      )
        return "stale";
      if (options.guard && plan.ruling !== "rewrite") {
        await recordDrifts(
          writes,
          [
            {
              ...plan,
              ruling: "hold",
            },
          ],
          { hold: true },
        );
        return "stale";
      }
      // A charge's reviewed first booking can come from an empty baseline or a Sweep.
      const inserts = plan.diff.inserts;
      const booksCharge =
        scope.kind === "purchaseEvent" &&
        inserts.some(({ target }) => target.entity === "purchase") &&
        inserts.some(
          ({ target, values }) =>
            target.name === "FinancialTransactionAllocation" &&
            values.transactionId === scope.key,
        );
      const acceptsBank =
        scope.kind === "bankEvent" &&
        pair.visible.storedBindings.some(
          (binding) =>
            binding.basis === "baseline" &&
            binding.eventKey.startsWith("baseline:empty:"),
        );
      const deferredDecision = options.reviewed && (acceptsBank || booksCharge);
      if (deferredDecision) {
        await decide(tx, registry, actor, [
          {
            channel: "assignment",
            kind: "set",
            subject:
              scope.kind === "bankEvent"
                ? `bank:${scope.key}`
                : `purchaseEvent:${scope.key}`,
            field: scope.kind === "bankEvent" ? "accept" : "book",
            value: true,
            proposalHash,
            scopes: [scope],
          },
        ]);
        const [authorized] = await computeDriftPairs(tx, registry, reconciler, [
          scope,
        ]);
        if (!authorized?.visible.desired || !authorized.hidden.desired)
          throw new RefusedApproval();
        const accepted = driftPlan(authorized.visible, authorized.hidden);
        // Book supplies decision authority to the exact statement bindings shown in the preview.
        const bindingKey = ({
          fact,
          eventKey,
        }: Difference["bindingsAdd"][number]) =>
          canonicalJson([fact.kind, fact.id, eventKey]);
        const reviewedProof = new Set(
          plan.diff.bindingsAdd
            .filter(
              ({ fact, basis }) =>
                basis === "proven" &&
                (fact.kind === "sourceOccurrence" ||
                  fact.kind === "statementObservation"),
            )
            .map(bindingKey),
        );
        const replay =
          scope.kind === "purchaseEvent"
            ? {
                ...accepted,
                diff: {
                  ...accepted.diff,
                  bindingsAdd: accepted.diff.bindingsAdd.map((binding) =>
                    binding.basis === "decision" &&
                    reviewedProof.has(bindingKey(binding))
                      ? { ...binding, basis: "proven" as const }
                      : binding,
                  ),
                },
              }
            : accepted;
        if ((await proposalOf(writes, replay)).proposalHash !== proposalHash)
          throw new RefusedApproval();
        plan = accepted;
      }
      const claimed = await claimForApproval(writes, registry, scope);
      if (!claimed) {
        if (deferredDecision) throw new RefusedApproval();
        return "busy";
      }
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
          guard: async (database, computed, difference) => {
            const readBack = await options.guard?.(
              database,
              computed,
              difference,
            );
            return async () => {
              await verifyPublishedValues(database, difference);
              await readBack?.();
            };
          },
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

/** Read the material values through the same database transaction for either approver. */
async function verifyPublishedValues(tx: Database, diff: Difference) {
  const q = repositoryQueries(tx);
  for (const { target, id, values } of [
    ...diff.inserts,
    ...diff.updates.map((entry) => ({ ...entry, values: entry.set })),
  ]) {
    const [row] = await q
      .select(getTableColumns(target.table))
      .from(target.table)
      .where(sql`${idColumn(target.table)}::text = ${id}`);
    if (
      !row ||
      Object.entries(values).some(
        ([column, value]) =>
          canonicalJson(row[column]) !== canonicalJson(value),
      )
    )
      throw new KernelRefusal(`Drift read-back did not match ${target.name}`);
  }
  for (const { target, id } of diff.removals) {
    const [row] = await q
      .select(getTableColumns(target.table))
      .from(target.table)
      .where(sql`${idColumn(target.table)}::text = ${id}`);
    if (row && (row.deletedAt === null || row.deletedAt === undefined))
      throw new KernelRefusal(
        `Drift removal did not read back in ${target.name}`,
      );
  }
}

export const reviewedDrift = z.strictObject({
  scope: z.strictObject({ kind: z.string(), key: z.string() }),
  proposalHash: z.string(),
  inputsHash: z.string(),
  rules: z.string(),
});
export type ReviewedDrift = z.infer<typeof reviewedDrift>;

const groupedEffects = z.object({
  inserts: z.array(
    z.object({ table: z.string(), values: z.record(z.string(), z.json()) }),
  ),
  updates: z.array(
    z.object({ table: z.string(), to: z.record(z.string(), z.json()) }),
  ),
  removals: z.array(z.object({ table: z.string() })),
  rejections: z.array(z.object({ table: z.string() })),
  merges: z.array(z.object({ table: z.string(), basis: z.string() })),
  ownership: z.object({
    add: z.array(z.object({ entity: z.string(), minted: z.boolean() })),
    remove: z.array(z.object({ entity: z.string() })),
  }),
  asks: z.array(z.object({ feature: z.string() })),
  emits: z.array(z.object({ kind: z.string() })),
  followups: z.array(z.object({ kind: z.string() })),
  keepsBaseline: z.literal(true).optional(),
  bindings: z.object({
    add: z.array(
      z.object({ fact: z.object({ kind: z.string() }), basis: z.string() }),
    ),
    remove: z.array(
      z.object({ fact: z.object({ kind: z.string() }), basis: z.string() }),
    ),
  }),
});

function changeClassOf(difference: Json) {
  const effects = groupedEffects.parse(difference);
  const entries = (values: unknown[]) =>
    [...new Set(values.map(canonicalJson))].sort();
  return canonicalJson({
    inserts: entries(
      effects.inserts.map(({ table, values }) => [
        table,
        Object.keys(values).sort(),
      ]),
    ),
    updates: entries(
      effects.updates.map(({ table, to }) => [table, Object.keys(to).sort()]),
    ),
    removals: entries(effects.removals),
    rejections: entries(effects.rejections),
    merges: entries(effects.merges),
    ownershipAdd: entries(effects.ownership.add),
    ownershipRemove: entries(effects.ownership.remove),
    asks: entries(effects.asks),
    emits: entries(effects.emits),
    followups: entries(effects.followups),
    keepsBaseline: effects.keepsBaseline === true,
    addBindings: entries(effects.bindings.add),
    removeBindings: entries(effects.bindings.remove),
  });
}

type DriftReview = {
  review: ReviewedDrift;
  record: string | null;
  difference: Json;
  askCount: number;
  estimatedCostMicros: number | null;
};

const previewRow = z.object({
  scopeKey: z.string(),
  proposalHash: z.string(),
  inputsHash: z.string(),
  rules: z.string(),
  record: z.string().nullable(),
  // Stored difference JSON, already validated when it was written.
  difference: z.custom<Json>(() => true),
  askCount: z.number().int(),
  estimatedCostMicros: int8.nullable(),
});

export async function previewDrift(
  db: Database,
  registry: KernelRegistry,
  scope: ScopeRef,
  proposalHash: string,
  memberPartyId: string | null,
  group: boolean,
): Promise<DriftReview[]> {
  const result = await repositoryQueries(db).execute(sql`
    WITH visible AS (
      ${
        group
          ? scopeGapRecordsSql(registry, {
              workClass: "member_hold",
              selectedCause: { reconciler: scope.kind },
              memberPartyId,
            })
          : sql`SELECT NULL::text AS "scopeKey", NULL::text AS shortcode, NULL::jsonb AS gap WHERE false`
      }
    ), offered AS (
      SELECT "scopeKey", min(shortcode) AS shortcode FROM visible
      WHERE gap->'actions' @> '[{"field":"approval"}]'::jsonb GROUP BY "scopeKey"
    )
    SELECT p."scopeKey", p."proposalHash", p."inputsHash", p.rules, o.shortcode AS record,
      p.difference, p."askCount", p."estimatedCostMicros"
    FROM "Drift" p LEFT JOIN offered o USING ("scopeKey")
    WHERE p."scopeKind" = ${scope.kind}
      AND (p."scopeKey" = ${scope.key} OR o.shortcode IS NOT NULL)
    ORDER BY p."scopeKey"`);
  const proposals = decodeRows(result, previewRow);
  const anchor = proposals.find(
    (row) => row.scopeKey === scope.key && row.proposalHash === proposalHash,
  );
  if (!anchor || (group && !anchor.record)) return [];
  const changeClass = group ? changeClassOf(anchor.difference) : null;
  return proposals
    .filter(
      (row) => !changeClass || changeClassOf(row.difference) === changeClass,
    )
    .map(({ scopeKey, proposalHash, inputsHash, rules, ...row }) => ({
      ...row,
      review: {
        scope: { kind: scope.kind, key: scopeKey },
        proposalHash,
        inputsHash,
        rules,
      },
    }));
}

/** Apply the exact previewed set; never expand membership during approval. */
export async function approveReviewedDrift(
  db: Database,
  registry: KernelRegistry,
  actor: ActorContext,
  reviewed: readonly ReviewedDrift[],
  group: boolean,
  keepRecorded = false,
): Promise<Record<ApprovalOutcome, number>> {
  const counts = { applied: 0, kept: 0, stale: 0, busy: 0, missing: 0 };
  for (const entry of reviewed) {
    const result = await approveOne(
      db,
      registry,
      actor,
      entry.scope,
      entry.proposalHash,
      {
        approvalScope: group ? "class" : "item",
        mode: "member",
        reviewed: entry,
        keepRecorded,
      },
    );
    counts[result]++;
  }
  if (counts.applied) await wakeAfterCommit(db);
  return counts;
}
