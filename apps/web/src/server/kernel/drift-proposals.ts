import type { BindingBasis } from "@cubby/schemas/kernel/machinery";
import {
  resolveStage,
  nextActor,
  type KernelGap,
} from "@cubby/schemas/kernel/stage";
import { sql, type SQL } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import {
  columnArrayParam,
  textArrayParam,
} from "~/server/db/helpers/array-param";
import {
  repositoryQueries,
  type RepositoryQueryClient,
} from "~/server/db/repository-access.boundary";
import {
  syncWorkItemsForScopes,
  type WorkItemConsumer,
} from "~/server/kernel/work-item-projection";

import type { Computed } from "./compute";
import type { ColumnRef, Json, ScopeRef } from "./define";
import { addedOwnership, describeDifference, type Difference } from "./diff";
import {
  driftProof,
  type DriftPlan,
  type DriftProof,
  type DriftRuling,
  type ProofCorrection,
} from "./drift-ruling";
import {
  DRIFT_GAP_INPUTS,
  cubbyDriftCheckGap,
  HELD_BASELINE_CAUSE,
  heldBaselineGap,
  disagreementGaps,
} from "./held-gap";
import { canonicalJson, driftSubject, hashCanonical } from "./keys";

type Q = Pick<RepositoryQueryClient, "execute" | "insert" | "select">;

/** Recent answers per feature and tier that set a proposal's cost estimate. */
const COST_HISTORY = 100;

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

/**
 * Whether current evidence holds a proof, read in the caller's transaction.
 * Never reuse a result across transactions: an approval re-reads its proof
 * evidence under its own write gate. An insert or first-allocation proof also
 * returns the facts its read-back must preserve.
 */
export async function proofHolds(
  tx: Database,
  computed: Computed,
  proof: DriftProof,
): Promise<{ holds: boolean; readBack?: Json }> {
  switch (proof.kind) {
    case "conserved":
      return { holds: true };
    case "insert": {
      const readBack = await computed.reconciler.drift?.provesInsert?.(
        tx,
        computed.scope,
        proof.insert,
        false,
      );
      return readBack == null ? { holds: false } : { holds: true, readBack };
    }
    case "firstAllocation": {
      const readBack =
        await computed.reconciler.drift?.conservesFirstAllocation?.(
          tx,
          computed.scope,
          proof.rows,
          false,
        );
      return readBack == null ? { holds: false } : { holds: true, readBack };
    }
    case "corrections":
      return {
        holds: await corroboratedProofs(tx, computed, proof.corrections),
      };
    default: {
      const unreachable: never = proof;
      return unreachable;
    }
  }
}

/** Publish an automatic proof check only when its current evidence supports it. */
export async function currentDriftPlan(
  tx: Database,
  plan: DriftPlan,
): Promise<DriftPlan> {
  if (plan.ruling !== "rewrite") return plan;
  const proof = driftProof(plan.computed, plan.diff);
  return proof && (await proofHolds(tx, plan.computed, proof)).holds
    ? plan
    : { ...plan, ruling: "hold" };
}

export const otherGaps = (
  gaps: SQL,
  fresh: SQL = sql`'[]'::jsonb`,
) => sql`coalesce((
  SELECT jsonb_agg(e.gap ORDER BY e.position)
  FROM jsonb_array_elements(${gaps}) WITH ORDINALITY AS e(gap, position)
  WHERE NOT (e.gap->>'input' = ANY(${textArrayParam([...DRIFT_GAP_INPUTS])}))
    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(${fresh}) n
      WHERE n->>'input' = e.gap->>'input')
), '[]'::jsonb)`;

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
          WHERE t.id = ANY(${columnArrayParam([...new Set(group.ids)])})`)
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

/**
 * Whether the scope's newest approval Decision keeps this exact proposal as
 * recorded. A later approval, a cleared slot, or a different proposal hash
 * leaves the proposal open for review again.
 */
export async function keptRecorded(
  q: Pick<Q, "execute">,
  scope: ScopeRef,
  proposalHash: string,
): Promise<boolean> {
  const { rows } = await q.execute<{ kept: boolean }>(sql`
    SELECT d.kind = ${"set"} AND d."proposalHash" = ${proposalHash}
      AND d.value->'keepRecorded' = 'true'::jsonb AS kept
    FROM "Decision" d
    WHERE d.subject = ${driftSubject(scope)} AND d.channel = ${"assignment"}
      AND d.slot = ${"approval"}
    ORDER BY d.at DESC, d.id DESC LIMIT 1`);
  return rows[0]?.kept === true;
}

/** The gaps a held scope shows for a proposal of this ruling. */
export function driftGaps(
  computed: Computed,
  ruling: DriftRuling,
  proposal: { proposalHash: string; difference: object },
  memberSweep = false,
): KernelGap[] {
  if (ruling === "disagreement")
    return disagreementGaps(
      computed.desired?.gaps ?? [],
      computed.desired?.disagreements ?? [],
    );
  if (ruling === "rewrite") return [cubbyDriftCheckGap()];
  return [
    heldBaselineGap(
      computed.scope,
      proposal.proposalHash,
      { ...proposal.difference, memberSweep },
      computed.reconciler.writes,
      computed.reconciler.causes?.[HELD_BASELINE_CAUSE],
    ),
  ];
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
    deferWorkItemSync?: boolean;
    consumers?: readonly WorkItemConsumer[];
  } = {},
): Promise<string[]> {
  if (!proposals.length) return [];
  const rows = await Promise.all(
    proposals.map(async (plan) => {
      const { computed, ruling } = plan;
      const proposal = await proposalOf(q, plan);
      const gaps = driftGaps(
        computed,
        ruling,
        proposal,
        options.memberSweep === true,
      );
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
  if (!options.deferWorkItemSync)
    await syncWorkItemsForScopes(
      q,
      rows.map((row) => ({ kind: row.scopeKind, key: row.scopeKey })),
      options.consumers,
    );
  return rows.map((row) => row.proposalHash);
}
