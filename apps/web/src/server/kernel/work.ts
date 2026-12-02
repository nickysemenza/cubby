/** Batched reads for Needs you and the work carrying a Run. */
import { entitySchema } from "@cubby/schemas/entity";
import { passWork, type PassWork } from "@cubby/schemas/kernel/machinery";
import { GROUP_ANSWER_FIELD, gapWorkClass } from "@cubby/schemas/kernel/stage";
import {
  needsYouPage,
  runWork,
  type NeedsYouPage,
  type RunWork,
} from "@cubby/schemas/kernel/work";
import { getTableColumns, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  repositoryQueries,
  type RepositoryQueryClient,
} from "~/server/db/repository-access.boundary";
import { workReadPageSize } from "~/server/db/work-read-budget";
import { workRead } from "~/server/generic/work-queue/repo/work-read";
import { askRejectedSql } from "~/server/kernel/ask-rejection";
import { memberRunForPassSql } from "~/server/kernel/pass-timing";
import { isoText } from "~/server/kernel/sql-time";
import { jsonCursor } from "~/server/lib/json-cursor";
import { sha256Text } from "~/server/lib/sha256-text";

import { readAskRetryWork, unmeteredAskGapsSql } from "./ask-gap";
import { passOrder } from "./claim";
import { evidenceVisibleTo } from "./define";
import { machineryErrorText } from "./error-presentation";
import { openScopeGapsSql, gapSinceSql } from "./held-gap";
import type { KernelRegistry } from "./registry";
import { ASK, STAGE } from "./vocab";

/** The cluster key of a member gap; Needs you groups and filters on it. */
const clusterKeySql = (entity: SQL, scopeKind: SQL, gap: SQL) => sql`coalesce(
  (SELECT action->'value'->>'groupKey' FROM jsonb_array_elements(coalesce((${gap})->'actions', '[]'::jsonb)) action
    WHERE action->>'field' = ${GROUP_ANSWER_FIELD} LIMIT 1),
  CASE WHEN (${gap})->>'cohort' IS NOT NULL THEN md5(jsonb_build_array(
    ${entity}::text, ${scopeKind}::text, (${gap})->>'kind', (${gap})->>'holdKind', (${gap})->>'cohort'
  )::text) END,
  md5((
  jsonb_build_array(${entity}::text, ${scopeKind}::text, (${gap})->>'kind', (${gap})->>${"input"},
    (SELECT coalesce(jsonb_agg(jsonb_build_array(a->>'channel', a->>'kind', a->>${"field"}, a->>${"label"})
        ORDER BY a->>'channel', a->>'kind', a->>${"field"}, a->>${"label"}), '[]'::jsonb)
      FROM jsonb_array_elements(coalesce((${gap})->'actions', '[]'::jsonb)) a))
  || CASE WHEN (${gap})->'actions' @> '[{"field":"approval"}]'::jsonb
    THEN jsonb_build_array((${gap})->>'holdKind') ELSE '[]'::jsonb END)::text))`;

const publicEntity = alias(entityIdentity, "e");

type Q = Pick<RepositoryQueryClient, "execute">;

type WorkItem = NeedsYouPage["items"][number];
type WorkAction = WorkItem["actions"][number];
type NeedsYouSupplement = Pick<
  WorkItem,
  "entity" | "shortcode" | "firstGap" | "since" | "reconciler" | "gapKind"
> &
  (
    | {
        workClass: "member_hold";
        holdKind: NonNullable<WorkItem["holdKind"]>;
        actions: readonly [WorkAction, ...WorkAction[]];
      }
    | { workClass: "evidence_wait" | "agent_work"; holdKind: null }
  );

export type NeedsYouOptions = {
  selected?: readonly { entity: string; shortcode: string }[];
  limit?: number;
  cursor?: string;
  additional?: readonly NeedsYouSupplement[];
  supplementRows?: SQL;
  /**
   * One cluster's records rather than one row per cluster, leaving out those
   * already queued for a rerun, so an answer is applied once.
   */
  cluster?: string;
  /**
   * `agent`: the same read over gaps an agent supplies, the research Cubby
   * routes out of Needs you. Supplements are member rows and are left out.
   */
  actor?: "you" | "agent" | "evidence";
  entities?: readonly string[];
  memberPartyId?: string | null;
  /** Counts by reason and record type instead of rows. */
  summary?: true;
  /** One reason and record type's rows. */
  group?: { key: string };
};

const passPosition = z.object({
  ordinary: z.boolean(),
  available: z.string(),
  created: z.string(),
  name: z.string(),
  key: z.string(),
});
type RunPassRow = z.infer<typeof passPosition> &
  Omit<PassWork, "label" | "costMicros">;

function runPassRows(
  runId: string | SQL,
  page?: { limit: number; after?: z.infer<typeof passPosition> | null },
) {
  const ordinary = sql`NOT (${memberRunForPassSql(sql`"Pass"`)})`;
  const after = page?.after;
  return sql`
    SELECT ${ordinary} AS ordinary, "availableAt"::text AS available,"createdAt"::text AS created,name, key, ("durationHistory"->-1->>'ms')::float8 AS "durationMs", ${isoText(sql`"updatedAt"`)} AS "updatedAt",
      CASE WHEN "cancelledAt" IS NOT NULL THEN ${STAGE.ended}
        WHEN "doneAt" IS NOT NULL THEN ${STAGE.done}
        WHEN attempts >= "maxAttempts" THEN ${STAGE.stuck}
        WHEN "claimToken" IS NOT NULL AND "claimDeadline" > now() THEN ${STAGE.working}
        ELSE ${STAGE.waiting} END AS stage,
      ${isoText(sql`"availableAt"`)} AS "availableAt", "waitCause", attempts, "maxAttempts", "lastError",
      ${isoText(sql`"doneAt"`)} AS "doneAt", ${isoText(sql`"cancelledAt"`)} AS "cancelledAt"
    FROM "Pass" WHERE "runId" = ${runId}::uuid
      ${after ? sql`AND (${ordinary},"availableAt","createdAt",name,key) > (${after.ordinary}::boolean,${after.available}::timestamp,${after.created}::timestamp,${after.name}::text,${after.key}::text)` : sql``}
      ORDER BY ${passOrder()} ${page ? sql`LIMIT ${page.limit}` : sql``}`;
}

function passRow(row: RunPassRow) {
  return {
    position: passPosition.parse(row),
    value: passWork.parse({
      ...row,
      lastError: machineryErrorText(row.lastError),
      costMicros: 0,
    }),
  };
}

export async function loadRunPasses(q: Q, runId: string): Promise<PassWork[]> {
  return (await q.execute<RunPassRow>(runPassRows(runId))).rows.map(
    (row) => passRow(row).value,
  );
}

const severity = sql`CASE stage WHEN ${STAGE.ended} THEN 0 WHEN ${STAGE.stuck} THEN 1
    WHEN ${STAGE.working} THEN 2 WHEN ${STAGE.needsYou} THEN 3 WHEN ${STAGE.waiting} THEN 4 ELSE 5 END`;

const machineryConsumers = (registry: KernelRegistry) =>
  [...registry.machinery.values()].flatMap((capability) =>
    (capability.scopes ?? []).map((kind) => ({
      entity: capability.entity,
      kind,
    })),
  );
/** The scope gap relation shared by Needs you and the Work queue. */
export function scopeGapRecordsSql(
  registry: KernelRegistry,
  options: {
    workClass?: z.output<typeof gapWorkClass>;
    excludeDirty?: boolean;
    supplementalAsks?: readonly NeedsYouSupplement[];
    unmeteredAsks?: SQL;
    entities?: readonly string[];
    memberPartyId?: string | null;
  } = {},
): SQL {
  const actionTokens = (gap: SQL) => sql`ARRAY(
    SELECT DISTINCT ref.token
    FROM jsonb_array_elements(coalesce((${gap})->'actions', '[]'::jsonb)) action
    CROSS JOIN LATERAL (VALUES (action->>'subject'), (action->>${"field"})) ref(token)
    WHERE ref.token IS NOT NULL
  )`;
  const canonicalSubjects = (scopes: SQL) => sql`
    SELECT DISTINCT ON (ref."scopeKind", ref."scopeKey", e.id)
      ref."scopeKind", ref."scopeKey", e.id, e.kind AS entity, e.shortcode, e."createdAt"
    FROM (
      SELECT m."scopeKind", m."scopeKey", k."entityId" AS id, k.entity AS kind
      FROM ${scopes} m JOIN "RecordKey" k USING ("scopeKind", "scopeKey")
      WHERE k."mergedAt" IS NULL AND k."rejectedAt" IS NULL
      UNION ALL
      SELECT m."scopeKind", m."scopeKey", parsed.id, split_part(m."scopeKey", ':', 1)
      FROM ${scopes} m
      CROSS JOIN LATERAL (
        SELECT CASE WHEN pg_input_is_valid(split_part(m."scopeKey", ':', 2), ${"uuid"})
                    THEN split_part(m."scopeKey", ':', 2)::uuid END AS id
      ) parsed
      WHERE m."scopeKind" IN ('fields', 'quality')
        AND m."scopeKey" = split_part(m."scopeKey", ':', 1) || ':' || parsed.id::text
      UNION ALL
      SELECT m."scopeKind", m."scopeKey", parsed.id, consumer.entity
      FROM ${scopes} m JOIN consumers consumer ON consumer.kind = m."scopeKind"
      CROSS JOIN LATERAL (
        SELECT CASE WHEN pg_input_is_valid(m."scopeKey", ${"uuid"}) THEN m."scopeKey"::uuid END AS id
      ) parsed
      WHERE m."scopeKey" = parsed.id::text
      UNION ALL
      SELECT m."scopeKind", m."scopeKey", parsed.id, split_part(ref.token, ':', 1)
      FROM ${scopes} m
      CROSS JOIN LATERAL unnest(m.action_tokens) ref(token)
      CROSS JOIN LATERAL (
        SELECT CASE WHEN pg_input_is_valid(split_part(ref.token, ':', 2), ${"uuid"})
                    THEN split_part(ref.token, ':', 2)::uuid END AS id
        OFFSET 0
      ) parsed
      WHERE ref.token = split_part(ref.token, ':', 1) || ':' || parsed.id::text
    ) ref
    JOIN "Entity" e ON e.id = ref.id AND e.kind = ref.kind
      AND ${notDeleted(publicEntity)} AND e."mergedIntoId" IS NULL
    ORDER BY ref."scopeKind", ref."scopeKey", e.id, (e.kind = 'sourceOccurrence'), e.kind, e.shortcode`;
  return sql`
    WITH consumers AS MATERIALIZED (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(machineryConsumers(registry))}::jsonb) c(entity text, kind text)
    ), member_scopes AS MATERIALIZED (
      SELECT s."scopeKind", s."scopeKey", s.stage, detail.gap,
        ${gapSinceSql(sql`detail.gap`, sql`p."createdAt"`, sql`coalesce(s."inputsChangedAt", s."reconciledAt")`)} AS since,
        ${actionTokens(sql`detail.gap`)} AS action_tokens
      FROM "ScopeState" s
      LEFT JOIN "Drift" p USING ("scopeKind", "scopeKey")
      CROSS JOIN LATERAL (${openScopeGapsSql(sql`s`, sql`p.difference`)}) detail
      WHERE s."mergedIntoKey" IS NULL AND s.gaps <> '[]'::jsonb
        AND ${
          options.workClass
            ? sql`detail.gap->>'workClass' = ${options.workClass}`
            : sql`detail.gap->>'workClass' <> ${gapWorkClass.enum.member_hold}`
        }
        ${options.workClass === "member_hold" ? sql`AND s.gaps @> '[{"actor":"you"}]'::jsonb` : sql``}
    ), actionable AS MATERIALIZED (
      SELECT * FROM member_scopes m WHERE ${
        options.excludeDirty
          ? sql`NOT EXISTS (
        SELECT 1 FROM "ScopeDirty" d WHERE d."scopeKind"=m."scopeKind" AND d."scopeKey"=m."scopeKey"
      )`
          : sql`true`
      }
    ), scope_records AS (
      SELECT DISTINCT ON (entity, shortcode, cluster) entity, shortcode, id, "scopeKind", "scopeKey",
        since, severity, cluster, "firstGap", gap
      FROM (
        SELECT subject.*, coalesce(m.since, ${isoText(sql`subject."createdAt"`)}) AS since,
          m.gap->>${"input"} AS "firstGap", m.gap,
          ${clusterKeySql(sql`subject.entity`, sql`m."scopeKind"`, sql`m.gap`)} AS cluster,
          CASE WHEN stage IN (${STAGE.ended}, ${STAGE.stuck}, ${STAGE.working})
            THEN ${severity} ELSE CASE WHEN m.gap->>'workClass' = ${gapWorkClass.enum.member_hold} THEN 3 ELSE 4 END END AS severity
        FROM (${canonicalSubjects(sql`actionable`)}) subject
        JOIN actionable m USING ("scopeKind", "scopeKey")
        WHERE subject.shortcode IS NOT NULL
          ${
            options.memberPartyId === undefined
              ? sql``
              : sql`
            AND (subject.entity <> ${entitySchema.enum.email} OR EXISTS (
              SELECT FROM "Email" source WHERE source.id = subject.id AND ${notDeleted("source")} AND source."ledgerPartyId" = ${options.memberPartyId}::uuid
            ))`
          }
          ${options.entities ? sql`AND subject.entity IN (SELECT jsonb_array_elements_text(${JSON.stringify(options.entities)}::jsonb))` : sql``}
      ) ranked
      ORDER BY entity, shortcode, cluster, since, "scopeKind", "scopeKey"
    )
    SELECT * FROM scope_records
    ${
      options.unmeteredAsks
        ? sql`
    UNION ALL
    SELECT candidate.entity, candidate.shortcode, candidate.id, candidate.reconciler,
      NULL::text, candidate.since, 4,
      md5(jsonb_build_array(candidate.reconciler, candidate."workClass", candidate."firstGap")::text),
      candidate."firstGap", jsonb_build_object('kind', candidate."gapKind", 'workClass', candidate."workClass")
    FROM (${options.unmeteredAsks}) candidate
    `
        : sql``
    }
    ${
      options.supplementalAsks?.length
        ? sql`
    UNION ALL
    SELECT candidate.entity, candidate.shortcode, e.id, candidate.reconciler, NULL::text, candidate.since,
      4, md5(jsonb_build_array(candidate.reconciler, candidate."workClass", candidate."firstGap")::text), candidate."firstGap",
      jsonb_build_object('kind', candidate."gapKind", 'workClass', candidate."workClass")
    FROM jsonb_to_recordset(${JSON.stringify(options.supplementalAsks)}::jsonb) candidate(
      entity text, shortcode text, reconciler text, since text, "workClass" text, "gapKind" text, "firstGap" text
    ) JOIN "Entity" e ON e.kind = candidate.entity AND e.shortcode = candidate.shortcode
    `
        : sql``
    }
`;
}

/**
 * One row per cluster of public records with a member-supplied gap, oldest
 * first; each row is its oldest record with the cluster's key, size and first
 * records. No per-record reads.
 */
const needsPosition = jsonCursor(
  z.object({
    scope: z.string(),
    supplement: z.boolean(),
    since: z.string().nullable(),
    entity: z.string(),
    shortcode: z.string(),
    cluster: z.string(),
  }),
  { prefix: "needs1.", invalid: "Invalid Needs you cursor" },
);

const groupKey = z.object({
  count: z.number().int().positive(),
  label: z.string(),
  identity: z.string(),
});
const groupPosition = jsonCursor(groupKey.extend({ scope: z.string() }), {
  prefix: "groups1.",
  invalid: "Invalid Needs you group cursor",
});

const needsCandidate = needsYouPage.shape.items.element
  .omit({ cluster: true, descendantCount: true })
  .extend({
    since: z.iso.datetime(),
    clusterKey: z.string(),
    identity: z.string(),
    supplement: z.boolean(),
    standingAnswer: z.boolean(),
  });
type NeedsCandidate = z.infer<typeof needsCandidate>;

/** The canonical group identity uses the retained action labels and standing answer. */
const supplementalNeedsRows = (rows: SQL) => sql`
    SELECT extra.item->>'entity' AS entity, extra.item->>${"shortcode"} AS shortcode, NULL::uuid AS id,
      extra.item->>'reconciler' AS "scopeKind", NULL::text AS "scopeKey", extra.item->>'since' AS since,
      CASE WHEN extra.item->>'workClass' = ${gapWorkClass.enum.member_hold} THEN 3 ELSE 4 END AS severity,
      ${clusterKeySql(sql`extra.item->>'entity'`, sql`extra.item->>'reconciler'`, sql`detail.gap`)} AS cluster,
      extra.item->>'firstGap' AS "firstGap", detail.gap, 1::bigint AS ordinal
    FROM (${rows}) extra
    CROSS JOIN LATERAL (SELECT jsonb_build_object(
      'input', extra.item->>'firstGap', 'kind', extra.item->>'gapKind',
      'workClass', extra.item->>'workClass', 'holdKind', extra.item->>'holdKind',
      'actions', coalesce(extra.item->'actions', '[]'::jsonb)
    ) AS gap) detail`;

const compareNeedsText = (left: string, right: string) =>
  Buffer.compare(Buffer.from(left), Buffer.from(right));

const compareNeedsPosition = (
  left: {
    supplement?: boolean;
    since: string | null;
    entity: string;
    shortcode: string;
    cluster: string;
  },
  right: {
    supplement?: boolean;
    since: string | null;
    entity: string;
    shortcode: string;
    cluster: string;
  },
) =>
  Number(!!left.supplement) - Number(!!right.supplement) ||
  compareNeedsText(left.since ?? "infinity", right.since ?? "infinity") ||
  compareNeedsText(left.entity, right.entity) ||
  compareNeedsText(left.shortcode, right.shortcode) ||
  compareNeedsText(left.cluster, right.cluster);

/** Current Email actions and priced Ask batches use application proofs. Merge their
 * memberships with kernel work using bounded inputs to the SQL classifier. */
async function readSupplementedNeedsYou(
  db: Database,
  native: SQL,
  supplements: readonly NeedsYouSupplement[],
  {
    options,
    scope,
    requested,
    limit,
    groupAfter,
    position,
  }: {
    options: NeedsYouOptions;
    scope: string;
    requested: number;
    limit: number;
    groupAfter: ReturnType<typeof groupPosition.decode> | null;
    position: ReturnType<typeof needsPosition.decode> | null;
  },
): Promise<NeedsYouPage> {
  const read = async (candidates: SQL, withActions: boolean) => {
    const result = await repositoryQueries(db).execute<NeedsCandidate>(sql`
      SELECT entity, shortcode, "firstGap", since, "scopeKind" AS reconciler,
        gap->>'kind' AS "gapKind", gap->>'workClass' AS "workClass", gap->>'holdKind' AS "holdKind",
        (ordinal > 0) AS supplement, cluster AS "clusterKey",
        coalesce(gap->'actions','[]'::jsonb) @> jsonb_build_array(jsonb_build_object('field', ${GROUP_ANSWER_FIELD}::text)) AS "standingAnswer",
        ${withActions ? sql`coalesce(gap->'actions','[]'::jsonb)` : sql`'[]'::jsonb`} AS actions,
        md5(jsonb_build_array(cluster,entity,"firstGap","scopeKind",gap->>'kind',gap->>'workClass',gap->>'holdKind')::text) AS identity,
        CASE WHEN gap->>'workClass' = ${gapWorkClass.enum.member_hold} THEN ${STAGE.needsYou}
          ELSE CASE severity WHEN 0 THEN ${STAGE.ended} WHEN 1 THEN ${STAGE.stuck}
            WHEN 2 THEN ${STAGE.working} WHEN 3 THEN ${STAGE.needsYou} WHEN 4 THEN ${STAGE.waiting}
            ELSE ${STAGE.done} END END AS stage
      FROM (${candidates}) candidate
      WHERE ${options.cluster ? sql`cluster = ${options.cluster}` : sql`true`}
        AND ${options.group ? sql`cluster = ${options.group.key}` : sql`true`}`);
    return needsCandidate.array().parse(result.rows);
  };
  const candidates = await read(native, false);
  const batchSize = 100;
  for (let offset = 0; offset < supplements.length; offset += batchSize) {
    const batch = supplements.slice(offset, offset + batchSize);
    candidates.push(
      ...(await read(
        supplementalNeedsRows(sql`
      SELECT item FROM jsonb_array_elements(${JSON.stringify(batch)}::jsonb) item
    `),
        !options.summary,
      )),
    );
  }

  const records = new Set<string>();
  const clusters = new Map<string, NeedsCandidate[]>();
  const seen = new Set<string>();
  const positionOf = (row: NeedsCandidate) => ({
    ...row,
    cluster: row.clusterKey,
  });
  for (const row of candidates.sort((left, right) =>
    compareNeedsPosition(positionOf(left), positionOf(right)),
  )) {
    const recordKey = `${row.entity}:${row.shortcode}`;
    const memberKey = `${row.clusterKey}:${recordKey}`;
    if (seen.has(memberKey)) continue;
    seen.add(memberKey);
    records.add(recordKey);
    let members = clusters.get(row.clusterKey);
    if (!members) clusters.set(row.clusterKey, (members = []));
    members.push(row);
  }
  const coverage = { count: seen.size, clusterCount: clusters.size };
  const partial = (more: boolean) =>
    limit < requested && more ? { partialReason: "time_budget" as const } : {};
  if (options.summary) {
    const groups = new Map<
      string,
      { row: NeedsCandidate; count: number; since: string }
    >();
    for (const members of clusters.values()) {
      for (const row of members) {
        const group = groups.get(row.identity);
        if (group) {
          group.count++;
          if (row.since < group.since) group.since = row.since;
        } else {
          groups.set(row.identity, { row, count: 1, since: row.since });
        }
      }
    }
    const compare = (
      left: { count: number; label: string; identity: string },
      right: { count: number; label: string; identity: string },
    ) =>
      right.count - left.count ||
      compareNeedsText(left.label, right.label) ||
      compareNeedsText(left.identity, right.identity);
    const keys = [...groups.values()]
      .map((group) => ({
        ...group,
        label: group.row.firstGap,
        identity: group.row.identity,
      }))
      .filter((group) => !groupAfter || compare(group, groupAfter) > 0)
      .sort(compare);
    const page = keys.slice(0, limit);
    const last = page.at(-1);
    const more = keys.length > limit;
    return {
      ...coverage,
      ...partial(more),
      recordCount: records.size,
      items: [],
      groups: page.map(({ row, count, since }) => ({
        key: row.clusterKey,
        entity: row.entity,
        firstGap: row.firstGap,
        reconciler: row.reconciler,
        gapKind: row.gapKind,
        workClass: row.workClass,
        holdKind: row.holdKind,
        since,
        count,
      })),
      ...(more &&
        last && {
          nextCursor: groupPosition.encode({
            scope,
            count: last.count,
            label: last.label,
            identity: last.identity,
          }),
        }),
    };
  }
  const selected =
    options.selected &&
    new Set(options.selected.map((row) => `${row.entity}:${row.shortcode}`));
  const eligible = [...clusters.values()]
    .flatMap((rows) => (options.cluster ? rows : rows.slice(0, 1)))
    .filter(
      (row) =>
        (!selected || selected.has(`${row.entity}:${row.shortcode}`)) &&
        (!position || compareNeedsPosition(positionOf(row), position) > 0),
    )
    .sort((left, right) =>
      compareNeedsPosition(positionOf(left), positionOf(right)),
    );
  const page = eligible.slice(0, limit);
  const last = page.at(-1);
  const more = eligible.length > limit;
  const pageKeys = page
    .filter((row) => !row.supplement)
    .map(({ entity, shortcode, clusterKey }) => ({
      entity,
      shortcode,
      cluster: clusterKey,
    }));
  const actions = pageKeys.length
    ? await read(
        sql`
    SELECT candidates.* FROM (${native}) candidates
    INNER JOIN jsonb_to_recordset(${JSON.stringify(pageKeys)}::jsonb) wanted(entity text, shortcode text, cluster text)
      USING (entity, shortcode, cluster)
    WHERE candidates.ordinal = 0
  `,
        true,
      )
    : [];
  const actionByRecord = new Map(
    actions.map(
      (row) =>
        [
          `${row.clusterKey}:${row.entity}:${row.shortcode}`,
          row.actions,
        ] as const,
    ),
  );
  return {
    ...coverage,
    ...partial(more),
    items: page.flatMap(
      ({
        identity: _identity,
        clusterKey,
        supplement,
        standingAnswer,
        ...row
      }) => {
        const members = clusters.get(clusterKey) ?? [];
        const offered = supplement
          ? row.actions
          : actionByRecord.get(`${clusterKey}:${row.entity}:${row.shortcode}`);
        if (!offered) return [];
        return [
          {
            ...row,
            actions: offered,
            descendantCount: standingAnswer ? members.length : null,
            cluster: {
              key: clusterKey,
              count: members.length,
              sample: members.slice(0, 5).map((member) => member.shortcode),
            },
          },
        ];
      },
    ),
    ...(more &&
      last && {
        nextCursor: needsPosition.encode({
          scope,
          since: last.since,
          supplement: last.supplement,
          entity: last.entity,
          shortcode: last.shortcode,
          cluster: last.clusterKey,
        }),
      }),
  };
}

export async function readNeedsYou(
  db: Database,
  registry: KernelRegistry,
  options: NeedsYouOptions = {},
): Promise<NeedsYouPage> {
  const requested = Math.max(1, Math.min(100, Math.floor(options.limit ?? 25)));
  const scope = sha256Text(
    JSON.stringify([
      options.memberPartyId,
      options.actor ?? "you",
      options.group?.key,
      options.cluster,
      options.entities,
      options.selected,
      !!options.summary,
    ]),
  );
  const groupAfter =
    options.summary && options.cursor
      ? groupPosition.decode(options.cursor)
      : null;
  const position =
    !options.summary && options.cursor
      ? needsPosition.decode(options.cursor)
      : null;
  if (
    (position && position.scope !== scope) ||
    (groupAfter && groupAfter.scope !== scope)
  )
    throw new Error("Needs you cursor belongs to another work selection");
  const seek = position
    ? sql`(ordinal > 0, coalesce(since,'infinity'), entity, shortcode, cluster) >
    (${position.supplement}::boolean, ${position.since ?? "infinity"}::text, ${position.entity}::text, ${position.shortcode}::text, ${position.cluster}::text)`
    : sql`true`;
  const actor = options.actor ?? "you";
  const workClass =
    actor === "you"
      ? "member_hold"
      : actor === "agent"
        ? "agent_work"
        : "evidence_wait";
  const retryWork =
    options.memberPartyId === undefined || actor === "agent"
      ? null
      : await readAskRetryWork(db, registry, options.memberPartyId, false);
  const additional = [
    ...(options.additional ?? []),
    ...(actor === "you"
      ? (retryWork?.paid.map(({ item }) => item) ?? [])
      : (retryWork?.other ?? [])),
  ].filter(
    (row) =>
      row.workClass === workClass &&
      (!options.entities || options.entities.includes(row.entity)),
  );
  const limit = workReadPageSize(requested);
  const native = scopeGapRecordsSql(registry, {
    workClass,
    ...options,
    excludeDirty: !!options.cluster,
  });
  const supplementalSources = [
    ...(actor === "agent" && options.memberPartyId !== undefined
      ? [
          sql`SELECT to_jsonb(retry) AS item FROM (${unmeteredAskGapsSql(registry, options.memberPartyId)}) retry`,
        ]
      : []),
    ...(options.supplementRows ? [options.supplementRows] : []),
  ];
  const candidates = sql`
    SELECT native.*, 0::bigint AS ordinal FROM (${native}) native
    ${
      supplementalSources.length
        ? sql`UNION ALL ${supplementalNeedsRows(sql`
      SELECT item FROM (${sql.join(supplementalSources, sql` UNION ALL `)}) supplemental
      ${options.entities ? sql`WHERE item->>'entity' IN (SELECT jsonb_array_elements_text(${JSON.stringify(options.entities)}::jsonb))` : sql``}
    `)}`
        : sql``
    }
  `;
  if (additional.length)
    return readSupplementedNeedsYou(db, candidates, additional, {
      options,
      scope,
      requested,
      limit,
      groupAfter,
      position,
    });
  const result = await repositoryQueries(db).execute<{
    items: unknown;
    count: number;
    clusterCount: number;
    groups?: unknown;
  }>(sql`
    WITH candidates AS (
      ${candidates}
    ), combined AS (
      SELECT DISTINCT ON (entity, shortcode, cluster) * FROM candidates
      ORDER BY entity, shortcode, cluster, ordinal, since NULLS LAST
    ), clustered AS MATERIALIZED (
      SELECT combined.*,
        count(*) OVER (PARTITION BY cluster) AS cluster_count,
        row_number() OVER (PARTITION BY cluster
          ORDER BY (ordinal > 0), since NULLS LAST, entity, shortcode) AS cluster_rank
      FROM combined WHERE ${options.cluster ? sql`cluster = ${options.cluster}` : sql`true`}
        AND ${options.group ? sql`cluster = ${options.group.key}` : sql`true`}
    )
    ${
      options.summary
        ? sql`, grouped AS MATERIALIZED (
      SELECT cluster AS key, entity, "firstGap", "scopeKind" AS reconciler,
        gap->>'kind' AS "gapKind", gap->>'workClass' AS "workClass", gap->>'holdKind' AS "holdKind",
        min(since) AS since, count(*)::int AS count,
        md5(jsonb_build_array(cluster,entity,"firstGap","scopeKind",gap->>'kind',gap->>'workClass',gap->>'holdKind')::text) AS identity
      FROM clustered GROUP BY cluster, entity, "firstGap", "scopeKind", gap->>'kind', gap->>'workClass', gap->>'holdKind'
    ), group_page AS (
      SELECT * FROM grouped ${groupAfter ? sql`WHERE (-count,"firstGap" COLLATE "C",identity) > (${-groupAfter.count}::int,${groupAfter.label}::text,${groupAfter.identity}::text)` : sql` `}
      ORDER BY count DESC,"firstGap" COLLATE "C",identity LIMIT ${limit + 1}
    )
    SELECT count(*)::int AS count, count(DISTINCT cluster)::int AS "clusterCount",
      count(DISTINCT (entity,shortcode))::int AS "recordCount", '[]'::jsonb AS items,
      coalesce((SELECT jsonb_agg(to_jsonb(g) ORDER BY count DESC,"firstGap" COLLATE "C",identity) FROM group_page g), '[]'::jsonb) AS groups FROM clustered`
        : sql`, samples AS (
      SELECT cluster, jsonb_agg(shortcode ORDER BY cluster_rank) AS sample
      FROM clustered WHERE cluster_rank <= 5 GROUP BY cluster
    ), page AS MATERIALIZED (
      SELECT * FROM clustered WHERE ${options.cluster ? sql`true` : sql`cluster_rank = 1`}
        AND ${
          options.selected
            ? sql`(entity, shortcode) IN (
          SELECT s.entity, s.shortcode FROM jsonb_to_recordset(${JSON.stringify(options.selected)}::jsonb) s(entity text, shortcode text)
        )`
            : sql`true`
        }
      AND ${seek}
      ORDER BY (ordinal > 0), since NULLS LAST, entity, shortcode, cluster LIMIT ${limit + 1}
    )
    SELECT (SELECT count(*)::int FROM clustered) AS count,
      (SELECT count(*)::int FROM clustered WHERE cluster_rank = 1) AS "clusterCount",
      coalesce((
        SELECT jsonb_agg(jsonb_build_object(
          'entity', page.entity, ${"shortcode"}::text, page.shortcode, 'stage', CASE WHEN page.gap->>'workClass'=${gapWorkClass.enum.member_hold}::text THEN ${STAGE.needsYou} ELSE CASE page.severity
            WHEN 0 THEN ${STAGE.ended} WHEN 1 THEN ${STAGE.stuck} WHEN 2 THEN ${STAGE.working}
            WHEN 3 THEN ${STAGE.needsYou} WHEN 4 THEN ${STAGE.waiting} ELSE ${STAGE.done} END END,
          'since', page.since, 'supplement', page.ordinal > 0,
          'firstGap', page."firstGap",
          'actions', page.gap->'actions',
          'descendantCount', CASE WHEN page.gap->'actions' @>
            jsonb_build_array(jsonb_build_object('field', ${GROUP_ANSWER_FIELD}::text))
            THEN page.cluster_count END,
          'reconciler', page."scopeKind", 'gapKind', page.gap->>'kind',
          'workClass', page.gap->>'workClass', 'holdKind', page.gap->>'holdKind',
          'cluster', jsonb_build_object('key', page.cluster, ${"count"}::text, page.cluster_count, 'sample', samples.sample)
        ) ORDER BY (page.ordinal > 0), page.since NULLS LAST, page.entity, page.shortcode, page.cluster)
        FROM page
        LEFT JOIN samples USING (cluster)
      ), '[]'::jsonb) AS items`
    }`);
  const data = needsYouPage.parse(result.rows[0]);
  if (limit < requested && (data.groups ?? data.items).length > limit)
    data.partialReason = "time_budget";
  if (data.groups && data.groups.length > limit) {
    data.groups.pop();
    const raw = z
      .array(
        z.object({
          count: z.number(),
          firstGap: z.string(),
          identity: z.string(),
        }),
      )
      .parse(result.rows[0]?.groups);
    const last = raw[limit - 1]!;
    data.nextCursor = groupPosition.encode({
      scope,
      count: last.count,
      label: last.firstGap,
      identity: last.identity,
    });
  }
  if (data.items.length <= limit) return data;
  data.items.pop();
  const last = data.items.at(-1)!;
  const raw = z
    .array(z.object({ supplement: z.boolean() }))
    .parse(result.rows[0]?.items);
  return {
    ...data,
    nextCursor: needsPosition.encode({
      scope,
      supplement: raw[limit - 1]!.supplement,
      since: last.since,
      entity: last.entity,
      shortcode: last.shortcode,
      cluster: last.cluster.key,
    }),
  };
}

/** Scopes tied through evidence or Ask waiters, asks, and Pass instances carrying one Run. */
const pair = z.tuple([z.string(), z.string()]);
const runWorkPosition = jsonCursor(
  z.object({
    scope: z.string(),
    scopes: pair.nullable(),
    asks: z.string().nullable(),
    passes: passPosition.nullable(),
  }),
  { prefix: "runwork1.", invalid: "Invalid Run work cursor" },
);

export type RunWorkSource = string | { code: string; selection: SQL };

function wantedRunAsks(runId: string | SQL) {
  return sql`SELECT "askId" AS id FROM "AskScope" WHERE "runId" = ${runId}::uuid
          UNION SELECT "askId" FROM "Answer" WHERE "runId" = ${runId}::uuid AND "askId" IS NOT NULL`;
}

const runAskStage = sql`CASE WHEN a."cancelledAt" IS NOT NULL THEN ${STAGE.ended}
            WHEN a.state = ${ASK.answered} THEN ${STAGE.done}
            WHEN ${askRejectedSql(sql`a`)} THEN ${STAGE.ended}
            WHEN a.state = ${ASK.unknown} OR a.attempts >= a."maxAttempts" THEN ${STAGE.stuck}
            WHEN a."claimToken" IS NOT NULL AND a."claimDeadline" > now() THEN ${STAGE.working}
            ELSE ${STAGE.waiting} END`;

/** Sweep completion includes every linked Ask, even beyond the displayed page. */
export async function runAskProgress(db: Database, runId: string) {
  const {
    rows: [counts],
  } = await repositoryQueries(db).execute<{
    total: number;
    completed: number;
    failed: number;
    skipped: number;
  }>(sql`WITH linked AS (${wantedRunAsks(runId)}), classified AS (
    SELECT a."cancelledAt" IS NOT NULL AS skipped, ${runAskStage} AS stage
    FROM linked JOIN "Ask" a ON a.id=linked.id
  ) SELECT count(*)::int AS total,
    count(*) FILTER (WHERE stage=${STAGE.done})::int AS completed,
    count(*) FILTER (WHERE NOT skipped AND stage IN (${STAGE.ended},${STAGE.stuck}))::int AS failed,
    count(*) FILTER (WHERE skipped)::int AS skipped FROM classified`);
  if (!counts) throw new Error("Missing Run Ask counts");
  return {
    ...counts,
    pending: counts.total - counts.completed - counts.failed - counts.skipped,
  };
}

export async function readRunWork(
  db: Database,
  registry: KernelRegistry,
  source: RunWorkSource,
  page: { cursor?: string; limit?: number; viewer?: string } = {},
): Promise<RunWork> {
  const requested = page.limit ?? 25;
  const selected =
    typeof source === "string"
      ? sql`SELECT ${source}::uuid AS id`
      : source.selection;
  const runId = sql`selected_run.id`;
  const scope = sha256Text(
    JSON.stringify([
      typeof source === "string" ? source : source.code,
      page.viewer,
    ]),
  );
  const cursor = page.cursor ? runWorkPosition.decode(page.cursor) : null;
  if (cursor && cursor.scope !== scope)
    throw new Error("Run work cursor belongs to another Run or viewer");
  return workRead(db, async (tx) => {
    const limit = workReadPageSize(requested);
    const q = repositoryQueries(tx);
    const visibleRecord = page.viewer
      ? sql`AND (e.kind<>${entitySchema.enum.email} OR EXISTS (
      SELECT FROM "Email" owned JOIN "LedgerParty" party ON party.id=owned."ledgerPartyId"
      WHERE owned.id=e.id AND party."userId"=${page.viewer} AND ${notDeleted("owned")} AND ${notDeleted("party")}))`
      : sql``;
    const sources = [...registry.evidence.values()].flatMap((evidence) => {
      const columns = getTableColumns(evidence.table);
      return columns.runId
        ? [
            sql`SELECT ${evidence.kind}::text AS kind, ${columns.id}::text AS id FROM ${evidence.table} WHERE ${columns.runId} = ${runId}::uuid
            ${page.viewer ? sql`AND ${evidenceVisibleTo(evidence.ownership, page.viewer)}` : sql``}`,
          ]
        : [];
    });
    const facts = sources.length
      ? sql.join(sources, sql` UNION ALL `)
      : sql`SELECT NULL::text AS kind, NULL::text AS id WHERE false`;
    const scopePage = sql`
        WITH facts AS (${facts}), wanted AS (
          SELECT DISTINCT d."scopeKind" AS kind, d."scopeKey" AS key
          FROM facts f JOIN "FactKey" k ON k."factKind" = f.kind AND k."factId" = f.id
          JOIN "ScopeDep" d ON d.key = k.key
          UNION SELECT "scopeKind", "scopeKey" FROM "AskScope" WHERE "runId" = ${runId}::uuid
          UNION SELECT 'fields', 'run:' || ${runId}::text
          UNION SELECT 'quality', 'run:' || ${runId}::text
        )
        SELECT w.kind, w.key,
          (SELECT jsonb_build_object('entity',e.kind,'id',e.shortcode) FROM "RecordKey" k
           JOIN "Entity" e ON e.id=k."entityId" AND e.kind=k.entity
           WHERE k."scopeKind"=w.kind AND k."scopeKey"=w.key AND k."mergedAt" IS NULL AND k."rejectedAt" IS NULL
             AND ${notDeleted(publicEntity)} AND e."mergedIntoId" IS NULL ${visibleRecord} ORDER BY e.shortcode LIMIT 1) AS record,
          coalesce(d.attempts,0) AS attempts, ${isoText(sql`d."availableAt"`)} AS "nextAt",
          s."durationMs", ${isoText(sql`s."reconciledAt"`)} AS "reconciledAt", coalesce(d."lastError", s.error) AS "lastError",
          CASE WHEN d."claimToken" IS NOT NULL AND d."claimDeadline" > now() THEN ${STAGE.working}
            ELSE coalesce(s.stage, ${STAGE.waiting}) END AS stage,
          s."firstGap", coalesce(cost.total, 0)::float8 AS "costMicros"
        FROM wanted w LEFT JOIN "ScopeState" s ON s."scopeKind" = w.kind AND s."scopeKey" = w.key
        LEFT JOIN "ScopeDirty" d ON d."scopeKind" = w.kind AND d."scopeKey" = w.key
        LEFT JOIN LATERAL (
          SELECT sum(r."costMicros") AS total FROM "Answer" r
          WHERE r."inputHash" IN (SELECT i->>'inputHash' FROM jsonb_array_elements(s.inputs) i)
        ) cost ON true
        WHERE (s."scopeKind" IS NOT NULL OR d."scopeKind" IS NOT NULL)
          ${cursor ? (cursor.scopes ? sql`AND (w.kind,w.key)>(${cursor.scopes[0]}::text,${cursor.scopes[1]}::text)` : sql`AND false`) : sql``}
          ORDER BY w.kind,w.key LIMIT ${limit + 1}`;
    const askPage = sql`        SELECT a."inputHash", a.feature, a.attempts,
          (SELECT jsonb_build_object('entity',e.kind,'id',e.shortcode) FROM "AskScope" waiter
           JOIN "RecordKey" k ON k."scopeKind"=waiter."scopeKind" AND k."scopeKey"=waiter."scopeKey"
           JOIN "Entity" e ON e.id=k."entityId" AND e.kind=k.entity
           WHERE waiter."askId"=a.id AND waiter."runId"=${runId}::uuid AND k."mergedAt" IS NULL AND k."rejectedAt" IS NULL
             AND ${notDeleted(publicEntity)} AND e."mergedIntoId" IS NULL ${visibleRecord} ORDER BY e.shortcode LIMIT 1) AS record, ${isoText(sql`a."sentAt"`)} AS "sentAt", ${isoText(sql`a."answeredAt"`)} AS "answeredAt", a."lastError", CASE WHEN a."cancelledAt" IS NOT NULL THEN ${"abandoned"} ELSE a.state END AS state,
          ${runAskStage} AS stage, a."waitCause", ${isoText(sql`a."availableAt"`)} AS "availableAt",
          coalesce(r."costMicros", 0)::float8 AS "costMicros"
        FROM wanted_asks w JOIN "Ask" a ON a.id = w.id LEFT JOIN "Answer" r ON r."inputHash" = a."inputHash"
        ${cursor ? (cursor.asks ? sql`WHERE a."inputHash">${cursor.asks}` : sql`WHERE false`) : sql``}
        ORDER BY a."inputHash" LIMIT ${limit + 1}`;
    const {
      rows: [sections],
    } = await q.execute<{
      scopes: {
        kind: string;
        key: string;
        attempts: number;
        nextAt: string | null;
        durationMs: number | null;
        reconciledAt: string | null;
        lastError: string | null;
        stage: string;
        firstGap: string | null;
        costMicros: number;
      }[];
      asks: {
        inputHash: string;
        attempts: number;
        sentAt: string | null;
        answeredAt: string | null;
        lastError: string | null;
        feature: string;
        state: string;
        stage: string;
        waitCause: string | null;
        availableAt: string;
        costMicros: number;
      }[];
      passes: RunPassRow[];
      amount: number;
    }>(sql`
      WITH selected_run AS MATERIALIZED (${selected}), wanted_asks AS MATERIALIZED (
        SELECT linked.id FROM selected_run CROSS JOIN LATERAL (${wantedRunAsks(runId)}) linked
      )
      SELECT coalesce((SELECT jsonb_agg(to_jsonb(s) ORDER BY s.kind,s.key) FROM (${scopePage}) s),'[]'::jsonb) AS scopes,
        coalesce((SELECT jsonb_agg(to_jsonb(a) ORDER BY a."inputHash") FROM (${askPage}) a),'[]'::jsonb) AS asks,
        ${cursor && !cursor.passes ? sql`'[]'::jsonb` : sql`(SELECT coalesce(jsonb_agg(to_jsonb(p) ORDER BY p.ordinary,p.available::timestamp,p.created::timestamp,p.name,p.key),'[]'::jsonb) FROM (${runPassRows(runId, { limit: limit + 1, after: cursor?.passes })}) p)`} AS passes,
        (SELECT coalesce(sum(r."costMicros"),0)::float8 FROM wanted_asks w JOIN "Ask" a ON a.id=w.id JOIN "Answer" r ON r."inputHash"=a."inputHash") AS amount FROM selected_run`);
    if (!sections)
      throw new Error("Run was not found or does not belong to this member");
    const passes = sections.passes.map(passRow);
    function last<T>(rows: T[]) {
      if (rows.length <= limit) return null;
      rows.pop();
      return rows.at(-1);
    }
    const s = last(sections.scopes),
      a = last(sections.asks),
      p = last(passes);
    const nextCursor =
      s || a || p
        ? runWorkPosition.encode({
            scope,
            scopes: s ? [s.kind, s.key] : null,
            asks: a?.inputHash ?? null,
            passes: p?.position ?? null,
          })
        : null;
    return runWork.parse({
      ...(nextCursor && limit < requested && { partialReason: "time_budget" }),
      nextCursor,
      scopes: sections.scopes.map((scope) => ({
        ...scope,
        lastError: machineryErrorText(scope.lastError),
        label: scope.firstGap ?? "Record reconciliation",
      })),
      asks: sections.asks.map((ask) => ({
        ...ask,
        lastError: machineryErrorText(ask.lastError),
        label: registry.asks.get(ask.feature)?.label ?? "Answer",
      })),
      passes: passes.map((row) => row.value),
      totalCostMicros: sections.amount,
    });
  });
}
