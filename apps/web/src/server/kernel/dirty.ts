import { kernelWaitCause } from "@cubby/schemas/kernel/machinery";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { kernelApplyScopes } from "~/server/db/kernel-apply-context";
import {
  repositorySavepoint,
  type RepositoryQueryClient,
} from "~/server/db/repository-access.boundary";
/**
 * Dirtying (ADR 0029, "Invalidation and publication"). Every input mutation,
 * in its own transaction and behind a lane write gate, raises `ScopeDirty.seq`
 * for every scope its keys reach: the scopes it discovers explicitly, the
 * scopes each reconciler's `discover` finds from the keys, and the scopes each
 * reconciler's `dependents` rules resolve from current rows. An apply
 * compares the `seq` it claimed with the locked `ScopeDirty` row behind its
 * own gate, so a mutation committed between a scope's load and its
 * publication either raised that `seq` (the apply conflicts and retries) or
 * waits on the row lock and dirties the scope again after the publication.
 */
import { workAdmissionQuietHoursEnd } from "~/server/kernel/quiet-hours";

import { MAX_SCOPE_ATTEMPTS } from "./claim";
import { isRoutineScopeWork } from "./context";
import type { Key, ScopeRef } from "./define";
import { scopesReadingStatements } from "./dependents";
import { admitHouseholdGate, anyGateHeld, type GateLane } from "./gate";
import { reconcilerGate, type KernelRegistry } from "./registry";
import { int8, decodeRows } from "./sql-scalars";

type Q = Pick<RepositoryQueryClient, "execute">;

export type DirtyInput = {
  keys: readonly Key[];
  discovers?: readonly ScopeRef[];
  /** A reconciler's own output never dirties its own scope. */
  exclude?: ScopeRef;
  /** A coherent batch publishes its snapshot together. */
  excludes?: readonly ScopeRef[];
  reason: string;
  /**
   * A decision addressed the explicitly discovered scopes: their next visit
   * recomputes even when every input it read before is unchanged.
   */
  memberDecided?: boolean;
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
};

const resolvedScope = z.object({
  kind: z.string(),
  key: z.string().nullable(),
});

/**
 * The scopes reading `keys` across multiple bounded statements (see
 * {@link scopesReadingStatements}) so no single statement plans every
 * reconciler's dependents at once.
 */
async function scopesReading(
  q: Q,
  statements: readonly ReturnType<typeof scopesReadingStatements>[number][],
): Promise<ScopeRef[]> {
  const found = new Map<string, ScopeRef>();
  for (const statement of statements)
    for (const row of decodeRows(await q.execute(statement), resolvedScope))
      if (row.key !== null)
        found.set(`${row.kind}\u0000${row.key}`, {
          kind: row.kind,
          key: row.key,
        });
  return [...found.values()];
}

const keyObservers = new Set<(keys: readonly Key[]) => void>();

/**
 * Observe the keys every later `markDirty` resolves, until the returned stop
 * is called. Writer tests assert through it that a write reported its rows.
 */
export function observeDirtyKeys(
  observer: (keys: readonly Key[]) => void,
): () => void {
  keyObservers.add(observer);
  return () => keyObservers.delete(observer);
}

/**
 * Upsert `ScopeDirty` for every scope that reads one of the keys or that the
 * mutation discovers. A new input clears attempts and backoff:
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
  for (const observe of keyObservers) observe(input.keys);
  const kinds = [...registry.reconcilers.values()];
  if (!kinds.length) return { count: 0, routine: false };
  const routine = input.routine ?? isRoutineScopeWork();
  const lanes = JSON.stringify(
    kinds.map((reconciler) => ({
      kind: reconciler.scope,
      lane: reconciler.lane,
    })),
  );
  const discovered = JSON.stringify(
    (input.discovers ?? []).map((scope) => ({
      kind: scope.kind,
      key: scope.key,
    })),
  );
  const readingStatements = scopesReadingStatements(
    registry.reconcilers.values(),
    input.keys,
  );
  const readingTargets =
    readingStatements.length === 0
      ? null
      : readingStatements.length === 1
        ? readingStatements[0]!
        : sql`SELECT reading.kind, reading.key FROM jsonb_to_recordset(${JSON.stringify(await scopesReading(q, readingStatements))}::jsonb) AS reading(kind text, key text)`;
  const quietWaitCause =
    routine && workAdmissionQuietHoursEnd() !== null
      ? sql`${kernelWaitCause.enum.quiet_hours}::text`
      : sql`NULL::text`;
  const result = await q.execute(sql`
    WITH lanes AS (
      SELECT l.kind, l.lane FROM jsonb_to_recordset(${lanes}::jsonb) AS l(kind text, lane text)
    ),
    explicit AS (
      SELECT found.kind, found.key FROM jsonb_to_recordset(${discovered}::jsonb) AS found(kind text, key text)
    ),
    excluded_targets AS (
      SELECT excluded.kind, excluded.key
      FROM jsonb_to_recordset(${JSON.stringify([...(input.excludes ?? []), ...(input.exclude ? [input.exclude] : []), ...kernelApplyScopes()])}::jsonb) AS excluded(kind text, key text)
    ),
    targets AS (
      SELECT DISTINCT found.kind, found.key FROM (
        SELECT kind, key FROM explicit
        ${readingTargets ? sql`UNION ${readingTargets}` : sql``}
      ) found
    ), upserted AS (
      INSERT INTO "ScopeDirty" ("scopeKind", "scopeKey", lane, seq, reason, "availableAt", "admittedAt", "waitCause", "memberDecided")
      SELECT targets.kind, targets.key, lanes.lane, 1, ${input.reason}, now(), CASE WHEN ${routine} THEN NULL ELSE now() END, ${quietWaitCause},
        ${!!input.memberDecided} AND EXISTS (
          SELECT 1 FROM explicit WHERE explicit.kind = targets.kind AND explicit.key = targets.key
        )
      FROM targets JOIN lanes ON lanes.kind = targets.kind
      WHERE targets.key IS NOT NULL AND NOT EXISTS (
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
        "memberDecided" = "ScopeDirty"."memberDecided" OR excluded."memberDecided",
        attempts = CASE WHEN "ScopeDirty".attempts >= ${sql.raw(String(MAX_SCOPE_ATTEMPTS))} THEN "ScopeDirty".attempts ELSE 0 END,
        "lastError" = CASE WHEN "ScopeDirty".attempts >= ${sql.raw(String(MAX_SCOPE_ATTEMPTS))} THEN "ScopeDirty"."lastError" END,
        "availableAt" = CASE WHEN "ScopeDirty".attempts >= ${sql.raw(String(MAX_SCOPE_ATTEMPTS))} AND ${!!input.revive} THEN now()
          WHEN "ScopeDirty".attempts >= ${sql.raw(String(MAX_SCOPE_ATTEMPTS))} AND isfinite("ScopeDirty"."availableAt") THEN "ScopeDirty"."availableAt"
          WHEN "ScopeDirty"."scopeKind" IN ('bankEvent', 'purchaseEvent')
          AND starts_with("ScopeDirty"."scopeKey", 'work:')
          AND "ScopeDirty"."claimToken" = 'ffffffff-ffff-4fff-bfff-ffffffffffff'::uuid
          AND "ScopeDirty"."claimDeadline" IS NULL THEN "ScopeDirty"."availableAt"
          ELSE LEAST("ScopeDirty"."availableAt", now()) END,
        "waitCause" = CASE WHEN "ScopeDirty".attempts >= ${sql.raw(String(MAX_SCOPE_ATTEMPTS))} AND NOT ${!!input.revive}
          AND isfinite("ScopeDirty"."availableAt") THEN "ScopeDirty"."waitCause" WHEN "ScopeDirty"."admittedAt" IS NULL THEN excluded."waitCause" END,
        "updatedAt" = now()
      RETURNING "admittedAt" IS NULL AS routine
    )
    SELECT
      count(*) AS count,
      coalesce(bool_and(routine), false) AS routine
    FROM upserted`);
  const [upserted] = decodeRows(
    result,
    z.object({ count: int8, routine: z.boolean() }),
  );
  return {
    count: upserted?.count ?? 0,
    routine: upserted?.routine ?? false,
  };
}
