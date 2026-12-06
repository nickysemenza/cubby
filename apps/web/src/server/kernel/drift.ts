/** Exact review and atomic approval of material changes to accepted records. */
import { systemActor, type ActorContext } from "@cubby/schemas/context";
import type { BindingBasis } from "@cubby/schemas/kernel/machinery";
import {
  resolveStage,
  kernelStage,
  nextActor,
  type KernelGap,
} from "@cubby/schemas/kernel/stage";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import {
  columnArrayParam,
  textArrayParam,
} from "~/server/db/helpers/array-param";
import { cubbyDriftCheckWhere, drift } from "~/server/db/kernel-schema";
import {
  repositoryQueries,
  type RepositoryQueryClient,
} from "~/server/db/repository-access.boundary";
import {
  findPgError,
  isTransactionTimeout,
  isTransientConnectionError,
} from "~/server/errors/db-errors";
import { isoInstant, int8, decodeRows } from "~/server/kernel/sql-scalars";
import { isoText } from "~/server/kernel/sql-time";
import {
  syncWorkItemsForScopes,
  workItemConsumers,
  type WorkItemConsumer,
} from "~/server/kernel/work-item-projection";

import {
  applyComputed,
  KernelRefusal,
  publicationConflict,
  type ApplyGuard,
} from "./apply";
import {
  CLAIM_LEASE_MS,
  ClaimLapsedError,
  type ClaimedScope,
  rawError,
} from "./claim";
import { computeBatch, recordEntity, type Computed } from "./compute";
import { kernelSliceExpired } from "./context";
import { decide } from "./decide";
import type { ColumnRef, Json, Reconciler, ScopeRef } from "./define";
import { addedOwnership, describeDifference, type Difference } from "./diff";
import {
  driftPlan,
  driftProof,
  type DriftPlan,
  type DriftProof,
  type DriftRuling,
  type ProofCorrection,
} from "./drift-ruling";
import {
  allocateFairSlots,
  createFairShareState,
  type FairShareState,
} from "./fair-share";
import {
  HouseholdWriteBusyError,
  householdWrite,
  type WriteMode,
} from "./gate";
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
import type { KernelRegistry } from "./registry";
import { acceptanceBasis } from "./scope-history";
import { wakeAfterCommit } from "./wake";
import { scopeGapRecordsSql } from "./work";

type Q = Pick<RepositoryQueryClient, "execute" | "insert" | "select">;

const CUBBY_DRIFT_BATCH = 20;
const defaultDriftFairState = createFairShareState(0);

/**
 * Drain pending Cubby-checked rewrite approvals (`Drift` rows whose
 * `ScopeState."firstGap"` is `CUBBY_DRIFT_CHECK_INPUT`) directly from the
 * kernel runner without scheduling a separate Pass, distributing batch slots
 * fairly across due scope kinds.
 */
export async function drainCubbyDriftChecks(
  db: Database,
  registry: KernelRegistry,
  limit = CUBBY_DRIFT_BATCH,
  fairState: FairShareState = defaultDriftFairState,
): Promise<number> {
  const q = repositoryQueries(db);
  const { rows: dueKinds } = await q.execute<{ kind: string }>(sql`
    SELECT DISTINCT p."scopeKind" AS kind
    FROM "Drift" p
    JOIN "ScopeState" s USING ("scopeKind", "scopeKey")
    WHERE ${cubbyDriftCheckWhere(sql`s."firstGap"`)}
    ORDER BY p."scopeKind"`);
  if (!dueKinds.length) return 0;

  let pendingRows: { kind: string; key: string; proposalHash: string }[];
  if (dueKinds.length === 1) {
    pendingRows = (
      await q.execute<{ kind: string; key: string; proposalHash: string }>(sql`
        SELECT p."scopeKind" AS kind, p."scopeKey" AS key, p."proposalHash"
        FROM "Drift" p
        JOIN "ScopeState" s USING ("scopeKind", "scopeKey")
        WHERE p."scopeKind" = ${dueKinds[0]!.kind}
          AND ${cubbyDriftCheckWhere(sql`s."firstGap"`)}
        ORDER BY p."scopeKey"
        LIMIT ${limit}`)
    ).rows;
  } else {
    const allocations = allocateFairSlots(
      dueKinds.map(({ kind }) => ({ id: kind, item: kind, weight: 1 })),
      limit,
      fairState,
    );
    if (!allocations.length) return 0;
    const quotaValues = sql.join(
      allocations.map(
        (entry, position) =>
          sql`(${entry.item}::text, ${entry.slots}::int, ${position}::int)`,
      ),
      sql`, `,
    );
    pendingRows = (
      await q.execute<{ kind: string; key: string; proposalHash: string }>(sql`
        WITH quotas (kind, quota, pos) AS (VALUES ${quotaValues})
        SELECT picked.kind, picked.key, picked."proposalHash"
        FROM quotas q
        CROSS JOIN LATERAL (
          SELECT p."scopeKind" AS kind, p."scopeKey" AS key, p."proposalHash"
          FROM "Drift" p
          JOIN "ScopeState" s USING ("scopeKind", "scopeKey")
          WHERE p."scopeKind" = q.kind
            AND ${cubbyDriftCheckWhere(sql`s."firstGap"`)}
          ORDER BY p."scopeKey"
          LIMIT q.quota
        ) picked
        ORDER BY q.pos, picked.key`)
    ).rows;
  }
  let processed = 0;
  for (const row of pendingRows) {
    if (kernelSliceExpired()) break;
    const outcome = await approveByCubby(
      db,
      registry,
      { kind: row.kind, key: row.key },
      row.proposalHash,
    );
    if (outcome !== "held" && outcome.status === "busy") continue;
    processed++;
  }
  if (processed > 0) await wakeAfterCommit(db);
  return processed;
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

/**
 * Whether current evidence holds a proof, read in the caller's transaction.
 * Never reuse a result across transactions: an approval re-reads its proof
 * evidence under its own write gate. An insert proof also returns the facts
 * its read-back must preserve.
 */
async function proofHolds(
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

async function computeDriftPairs(
  db: Database,
  registry: KernelRegistry,
  reconciler: Reconciler,
  scopes: readonly ScopeRef[],
): Promise<DriftPair[]> {
  const q = repositoryQueries(db);
  const visible = await computeBatch(q, registry, reconciler, scopes, {
    db,
    locked: false,
    hideBaseline: false,
  });
  // Hiding baseline bindings changes only the binding reads that returned
  // one; every other scope's released derivation is its visible one.
  const baselined = visible.filter((item) => item.readBaseline);
  const hidden = new Map(
    (baselined.length
      ? await computeBatch(
          q,
          registry,
          reconciler,
          baselined.map((item) => item.scope),
          { db, locked: false, hideBaseline: true },
        )
      : []
    ).map((item) => [item.scope.key, item]),
  );
  return visible.map((item) => ({
    visible: item,
    hidden: hidden.get(item.scope.key) ?? item,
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

/**
 * A changed preview requires fresh consent. Retiring it leaves independent
 * gaps in place. Returns the stored proposal's new hash, or null when retired.
 */
async function refreshProposal(
  tx: Database,
  registry: KernelRegistry,
  scope: ScopeRef,
  preview: DriftPlan,
): Promise<string | null> {
  const q = repositoryQueries(tx);
  const plan = await currentDriftPlan(tx, preview);
  if (plan.ruling !== "clean" && plan.ruling !== "fill") {
    const [current] = await recordDrifts(q, [plan], {
      hold: true,
      consumers: workItemConsumers(registry),
    });
    if (plan.ruling === "rewrite") await wakeAfterCommit(tx);
    return current ?? null;
  }
  await retireProposal(q, scope, undefined, workItemConsumers(registry));
  return null;
}

async function retireProposal(
  q: Q,
  scope: ScopeRef,
  basis?: ReturnType<typeof acceptanceBasis>,
  consumers?: readonly WorkItemConsumer[],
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
  await syncWorkItemsForScopes(q, [scope], consumers);
}

/** The approval claim always sets a lease, so its deadline is never null. */
const approvalClaimRow = z.object({
  seq: int8,
  attempts: z.number().int(),
  conflicts: z.number().int(),
  updatedAt: isoInstant,
  deadline: isoInstant,
});

const approvalClaimBatchRow = approvalClaimRow.extend({
  scopeKind: z.string(),
  scopeKey: z.string(),
});

async function claimManyForApproval(
  q: Q,
  registry: KernelRegistry,
  scopes: readonly ScopeRef[],
): Promise<Map<string, ClaimedScope>> {
  if (!scopes.length) return new Map();
  const entries = scopes.map((scope) => ({
    kind: scope.kind,
    key: scope.key,
    lane: registry.laneOf(scope.kind),
    token: crypto.randomUUID(),
  }));
  const result = await q.execute(sql`
    INSERT INTO "ScopeDirty" ("scopeKind", "scopeKey", lane, seq, reason, "claimToken", "claimDeadline", "claimedSeq", "admittedAt")
    SELECT input.kind, input.key, input.lane, 1, ${"drift-approved"},
      input.token::uuid, now() + make_interval(secs => ${CLAIM_LEASE_MS / 1000}), 1, now()
    FROM jsonb_to_recordset(${JSON.stringify(entries)}::jsonb)
      AS input(kind text, key text, lane text, token text)
    ON CONFLICT ("scopeKind", "scopeKey") DO UPDATE SET "admittedAt" = now(), "claimToken" = excluded."claimToken",
      "claimDeadline" = excluded."claimDeadline", "claimedSeq" = "ScopeDirty".seq
    WHERE "ScopeDirty"."claimToken" IS NULL OR "ScopeDirty"."claimDeadline" <= now()
    RETURNING "scopeKind", "scopeKey", seq, attempts, conflicts, ${isoText(sql`"updatedAt"`)} AS "updatedAt", ${isoText(sql`"claimDeadline"`)} AS deadline`);
  const tokens = new Map(
    entries.map((entry) => [`${entry.kind}\0${entry.key}`, entry.token]),
  );
  const claimed = new Map<string, ClaimedScope>();
  for (const row of decodeRows(result, approvalClaimBatchRow)) {
    const token = tokens.get(`${row.scopeKind}\0${row.scopeKey}`);
    if (!token) continue;
    claimed.set(`${row.scopeKind}\0${row.scopeKey}`, {
      kind: row.scopeKind,
      key: row.scopeKey,
      seq: row.seq,
      attempts: row.attempts,
      conflicts: row.conflicts,
      dirtiedAt: row.updatedAt,
      deadline: row.deadline,
      token,
    });
  }
  return claimed;
}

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

/** Why a proposal was replaced instead of applied; it must be reviewed again. */
type SupersededReason =
  | "retired"
  | "rules-changed"
  | "proposal-changed"
  | "inputs-changed"
  | "now-clean";

/** Why a current proposal was not applied. */
type RefusalReason =
  | "no-derivation"
  | "disagreement"
  | "needs-member"
  | "first-booking-underived"
  | "first-booking-changed"
  | "publication"
  | "lease-lapsed";

/** Exactly one typed outcome per reviewed proposal. */
export type ApprovalOutcome =
  | {
      status: "applied";
      scope: ScopeRef;
      proposalHash: string;
      rule: string | null;
    }
  | {
      status: "kept" | "busy" | "missing";
      scope: ScopeRef;
      proposalHash: string;
    }
  | {
      status: "superseded";
      scope: ScopeRef;
      proposalHash: string;
      reason: SupersededReason;
      /** The replacement proposal's hash, or null when the proposal was retired. */
      current: string | null;
    }
  | {
      status: "refused";
      scope: ScopeRef;
      proposalHash: string;
      reason: RefusalReason;
      detail: string | null;
    };

type ApprovalStatus = ApprovalOutcome["status"];

/**
 * Rolls the approval back, including a deferred authority Decision, and
 * reports `outcome` for the proposal.
 */
class RefusedApproval extends Error {
  constructor(
    readonly outcome:
      | { status: "refused"; reason: RefusalReason; detail: string | null }
      | { status: "busy" },
  ) {
    super(outcome.status === "busy" ? "busy" : outcome.reason);
  }
}

const refused = (reason: RefusalReason, detail: string | null = null) =>
  new RefusedApproval({ status: "refused", reason, detail });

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
  if (result.status === "applied") await wakeAfterCommit(db);
  return result;
}

/** Why a reviewed or guarded approval no longer matches its stored proposal. */
function supersededBy(
  current: { rules: string; proposalHash: string; inputsHash: string },
  expected: { rules: string; proposalHash: string },
  candidate: { proposalHash: string; plan: DriftPlan },
  options: {
    reviewed?: Pick<ReviewedDrift, "inputsHash" | "rules">;
    guard?: unknown;
  },
): SupersededReason | null {
  const { reviewed } = options;
  if (
    current.rules !== expected.rules ||
    (reviewed && current.rules !== reviewed.rules)
  )
    return "rules-changed";
  if (
    current.proposalHash !== expected.proposalHash ||
    candidate.proposalHash !== expected.proposalHash
  )
    return "proposal-changed";
  if (
    reviewed &&
    (current.inputsHash !== reviewed.inputsHash ||
      candidate.plan.computed.inputsHash !== reviewed.inputsHash)
  )
    return "inputs-changed";
  return options.guard && candidate.plan.ruling === "clean"
    ? "now-clean"
    : null;
}

function rethrowPairDbError(pair: DriftPair | undefined): void {
  const error = pair?.visible.error ?? pair?.hidden.error;
  if (
    error &&
    (isTransientConnectionError(error) ||
      isTransactionTimeout(error) ||
      findPgError(error))
  )
    throw error;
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
  const of = { scope, proposalHash };
  try {
    return await householdWrite(
      db,
      async (tx): Promise<ApprovalOutcome> => {
        const writes = repositoryQueries(tx);
        const [current] = await writes
          .select()
          .from(drift)
          .where(
            sql`${drift.scopeKind} = ${scope.kind} AND ${drift.scopeKey} = ${scope.key}`,
          );
        if (!current)
          return options.reviewed
            ? { ...of, status: "superseded", reason: "retired", current: null }
            : { ...of, status: "missing" };
        const reconciler = registry.reconcilers.get(scope.kind)!;
        // Ownership and liveness are implicit inputs to publication. Load them
        // under the same gate as the write, including rows the reconciler never reads.
        const [pair] = await computeDriftPairs(tx, registry, reconciler, [
          scope,
        ]);
        rethrowPairDbError(pair);
        if (!pair?.visible.desired || !pair.hidden.desired)
          return {
            ...of,
            status: "refused",
            reason: "no-derivation",
            detail: null,
          };
        let plan = driftPlan(pair.visible, pair.hidden);
        const candidate = await proposalOf(writes, plan);
        const superseded = supersededBy(
          current,
          { rules: reconciler.rules, proposalHash },
          { proposalHash: candidate.proposalHash, plan },
          options,
        );
        if (superseded)
          return {
            ...of,
            status: "superseded",
            reason: superseded,
            current: await refreshProposal(tx, registry, scope, plan),
          };
        if (options.keepRecorded) {
          const queued = await writes.execute<{ active: boolean }>(sql`
          SELECT coalesce("claimDeadline" > clock_timestamp(), false) AND "claimToken" IS NOT NULL AS active
          FROM "ScopeDirty" WHERE ("scopeKind", "scopeKey") = (${scope.kind}, ${scope.key})
          FOR UPDATE`);
          if (queued.rows[0]?.active) return { ...of, status: "busy" };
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
          await retireProposal(
            writes,
            scope,
            acceptanceBasis(pair.visible),
            workItemConsumers(registry),
          );
          return { ...of, status: "kept" };
        }
        if (
          disagreementsOf(current.difference).length ||
          plan.ruling === "disagreement"
        )
          return {
            ...of,
            status: "refused",
            reason: "disagreement",
            detail: null,
          };
        if (options.guard && plan.ruling !== "rewrite") {
          await recordDrifts(
            writes,
            [
              {
                ...plan,
                ruling: "hold",
              },
            ],
            { hold: true, consumers: workItemConsumers(registry) },
          );
          return {
            ...of,
            status: "refused",
            reason: "needs-member",
            detail: null,
          };
        }
        // A reviewed first booking (from an empty baseline or a Sweep) carries
        // the reconciler's own authority Decision, recorded before re-deriving.
        const firstBooking = reconciler.drift?.firstBooking;
        const deferredDecision =
          options.reviewed &&
          firstBooking?.applies({
            scope,
            diff: plan.diff,
            storedBindings: pair.visible.storedBindings,
          })
            ? firstBooking
            : null;
        if (deferredDecision) {
          await decide(tx, registry, actor, [
            {
              channel: "assignment",
              kind: "set",
              ...deferredDecision.authority(scope),
              value: true,
              proposalHash,
              scopes: [scope],
            },
          ]);
          const [authorized] = await computeDriftPairs(
            tx,
            registry,
            reconciler,
            [scope],
          );
          rethrowPairDbError(authorized);
          if (!authorized?.visible.desired || !authorized.hidden.desired)
            throw refused("first-booking-underived");
          const accepted = driftPlan(authorized.visible, authorized.hidden);
          const replay =
            deferredDecision.replay?.(plan.diff, accepted) ?? accepted;
          if ((await proposalOf(writes, replay)).proposalHash !== proposalHash)
            throw refused("first-booking-changed");
          plan = accepted;
        }
        const claimed = await claimForApproval(writes, registry, scope);
        if (!claimed) {
          // The claim is unavailable; the deferred Decision rolls back with it.
          if (deferredDecision) throw new RefusedApproval({ status: "busy" });
          return { ...of, status: "busy" };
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
            ...(options.guard ? { guard: options.guard } : {}),
          },
        );
        if (outcome?.status === "conflict") {
          const conflict = publicationConflict(outcome.cause);
          // A retryable database conflict propagates so the caller's
          // serialization recovery retries the whole approval.
          if (conflict === "retry") throw outcome.cause;
          if (conflict === "busy")
            throw new RefusedApproval({ status: "busy" });
          throw refused("publication", rawError(outcome.cause));
        }
        if (outcome?.cause instanceof ClaimLapsedError)
          throw refused("lease-lapsed");
        if (outcome?.status !== "applied" && outcome?.status !== "waiting")
          throw refused("publication", outcome?.error ?? null);
        const lease = await writes.execute<{ live: boolean }>(
          sql`SELECT clock_timestamp() < ${claimed.deadline.toISOString()}::timestamptz AS live`,
        );
        if (!lease.rows[0]?.live) throw refused("lease-lapsed");
        const rule = options.rule?.(plan) ?? null;
        await decide(tx, registry, actor, [
          {
            channel: "assignment",
            kind: "set",
            subject: driftSubject(scope),
            field: "approval",
            value: {
              proposalHash,
              scope: options.approvalScope,
              ...(rule ? { rule } : {}),
            },
            proposalHash,
          },
        ]);
        return { ...of, status: "applied", rule };
      },
      { mode: options.mode, budget: "atomic" },
    );
  } catch (error) {
    if (error instanceof RefusedApproval) return { ...of, ...error.outcome };
    if (error instanceof HouseholdWriteBusyError && options.mode !== "member") {
      return { ...of, status: "busy" };
    }
    throw error;
  }
}

/** The rule a Cubby approval cites on its Decision, by the proof it rests on. */
const PROOF_RULE = {
  conserved: "money-conserving rewrite",
  insert: "independently proven insert",
  corrections: "corroborated proof correction",
} as const satisfies Record<DriftProof["kind"], string>;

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
    const proof = driftProof(computed, diff);
    if (proof?.kind === "conserved")
      return conservationGuard(tx, computed, diff);
    const check = proof
      ? await proofHolds(tx, computed, proof)
      : { holds: false };
    if (proof?.kind === "insert") {
      if (!check.holds)
        throw new KernelRefusal("Current evidence does not prove the insert");
      const before = check.readBack;
      return async () => {
        const after = await computed.reconciler.drift?.provesInsert?.(
          tx,
          computed.scope,
          proof.insert,
          true,
        );
        if (after == null || canonicalJson(after) !== canonicalJson(before))
          throw new KernelRefusal("The insert did not preserve its read-back");
      };
    }
    // The owner rule without a money read-back: the change only replaces the
    // scope's own proofs, each corroborated inside this write transaction.
    if (!check.holds)
      throw new KernelRefusal(
        `${computed.scope.kind} ${computed.scope.key}: no current decision binding corroborates the corrected proof`,
      );
    return async () => {};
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
      rule: ({ computed, diff }) =>
        PROOF_RULE[driftProof(computed, diff)?.kind ?? "corrections"],
    },
  );
  if (outcome.status !== "superseded" && outcome.status !== "refused")
    return outcome;
  // Only a proposal still waiting on Cubby's check becomes a Member hold;
  // the scope's other gaps stay. The write gate orders it with any refresh,
  // so it never names a hash a refresh has replaced.
  let held: { rows: { found: number }[] };
  try {
    held = await householdWrite(
      db,
      async (tx) => {
        const [stored] = (
          await repositoryQueries(tx).execute<{ difference: unknown }>(sql`
          SELECT difference FROM "Drift" WHERE "scopeKind" = ${scope.kind}
            AND "scopeKey" = ${scope.key} AND "proposalHash" = ${proposalHash}`)
        ).rows;
        if (!stored) return { rows: [] };
        const gaps = [
          heldBaselineGap(
            scope,
            proposalHash,
            stored.difference,
            registry.reconcilers.get(scope.kind)?.writes ?? [],
          ),
        ];
        const updated = await repositoryQueries(tx).execute<{
          found: number;
        }>(sql`
        UPDATE "ScopeState" s SET gaps = ${JSON.stringify(gaps)}::jsonb || ${otherGaps(sql`s.gaps`)},
          stage = ${resolveStage({ ended: false, stuck: false, working: false, gaps })},
          "nextActor" = ${nextActor(gaps)}, "firstGap" = ${gaps[0]!.input}
        WHERE s."scopeKind" = ${scope.kind} AND s."scopeKey" = ${scope.key}
          AND s."firstGap" = ${CUBBY_DRIFT_CHECK_INPUT}
          AND EXISTS (SELECT 1 FROM "Drift" p WHERE p."scopeKind" = s."scopeKind"
            AND p."scopeKey" = s."scopeKey" AND p."proposalHash" = ${proposalHash})
        RETURNING 1 AS found`);
        if (updated.rows.length)
          await syncWorkItemsForScopes(
            tx,
            [scope],
            workItemConsumers(registry),
          );
        return updated;
      },
      { mode: "background" },
    );
  } catch (error) {
    if (error instanceof HouseholdWriteBusyError) {
      return { scope, proposalHash, status: "busy" };
    }
    throw error;
  }
  return held.rows.length ? "held" : outcome;
}

const CARRIED_AGGREGATE_FIELDS = new Set([
  "spendingCategoryId",
  "projectId",
  "trade",
  "costType",
  "notes",
]);

/**
 * The money read-back of a Cubby approval. Before the writes it refuses a
 * rewrite that removes or changes a record a member's current Decision holds,
 * and reads the reconciler's money facts for every row the scope owns or
 * would write; after them the same read must pass conservation, or the approval
 * rolls back.
 */
const conservationGuard: ApplyGuard = async (tx, computed, diff) => {
  const conserved = computed.reconciler.drift?.conserved;
  if (!conserved)
    throw new KernelRefusal(
      `${computed.scope.kind} declares no money read-back`,
    );
  const conserves = computed.reconciler.drift?.conserves;
  const removals = diff.removals.filter((entry) => !entry.target.projection);
  const updates = diff.updates.filter((entry) => !entry.target.projection);
  const subjects = [
    ...removals.map((entry) =>
      recordSubject(recordEntity(entry.target), entry.id),
    ),
    ...updates.map((entry) =>
      recordSubject(recordEntity(entry.target), entry.id),
    ),
  ];
  if (subjects.length) {
    const ownedBySubject = new Map(
      computed.owned.map((record) => [
        recordSubject(recordEntity(record.target), record.entityId),
        record,
      ]),
    );
    const updateFieldsBySubject = new Map<string, Set<string>>();
    for (const entry of updates) {
      const subject = recordSubject(recordEntity(entry.target), entry.id);
      const fields = updateFieldsBySubject.get(subject) ?? new Set<string>();
      for (const field of Object.keys(entry.set)) fields.add(field);
      updateFieldsBySubject.set(subject, fields);
    }
    const removedSubjects = new Set(
      removals.map((entry) =>
        recordSubject(recordEntity(entry.target), entry.id),
      ),
    );
    const held = await repositoryQueries(tx).execute<{
      subject: string;
      channel: string;
      field: string | null;
    }>(sql`
      SELECT subject, channel, field FROM (
        SELECT DISTINCT ON (subject, channel, slot) subject, channel, field, kind, "actorKind"
        FROM "Decision" WHERE subject = ANY(${textArrayParam([...new Set(subjects)])})
        ORDER BY subject, channel, slot, at DESC, id DESC
      ) current WHERE current.kind <> ${"release"} AND current."actorKind" = ${"member"}`);
    for (const decision of held.rows) {
      if (removedSubjects.has(decision.subject)) {
        const stored = ownedBySubject.get(decision.subject)?.stored;
        const carriedAggregate =
          Boolean(conserves) &&
          decision.subject.startsWith("expense:") &&
          stored?.lineBasis === "allocation" &&
          decision.channel === "assignment" &&
          decision.field !== null &&
          CARRIED_AGGREGATE_FIELDS.has(decision.field);
        if (!carriedAggregate)
          throw new KernelRefusal(
            "A member decision holds a record this change rewrites",
          );
      }
      const changed = updateFieldsBySubject.get(decision.subject);
      if (
        changed &&
        (decision.channel !== "assignment" ||
          decision.field === null ||
          changed.has(decision.field))
      )
        throw new KernelRefusal(
          "A member decision holds a record this change rewrites",
        );
    }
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
  const before = await conserved(tx, rows);
  const beforeJson = canonicalJson(before);
  return async () => {
    const after = await conserved(tx, rows);
    const ok = conserves
      ? conserves(before, after)
      : canonicalJson(after) === beforeJson;
    if (!ok)
      throw new KernelRefusal(
        `${computed.scope.kind} ${computed.scope.key}: money read back changed`,
      );
  };
};

export const reviewedDrift = z.strictObject({
  scope: z.strictObject({ kind: z.string(), key: z.string() }),
  proposalHash: z.string(),
  inputsHash: z.string(),
  rules: z.string(),
  /** The public record the preview showed, so a retired proposal stays identifiable. */
  record: z.string().nullable(),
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
        record: row.record,
      },
    }));
}

/** Apply the exact previewed set; never expand membership during approval. */
type ReviewedApprovalCount = Exclude<ApprovalStatus, "superseded"> | "stale";

/** Default per-request ceiling so class-wide drift approvals finish within Worker HTTP timeouts. */
export const DEFAULT_APPROVE_DRIFT_LIMIT = 50;
/** Default wall-clock budget (ms) for one `approveReviewedDrift` call; at least one chunk always runs. */
export const DEFAULT_APPROVE_DRIFT_BUDGET_MS = 8_000;
/** Maximum same-kind reviewed proposals applied in one batched write transaction. */
const APPROVE_CHUNK_SIZE = 25;

class BatchFallbackError extends Error {}

export type ApproveReviewedDriftOptions = {
  limit?: number;
  budgetMs?: number;
};

/** Each reviewed proposal's outcome, bound to the record its preview showed. */
export type ReviewedApproval = {
  counts: Record<ReviewedApprovalCount, number>;
  outcomes: (ApprovalOutcome & { record: string | null })[];
  /** Unprocessed tail of the reviewed list when the batch limit or time budget was reached. */
  remaining: ReviewedDrift[];
};

const scopeKeyOf = (scope: ScopeRef) => `${scope.kind}\0${scope.key}`;

/**
 * Apply a same-kind chunk of reviewed member approvals in one gated transaction
 * (shared `computeDriftPairs`, `applyComputed`, and `decide` round trips).
 * Throws `BatchFallbackError` on any per-item conflict, refusal, mixed baseline
 * mode, or deferred-decision mismatch so the caller retries items individually
 * with full per-item isolation.
 */
async function approveReviewedChunk(
  db: Database,
  registry: KernelRegistry,
  actor: ActorContext,
  chunk: readonly ReviewedDrift[],
  group: boolean,
): Promise<(ApprovalOutcome & { record: string | null })[]> {
  const kind = chunk[0]!.scope.kind;
  const reconciler = registry.reconcilers.get(kind)!;
  const approvalScope = group ? "class" : "item";
  return householdWrite(
    db,
    async (tx) => {
      const writes = repositoryQueries(tx);
      const storedRows = await writes
        .select()
        .from(drift)
        .where(
          sql`${drift.scopeKind} = ${kind} AND ${drift.scopeKey} = ANY(${textArrayParam(
            chunk.map((entry) => entry.scope.key),
          )})`,
        );
      const storedByKey = new Map(storedRows.map((row) => [row.scopeKey, row]));
      const present = chunk.filter((entry) => storedByKey.has(entry.scope.key));
      const pairs = present.length
        ? await computeDriftPairs(
            tx,
            registry,
            reconciler,
            present.map((entry) => entry.scope),
          )
        : [];
      const pairByKey = new Map(
        present.map((entry, idx) => [entry.scope.key, pairs[idx]]),
      );

      const resolved = new Map<
        string,
        ApprovalOutcome & { record: string | null }
      >();
      type ReadyEntry = {
        entry: ReviewedDrift;
        plan: DriftPlan;
        deferred: NonNullable<typeof reconciler.drift>["firstBooking"] | null;
      };
      const ready: ReadyEntry[] = [];
      const firstBooking = reconciler.drift?.firstBooking;

      for (const entry of chunk) {
        const of = {
          scope: entry.scope,
          proposalHash: entry.proposalHash,
          record: entry.record,
        };
        const current = storedByKey.get(entry.scope.key);
        if (!current) {
          resolved.set(entry.scope.key, {
            ...of,
            status: "superseded",
            reason: "retired",
            current: null,
          });
          continue;
        }
        const pair = pairByKey.get(entry.scope.key);
        rethrowPairDbError(pair);
        if (!pair?.visible.desired || !pair.hidden.desired) {
          resolved.set(entry.scope.key, {
            ...of,
            status: "refused",
            reason: "no-derivation",
            detail: null,
          });
          continue;
        }
        const plan = driftPlan(pair.visible, pair.hidden);
        const candidate = await proposalOf(writes, plan);
        const superseded = supersededBy(
          current,
          { rules: reconciler.rules, proposalHash: entry.proposalHash },
          { proposalHash: candidate.proposalHash, plan },
          { reviewed: entry },
        );
        if (superseded) {
          resolved.set(entry.scope.key, {
            ...of,
            status: "superseded",
            reason: superseded,
            current: await refreshProposal(tx, registry, entry.scope, plan),
          });
          continue;
        }
        if (
          disagreementsOf(current.difference).length ||
          plan.ruling === "disagreement"
        ) {
          resolved.set(entry.scope.key, {
            ...of,
            status: "refused",
            reason: "disagreement",
            detail: null,
          });
          continue;
        }
        const deferred = firstBooking?.applies({
          scope: entry.scope,
          diff: plan.diff,
          storedBindings: pair.visible.storedBindings,
        })
          ? firstBooking
          : null;
        ready.push({ entry, plan, deferred });
      }

      if (ready.length) {
        const deferredItems = ready.filter((item) => item.deferred !== null);
        if (deferredItems.length) {
          await decide(
            tx,
            registry,
            actor,
            deferredItems.map((item) => ({
              channel: "assignment" as const,
              kind: "set" as const,
              ...item.deferred!.authority(item.entry.scope),
              value: true,
              proposalHash: item.entry.proposalHash,
              scopes: [item.entry.scope],
            })),
          );
          const authorizedPairs = await computeDriftPairs(
            tx,
            registry,
            reconciler,
            deferredItems.map((item) => item.entry.scope),
          );
          for (let i = 0; i < deferredItems.length; i++) {
            const item = deferredItems[i]!;
            const authorized = authorizedPairs[i];
            rethrowPairDbError(authorized);
            if (!authorized?.visible.desired || !authorized.hidden.desired)
              throw new BatchFallbackError("first-booking-underived");
            const accepted = driftPlan(authorized.visible, authorized.hidden);
            const replay =
              item.deferred!.replay?.(item.plan.diff, accepted) ?? accepted;
            if (
              (await proposalOf(writes, replay)).proposalHash !==
              item.entry.proposalHash
            )
              throw new BatchFallbackError("first-booking-changed");
            item.plan = accepted;
          }
        }

        const releaseBaseline = ready[0]!.plan.releaseBaseline;
        if (ready.some((item) => item.plan.releaseBaseline !== releaseBaseline))
          throw new BatchFallbackError("mixed-release-baseline");

        const claims = await claimManyForApproval(
          writes,
          registry,
          ready.map((item) => item.entry.scope),
        );
        if (claims.size !== ready.length)
          throw new BatchFallbackError("partial-claim");

        const approvals = new Map(
          ready.map((item) => [scopeKeyOf(item.entry.scope), item.plan]),
        );
        const outcomes = await applyComputed(
          tx,
          registry,
          reconciler,
          ready.map((item) => item.plan.computed),
          ready.map((item) => claims.get(scopeKeyOf(item.entry.scope))!),
          {
            approvals,
            releaseBaseline,
            mode: "member",
          },
        );
        if (
          outcomes.length !== ready.length ||
          outcomes.some(
            (outcome) =>
              outcome.status !== "applied" && outcome.status !== "waiting",
          )
        )
          throw new BatchFallbackError("apply-conflict");

        let earliestDeadline = claims.get(
          scopeKeyOf(ready[0]!.entry.scope),
        )!.deadline;
        for (const claim of claims.values()) {
          if (claim.deadline < earliestDeadline)
            earliestDeadline = claim.deadline;
        }
        const lease = await writes.execute<{ live: boolean }>(
          sql`SELECT clock_timestamp() < ${earliestDeadline.toISOString()}::timestamptz AS live`,
        );
        if (!lease.rows[0]?.live) throw new BatchFallbackError("lease-lapsed");

        await decide(
          tx,
          registry,
          actor,
          ready.map((item) => ({
            channel: "assignment" as const,
            kind: "set" as const,
            subject: driftSubject(item.entry.scope),
            field: "approval",
            value: {
              proposalHash: item.entry.proposalHash,
              scope: approvalScope,
            },
            proposalHash: item.entry.proposalHash,
          })),
        );
        for (const item of ready) {
          resolved.set(item.entry.scope.key, {
            scope: item.entry.scope,
            proposalHash: item.entry.proposalHash,
            record: item.entry.record,
            status: "applied",
            rule: null,
          });
        }
      }

      return chunk.map((entry) => resolved.get(entry.scope.key)!);
    },
    { mode: "member", budget: "atomic" },
  );
}

export async function approveReviewedDrift(
  db: Database,
  registry: KernelRegistry,
  actor: ActorContext,
  reviewed: readonly ReviewedDrift[],
  group: boolean,
  keepRecorded = false,
  options?: ApproveReviewedDriftOptions,
): Promise<ReviewedApproval> {
  const limit = Math.max(1, options?.limit ?? reviewed.length);
  const budgetMs = options?.budgetMs ?? Number.POSITIVE_INFINITY;
  const startedAt = Date.now();
  const outcomes: ReviewedApproval["outcomes"] = [];
  let processed = 0;
  while (processed < reviewed.length) {
    if (
      processed > 0 &&
      (processed >= limit || Date.now() - startedAt >= budgetMs)
    )
      break;
    const first = reviewed[processed]!;
    if (keepRecorded) {
      const result = await approveOne(
        db,
        registry,
        actor,
        first.scope,
        first.proposalHash,
        {
          approvalScope: group ? "class" : "item",
          mode: "member",
          reviewed: first,
          keepRecorded,
        },
      );
      outcomes.push({ ...result, record: first.record });
      processed++;
      continue;
    }
    const maxChunk = Math.min(APPROVE_CHUNK_SIZE, limit - processed);
    let end = processed + 1;
    while (
      end < reviewed.length &&
      end - processed < maxChunk &&
      reviewed[end]!.scope.kind === first.scope.kind
    )
      end++;
    const chunk = reviewed.slice(processed, end);
    if (chunk.length > 1) {
      try {
        const batchOutcomes = await approveReviewedChunk(
          db,
          registry,
          actor,
          chunk,
          group,
        );
        outcomes.push(...batchOutcomes);
        processed = end;
        continue;
      } catch (error) {
        if (!(error instanceof BatchFallbackError)) throw error;
      }
    }
    for (const entry of chunk) {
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
      outcomes.push({ ...result, record: entry.record });
      processed++;
    }
  }
  const remaining = reviewed.slice(processed);
  const counts: ReviewedApproval["counts"] = {
    applied: 0,
    kept: 0,
    stale: 0,
    busy: 0,
    missing: 0,
    refused: 0,
  };
  // `stale` counts superseded proposals: each must be reviewed again.
  for (const { status } of outcomes)
    counts[status === "superseded" ? "stale" : status]++;
  if (counts.applied) await wakeAfterCommit(db);
  return { counts, outcomes, remaining };
}
