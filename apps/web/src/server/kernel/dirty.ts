import { FIELDS_SCOPE } from "@cubby/schemas/kernel/capability";
import { kernelWaitCause } from "@cubby/schemas/kernel/machinery";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { textArrayParam } from "~/server/db/helpers/array-param";
import { kernelApplyScopes } from "~/server/db/kernel-apply-context";
import {
  repositorySavepoint,
  type RepositoryQueryClient,
} from "~/server/db/repository-access.boundary";
/**
 * Dirtying (ADR 0029 section 5). Every input mutation, in its own
 * transaction, raises `KeyRev` for each of its keys before it reads
 * `ScopeDep`, then raises `ScopeDirty.seq` for every scope that read one of
 * those keys or that the row discovers. An apply admits the household write
 * gate (section 6), then reads the same keys' revisions in a later statement
 * before registering dependencies, so a load's dependency registration and a
 * concurrent mutation serialize through the gate: either the apply sees the
 * mutation and conflicts, or the mutation sees the committed `ScopeDep` and
 * dirties. Only a raise writes `KeyRev`; an absent key reads 0.
 *
 * Each mutation here that raises `KeyRev` or locks `ScopeDirty` first takes
 * the gate, so transactions that mutate kernel inputs never interleave their
 * kernel locks.
 */
import { workAdmissionQuietHoursEnd } from "~/server/kernel/quiet-hours";

import { MAX_SCOPE_ATTEMPTS } from "./claim";
import { isRoutineScopeWork } from "./context";
import type { Key, ScopeRef } from "./define";
import {
  admitHouseholdGate,
  anyGateHeld,
  holdsAnyGate,
  holdsGate,
  type GateLane,
} from "./gate";
import { reconcilerGate, type KernelRegistry } from "./registry";
import { reportShadowDiscoverMisses } from "./shadow-discover";
import { int8, int8Map, decodeRows } from "./sql-scalars";

type Q = Pick<RepositoryQueryClient, "execute">;

const keyRev = z.object({ key: z.string(), rev: int8 });

/** Raise each key's revision, in key order so overlapping sets cannot deadlock. */
async function raiseKeys(q: Q, keys: readonly Key[], capture: boolean) {
  if (!keys.length) return new Map<Key, number>();
  const result = await q.execute(sql`
    INSERT INTO "KeyRev" (key, rev)
    SELECT key, 1 FROM unnest(${textArrayParam(keys)}) AS keys(key) ORDER BY key
    ON CONFLICT (key) DO UPDATE SET rev = "KeyRev".rev + 1
    ${capture ? sql`RETURNING key, rev` : sql``}`);
  return new Map(decodeRows(result, keyRev).map(({ key, rev }) => [key, rev]));
}

/**
 * Every requested key's revision behind the held household write gate; an
 * absent key reads 0. An earlier statement of this transaction must have
 * admitted the gate: this statement's snapshot then includes every raise the
 * gate admitted before it, and no raise of these keys can commit until this
 * transaction ends. Refuses when the gate is not held.
 */
export async function readGatedKeyRevs(
  q: Q,
  keys: readonly Key[],
  lane?: GateLane,
): Promise<Map<Key, number>> {
  const revs = new Map<Key, number>(keys.map((key) => [key, 0]));
  if (!keys.length) return revs;
  const [row] = decodeRows(
    await q.execute(sql`
    SELECT ${lane ? holdsGate(lane) : holdsAnyGate} AS held, coalesce(
      (SELECT jsonb_object_agg(key, rev) FROM "KeyRev" WHERE key = ANY(${textArrayParam(keys)})),
      '{}'::jsonb) AS revs`),
    z.object({ held: z.boolean(), revs: int8Map }),
  );
  if (!row?.held)
    throw new Error(
      "A revision fence reads after the household write gate; admit the gate in an earlier statement of this transaction",
    );
  for (const [key, rev] of Object.entries(row.revs)) revs.set(key, rev);
  return revs;
}

/** Current revisions without the gate; an absent key reads 0. */
export async function readKeyRevs(
  q: Q,
  keys: readonly Key[],
): Promise<Map<Key, number>> {
  const revs = new Map<Key, number>(keys.map((key) => [key, 0]));
  if (!keys.length) return revs;
  const result = await q.execute(sql`
    SELECT key, rev FROM "KeyRev" WHERE key = ANY(${textArrayParam(keys)})`);
  for (const row of decodeRows(result, keyRev)) revs.set(row.key, row.rev);
  return revs;
}

export type DirtyInput = {
  keys: readonly Key[];
  discovers?: readonly ScopeRef[];
  /** A reconciler's own output never dirties its own scope. */
  exclude?: ScopeRef;
  /** A coherent batch publishes its snapshot together. */
  excludes?: readonly ScopeRef[];
  reason: string;
  captureRevisions?: boolean;
  /** Member controls and urgent Ask outcomes can override inherited routine work. */
  routine?: boolean;
  /** An explicit member action may bring forward an exhausted scope. */
  revive?: boolean;
  /** Gate lane to admit when the transaction does not already hold a lane gate. */
  lane?: GateLane;
};

function inferDirtyGateLane(
  registry: KernelRegistry,
  input: DirtyInput,
): GateLane {
  if (input.lane) return input.lane;
  const discovered = input.discovers ?? [];
  if (discovered.length && !input.keys.length) {
    const gates = new Set(
      discovered.map((scope) => {
        const reconciler = registry.reconcilers.get(scope.kind);
        return reconciler ? reconcilerGate(reconciler) : "money";
      }),
    );
    if (gates.size === 1) {
      const [gate] = gates;
      if (gate === "mail" || gate === "catalog") return gate;
    }
  }
  return "money";
}

export type DirtiedScopes = {
  count: number;
  routine: boolean;
  revisions?: ReadonlyMap<Key, number>;
};

/**
 * Raise the keys, then upsert `ScopeDirty` for every scope that read one of
 * them or that the mutation discovers. A new input clears attempts and backoff:
 * the scope runs again under the current rules. Unregistered scope kinds are
 * skipped. A wake is routine only when every affected scope is routine.
 */
export async function markDirty(
  q: Q,
  registry: KernelRegistry,
  input: DirtyInput,
): Promise<DirtiedScopes> {
  if (!("rollback" in q))
    return repositorySavepoint(q, (tx) => markDirty(tx, registry, input));
  if (!anyGateHeld(q))
    await admitHouseholdGate(q, inferDirtyGateLane(registry, input));
  const revisions = await raiseKeys(
    q,
    input.keys,
    input.captureRevisions === true,
  );
  const kinds = [...registry.reconcilers.values()];
  if (!kinds.length) return { count: 0, routine: false };
  const routine = input.routine ?? isRoutineScopeWork();
  const lanes = sql.join(
    kinds.map(
      (reconciler) =>
        sql`(${reconciler.scope}::text, ${reconciler.lane}::text)`,
    ),
    sql`, `,
  );
  const discovered = JSON.stringify(
    (input.discovers ?? []).map((scope) => ({
      kind: scope.kind,
      key: scope.key,
    })),
  );
  const fromOutputs = kinds.flatMap((reconciler) => {
    const from = reconciler.discover?.(input.keys);
    return from
      ? [sql`UNION SELECT ${reconciler.scope}, found.key FROM (${from}) found`]
      : [];
  });
  const quietWaitCause =
    routine && workAdmissionQuietHoursEnd() !== null
      ? sql`${kernelWaitCause.enum.quiet_hours}::text`
      : sql`NULL::text`;
  const result = await q.execute(sql`
    WITH lanes (kind, lane) AS (VALUES ${lanes}),
    from_dep AS (
      SELECT dep."scopeKind" AS kind, dep."scopeKey" AS key FROM "ScopeDep" dep
      WHERE ${input.keys.length ? sql`dep.key = ANY(${textArrayParam(input.keys)})` : sql`false`}
        -- An old Worker can publish these during a rollout. Keep raising the
        -- keys for other readers while ignoring stale fields subscriptions.
        AND NOT (dep."scopeKind" = ${FIELDS_SCOPE} AND dep.key ~ '^(column|table):')
    ),
    from_discover AS (
      SELECT found.kind, found.key FROM jsonb_to_recordset(${discovered}::jsonb) AS found(kind text, key text)
      ${sql.join(fromOutputs, sql` `)}
    ),
    excluded_targets AS (
      SELECT excluded.kind, excluded.key
      FROM jsonb_to_recordset(${JSON.stringify([...(input.excludes ?? []), ...(input.exclude ? [input.exclude] : []), ...kernelApplyScopes()])}::jsonb) AS excluded(kind text, key text)
    ),
    targets AS (
      SELECT kind, key FROM from_dep
      UNION
      SELECT kind, key FROM from_discover
    ), upserted AS (
      INSERT INTO "ScopeDirty" ("scopeKind", "scopeKey", lane, seq, reason, "availableAt", "admittedAt", "waitCause")
      SELECT targets.kind, targets.key, lanes.lane, 1, ${input.reason}, now(), CASE WHEN ${routine} THEN NULL ELSE now() END, ${quietWaitCause}
      FROM targets JOIN lanes ON lanes.kind = targets.kind
      WHERE NOT EXISTS (
        SELECT 1 FROM excluded_targets
        WHERE excluded_targets.kind = targets.kind AND excluded_targets.key = targets.key
      )
      ORDER BY targets.kind, targets.key
      ON CONFLICT ("scopeKind", "scopeKey") DO UPDATE SET
        seq = "ScopeDirty".seq + 1,
        -- A peer's committed change requires a fresh computation even when
        -- another invalidation joins the same pending visit.
        reason = CASE
          WHEN "ScopeDirty".reason = 'self-stored-answer-follow-up' THEN "ScopeDirty".reason
          WHEN ("ScopeDirty".reason, excluded.reason) IN (
            ('stored-answer-follow-up', 'self-follow-up'),
            ('self-follow-up', 'stored-answer-follow-up')
          ) THEN 'self-stored-answer-follow-up'
          WHEN excluded.reason = 'self-follow-up' THEN excluded.reason
          WHEN "ScopeDirty".reason = 'self-follow-up' THEN "ScopeDirty".reason
          WHEN "ScopeDirty".reason = 'follow-up' THEN "ScopeDirty".reason
          WHEN "ScopeDirty".reason = 'stored-answer-follow-up'
            AND ("ScopeDirty"."scopeKind" <> 'fields' OR excluded.reason = 'follow-up')
            THEN "ScopeDirty".reason
          ELSE excluded.reason END,
        "admittedAt" = coalesce("ScopeDirty"."admittedAt", excluded."admittedAt"),
        attempts = CASE WHEN "ScopeDirty".attempts >= ${MAX_SCOPE_ATTEMPTS} THEN "ScopeDirty".attempts ELSE 0 END,
        "lastError" = CASE WHEN "ScopeDirty".attempts >= ${MAX_SCOPE_ATTEMPTS} THEN "ScopeDirty"."lastError" END,
        "availableAt" = CASE WHEN "ScopeDirty".attempts >= ${MAX_SCOPE_ATTEMPTS} AND ${!!input.revive} THEN now()
          WHEN "ScopeDirty".attempts >= ${MAX_SCOPE_ATTEMPTS} AND isfinite("ScopeDirty"."availableAt") THEN "ScopeDirty"."availableAt"
          WHEN "ScopeDirty"."scopeKind" IN ('bankEvent', 'purchaseEvent')
          AND starts_with("ScopeDirty"."scopeKey", 'work:')
          AND "ScopeDirty"."claimToken" = 'ffffffff-ffff-4fff-bfff-ffffffffffff'::uuid
          AND "ScopeDirty"."claimDeadline" IS NULL THEN "ScopeDirty"."availableAt"
          ELSE LEAST("ScopeDirty"."availableAt", now()) END,
        "waitCause" = CASE WHEN "ScopeDirty".attempts >= ${MAX_SCOPE_ATTEMPTS} AND NOT ${!!input.revive}
          AND isfinite("ScopeDirty"."availableAt") THEN "ScopeDirty"."waitCause" WHEN "ScopeDirty"."admittedAt" IS NULL THEN excluded."waitCause" END,
        "updatedAt" = now()
      RETURNING "admittedAt" IS NULL AS routine
    )
    SELECT
      count(*) AS count,
      coalesce(bool_and(routine), false) AS routine,
      EXISTS (
        SELECT 1 FROM from_dep
        JOIN lanes ON lanes.kind = from_dep.kind
        WHERE NOT EXISTS (
          SELECT 1 FROM from_discover
          WHERE from_discover.kind = from_dep.kind AND from_discover.key = from_dep.key
        )
        AND NOT EXISTS (
          SELECT 1 FROM excluded_targets
          WHERE excluded_targets.kind = from_dep.kind AND excluded_targets.key = from_dep.key
        )
      ) AS "needsShadow"
    FROM upserted`);
  const [upserted] = decodeRows(
    result,
    z.object({
      count: int8,
      routine: z.boolean(),
      needsShadow: z.boolean().optional(),
    }),
  );
  // Shadow mode: `ScopeDep` above stays the only wake; only compare when
  // `ScopeDep` actually woke a non-excluded target outside explicit/row discovery.
  if (upserted?.needsShadow ?? (upserted?.count ?? 0) > 0)
    await reportShadowDiscoverMisses(q, registry, input);
  return {
    count: upserted?.count ?? 0,
    routine: upserted?.routine ?? false,
    ...(input.captureRevisions && { revisions }),
  };
}

/** Record the keys a fact is read by, so `Reads.facts` finds it. */
export async function insertFactKeys(
  q: Q,
  facts: readonly { kind: string; id: string; keys: readonly Key[] }[],
): Promise<void> {
  const rows = facts.flatMap((fact) =>
    [...new Set(fact.keys)].map((key) => ({
      key,
      kind: fact.kind,
      id: fact.id,
    })),
  );
  if (!rows.length) return;
  await q.execute(sql`
    INSERT INTO "FactKey" (key, "factKind", "factId")
    SELECT row.key, row.kind, row.id
    FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS row(key text, kind text, id text)
    ON CONFLICT DO NOTHING`);
}

/**
 * Replace the fact keys of the `replaced` facts of one kind with `facts` in
 * one statement, and return the keys the `previousOf` facts had. Kept keys
 * are rewritten as a fresh insert writes them; dropped keys are deleted. The
 * delete and the insert touch disjoint rows, so their order within the
 * statement does not matter.
 */
export async function replaceFactKeys(
  q: Q,
  kind: string,
  replaced: readonly string[],
  facts: readonly { id: string; keys: readonly Key[] }[],
  previousOf: readonly string[] = replaced,
): Promise<Key[]> {
  const rows = facts.flatMap((fact) =>
    [...new Set(fact.keys)].map((key) => ({ key, id: fact.id })),
  );
  const result = await q.execute<{ key: string }>(sql`
    WITH previous AS MATERIALIZED (
      SELECT key FROM "FactKey"
      WHERE "factKind" = ${kind} AND "factId" = ANY(${textArrayParam(previousOf)})
    ), next AS MATERIALIZED (
      SELECT DISTINCT row.key, row.id
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS row(key text, id text)
    ), dropped AS (
      DELETE FROM "FactKey" fact
      WHERE fact."factKind" = ${kind} AND fact."factId" = ANY(${textArrayParam(replaced)})
        AND NOT EXISTS (
          SELECT 1 FROM next WHERE next.key = fact.key AND next.id = fact."factId"
        )
    ), kept AS (
      INSERT INTO "FactKey" (key, "factKind", "factId")
      SELECT next.key, ${kind}, next.id FROM next
      ON CONFLICT (key, "factKind", "factId") DO UPDATE SET "createdAt" = excluded."createdAt"
    )
    SELECT key FROM previous`);
  return result.rows.map((row) => row.key);
}
