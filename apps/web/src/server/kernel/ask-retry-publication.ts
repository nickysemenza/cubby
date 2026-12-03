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
import type { KernelRegistry } from "~/server/kernel/registry";
import { ASK, STAGE } from "~/server/kernel/vocab";

const scopeKind = "askRetry";
const unassignedParty = "unassigned";

type QuotedGap = KernelGap & {
  entity: string;
  entityId: string;
  feature: string;
  inputHashes: string[];
  targets: { hash: string; id: string }[];
};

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
  else await publishOwedAskRetries(db, registry);
}

/** The runner publishes the same member-scoped quotes it can offer to the decision writer. */
export async function publishOwedAskRetries(
  db: RepositoryQueryInput,
  registry: KernelRegistry,
) {
  return repositoryTransactionOn(db, async (q) => {
    await q.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended('work:ask-retry-publication', 0))`,
    );
    const { rows: members } = await q.execute<{ id: string }>(sql`
    SELECT p.id FROM "LedgerParty" p WHERE p.kind = ${"member"} AND ${notDeleted("p")}
    ORDER BY p.id
  `);
    for (const memberPartyId of [null, ...members.map(({ id }) => id)]) {
      const key = memberPartyId ?? unassignedParty;
      const work = await readAskRetryWork(q, registry, memberPartyId, true);
      const unpriced = new Set(work.unpricedCohortHashes);
      const preserved = unpriced.size
        ? (
            await q.execute<{ gap: QuotedGap }>(sql`
            SELECT gap.value AS gap FROM "ScopeState" s
            CROSS JOIN LATERAL jsonb_array_elements(s.gaps) gap(value)
            WHERE s."scopeKind"=${scopeKind} AND s."scopeKey"=${key}
              AND gap.value->>'holdKind'=${"paid_spend"}`)
          ).rows
            .map(({ gap }) => gap)
            .filter((gap) =>
              gap.inputHashes.every((hash) => unpriced.has(hash)),
            )
        : [];
      const alreadyQuoted = new Set(
        preserved.flatMap((gap) => gap.inputHashes),
      );
      const gaps: QuotedGap[] = [
        ...work.paid.map(({ item, entityId, inputHashes, targets }) => ({
          ...item,
          entityId,
          inputHashes,
          targets,
          actor: "you" as const,
        })),
        ...work.other
          .filter(
            (row) => !row.inputHashes.every((hash) => alreadyQuoted.has(hash)),
          )
          .map((item) => ({
            ...item,
            actions: [],
            actor:
              item.workClass === "agent_work"
                ? ("agent" as const)
                : ("source:retry price or funding" as const),
          })),
      ].map(
        ({
          entity,
          entityId,
          inputHashes,
          targets,
          reconciler,
          firstGap,
          since,
          actor,
          workClass,
          holdKind,
          actions,
        }) => ({
          entity,
          entityId,
          inputHashes,
          targets,
          feature: reconciler,
          kind: "answer",
          input: firstGap,
          since,
          actor,
          workClass,
          holdKind,
          actions,
          inputHash: null,
          until: null,
        }),
      );
      gaps.unshift(...preserved);
      if (!gaps.length) {
        await q.execute(sql`DELETE FROM "ScopeState" WHERE "scopeKind" = ${scopeKind}
        AND "scopeKey" = ${key} AND rules = 'work-publication'`);
        continue;
      }
      await q.execute(sql`
      INSERT INTO "ScopeState"
        ("scopeKind", "scopeKey", version, rules, stage, "nextActor", "firstGap", gaps, "reconciledAt")
      VALUES (${scopeKind}, ${key}, 1, 'work-publication',
        ${gaps[0]?.actor === "you" ? STAGE.needsYou : STAGE.waiting},
        ${gaps[0]?.actor}, ${gaps[0]?.input}, ${JSON.stringify(gaps)}::jsonb, now())
      ON CONFLICT ("scopeKind", "scopeKey") DO UPDATE SET stage = excluded.stage,
        "nextActor" = excluded."nextActor", "firstGap" = excluded."firstGap", gaps = excluded.gaps,
        "reconciledAt" = excluded."reconciledAt"
      WHERE "ScopeState".rules = 'work-publication' AND "ScopeState".gaps IS DISTINCT FROM excluded.gaps
    `);
    }
  });
}

/** A quote with a settled request is stale. Recheck record authority and freshness by key. */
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
          AND NOT coalesce(a."claimDeadline" > now(), false)
      )
    )
`;

export const askRetryScope = scopeKind;

export const unknownAskScope = "unknownAsk";

/** Called by settlement and expiry to retain the owed outcome until a quote is available. */
export function publishUnknownAsks(db: Database, filter: SQL) {
  return repositoryQueries(db).execute(sql`
    INSERT INTO "ScopeState"
      ("scopeKind", "scopeKey", version, rules, stage, "nextActor", "firstGap", gaps, "reconciledAt")
    SELECT ${unknownAskScope}, a.id::text, 1, 'work-publication', ${STAGE.waiting},
      'source:retry quote', 'Retry state is being published',
      jsonb_build_array(jsonb_build_object(
        'kind', ${kernelGapKind.enum.answer}::text, 'input', 'Retry state is being published', 'workClass',${gapWorkClass.enum.evidence_wait}::text,
        'actor', 'source:retry quote', 'since', to_char(coalesce(a."sentAt", a."createdAt"), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'until', NULL, 'actions', '[]'::jsonb, 'inputHash', a."inputHash", 'askState', ${ASK.unknown}
      )), now()
    FROM "Ask" a WHERE a.state = ${ASK.unknown} AND a."cancelledAt" IS NULL AND ${filter}
    ORDER BY a.id FOR NO KEY UPDATE OF a
    ON CONFLICT ("scopeKind", "scopeKey") DO NOTHING
  `);
}

/** Keep the remaining members of a quote visible in the withdrawal transaction. */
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
  const { productionKernel } = await import("~/server/kernel/kernel");
  await requestAskRetryPublication(db, (await productionKernel()).registry);
}
