import {
  type DataCheck,
  dataCheck,
  dataCheckExemptible,
  dataChecksByEntity,
  dataException,
  type DataQuality,
  type DataQualityException,
  dataCheckFacet,
  dataCheckKind,
  dataCheckLabel,
  dataCheckPresentation,
  dataCheckMessage,
  dataCheckTier,
  dataCheckWeight,
  dataExceptionReasonLabel,
  scoredEntities,
  type QualityTerm,
  qualityStatusOf,
  qualityCheckStateLabel,
  qualityCompleteness,
  type ScoredEntity,
} from "@cubby/schemas/data-quality";
import { entityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import { entitySchema } from "@cubby/schemas/entity";
import { qualityBreakdown } from "@cubby/schemas/field-explanation";
import type { EntityId, LedgerPartyId } from "@cubby/schemas/identifiers";
import { MAX_PAGE_SIZE } from "@cubby/schemas/pagination";
import type {
  QualityRubric,
  qualityRubricInput,
} from "@cubby/schemas/quality-rubric";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { sql, type SQL } from "drizzle-orm";
import { chunk, uniq, uniqBy } from "es-toolkit";
import { z } from "zod";

import type { Database, DrizzleTransaction } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { unwrapDb } from "~/server/db/helpers/core";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { dataExceptionRecord } from "~/server/db/retained-tables";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { memberVisibleEntitySql } from "~/server/entity-kernel/repo/member-visible-entity";
import {
  exceptionReasonsFor,
  isWaitingQualityReason,
} from "~/server/generic/data-quality/repo/exception-reasons";
import {
  qualityTerms,
  isExpected,
  evaluateRow,
} from "~/server/generic/data-quality/repo/presentation";
import { liveQualityRow } from "~/server/generic/data-quality/repo/registry";
import type { PageStoredMeta } from "~/server/generic/derived/repo/read-context";

import { storedEntryFor } from "./entry";
import { checksOf } from "./sql";
import {
  applyLiveExceptions,
  evaluateLiveQuality,
  exceptionsJsonSubquerySql,
  hasScopedDirtyChecks,
  historyHoldMismatchSql,
  liveChecksOverlaySql,
  mediaOverrideExistsSql,
  parseQualityExceptions,
  qualityExceptionJsonSql,
  qualityDirtyExistsSql,
  qualityExceptionKey,
  type RawQualityException,
  type StoredEvaluation,
} from "./stored";
import { visibleQualityChecksSql } from "./stored-sql";

const exceptionOf = (
  recorded: readonly DataQualityException[],
  check: string,
) => {
  const found = recorded.find((exception) => exception.check === check);
  return found
    ? {
        exception: {
          reason: found.reason,
          note: found.note,
          recordedAt: found.recordedAt,
          state: found.state,
        },
      }
    : {};
};

/** What is missing, for a client to show verbatim. */
const missingSummary = (
  terms: ReadonlyArray<QualityTerm & { check: DataCheck }>,
) => {
  const gaps = terms.filter((term) => term.state === "gap");
  if (gaps.length > 0)
    return `${gaps.length} unresolved: ${gaps.map((term) => dataCheckLabel[term.check]).join(", ")}.`;
  if (terms.length === 0)
    return "No applicable checks: quality is not assessed.";
  if (terms.some((term) => term.state === "excepted"))
    return "No open checks. Exempt checks are excluded from the score.";
  return terms.some((term) => term.assessed)
    ? "Nothing is missing from the checks defined for this record."
    : "No applicable assessed checks: quality is not assessed. Diagnostics remain visible below.";
};

const weightLabelFor = (check: DataCheck): string => {
  if (dataCheckKind[check] === "defect") return "Problem check";
  const tier = dataCheckTier[check];
  if (tier === "essential") return "Essential";
  if (tier === "core") return "Core";
  if (tier === "polish") return "Polish";
  return "Diagnostic";
};

export const buildQualityBreakdown = (
  expectedChecks: readonly DataCheck[],
  unresolvedChecks: readonly DataCheck[],
  activeExceptions: readonly DataCheck[],
  recorded: readonly DataQualityException[] = [],
): z.infer<typeof qualityBreakdown> => {
  const reasons = new Map(
    recorded
      .filter((e) => e.state === "active")
      .map((e) => [e.check, e.reason]),
  );
  const terms = qualityTerms(
    expectedChecks,
    [
      ...unresolvedChecks,
      ...activeExceptions.filter((check) => {
        const reason = reasons.get(check);
        return reason && isWaitingQualityReason(reason, check);
      }),
    ],
    activeExceptions,
  );
  const counts = qualityCompleteness(terms);
  const scoreHalved = counts.halved;
  const hasDefect = terms.some((term) => term.defect && term.state === "gap");
  const scoreCap =
    counts.missing === 0 &&
    counts.totalWeight > 0 &&
    (counts.exempt > 0 || hasDefect)
      ? 99
      : null;
  return qualityBreakdown.parse({
    ...counts,
    status: qualityStatusOf(terms),
    scoreHalved,
    weightedScore: null,
    scoreCap,
    expectedWeight: counts.totalWeight,
    satisfiedWeight: counts.earnedWeight,
    summary: missingSummary(terms),
    checks: terms.map(({ check, state }) => {
      const exceptionReasons = exceptionReasonsFor(check)
        .filter((reason) => !isWaitingQualityReason(reason, check))
        .map((reason) => ({
          reason,
          label: dataExceptionReasonLabel[reason],
        }));
      const scoreAfterExemption =
        state === "gap" && exceptionReasons.length > 0
          ? qualityCompleteness(
              terms.map((term) =>
                term.check === check ? { ...term, state: "excepted" } : term,
              ),
            ).score
          : undefined;
      return {
        check,
        label:
          state === "satisfied"
            ? dataCheckPresentation[check].satisfiedLabel
            : dataCheckLabel[check],
        facet: dataCheckFacet[check],
        kind: dataCheckKind[check],
        weight: dataCheckWeight[check],
        tier: dataCheckTier[check],
        scoreCap: 100,
        state,
        stateLabel: qualityCheckStateLabel(check, state, reasons.get(check)),
        weightLabel: weightLabelFor(check),
        ...(scoreAfterExemption !== undefined ? { scoreAfterExemption } : {}),
        description: dataCheckMessage[check],
        exceptionReasons,
        ...exceptionOf(recorded, check),
      };
    }),
  });
};

const liveRecordId = async (
  db: Database | DrizzleTransaction,
  entity: ScoredEntity,
  shortcode: string,
  visible: SQL = sql`true`,
) => {
  const { table } = storedEntryFor(entity);
  const selected = z
    .array(z.object({ id: z.string() }))
    .parse(
      await unwrapDb(db).execute(
        sql`SELECT ${table.id} AS "id" FROM ${table} WHERE ${table.shortcode} = ${shortcode} AND ${liveQualityRow(table)} AND ${visible}`,
        "objects",
      ),
    );
  return selected[0]?.id ?? null;
};

/** The lazy explanation uses current inputs, sharing the registered rules. */
export const loadQualityBreakdown = async (
  db: Database | DrizzleTransaction,
  entity: ScoredEntity,
  shortcode: string,
) => {
  const id = await liveRecordId(db, entity, shortcode);
  if (id === null)
    throw new Error(`No live ${entity} record for quality explanation`);
  return breakdownOf(db, entity, id);
};

/**
 * The type's rules in words and, for a record `member` may read, its live
 * result and facts. Run it on one database snapshot: the two are read apart.
 */
export const loadQualityRubric = async (
  db: Database | DrizzleTransaction,
  { entity, record }: z.infer<typeof qualityRubricInput>,
  member: LedgerPartyId | null,
): Promise<QualityRubric> => {
  const entry = storedEntryFor(entity);
  const id = record
    ? await liveRecordId(
        db,
        entity,
        parseShortcode(record)?.shortcode ?? record,
        sql`EXISTS (SELECT FROM "Entity" e WHERE e.id = ${entry.table.id} AND ${memberVisibleEntitySql(member)})`,
      )
    : null;
  if (id === null) return { rules: entry.describe(), record: null };
  const [rules, breakdown] = await Promise.all([
    entry.explain(db, id),
    breakdownOf(db, entity, id),
  ]);
  return rules
    ? { rules, record: breakdown }
    : { rules: entry.describe(), record: null };
};

const breakdownOf = async (
  db: Database | DrizzleTransaction,
  entity: ScoredEntity,
  id: string,
) => {
  const [row] = await evaluateLiveQuality(db, storedEntryFor(entity), [id]);
  if (!row) throw new Error("Quality evaluation was not loaded");
  const evaluation = evaluateRow(entity, row);
  const expected = checksOf(entity).filter((check) => isExpected(row, check));
  return buildQualityBreakdown(
    expected,
    evaluation.gaps.map((gap) => dataCheck.parse(gap.check)),
    evaluation.exceptions
      .filter(
        (exception) =>
          exception.state === "active" &&
          row.checks[dataCheck.parse(exception.check)] === "waived",
      )
      .map((exception) => dataCheck.parse(exception.check)),
    evaluation.exceptions,
  );
};

type Evaluated = ReturnType<typeof evaluateRow>;

const targetKey = (target: { targetType: string; targetId: string }) =>
  `${target.targetType}:${target.targetId}`;

const scoredEntitySchema = z.enum(scoredEntities);
const checkStateRecordSchema = z.record(z.string(), entityQualityCheckState);
const storedSnapshotPayloadSchema = z.object({
  rulesVersion: z.number().int(),
  checks: checkStateRecordSchema,
});

const singleEntityProbeRowSchema = z.object({
  id: z.string(),
  shortcode: z.string(),
  usable: z.boolean(),
  checks: checkStateRecordSchema.nullable(),
  exceptions: z.unknown(),
});

const overrideCheckRowSchema = z.object({
  id: z.string(),
  shortcode: z.string(),
  hasMediaOverride: z.boolean(),
  exceptions: z.unknown(),
});

const relatedPairRowSchema = z.object({
  target: scoredEntitySchema,
  ownerId: z.string(),
  relatedId: z.string(),
});

const relatedIdsPerTarget = (
  pairs: readonly z.infer<typeof relatedPairRowSchema>[],
) => {
  const groups = new Map<ScoredEntity, Set<string>>();
  for (const { target, relatedId } of pairs) {
    const ids = groups.get(target);
    if (ids) ids.add(relatedId);
    else groups.set(target, new Set([relatedId]));
  }
  return [...groups].map(([target, ids]): [ScoredEntity, string[]] => [
    target,
    [...ids],
  ]);
};

function relatedEvaluationsByOwner(
  pairs: readonly z.infer<typeof relatedPairRowSchema>[],
  evaluatedByTarget: ReadonlyMap<ScoredEntity, ReadonlyMap<string, Evaluated>>,
) {
  const related = new Map<string, Evaluated[]>();
  for (const { target, relatedId, ownerId } of pairs) {
    const quality = evaluatedByTarget.get(target)?.get(relatedId);
    if (!quality) continue;
    const values = related.get(ownerId);
    if (values) values.push(quality);
    else related.set(ownerId, [quality]);
  }
  return related;
}

const ownerAndRelatedProbeSchema = z.object({
  owners: z.array(
    z.object({
      id: z.string(),
      shortcode: z.string(),
      usable: z.boolean(),
      checks: checkStateRecordSchema.nullable(),
    }),
  ),
  pairs: z.array(relatedPairRowSchema),
  dirtyKinds: z.array(scoredEntitySchema),
  cleanRelated: z.array(
    z.object({
      kind: scoredEntitySchema,
      id: z.string(),
      shortcode: z.string(),
      usable: z.boolean(),
      checks: checkStateRecordSchema.nullable(),
    }),
  ),
  exceptions: z.unknown(),
});

const withLiveTimeoutTransaction = async <T>(
  db: Database | DrizzleTransaction,
  fn: (tx: DrizzleTransaction) => Promise<T>,
): Promise<T> => {
  const client = unwrapDb(db);
  return client.transaction(async (tx) => {
    const nested = "rollback" in client;
    const [prior] = await tx.execute<{ previous: string }>(
      sql`
      SELECT setting AS previous,
        set_config('statement_timeout', least(nullif(setting::int, 0), 3000)::text, true)
      FROM pg_settings WHERE name='statement_timeout'`,
      "objects",
    );
    const result = await fn(tx);
    if (nested && prior)
      await tx.execute(
        sql`SELECT set_config('statement_timeout', ${prior.previous}, true)`,
      );
    return result;
  });
};

/**
 * Evaluate one entity live, reading its clean `QualitySnapshot` (with live
 * overlays and live `DataException` receipts) when `DerivedDirtyTarget` is
 * clean for all of its input tables and no display-image overrides exist.
 */
async function evaluateSingleEntityLiveWithSnapshotFastPath(
  db: Database | DrizzleTransaction,
  entity: ScoredEntity,
  ids: readonly string[],
  preloadedStored?: Promise<PageStoredMeta>,
): Promise<StoredEvaluation[]> {
  if (!ids.length) return [];
  const entry = storedEntryFor(entity);
  const t = entry.table;

  // Reuse `loadStoredDerived` when the read plan already checked staleness and
  // fetched the `QualitySnapshot` for this page, avoiding a second dirty check.
  if (preloadedStored && !entry.liveChecks && entity !== "email") {
    const storedMeta = await preloadedStored;
    const cleanChecks = new Map<
      string,
      z.infer<typeof checkStateRecordSchema>
    >();
    for (const id of ids) {
      const read = storedMeta.get(id)?.get("dataQuality");
      if (!read) break;
      if (!read.resultExists) return evaluateLiveQuality(db, entry, ids);
      if (read.stale) {
        // Coarse stored metadata lacks column and predicate scoping.
        if (hasScopedDirtyChecks(entity)) break;
        return evaluateLiveQuality(db, entry, ids);
      }
      const parsed = storedSnapshotPayloadSchema.safeParse(read.value);
      if (!parsed.success || parsed.data.rulesVersion !== entry.rulesVersion) {
        return evaluateLiveQuality(db, entry, ids);
      }
      cleanChecks.set(id, parsed.data.checks);
    }
    if (cleanChecks.size === ids.length) {
      const rows = z.array(overrideCheckRowSchema).parse(
        await unwrapDb(db).execute(
          sql`
            WITH exc AS (
              SELECT ${exceptionsJsonSubquerySql([{ kind: entity, ids }])} AS rows
            )
            SELECT ${t.id}::text AS id,
                   ${t.shortcode} AS shortcode,
                   ${mediaOverrideExistsSql(sql`${t.id}`)} AS "hasMediaOverride",
                   (SELECT rows FROM exc) AS exceptions
            FROM ${t}
            WHERE ${t.id} = ANY(${uuidArrayParam(ids)})
              AND ${liveQualityRow(t)}`,
          "objects",
        ),
      );
      if (!rows.length) return [];
      const exceptionsByKey = parseQualityExceptions(rows[0]!.exceptions);
      const overrideIds = rows
        .filter((row) => row.hasMediaOverride)
        .map((row) => row.id);
      const liveById = new Map(
        (overrideIds.length
          ? await evaluateLiveQuality(db, entry, overrideIds, exceptionsByKey)
          : []
        ).map((row) => [row.id, row]),
      );
      return rows.flatMap((row) => {
        if (row.hasMediaOverride) {
          const live = liveById.get(row.id);
          return live ? [live] : [];
        }
        const checks = cleanChecks.get(row.id);
        if (!checks) return [];
        return [
          applyLiveExceptions(
            entity,
            { id: row.id, shortcode: row.shortcode, checks },
            exceptionsByKey.get(qualityExceptionKey(entity, row.id)) ?? [],
            true,
          ),
        ];
      });
    }
  }

  const overlay = liveChecksOverlaySql(entry);
  const rows = z.array(singleEntityProbeRowSchema).parse(
    await unwrapDb(db).execute(
      sql`
        WITH dirty AS (
          SELECT ${qualityDirtyExistsSql(entity)} AS stale
        ),
        exc AS (
          SELECT ${exceptionsJsonSubquerySql([{ kind: entity, ids }])} AS rows
        )
        SELECT ${t.id}::text AS id,
               ${t.shortcode} AS shortcode,
               usable_check.usable,
               CASE
                 WHEN usable_check.usable
                 THEN ${visibleQualityChecksSql(entity, t, sql`(q.checks${overlay})`)}
                 ELSE NULL
               END AS checks,
               (SELECT rows FROM exc) AS exceptions
        FROM ${t}
        CROSS JOIN dirty
        LEFT JOIN "QualitySnapshot" q
          ON q."entityId" = ${t.id}
         AND q.kind = ${entity}
         AND q."rulesVersion" = ${entry.rulesVersion}
        CROSS JOIN LATERAL (
          SELECT (
            NOT dirty.stale
            AND q."entityId" IS NOT NULL
            AND NOT ${mediaOverrideExistsSql(sql`${t.id}`)}
            AND NOT ${historyHoldMismatchSql(entity, t)}
          ) AS usable
        ) usable_check
        WHERE ${t.id} = ANY(${uuidArrayParam(ids)})
          AND ${liveQualityRow(t)}`,
      "objects",
    ),
  );
  if (!rows.length) return [];
  const exceptionsByKey = parseQualityExceptions(rows[0]!.exceptions);
  const needsLiveIds = rows
    .filter((row) => !row.usable || row.checks === null)
    .map((row) => row.id);
  const liveById = new Map(
    (needsLiveIds.length
      ? await evaluateLiveQuality(db, entry, needsLiveIds, exceptionsByKey)
      : []
    ).map((row) => [row.id, row]),
  );
  return resolveQualityProbeRows(entity, rows, exceptionsByKey, liveById);
}

function resolveQualityProbeRows(
  entity: ScoredEntity,
  rows: readonly Pick<
    z.infer<typeof singleEntityProbeRowSchema>,
    "id" | "shortcode" | "usable" | "checks"
  >[],
  exceptions: ReturnType<typeof parseQualityExceptions>,
  liveById: ReadonlyMap<string, StoredEvaluation>,
): StoredEvaluation[] {
  return rows.flatMap((row) => {
    if (row.usable && row.checks !== null) {
      return [
        applyLiveExceptions(
          entity,
          { id: row.id, shortcode: row.shortcode, checks: row.checks },
          exceptions.get(qualityExceptionKey(entity, row.id)) ?? [],
          true,
        ),
      ];
    }
    const live = liveById.get(row.id);
    return live ? [live] : [];
  });
}

/**
 * Real, computed `DataQuality` for live rows of one entity, keyed by id. A
 * requested id that is deleted or unknown is absent from the map. Record
 * reads, including record-scoped Work strips, evaluate stored-mode checks
 * live (reading clean snapshots with live waivers/overlays when no input table
 * is dirty); list pages and population Work queues pass `"stored"` so displayed
 * quality matches the published rows they sort by.
 */
export const loadDataQualities = async <E extends ScoredEntity>(
  db: Database | DrizzleTransaction,
  entity: E,
  ids: readonly EntityId<E>[],
  source: "stored" | "live" = "live",
  options?: { stored?: Promise<PageStoredMeta> },
): Promise<Map<EntityId<E>, DataQuality>> => {
  const uniqueIds = uniq(ids);
  if (!uniqueIds.length) return new Map();
  if (source === "stored") {
    return hydrateStoredQualityRows(db, entity, uniqueIds);
  }
  const entry = storedEntryFor(entity);
  if (!entry.related) {
    const rows = await evaluateSingleEntityLiveWithSnapshotFastPath(
      db,
      entity,
      uniqueIds,
      options?.stored,
    );
    return assembleQualityMap(entity, rows, new Map());
  }
  return hydrateLiveRelatedQualityRows(db, entity, uniqueIds);
};

/**
 * Published quality for any number of owners, read one page-sized batch at a
 * time so each `= ANY(ids)` read stays bounded. A record's Work ledger lists
 * every row it owns, which can exceed one list page.
 */
export const loadPageDataQualities = async <E extends ScoredEntity>(
  db: Database | DrizzleTransaction,
  entity: E,
  ids: readonly EntityId<E>[],
) => {
  const result = new Map<EntityId<E>, DataQuality>();
  for (const batch of chunk(uniq(ids), MAX_PAGE_SIZE))
    for (const [id, quality] of await hydrateStoredQualityRows(
      db,
      entity,
      batch,
    ))
      result.set(id, quality);
  return result;
};

const assembleQualityMap = <E extends ScoredEntity>(
  entity: E,
  rows: readonly StoredEvaluation[],
  related: ReadonlyMap<string, Evaluated[]>,
): Map<EntityId<E>, DataQuality> => {
  const result = new Map<EntityId<E>, DataQuality>();
  for (const row of rows) {
    const relatives = related.get(row.id) ?? [];
    // SAFETY: the row was selected by `id = ANY(ids)` from the entity's table.
    result.set(row.id as EntityId<E>, {
      ...evaluateRow(entity, row),
      relatedGaps: uniqBy(
        relatives.flatMap((quality) => quality.gaps),
        (gap) => `${targetKey(gap)}:${gap.check}`,
      ),
      relatedExceptions: uniqBy(
        relatives.flatMap((quality) => quality.exceptions),
        (exception) => `${targetKey(exception)}:${exception.check}`,
      ),
    });
  }
  return result;
};

const storedQualityRowSchema = z.object({
  id: z.string(),
  shortcode: z.string(),
  checks: checkStateRecordSchema,
});

const storedQualitySingleProbeSchema = z.object({
  owners: z.array(storedQualityRowSchema),
  exceptions: z.unknown(),
});

const storedQualityRelatedProbeSchema = z.object({
  owners: z.array(storedQualityRowSchema),
  pairs: z.array(relatedPairRowSchema),
  related: z.array(
    storedQualityRowSchema.extend({
      kind: scoredEntitySchema,
    }),
  ),
  exceptions: z.unknown(),
});

function materializePublishedEvaluation(
  kind: ScoredEntity,
  row: z.infer<typeof storedQualityRowSchema>,
  own: readonly RawQualityException[],
  liveCheckNames: ReadonlySet<string>,
): StoredEvaluation {
  const checks = { ...row.checks };
  for (const exception of own) {
    if (
      liveCheckNames.has(exception.check) &&
      checks[exception.check] === "gap" &&
      dataCheckExemptible[dataCheck.parse(exception.check)] &&
      exception.waitCurrent
    ) {
      checks[exception.check] = "waived";
    }
  }
  return {
    ...row,
    checks: Object.fromEntries(
      dataChecksByEntity[kind].options.map((key) => [
        key,
        checks[key] ?? "not_applicable",
      ]),
    ),
    exceptions: own.map((exception) => dataException.parse(exception)),
  };
}

const entityLiteralSql = (kind: ScoredEntity): SQL =>
  sqlEnumConstant(entitySchema, kind);

const rulesVersionLiteralSql = (version: number): SQL => {
  if (!Number.isInteger(version)) {
    throw new Error(`Invalid quality rulesVersion: ${version}`);
  }
  return sql.raw(String(version));
};

const hydrateStoredQualityRows = async <E extends ScoredEntity>(
  db: Database | DrizzleTransaction,
  entity: E,
  ids: readonly EntityId<E>[],
): Promise<Map<EntityId<E>, DataQuality>> => {
  if (!ids.length) return new Map();
  const entry = storedEntryFor(entity);
  const entitySql = entityLiteralSql(entity);
  const ownerVersionSql = rulesVersionLiteralSql(entry.rulesVersion);
  const t = entry.table;
  const ownerLive = Object.entries(entry.liveChecks?.(t) ?? {});
  const ownerLiveNames = new Set(ownerLive.map(([check]) => check));
  const ownerOverlay = liveChecksOverlaySql(entry, ownerLive);
  const links = entry.related;
  const activeLinks = links
    ? scoredEntities.flatMap((target) => {
        const link = links[target];
        return link && !link.detailOnly ? [[target, link] as const] : [];
      })
    : [];

  if (activeLinks.length === 0) {
    const [probeRaw] = await unwrapDb(db).execute(
      sql`
        WITH owner_rows AS MATERIALIZED (
          SELECT ${t.id} AS id,
                 ${t.shortcode} AS shortcode,
                 ${visibleQualityChecksSql(entity, t, sql`(CASE WHEN q.checks IS NULL THEN '{}'::jsonb ELSE q.checks${ownerOverlay} END)`)} AS checks
          FROM ${t}
          LEFT JOIN "QualitySnapshot" q
            ON q."entityId" = ${t.id}
           AND q.kind = ${entitySql}
           AND q."rulesVersion" = ${ownerVersionSql}
          WHERE ${t.id} = ANY(${uuidArrayParam(ids)})
            AND ${liveQualityRow(t)}
        )
        SELECT
          COALESCE(
            (SELECT json_agg(json_build_object(
              'id', o.id::text,
              'shortcode', o.shortcode,
              'checks', o.checks
            )) FROM owner_rows o),
            '[]'::json
          ) AS owners,
          COALESCE(
            (SELECT json_agg(${qualityExceptionJsonSql()})
            FROM owner_rows o
            JOIN "DataException"
              ON ${dataExceptionRecord.entityId} = o.id
             AND ${dataExceptionRecord.entityKind} = ${entitySql}
             AND ${dataExceptionRecord.check} = ANY(${textArrayParam([...dataChecksByEntity[entity].options])})),
            '[]'::json
          ) AS exceptions`,
      "objects",
    );
    const probe = storedQualitySingleProbeSchema.parse(probeRaw);
    if (!probe.owners.length) return new Map();
    const exceptionsByKey = parseQualityExceptions(probe.exceptions);
    const ownerRows = probe.owners.map((row) =>
      materializePublishedEvaluation(
        entity,
        row,
        exceptionsByKey.get(qualityExceptionKey(entity, row.id)) ?? [],
        ownerLiveNames,
      ),
    );
    return assembleQualityMap(entity, ownerRows, new Map());
  }

  const liveNamesByTarget = new Map<ScoredEntity, ReadonlySet<string>>();
  const pairBranchesSql = sql.join(
    activeLinks.map(([target, link]) => {
      const targetSql = entityLiteralSql(target);
      return sql`
        SELECT ${targetSql}::text AS target, p."ownerId"::uuid AS "ownerId", p."relatedId"::uuid AS "relatedId"
        FROM (${link.pairs((ownerId) => sql`${ownerId} IN (SELECT id FROM owner_rows)`)}) p`;
    }),
    sql` UNION ALL `,
  );
  const relatedRowsSql = sql.join(
    activeLinks.map(([target]) => {
      const targetEntry = storedEntryFor(target);
      const targetSql = entityLiteralSql(target);
      const targetVersionSql = rulesVersionLiteralSql(targetEntry.rulesVersion);
      const rt = targetEntry.table;
      const relLive = Object.entries(targetEntry.liveChecks?.(rt) ?? {});
      liveNamesByTarget.set(target, new Set(relLive.map(([check]) => check)));
      const relOverlay = liveChecksOverlaySql(targetEntry, relLive);
      return sql`
        SELECT ${targetSql}::text AS kind,
               ${rt.id}::text AS id,
               ${rt.shortcode} AS shortcode,
               ${visibleQualityChecksSql(target, rt, sql`(CASE WHEN q.checks IS NULL THEN '{}'::jsonb ELSE q.checks${relOverlay} END)`)} AS checks
        FROM (
          SELECT DISTINCT p."relatedId" AS id
          FROM pair_rows p
          WHERE p.target = ${targetSql}
        ) rel_ids
        JOIN ${rt} ON ${rt.id} = rel_ids.id AND ${liveQualityRow(rt)}
        LEFT JOIN "QualitySnapshot" q
          ON q."entityId" = ${rt.id}
         AND q.kind = ${targetSql}
         AND q."rulesVersion" = ${targetVersionSql}`;
    }),
    sql` UNION ALL `,
  );
  const excTargetsSql = sql.join(
    [
      sql`
        SELECT ${entitySql}::text AS kind,
               o.id AS "entityId",
               ${textArrayParam([...dataChecksByEntity[entity].options])} AS checks
        FROM owner_rows o`,
      ...activeLinks.map(([target]) => {
        const targetSql = entityLiteralSql(target);
        return sql`
          SELECT ${targetSql}::text AS kind,
                 r.id AS "entityId",
                 ${textArrayParam([...dataChecksByEntity[target].options])} AS checks
          FROM (
            SELECT DISTINCT p."relatedId" AS id
            FROM pair_rows p
            WHERE p.target = ${targetSql}
          ) r`;
      }),
    ],
    sql` UNION ALL `,
  );

  // Single-statement CTE: hydrate owner snapshots, related pair edges,
  // related snapshots, and live DataException rows in one SQL round trip.
  const [probeRaw] = await unwrapDb(db).execute(
    sql`
      WITH owner_rows AS MATERIALIZED (
        SELECT ${t.id} AS id,
               ${t.shortcode} AS shortcode,
               ${visibleQualityChecksSql(entity, t, sql`(CASE WHEN q.checks IS NULL THEN '{}'::jsonb ELSE q.checks${ownerOverlay} END)`)} AS checks
        FROM ${t}
        LEFT JOIN "QualitySnapshot" q
          ON q."entityId" = ${t.id}
         AND q.kind = ${entitySql}
         AND q."rulesVersion" = ${ownerVersionSql}
        WHERE ${t.id} = ANY(${uuidArrayParam(ids)})
          AND ${liveQualityRow(t)}
      ),
      pair_rows AS MATERIALIZED (
        ${pairBranchesSql}
      ),
      related_rows AS (
        ${relatedRowsSql}
      ),
      exc_targets AS (
        ${excTargetsSql}
      )
      SELECT
        COALESCE(
          (SELECT json_agg(json_build_object(
            'id', o.id::text,
            'shortcode', o.shortcode,
            'checks', o.checks
          )) FROM owner_rows o),
          '[]'::json
        ) AS owners,
        COALESCE(
          (SELECT json_agg(json_build_object(
            'target', p.target,
            'ownerId', p."ownerId"::text,
            'relatedId', p."relatedId"::text
          )) FROM pair_rows p),
          '[]'::json
        ) AS pairs,
        COALESCE(
          (SELECT json_agg(json_build_object(
            'kind', r.kind,
            'id', r.id,
            'shortcode', r.shortcode,
            'checks', r.checks
          )) FROM related_rows r),
          '[]'::json
        ) AS related,
        COALESCE(
          (SELECT json_agg(${qualityExceptionJsonSql()})
          FROM exc_targets et
          JOIN "DataException"
            ON ${dataExceptionRecord.entityId} = et."entityId"
           AND ${dataExceptionRecord.entityKind} = et.kind
           AND ${dataExceptionRecord.check} = ANY(et.checks)),
          '[]'::json
        ) AS exceptions`,
    "objects",
  );
  const probe = storedQualityRelatedProbeSchema.parse(probeRaw);
  if (!probe.owners.length) return new Map();
  const exceptionsByKey = parseQualityExceptions(probe.exceptions);
  const ownerRows = probe.owners.map((row) =>
    materializePublishedEvaluation(
      entity,
      row,
      exceptionsByKey.get(qualityExceptionKey(entity, row.id)) ?? [],
      ownerLiveNames,
    ),
  );
  const evaluatedByTarget = new Map<ScoredEntity, Map<string, Evaluated>>();
  for (const row of probe.related) {
    const liveNames = liveNamesByTarget.get(row.kind) ?? new Set<string>();
    const evaluated = evaluateRow(
      row.kind,
      materializePublishedEvaluation(
        row.kind,
        row,
        exceptionsByKey.get(qualityExceptionKey(row.kind, row.id)) ?? [],
        liveNames,
      ),
    );
    const byId = evaluatedByTarget.get(row.kind);
    if (byId) byId.set(row.id, evaluated);
    else evaluatedByTarget.set(row.kind, new Map([[row.id, evaluated]]));
  }
  return assembleQualityMap(
    entity,
    ownerRows,
    relatedEvaluationsByOwner(probe.pairs, evaluatedByTarget),
  );
};

const hydrateLiveRelatedQualityRows = async <E extends ScoredEntity>(
  db: Database | DrizzleTransaction,
  entity: E,
  ids: readonly EntityId<E>[],
): Promise<Map<EntityId<E>, DataQuality>> => {
  const entry = storedEntryFor(entity);
  await entry.prepareRelated?.();
  const links = entry.related;
  const activeLinks = links
    ? scoredEntities.flatMap((target) => {
        const link = links[target];
        return link ? [[target, link] as const] : [];
      })
    : [];
  const hasDetailOnlyLink = activeLinks.some(([, link]) => link.detailOnly);

  const runProbeAndHydrate = async (
    reader: Database | DrizzleTransaction,
    inTimeoutTx: boolean,
  ): Promise<Map<EntityId<E>, DataQuality>> => {
    const t = entry.table;
    const entitySql = entityLiteralSql(entity);
    const ownerVersionSql = rulesVersionLiteralSql(entry.rulesVersion);
    const ownerOverlay = liveChecksOverlaySql(entry);
    const dirtyTargetsList: ScoredEntity[] = [
      entity,
      ...activeLinks.map(([target]) => target),
    ];
    const dirtyValuesSql = sql.join(
      dirtyTargetsList.map(
        (kind) =>
          sql`(${entityLiteralSql(kind)}::text, ${qualityDirtyExistsSql(kind)})`,
      ),
      sql`, `,
    );
    const pairBranchesSql: SQL = activeLinks.length
      ? sql.join(
          activeLinks.map(([target, link]) => {
            const targetSql = entityLiteralSql(target);
            return sql`
              SELECT ${targetSql}::text AS target, p."ownerId"::uuid AS "ownerId", p."relatedId"::uuid AS "relatedId"
              FROM (${link.pairs((ownerId) => sql`${ownerId} IN (SELECT id FROM owner_rows)`)}) p`;
          }),
          sql` UNION ALL `,
        )
      : sql`SELECT NULL::text AS target, NULL::uuid AS "ownerId", NULL::uuid AS "relatedId" WHERE false`;
    const relatedRowsSql: SQL = activeLinks.length
      ? sql.join(
          activeLinks.map(([target]) => {
            const targetEntry = storedEntryFor(target);
            const targetSql = entityLiteralSql(target);
            const targetVersionSql = rulesVersionLiteralSql(
              targetEntry.rulesVersion,
            );
            const rt = targetEntry.table;
            const overlay = liveChecksOverlaySql(targetEntry);
            return sql`
              SELECT ${targetSql}::text AS kind,
                     ${rt.id}::text AS id,
                     ${rt.shortcode} AS shortcode,
                     rel_usable.usable,
                     CASE
                       WHEN rel_usable.usable
                       THEN ${visibleQualityChecksSql(target, rt, sql`(q.checks${overlay})`)}
                       ELSE NULL
                     END AS checks
              FROM (
                SELECT DISTINCT p."relatedId" AS id
                FROM pair_rows p
                WHERE p.target = ${targetSql}
                  AND NOT COALESCE((SELECT d.stale FROM dirty_flags d WHERE d.kind = ${targetSql}), false)
              ) clean_ids
              JOIN ${rt} ON ${rt.id} = clean_ids.id AND ${liveQualityRow(rt)}
              LEFT JOIN "QualitySnapshot" q
                ON q."entityId" = ${rt.id}
               AND q.kind = ${targetSql}
               AND q."rulesVersion" = ${targetVersionSql}
              CROSS JOIN LATERAL (
                SELECT (
                  q."entityId" IS NOT NULL
                  AND NOT ${mediaOverrideExistsSql(sql`${rt.id}`)}
                  AND NOT ${historyHoldMismatchSql(target, rt)}
                ) AS usable
              ) rel_usable`;
          }),
          sql` UNION ALL `,
        )
      : sql`SELECT NULL::text AS kind, NULL::text AS id, NULL::text AS shortcode, NULL::boolean AS usable, NULL::jsonb AS checks WHERE false`;
    const excTargetsSql: SQL = sql.join(
      [
        sql`
          SELECT ${entitySql}::text AS kind,
                 o.id AS "entityId",
                 ${textArrayParam([...dataChecksByEntity[entity].options])} AS checks
          FROM owner_rows o`,
        ...activeLinks.map(([target]) => {
          const targetSql = entityLiteralSql(target);
          return sql`
            SELECT ${targetSql}::text AS kind,
                   r.id AS "entityId",
                   ${textArrayParam([...dataChecksByEntity[target].options])} AS checks
            FROM (
              SELECT DISTINCT p."relatedId" AS id
              FROM pair_rows p
              WHERE p.target = ${targetSql}
            ) r`;
        }),
      ],
      sql` UNION ALL `,
    );

    // Single-query fast path: check scoped dirty flags for owner + related
    // entities, probe owner's clean snapshot, resolve related pairs, probe
    // clean related snapshots, and load all live `DataException` rows in one
    // statement. Falls back to live evaluation only for dirty or missing rows.
    const [probeRaw] = await unwrapDb(reader).execute(
      sql`
        WITH dirty_flags AS MATERIALIZED (
          SELECT declared.kind, declared.stale
          FROM (VALUES ${dirtyValuesSql}) AS declared(kind, stale)
        ),
        owner_dirty AS (
          SELECT COALESCE(bool_or(stale), false) AS stale
          FROM dirty_flags WHERE kind = ${entitySql}
        ),
        owner_rows AS MATERIALIZED (
          SELECT ${t.id} AS id,
                 ${t.shortcode} AS shortcode,
                 owner_usable.usable,
                 CASE
                   WHEN owner_usable.usable
                   THEN ${visibleQualityChecksSql(entity, t, sql`(q.checks${ownerOverlay})`)}
                   ELSE NULL
                 END AS checks
          FROM ${t}
          CROSS JOIN owner_dirty
          LEFT JOIN "QualitySnapshot" q
            ON q."entityId" = ${t.id}
           AND q.kind = ${entitySql}
           AND q."rulesVersion" = ${ownerVersionSql}
          CROSS JOIN LATERAL (
            SELECT (
              NOT owner_dirty.stale
              AND q."entityId" IS NOT NULL
              AND NOT ${mediaOverrideExistsSql(sql`${t.id}`)}
              AND NOT ${historyHoldMismatchSql(entity, t)}
            ) AS usable
          ) owner_usable
          WHERE ${t.id} = ANY(${uuidArrayParam(ids)})
            AND ${liveQualityRow(t)}
        ),
        pair_rows AS MATERIALIZED (
          ${pairBranchesSql}
        ),
        related_rows AS (
          ${relatedRowsSql}
        ),
        exc_targets AS (
          ${excTargetsSql}
        )
        SELECT
          COALESCE(
            (SELECT json_agg(json_build_object(
              'id', o.id::text,
              'shortcode', o.shortcode,
              'usable', o.usable,
              'checks', o.checks
            )) FROM owner_rows o),
            '[]'::json
          ) AS owners,
          COALESCE(
            (SELECT json_agg(json_build_object(
              'target', p.target,
              'ownerId', p."ownerId"::text,
              'relatedId', p."relatedId"::text
            )) FROM pair_rows p),
            '[]'::json
          ) AS pairs,
          COALESCE(
            (SELECT json_agg(d.kind) FROM dirty_flags d WHERE d.stale),
            '[]'::json
          ) AS "dirtyKinds",
          COALESCE(
            (SELECT json_agg(json_build_object(
              'kind', r.kind,
              'id', r.id,
              'shortcode', r.shortcode,
              'usable', r.usable,
              'checks', r.checks
            )) FROM related_rows r),
            '[]'::json
          ) AS "cleanRelated",
          COALESCE(
            (SELECT json_agg(${qualityExceptionJsonSql()})
            FROM exc_targets et
            JOIN "DataException"
              ON ${dataExceptionRecord.entityId} = et."entityId"
             AND ${dataExceptionRecord.entityKind} = et.kind
             AND ${dataExceptionRecord.check} = ANY(et.checks)),
            '[]'::json
          ) AS exceptions`,
      "objects",
    );
    const probe = ownerAndRelatedProbeSchema.parse(probeRaw);
    if (!probe.owners.length) return new Map();

    const dirtyKinds = new Set(probe.dirtyKinds);
    const ownerNeedsLive = probe.owners
      .filter((row) => !row.usable || row.checks === null)
      .map((row) => row.id);

    const relatedIdsByTarget = relatedIdsPerTarget(probe.pairs);
    const dirtyTargetEntries = relatedIdsByTarget.filter(([target]) =>
      dirtyKinds.has(target),
    );

    const exceptionsByKey = parseQualityExceptions(probe.exceptions);
    const cleanRelatedRaw = new Map<
      ScoredEntity,
      Map<
        string,
        {
          id: string;
          shortcode: string;
          checks: z.infer<typeof checkStateRecordSchema>;
        }
      >
    >();
    const targetNeedsLive = new Map<ScoredEntity, string[]>();

    for (const [target, targetIds] of dirtyTargetEntries) {
      targetNeedsLive.set(target, targetIds);
    }
    for (const row of probe.cleanRelated) {
      if (row.usable && row.checks !== null) {
        const map = cleanRelatedRaw.get(row.kind) ?? new Map();
        map.set(row.id, {
          id: row.id,
          shortcode: row.shortcode,
          checks: row.checks,
        });
        cleanRelatedRaw.set(row.kind, map);
      } else {
        const list = targetNeedsLive.get(row.kind) ?? [];
        list.push(row.id);
        targetNeedsLive.set(row.kind, list);
      }
    }

    const needsAnyLive = ownerNeedsLive.length > 0 || targetNeedsLive.size > 0;

    let liveOwnerById = new Map<string, StoredEvaluation>();
    const liveRelatedByTarget = new Map<
      ScoredEntity,
      Map<string, StoredEvaluation>
    >();

    if (needsAnyLive) {
      const runLiveFallback = async (tx: Database | DrizzleTransaction) => {
        if (ownerNeedsLive.length > 0) {
          const evaluatedOwners = await evaluateLiveQuality(
            tx,
            entry,
            ownerNeedsLive,
            exceptionsByKey,
          );
          liveOwnerById = new Map(evaluatedOwners.map((row) => [row.id, row]));
        }
        for (const [target, liveIds] of targetNeedsLive) {
          const evaluated = await evaluateLiveQuality(
            tx,
            storedEntryFor(target),
            liveIds,
            exceptionsByKey,
          );
          liveRelatedByTarget.set(
            target,
            new Map(evaluated.map((row) => [row.id, row])),
          );
        }
      };
      if (inTimeoutTx) {
        await runLiveFallback(reader);
      } else {
        await withLiveTimeoutTransaction(reader, runLiveFallback);
      }
    }

    const ownerEvaluations = resolveQualityProbeRows(
      entity,
      probe.owners,
      exceptionsByKey,
      liveOwnerById,
    );

    const evaluatedByTarget = new Map<ScoredEntity, Map<string, Evaluated>>();
    for (const [target] of relatedIdsByTarget) {
      const byId = new Map<string, Evaluated>();
      for (const [id, clean] of cleanRelatedRaw.get(target) ?? []) {
        byId.set(
          id,
          evaluateRow(
            target,
            applyLiveExceptions(
              target,
              clean,
              exceptionsByKey.get(qualityExceptionKey(target, id)) ?? [],
              true,
            ),
          ),
        );
      }
      for (const [id, live] of liveRelatedByTarget.get(target) ?? []) {
        byId.set(id, evaluateRow(target, live));
      }
      evaluatedByTarget.set(target, byId);
    }

    return assembleQualityMap(
      entity,
      ownerEvaluations,
      relatedEvaluationsByOwner(probe.pairs, evaluatedByTarget),
    );
  };

  return hasDetailOnlyLink
    ? withLiveTimeoutTransaction(db, (tx) => runProbeAndHydrate(tx, true))
    : runProbeAndHydrate(db, false);
};
