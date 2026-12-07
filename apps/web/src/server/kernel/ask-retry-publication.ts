import { AsyncLocalStorage } from "node:async_hooks";

import {
  gapWorkClass,
  kernelGapKind,
  type KernelGap,
} from "@cubby/schemas/kernel/stage";
import { sql, type SQL } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { openScopeWorkWhere } from "~/server/db/kernel-schema";
import {
  repositoryQueries,
  repositoryTransactionOn,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import { askRetryTarget, readAskRetryWork } from "~/server/kernel/ask-gap";
import { askStuckSql } from "~/server/kernel/ask-rejection";
import { loadProductionKernel } from "~/server/kernel/production-loader";
import type { KernelRegistry } from "~/server/kernel/registry";
import { ASK, STAGE } from "~/server/kernel/vocab";
import { claimWork } from "~/server/kernel/work-state";

const scopeKind = "askRetry";
const unassignedParty = "unassigned";

type RetryGap = KernelGap & {
  entity: string;
  entityId: string;
  feature: string;
  inputHashes: string[];
  targets: { hash: string; id: string }[];
};

export const unknownAskScope = "unknownAsk";

/**
 * Upsert the placeholder of each uncancelled `unknown` Ask matching `filter`.
 * A placeholder converges on its Ask: one left behind by an earlier unknown
 * outcome, emptied or merged away is rewritten rather than kept, so the Ask
 * always shows its current retry state. `skipLocked` passes over Asks another
 * transaction is settling; that settlement publishes or withdraws them.
 */
const upsertUnknownAskPlaceholders = (
  filter: SQL,
  { skipLocked = false }: { skipLocked?: boolean } = {},
) => sql`
  INSERT INTO "ScopeState"
    ("scopeKind", "scopeKey", version, rules, stage, "nextActor", "firstGap", gaps, "reconciledAt")
  SELECT ${unknownAskScope}, a.id::text, 1, 'work-publication', ${STAGE.waiting},
    'source:retry quote', 'Retry state is being published',
    jsonb_build_array(jsonb_build_object(
      'kind', ${kernelGapKind.enum.answer}::text, 'input', 'Retry state is being published', 'workClass',${gapWorkClass.enum.evidence_wait}::text,
      'holdKind', NULL, 'cause', ${"ask.retry-publication"}::text, 'roster', ${"stable"}::text, 'actor', 'source:retry quote', 'since', to_char(coalesce(a."sentAt", a."createdAt"), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'until', NULL, 'actions', '[]'::jsonb, 'inputHash', a."inputHash", 'askState', ${ASK.unknown}
    )), now()
  FROM "Ask" a WHERE a.state = ${ASK.unknown} AND a."cancelledAt" IS NULL AND ${filter}
  ORDER BY a.id FOR NO KEY UPDATE OF a ${skipLocked ? sql`SKIP LOCKED` : sql``}
  ON CONFLICT ("scopeKind", "scopeKey") DO UPDATE SET stage = excluded.stage,
    "nextActor" = excluded."nextActor", "firstGap" = excluded."firstGap", gaps = excluded.gaps,
    "mergedIntoKey" = NULL, "reconciledAt" = excluded."reconciledAt"
  WHERE "ScopeState".rules = 'work-publication' AND (
    "ScopeState".gaps IS DISTINCT FROM excluded.gaps
    OR "ScopeState".stage IS DISTINCT FROM excluded.stage
    OR "ScopeState"."nextActor" IS DISTINCT FROM excluded."nextActor"
    OR "ScopeState"."firstGap" IS DISTINCT FROM excluded."firstGap"
    OR "ScopeState"."mergedIntoKey" IS NOT NULL)
`;

/**
 * Placeholders whose Ask settled, was cancelled or is gone: a settlement path
 * that left its Ask without withdrawing the placeholder no longer holds a
 * retry state nobody will publish.
 */
const deleteStaleUnknownAskPlaceholders = sql`
  DELETE FROM "ScopeState" s
  WHERE s."scopeKind" = ${unknownAskScope} AND s.rules = 'work-publication'
    AND NOT EXISTS (
      SELECT 1 FROM "Ask" a
      WHERE a.id = CASE WHEN pg_input_is_valid(s."scopeKey", ${"uuid"}) THEN s."scopeKey"::uuid END
        AND a.state = ${ASK.unknown} AND a."cancelledAt" IS NULL)
`;

const retryPublication = new AsyncLocalStorage<{ owed: boolean }>();

/** The outer runner publishes once after settlement; nested drains share the signal. */
export function collectAskRetryPublications<T>(
  work: (pending: { owed: boolean }) => Promise<T>,
): Promise<T> {
  const enclosing = retryPublication.getStore();
  if (enclosing) return work(enclosing);
  const pending = { owed: false };
  return retryPublication.run(pending, () => work(pending));
}

export async function requestAskRetryPublication(
  db: RepositoryQueryInput,
  registry: KernelRegistry,
) {
  const pending = retryPublication.getStore();
  if (pending) pending.owed = true;
  // The caller's transaction already published or withdrew its own Asks'
  // placeholders; it must not hold every other unknown Ask's row lock too.
  else await publishOwedAskRetries(db, registry, { placeholders: false });
}

/**
 * Publish each member's stuck Asks that are past their automatic retry, and
 * (in the runner's own publication transaction) reconcile every `unknown`
 * Ask's placeholder with its Ask. Each publication converges, so whichever
 * one runs after an earlier publication was lost (a dropped connection, an
 * expired budget) repairs what it left behind.
 */
export async function publishOwedAskRetries(
  db: RepositoryQueryInput,
  registry: KernelRegistry,
  { placeholders = true }: { placeholders?: boolean } = {},
) {
  return repositoryTransactionOn(db, async (q) => {
    await q.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended('work:ask-retry-publication', 0))`,
    );
    if (placeholders) {
      await q.execute(deleteStaleUnknownAskPlaceholders);
      await q.execute(
        upsertUnknownAskPlaceholders(sql`true`, { skipLocked: true }),
      );
    }
    const { rows: members } = await q.execute<{ id: string }>(sql`
    SELECT p.id FROM "LedgerParty" p WHERE p.kind = ${"member"} AND ${notDeleted("p")}
    ORDER BY p.id
  `);
    for (const memberPartyId of [null, ...members.map(({ id }) => id)]) {
      const key = memberPartyId ?? unassignedParty;
      const { held } = await readAskRetryWork(q, registry, memberPartyId);
      const gaps: RetryGap[] = held.map(
        ({ gap, entity, entityId, feature, inputHash }) => ({
          ...gap,
          entity,
          entityId,
          feature,
          inputHashes: [inputHash],
          targets: [{ hash: inputHash, id: entityId }],
          inputHash: null,
          askState: null,
        }),
      );
      if (!gaps.length) {
        await q.execute(sql`DELETE FROM "ScopeState" WHERE "scopeKind" = ${scopeKind}
        AND "scopeKey" = ${key} AND rules = 'work-publication'`);
        continue;
      }
      await q.execute(sql`
      INSERT INTO "ScopeState"
        ("scopeKind", "scopeKey", version, rules, stage, "nextActor", "firstGap", gaps, "reconciledAt")
      VALUES (${scopeKind}, ${key}, 1, 'work-publication', ${STAGE.waiting},
        ${gaps[0]?.actor}, ${gaps[0]?.input}, ${JSON.stringify(gaps)}::jsonb, now())
      ON CONFLICT ("scopeKind", "scopeKey") DO UPDATE SET stage = excluded.stage,
        "nextActor" = excluded."nextActor", "firstGap" = excluded."firstGap", gaps = excluded.gaps,
        "reconciledAt" = excluded."reconciledAt"
      WHERE "ScopeState".rules = 'work-publication' AND "ScopeState".gaps IS DISTINCT FROM excluded.gaps
    `);
    }
  });
}

/** A published retry whose Ask settled is stale. Recheck record authority and freshness by key. */
export const memberAskRetryGaps = (memberPartyId: string | null) => sql`
  SELECT gap.value AS gap, e.kind AS entity, e.shortcode, e.id
  FROM "ScopeState" s
  CROSS JOIN LATERAL jsonb_array_elements(s.gaps) gap(value)
  JOIN "Entity" e ON e.id = (gap.value->>'entityId')::uuid AND e.kind = gap.value->>'entity'
  WHERE s."scopeKind" = ${scopeKind} AND s."scopeKey" = ${memberPartyId ?? unassignedParty}
    AND ${openScopeWorkWhere(sql`s.gaps`, sql`s."mergedIntoKey"`)}
    AND ${notDeleted("e")} AND e."mergedIntoId" IS NULL AND e.shortcode IS NOT NULL
    AND (e.kind <> ${"email"} OR EXISTS (
      SELECT 1 FROM "Email" mail WHERE mail.id = e.id AND ${notDeleted("mail")}
        AND mail."ledgerPartyId" = ${memberPartyId}::uuid
    ))
    AND (e.kind <> ${"run"} OR EXISTS (
      SELECT 1 FROM "Run" r WHERE r.id = e.id AND ${notDeleted("r")}
        AND (r."ledgerPartyId" IS NULL OR r."ledgerPartyId" = ${memberPartyId}::uuid)
    ))
    AND NOT EXISTS (
      SELECT 1 FROM jsonb_to_recordset(gap.value->'targets') item(hash text, id uuid)
      WHERE NOT EXISTS (
        SELECT 1 FROM "Ask" a
        CROSS JOIN LATERAL (${askRetryTarget(sql`a.id`, memberPartyId)}) target
        WHERE a."inputHash" = item.hash AND target.id = item.id AND ${askStuckSql(sql`a`)}
          AND ${claimWork.unleased.sql(sql`a`)}
      )
    )
`;

/** Called by settlement and expiry to retain the owed outcome until its retry state is published. */
export function publishUnknownAsks(db: Database, filter: SQL) {
  return repositoryQueries(db).execute(upsertUnknownAskPlaceholders(filter));
}

/** Republish retry state in the withdrawal transaction. */
export async function withdrawUnknownAsks(
  db: RepositoryQueryInput,
  ids: readonly string[],
  knownUnknown = false,
) {
  if (!ids.length) return;
  const { rows } = await repositoryQueries(db).execute<{ removed: number }>(sql`
    DELETE FROM "ScopeState" s WHERE s."scopeKind" = ${unknownAskScope}
      AND s."scopeKey" = ANY(${textArrayParam(ids)}) AND s.rules = 'work-publication'
    RETURNING 1 AS removed
  `);
  if (!knownUnknown && !rows.length) return;
  await requestAskRetryPublication(db, (await loadProductionKernel()).registry);
}
