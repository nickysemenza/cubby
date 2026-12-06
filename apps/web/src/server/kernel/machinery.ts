/**
 * The `machinery` read (ADR 0029 section 10): a record's stage, gaps,
 * inputs and drift from one snapshot. Every source is checked against the
 * viewer (a hidden evidence row keeps its kind and status but loses its
 * code, time and author, and answers derived beside it lose their raw
 * error); raw errors are scrubbed and capped at 16 KB, collections at 50 with
 * `{ shown, total }`, and the response at 256 KB.
 */
import type { ActorContext } from "@cubby/schemas/context";
import type { Entity } from "@cubby/schemas/entity";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import {
  FIELDS_SCOPE,
  QUALITY_SCOPE,
  recordScopeKey,
} from "@cubby/schemas/kernel/capability";
import {
  kernelJson,
  MACHINERY_COLLECTION_CAP,
  MACHINERY_RESPONSE_BYTES,
  type Machinery,
  type MachineryGap,
  type MachineryInput,
  type ScopeInputRef,
} from "@cubby/schemas/kernel/machinery";
import {
  nextActor,
  resolveStage,
  type DecisionChannel,
  type DecisionKind,
  type KernelGap,
} from "@cubby/schemas/kernel/stage";
import { ledgerPartyKind } from "@cubby/schemas/ledger-party";
import { getTableColumns, inArray, sql, type SQL } from "drizzle-orm";

import { visibleFieldGapSql } from "~/server/ai/policy/field-rules";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
  type RepositoryQueryClient,
} from "~/server/db/repository-access.boundary";
import { isShortcodeEntity } from "~/server/entity-kernel/repo/entity-identity";
import { inheritedResetPreview } from "~/server/generic/field-explanation/repo/inherited-reset-preview";
import { isoText } from "~/server/kernel/sql-time";

import {
  askGapState,
  askIsStuck,
  askBlockedGap,
  askSettledGap,
} from "./ask-gap";
import { MAX_SCOPE_ATTEMPTS } from "./claim";
import { computeBatch } from "./compute";
import { evidenceVisibleTo, type Json, type ScopeRef } from "./define";
import { machineryErrorText as rawText } from "./error-presentation";
import { askGapCause, gapSinceSql } from "./held-gap";
import { resolveForRead } from "./identity";
import { recordSubject } from "./keys";
import { memberActionScopes } from "./projection";
import { idColumn, KernelContractError } from "./reads";
import { bindingWrites, type KernelRegistry } from "./registry";
import { ASK, RECORD_WAITER } from "./vocab";
import { loadRunPasses } from "./work";

type Q = Pick<RepositoryQueryClient, "execute" | "select">;

function rowsToJson<Row>(query: SQL): SQL<Row[]> {
  return sql`coalesce((SELECT jsonb_agg(to_jsonb(item)) FROM (${query}) item), '[]'::jsonb)`;
}

async function readSnapshot<const Queries extends Record<string, SQL>>(
  q: Q,
  queries: Queries,
) {
  type Snapshot = {
    [Key in keyof Queries]: Queries[Key] extends SQL<infer Row> ? Row : never;
  };
  const columns = Object.entries(queries).map(
    ([name, query]) => sql`${query} AS ${sql.identifier(name)}`,
  );
  const [row] = (
    await q.execute<{ snapshot: Snapshot }>(sql`
      SELECT to_jsonb(snapshot_row) AS snapshot
      FROM (SELECT ${sql.join(columns, sql`, `)}) snapshot_row`)
  ).rows;
  if (!row) throw new KernelContractError("Machinery snapshot is missing");
  return row.snapshot;
}

/** Observations below this count give no ETA. */
const MIN_ETA_OBSERVATIONS = 5;

const scopeValues = (scopes: readonly ScopeRef[]) =>
  sql`(SELECT s.kind, s.key FROM jsonb_to_recordset(${JSON.stringify(scopes)}::jsonb) AS s(kind text, key text))`;

const capped = <T>(items: readonly T[]) => ({
  items: items.slice(0, MACHINERY_COLLECTION_CAP),
  shown: Math.min(items.length, MACHINERY_COLLECTION_CAP),
  total: items.length,
});

const etaFrom = (position: number, medianMs: number | null) =>
  medianMs === null
    ? null
    : new Date(Date.now() + position * medianMs).toISOString();

/** The record's scopes in owning, fields, quality order. */
async function recordScopes(
  q: Q,
  registry: KernelRegistry,
  viewer: ActorContext,
  entity: string,
  id: string,
  field: string | undefined,
) {
  const capability = registry.machinery.get(entity);
  if (!capability)
    throw new KernelContractError(`${entity} declares no machinery capability`);
  const memberParty = sql`(SELECT lp.id FROM "LedgerParty" lp WHERE lp."userId" = ${viewer.userId}
    AND lp.kind = ${ledgerPartyKind.enum.member} AND ${notDeleted("lp")} LIMIT 1)`;
  const owned = await q.execute<{
    kind: string;
    key: string;
    rejected: boolean;
  }>(sql`
    SELECT DISTINCT "scopeKind" AS kind, "scopeKey" AS key, "rejectedAt" IS NOT NULL AS rejected
    FROM "RecordKey" WHERE entity = ${entity} AND "entityId" = ${id}::uuid
      AND "mergedAt" IS NULL
    UNION
    SELECT member.kind, member.key, false FROM (${memberActionScopes(entity, sql`${id}`, memberParty)}) member
    ${
      entity === "email" && !field
        ? sql`
      UNION SELECT 'bankEvent', 'work:payment-notice:' || email.id::text, false
      FROM "Email" email JOIN "ScopeState" state ON state."scopeKind" = 'bankEvent'
        AND state."scopeKey" = 'work:payment-notice:' || email.id::text
      WHERE email.id = ${id}::uuid AND email."ledgerPartyId" = ${memberParty}
        AND ${notDeleted("email")}
    `
        : sql``
    }
    ORDER BY kind, key`);
  // Each scope once: RecordKey also lists the declared and record scopes, and
  // every read below joins this list, so a repeat doubles its rows.
  const scopes: ScopeRef[] = [];
  const add = (kind: string, key: string) => {
    if (!scopes.some((scope) => scope.kind === kind && scope.key === key))
      scopes.push({ kind, key });
  };
  if (!field) for (const row of owned.rows) add(row.kind, row.key);
  if (!field) for (const kind of capability.scopes ?? []) add(kind, id);
  if (capability.fields) add(FIELDS_SCOPE, recordScopeKey(entity, id));
  if (capability.quality && !field)
    add(QUALITY_SCOPE, recordScopeKey(entity, id));
  return { scopes, rejected: owned.rows.some((row) => row.rejected) };
}

function claimRanks(registry: KernelRegistry, scopes: readonly ScopeRef[]) {
  const kinds = [...registry.reconcilers.values()];
  if (!kinds.length || !scopes.length)
    return rowsToJson<{
      kind: string;
      key: string;
      position: number;
      of: number;
    }>(sql`SELECT NULL::text AS kind WHERE false`);
  const ranks = sql.join(
    kinds.map(
      (reconciler) =>
        sql`(${reconciler.scope}::text, ${registry.rank(reconciler.scope)}::int)`,
    ),
    sql`, `,
  );
  // Queue position is the order the runner claims: lane, upstream rank, availableAt, seq.
  return rowsToJson<{
    kind: string;
    key: string;
    position: number;
    of: number;
  }>(sql`
    WITH ranks (kind, rank) AS (VALUES ${ranks}),
    queue AS (
      SELECT d."scopeKind" AS kind, d."scopeKey" AS key,
        row_number() OVER (PARTITION BY d.lane ORDER BY r.rank, d."availableAt", d.seq)::int AS position,
        count(*) OVER (PARTITION BY d.lane)::int AS of
      FROM "ScopeDirty" d JOIN ranks r ON r.kind = d."scopeKind"
    )
    SELECT queue.* FROM queue JOIN ${scopeValues(scopes)} wanted
      ON wanted.kind = queue.kind AND wanted.key = queue.key`);
}

export async function machinery(
  db: Database,
  registry: KernelRegistry,
  viewer: ActorContext,
  ref: { entity: string; id: string },
  options: { field?: string } = {},
): Promise<Machinery> {
  return repositoryTransactionDatabase(
    db,
    async (tx) => {
      const q = repositoryQueries(tx);
      const identity = isShortcodeEntity(ref.entity)
        ? await resolveForRead(tx, ref.id)
        : null;
      const { scopes, rejected } = await recordScopes(
        q,
        registry,
        viewer,
        ref.entity,
        ref.id,
        options.field,
      );
      const none = sql`SELECT NULL::text AS kind, NULL::text AS key WHERE false`;
      const wanted = scopes.length ? scopeValues(scopes) : sql`(${none})`;
      // Asks the record waits on directly (a Run's summary) join its scopes' asks.
      const recordWaiter = {
        kind: RECORD_WAITER,
        key: recordScopeKey(ref.entity, ref.id),
      };
      const waiting = scopeValues([...scopes, recordWaiter]);
      const askLinks = sql`
        SELECT s."askId", s."scopeKind" AS kind, s."scopeKey" AS key
        FROM "AskScope" s JOIN ${waiting} w ON w.kind = s."scopeKind" AND w.key = s."scopeKey"
        ${
          ref.entity === "run"
            ? sql`
          UNION
          SELECT s."askId", ${recordWaiter.kind}::text, ${recordWaiter.key}::text
          FROM "AskScope" s JOIN "Ask" a ON a.id = s."askId"
          WHERE s."runId" = ${ref.id}::uuid AND s."cancelledAt" IS NULL
            AND a.state = ${ASK.unknown} AND a."cancelledAt" IS NULL
        `
            : sql``
        }
      `;

      const { states, dirty, asks, drifts, ranks, scopeMedians, askMedians } =
        await readSnapshot(q, {
          states: rowsToJson<{
            kind: string;
            key: string;
            version: number;
            gaps: KernelGap[];
            inputs: ScopeInputRef[];
            stage: string;
            errorClass: string | null;
            error: string | null;
            durationMs: number | null;
            reconciledAt: string | null;
            inputsChangedAt: string | null;
          }>(sql`
          SELECT s."scopeKind" AS kind, s."scopeKey" AS key, s.version,
            (SELECT coalesce(jsonb_agg(detail.gap || jsonb_build_object('since',
              ${gapSinceSql(sql`detail.gap`, sql`p."createdAt"`, sql`coalesce(s."inputsChangedAt", s."reconciledAt", d0."updatedAt", e."createdAt")`)})
              ORDER BY stored.ordinal), '[]'::jsonb)
              FROM jsonb_array_elements(s.gaps) WITH ORDINALITY stored(gap, ordinal)
              CROSS JOIN LATERAL (SELECT stored.gap WHERE ${visibleFieldGapSql(sql`s."scopeKind"`, sql`stored.gap`)}) detail
            ) AS gaps, s.inputs, s.stage,
            s."errorClass", s.error, s."durationMs", ${isoText(sql`s."reconciledAt"`)} AS "reconciledAt",
            ${isoText(sql`s."inputsChangedAt"`)} AS "inputsChangedAt"
          FROM "ScopeState" s JOIN ${wanted} w ON w.kind = s."scopeKind" AND w.key = s."scopeKey"
          LEFT JOIN "Drift" p USING ("scopeKind", "scopeKey")
          LEFT JOIN "ScopeDirty" d0 USING ("scopeKind", "scopeKey")
          LEFT JOIN "Entity" e ON e.id = ${ref.id}::uuid AND e.kind = ${ref.entity}`),
          dirty: rowsToJson<{
            kind: string;
            key: string;
            attempts: number;
            live: boolean;
            availableAt: string;
            updatedAt: string;
            lastError: string | null;
          }>(sql`
          SELECT d."scopeKind" AS kind, d."scopeKey" AS key, d.attempts,
            (d."claimToken" IS NOT NULL AND d."claimDeadline" > now()) AS live,
            ${isoText(sql`d."availableAt"`)} AS "availableAt", ${isoText(sql`d."updatedAt"`)} AS "updatedAt",
            d."lastError"
          FROM "ScopeDirty" d JOIN ${wanted} w ON w.kind = d."scopeKind" AND w.key = d."scopeKey"`),
          asks: rowsToJson<{
            kind: string;
            key: string;
            askId: string;
            inputHash: string;
            sentAt: string | null;
            answeredAt: string | null;
            feature: string;
            state: string;
            attempts: number;
            maxAttempts: number;
            live: boolean;
            cancelled: boolean;
            hosted: boolean;
            availableAt: string;
            createdAt: string;
            lastError: string | null;
            position: number | null;
            of: number | null;
          }>(sql`
          WITH linked AS MATERIALIZED (
            SELECT s.kind, s.key, a.id, a."inputHash", a.feature, a.state,
              a.attempts, a."maxAttempts", a."claimToken", a."claimDeadline",
              a."cancelledAt", a.hosted, a."availableAt", a."createdAt",
              a."lastError", a."sentAt", a."answeredAt"
            FROM (${askLinks}) s JOIN "Ask" a ON a.id = s."askId"
          ),
          queue AS (
            SELECT id, row_number() OVER (ORDER BY "availableAt", "createdAt")::int AS position,
              count(*) OVER ()::int AS of
            FROM "Ask"
            WHERE state = ${ASK.queued} AND "cancelledAt" IS NULL AND attempts < "maxAttempts"
              AND EXISTS (
                SELECT 1 FROM linked l
                WHERE l.state = ${ASK.queued} AND l."cancelledAt" IS NULL AND l.attempts < l."maxAttempts"
              )
          )
          SELECT a.kind, a.key, a.id::text AS "askId", a."inputHash", a.feature, a.state,
            a.attempts, a."maxAttempts", (a."claimToken" IS NOT NULL AND a."claimDeadline" > now()) AS live,
            a."cancelledAt" IS NOT NULL AS cancelled, a.hosted,
            ${isoText(sql`a."availableAt"`)} AS "availableAt", ${isoText(sql`a."createdAt"`)} AS "createdAt",
            a."lastError", ${isoText(sql`a."sentAt"`)} AS "sentAt", ${isoText(sql`a."answeredAt"`)} AS "answeredAt", queue.position, queue.of
          FROM linked a
          LEFT JOIN queue ON queue.id = a.id`),
          drifts: rowsToJson<{
            kind: string;
            key: string;
            proposalHash: string;
            inputsHash: string;
            difference: unknown;
            askCount: number;
            // int8 under to_jsonb is a JSON number.
            estimatedCostMicros: number | null;
          }>(sql`
          SELECT p."scopeKind" AS kind, p."scopeKey" AS key, p."proposalHash", p."inputsHash", p.difference, p."askCount", p."estimatedCostMicros"
          FROM "Drift" p JOIN ${wanted} w ON w.kind = p."scopeKind" AND w.key = p."scopeKey" LIMIT 1`),
          ranks: claimRanks(registry, scopes),
          // ETA medians are only shown for scopes currently dirty or asks currently
          // queued, and a bounded recent sample avoids scanning full ScopeState/Ask history.
          scopeMedians: rowsToJson<{
            kind: string;
            median: number | null;
            n: number;
          }>(sql`
          SELECT kinds.kind,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY sample."durationMs")::float8 AS median,
            count(*)::int AS n
          FROM (
            SELECT DISTINCT d."scopeKind" AS kind
            FROM "ScopeDirty" d JOIN ${wanted} w ON w.kind = d."scopeKind" AND w.key = d."scopeKey"
          ) kinds
          JOIN LATERAL (
            SELECT state."durationMs"
            FROM "ScopeState" state
            WHERE state."scopeKind" = kinds.kind AND state."durationMs" IS NOT NULL
            ORDER BY state."reconciledAt" DESC NULLS LAST
            LIMIT 200
          ) sample ON true
          GROUP BY kinds.kind`),
          askMedians: rowsToJson<{
            feature: string;
            median: number | null;
            n: number;
          }>(sql`
          SELECT features.feature,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY sample.duration_ms)::float8 AS median,
            count(*)::int AS n
          FROM (
            SELECT DISTINCT a.feature
            FROM (${askLinks}) s JOIN "Ask" a ON a.id = s."askId"
            WHERE a.state = ${ASK.queued} AND a."cancelledAt" IS NULL AND a.attempts < a."maxAttempts"
          ) features
          JOIN LATERAL (
            SELECT extract(epoch FROM history."answeredAt" - history."sentAt") * 1000 AS duration_ms
            FROM "Ask" history
            WHERE history.feature = features.feature
              AND history.state = ${ASK.answered}
              AND history."sentAt" IS NOT NULL
              AND history."answeredAt" IS NOT NULL
            ORDER BY history."answeredAt" DESC
            LIMIT 200
          ) sample ON true
          GROUP BY features.feature`),
        });
      const median = (row: { median: number | null; n: number } | undefined) =>
        row && row.n >= MIN_ETA_OBSERVATIONS ? row.median : null;

      const stateOf = (scope: ScopeRef) =>
        states.find((row) => row.kind === scope.kind && row.key === scope.key);
      const dirtyOf = (scope: ScopeRef) =>
        dirty.find((row) => row.kind === scope.kind && row.key === scope.key);

      // Inputs, expanded with the viewer's access applied.
      const refs = [
        ...new Map(
          scopes
            .flatMap((scope) => stateOf(scope)?.inputs ?? [])
            .map((input) => [
              input.kind === "evidence"
                ? `evidence:${input.fact.kind}:${input.fact.id}`
                : input.kind === "answer"
                  ? `answer:${input.inputHash}`
                  : `decision:${input.id}`,
              input,
            ]),
        ).values(),
      ];
      const evidenceIds = new Map<string, string[]>();
      for (const input of refs)
        if (input.kind === "evidence")
          evidenceIds.set(input.fact.kind, [
            ...(evidenceIds.get(input.fact.kind) ?? []),
            input.fact.id,
          ]);
      const evidenceQueries = [...evidenceIds].flatMap(([kind, ids]) => {
        const evidence = registry.evidence.get(kind);
        if (!evidence) return [];
        const columns = getTableColumns(evidence.table);
        return [
          sql`
          SELECT ${kind}::text AS kind, ${idColumn(evidence.table)}::text AS id,
            ${columns.shortcode ?? sql`NULL::text`} AS shortcode,
            ${columns.createdAt ? isoText(sql`${columns.createdAt}`) : sql`NULL::text`} AS at,
            ${evidenceVisibleTo(evidence.ownership, viewer.userId)} AS visible
          FROM ${evidence.table}
          WHERE ${inArray(idColumn(evidence.table), ids)}`,
        ];
      });
      const decisionIds = refs.flatMap((input) =>
        input.kind === "decision" ? [input.id] : [],
      );
      const answerHashes = refs.flatMap((input) =>
        input.kind === "answer" ? [input.inputHash] : [],
      );
      const { evidence, decisions, answers, askStates } = await readSnapshot(
        q,
        {
          evidence: evidenceQueries.length
            ? rowsToJson<{
                kind: string;
                id: string;
                shortcode: string | null;
                at: string | null;
                visible: boolean;
              }>(sql.join(evidenceQueries, sql` UNION ALL `))
            : sql<[]>`'[]'::jsonb`,
          decisions: decisionIds.length
            ? rowsToJson<{
                id: string;
                channel: DecisionChannel;
                kind: DecisionKind;
                actorKind: string;
                at: string;
                supersededBy: string | null;
              }>(sql`
              SELECT d.id, d.channel, d.kind, d."actorKind", ${isoText(sql`d.at`)} AS at,
                (SELECT newer.id FROM "Decision" newer
                  WHERE newer.subject = d.subject AND newer.channel = d.channel AND newer.slot = d.slot
                    AND (newer.at, newer.id) > (d.at, d.id)
                  ORDER BY newer.at, newer.id LIMIT 1) AS "supersededBy"
              FROM "Decision" d
              WHERE d.id IN (SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify(decisionIds)}::jsonb))`)
            : sql<[]>`'[]'::jsonb`,
          answers: answerHashes.length
            ? rowsToJson<{
                inputHash: string;
                model: string | null;
                tier: string | null;
                costMicros: number | null;
                createdAt: string;
              }>(sql`
              SELECT "inputHash", model, tier, "costMicros", ${isoText(sql`"createdAt"`)} AS "createdAt"
              FROM "Answer"
              WHERE "inputHash" IN (SELECT value FROM jsonb_array_elements_text(${JSON.stringify(answerHashes)}::jsonb))`)
            : sql<[]>`'[]'::jsonb`,
          askStates: answerHashes.length
            ? rowsToJson<{
                inputHash: string;
                state: string;
                attempts: number;
                maxAttempts: number;
                lastError: string | null;
              }>(sql`
              SELECT "inputHash", state, attempts, "maxAttempts", "lastError" FROM "Ask"
              WHERE "inputHash" IN (SELECT value FROM jsonb_array_elements_text(${JSON.stringify(answerHashes)}::jsonb))`)
            : sql<[]>`'[]'::jsonb`,
        },
      );

      let hidden = false;
      const inputs: MachineryInput[] = refs.map((input): MachineryInput => {
        if (input.kind === "evidence") {
          const row = evidence.find(
            (candidate) =>
              candidate.kind === input.fact.kind &&
              candidate.id === input.fact.id,
          );
          if (!row?.visible) hidden = true;
          return {
            kind: "evidence",
            status: row ? "decided" : "skipped",
            source: row?.visible ? row.shortcode : null,
            at: row?.visible ? row.at : null,
            by: null,
            answer: null,
            decision: null,
          };
        }
        if (input.kind === "decision") {
          const row = decisions.find((candidate) => candidate.id === input.id);
          return {
            kind: "decision",
            status: row?.supersededBy ? "skipped" : "decided",
            source: null,
            at: row?.at ?? null,
            by: row?.actorKind ?? null,
            answer: null,
            decision: row
              ? {
                  channel: row.channel,
                  kind: row.kind,
                  supersededBy: row.supersededBy,
                }
              : null,
          };
        }
        const row = answers.find(
          (candidate) => candidate.inputHash === input.inputHash,
        );
        const ask = askStates.find(
          (candidate) => candidate.inputHash === input.inputHash,
        );
        const blocked =
          !row &&
          !!ask &&
          (ask.state === "unknown" || ask.attempts >= ask.maxAttempts);
        return {
          kind: "answer",
          status: row ? "decided" : blocked ? "blocked" : "gap",
          source: null,
          at: row?.createdAt ?? null,
          by: null,
          answer: {
            model: row?.model ?? null,
            tier: row?.tier ?? null,
            costMicros: row?.costMicros ?? null,
            inputHash: input.inputHash,
            rawError: rawText(ask?.lastError),
          },
          decision: null,
        };
      });
      if (hidden)
        for (const input of inputs)
          if (input.answer) input.answer.rawError = null;

      // A settled Ask shows its reason and any available action without
      // setting the record's stage.
      const settled = new Map<string, { scope: ScopeRef; gap: KernelGap }>();
      for (const row of asks) {
        if (row.state === "answered" || settled.has(row.inputHash)) continue;
        const gap = askSettledGap(
          row,
          registry.asks.get(row.feature)?.label ?? row.feature,
          row.createdAt,
        );
        if (gap)
          settled.set(row.inputHash, {
            scope: { kind: row.kind, key: row.key },
            gap,
          });
      }
      const active = (gap: KernelGap) =>
        !gap.inputHash || !settled.has(gap.inputHash);
      const currentAskGap = (gap: KernelGap) => {
        const ask = gap.inputHash
          ? asks.find((row) => row.inputHash === gap.inputHash)
          : undefined;
        return (
          (ask &&
            askBlockedGap(
              ask,
              registry.asks.get(ask.feature)?.label ?? gap.input,
              ask.sentAt ?? ask.createdAt,
            )) ??
          gap
        );
      };
      const recordAsks = asks.filter(
        (row) => row.kind === recordWaiter.kind && row.key === recordWaiter.key,
      );
      const askGaps: { scope: ScopeRef; gap: KernelGap }[] = recordAsks.flatMap(
        (row) => {
          const label = registry.asks.get(row.feature)?.label ?? row.feature;
          if (row.state === "answered" || settled.has(row.inputHash)) return [];
          return [
            {
              scope: recordWaiter,
              gap: askBlockedGap(row, label, row.sentAt ?? row.createdAt) ?? {
                kind: "answer" as const,
                input: label,
                actor: "cubby" as const,
                workClass: "evidence_wait" as const,
                holdKind: null,
                cause: askGapCause(row.feature),
                roster: "stable" as const,
                since: row.createdAt,
                until: null,
                actions: [],
                inputHash: row.inputHash,
              },
            },
          ];
        },
      );
      const openGaps = [
        ...scopes.flatMap((scope) =>
          (stateOf(scope)?.gaps ?? []).filter(active).map((gap) => ({
            scope,
            gap: currentAskGap(gap),
          })),
        ),
        ...askGaps,
      ];
      const gaps: MachineryGap[] = [...openGaps, ...settled.values()].map(
        ({ scope, gap }, index): MachineryGap => {
          const ask = gap.inputHash
            ? asks.find((row) => row.inputHash === gap.inputHash)
            : undefined;
          const scopeDirty = dirtyOf(scope);
          const rank = ranks.find(
            (entry) => entry.kind === scope.kind && entry.key === scope.key,
          );
          const queue =
            gap.kind === "time" && gap.until
              ? { position: 1, of: 1, eta: gap.until, basis: "timer" as const }
              : ask?.position && ask.of
                ? (() => {
                    const ms = median(
                      askMedians.find((row) => row.feature === ask.feature),
                    );
                    return {
                      position: ask.position,
                      of: ask.of,
                      eta: etaFrom(ask.position, ms),
                      basis:
                        ms === null
                          ? ("insufficient-history" as const)
                          : ("claim-order" as const),
                    };
                  })()
                : rank && gap.actor !== "you"
                  ? (() => {
                      const ms = median(
                        scopeMedians.find((row) => row.kind === scope.kind),
                      );
                      return {
                        position: rank.position,
                        of: rank.of,
                        eta: etaFrom(rank.position, ms),
                        basis:
                          ms === null
                            ? ("insufficient-history" as const)
                            : ("claim-order" as const),
                      };
                    })()
                  : null;
          const state = stateOf(scope);
          return {
            ...gap,
            ...(index < openGaps.length && {
              declaredBy: {
                scopeKind: scope.kind,
                version: state?.version ?? null,
              },
            }),
            askState: ask ? askGapState(ask) : null,
            queue,
            attempts: ask
              ? {
                  n: ask.attempts,
                  max: ask.maxAttempts,
                  nextAt: ask.availableAt,
                }
              : scopeDirty
                ? {
                    n: scopeDirty.attempts,
                    max: MAX_SCOPE_ATTEMPTS,
                    nextAt: scopeDirty.availableAt,
                  }
                : null,
            lastError: ask?.lastError
              ? {
                  class: "ask",
                  raw: hidden ? "" : (rawText(ask.lastError) ?? ""),
                }
              : state?.error
                ? {
                    class: state.errorClass ?? "failed",
                    raw: rawText(state.error) ?? "",
                  }
                : null,
          };
        },
      );
      // Settled asks follow the open gaps and set neither stage nor actor.
      const openGapsOnly = gaps.slice(0, openGaps.length);

      // Only entities with public identity rows can be absorbed or deleted there.
      const ended =
        rejected ||
        (isShortcodeEntity(ref.entity) &&
          (!identity || identity.absorbed !== null));
      const passes =
        ref.entity === "run" && !options.field
          ? await loadRunPasses(q, ref.id)
          : [];
      const stuck =
        dirty.some((row) => row.attempts > MAX_SCOPE_ATTEMPTS) ||
        states.some(
          (row) =>
            row.stage === "stuck" &&
            dirtyOf(row)?.attempts !== MAX_SCOPE_ATTEMPTS,
        ) ||
        asks.some(askIsStuck) ||
        passes.some((row) => row.stage === "stuck");
      const working =
        dirty.some((row) => row.live) ||
        asks.some((row) => row.live) ||
        passes.some((row) => row.stage === "working");
      const resolved = resolveStage({
        ended,
        stuck,
        working,
        gaps: openGapsOnly,
      });
      const stage =
        resolved === "done" &&
        (dirty.length > 0 || passes.some((row) => row.stage === "waiting"))
          ? "waiting"
          : resolved;
      const times = (values: readonly (string | null | undefined)[]) =>
        values
          .filter((value): value is string => !!value)
          .sort()
          .at(-1) ?? null;
      const proposal = drifts[0];
      const result: Machinery = {
        stage,
        nextActor: nextActor(openGapsOnly),
        computedAt: times(states.map((row) => row.reconciledAt)),
        inputsChangedAt: times([
          ...states.map((row) => row.inputsChangedAt),
          ...dirty.map((row) => row.updatedAt),
        ]),
        // One entry per Ask: an Ask linked to several of the record's scopes
        // has one row per link.
        asks: [...new Map(asks.map((ask) => [ask.askId, ask])).values()].map(
          (ask) => ({
            feature: ask.feature,
            inputHash: ask.inputHash,
            attempts: ask.attempts,
            nextAt: ask.availableAt,
            sentAt: ask.sentAt,
            answeredAt: ask.answeredAt,
            lastError: hidden ? null : rawText(ask.lastError),
          }),
        ),
        scopes: scopes.map((scope) => {
          const state = stateOf(scope);
          return {
            kind: scope.kind,
            key: scope.key,
            attempts: dirtyOf(scope)?.attempts ?? 0,
            nextAt: dirtyOf(scope)?.availableAt ?? null,
            durationMs: state?.durationMs ?? null,
            reconciledAt: state?.reconciledAt ?? null,
            canSweep:
              !options.field &&
              Boolean(state?.reconciledAt) &&
              (registry.reconcilers
                .get(scope.kind)
                ?.writes.some(
                  (target) => target !== bindingWrites && !target.projection,
                ) ??
                false),
            version: state?.version ?? null,
            error: state?.error
              ? {
                  class: state.errorClass ?? "failed",
                  raw: rawText(state.error) ?? "",
                }
              : null,
          };
        }),
        gaps: capped(gaps),
        inputs: capped(inputs),
        drift: proposal
          ? {
              scope: { kind: proposal.kind, key: proposal.key },
              proposalHash: proposal.proposalHash,
              inputsHash: proposal.inputsHash,
              // SAFETY: the column stores the exact proposed difference.
              difference: proposal.difference as Json,
              askCount: proposal.askCount,
              estimatedCostMicros: proposal.estimatedCostMicros,
            }
          : null,
        passes,
        totalCostMicros: answers.reduce(
          (sum, row) => sum + (row.costMicros ?? 0),
          0,
        ),
        resetPreview: options.field
          ? await resetPreview(tx, registry, ref, options.field)
          : null,
        truncated: false,
      };
      return fitResponse(result);
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

/**
 * What "Let Cubby decide" would make the field, computed without writing:
 * the field's declared reset (its resolution source or inheritance chain)
 * when it has one, otherwise the record's `fields` scope derived with the
 * member's assignment on the field released.
 */
async function resetPreview(
  db: Database,
  registry: KernelRegistry,
  ref: { entity: string; id: string },
  field: string,
): Promise<Machinery["resetPreview"]> {
  if (Object.hasOwn(entityFieldModels, ref.entity)) {
    // SAFETY: the own-property check above narrows the manifest key.
    const entity = ref.entity as Entity;
    const declared = await inheritedResetPreview(db, entity, field, ref.id);
    if (declared)
      return { source: "resolution", result: declared, pendingAnswers: 0 };
  }
  const capability = registry.machinery.get(ref.entity);
  const reconciler = registry.reconcilers.get(FIELDS_SCOPE);
  if (!capability?.fields || !reconciler) return null;
  const [computed] = await computeBatch(
    repositoryQueries(db),
    registry,
    reconciler,
    [{ kind: FIELDS_SCOPE, key: recordScopeKey(ref.entity, ref.id) }],
    {
      db,
      locked: false,
      hideBaseline: false,
      released: [{ subject: recordSubject(ref.entity, ref.id), field }],
    },
  );
  if (!computed?.desired) return null;
  const patched = computed.desired.patches.find(
    (patch) => patch.id === ref.id && Object.hasOwn(patch.values, field),
  );
  const value = patched
    ? kernelJson.parse(patched.values[field] ?? null)
    : null;
  return {
    source: "derivation",
    result: {
      kind: "live",
      decision: {
        outcome:
          value === null
            ? { kind: "empty", reason: "unset" }
            : { kind: "value", value },
        provenance: value === null ? null : { kind: "computed" },
      },
    },
    pendingAnswers: computed.missing.length,
  };
}

/** Drop trailing inputs, then gaps, until the response fits 256 KB. */
function fitResponse(result: Machinery): Machinery {
  const size = (value: Machinery) =>
    new TextEncoder().encode(JSON.stringify(value)).byteLength;
  const fitted = {
    ...result,
    gaps: { ...result.gaps, items: [...result.gaps.items] },
    inputs: { ...result.inputs, items: [...result.inputs.items] },
  };
  while (
    size(fitted) > MACHINERY_RESPONSE_BYTES &&
    (fitted.inputs.items.length || fitted.gaps.items.length)
  ) {
    if (fitted.inputs.items.length) fitted.inputs.items.pop();
    else fitted.gaps.items.pop();
    fitted.inputs.shown = fitted.inputs.items.length;
    fitted.gaps.shown = fitted.gaps.items.length;
    fitted.truncated = true;
  }
  return fitted;
}
