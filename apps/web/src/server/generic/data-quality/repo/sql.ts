import {
  dataCheckExemptible,
  type DataCheck,
  type DataQualityStatus,
  dataCheckEntity,
  dataChecksByEntity,
  dataCheckAssessed,
  dataQualityExceptionEntities,
  dataQualityStatus,
  isDefectDataCheck,
  type QualityTerm,
  relatedDataQualityEntities,
  type ScoredEntity,
} from "@cubby/schemas/data-quality";
import { entityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";

import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { outer } from "~/server/db/helpers/related";
import { dataExceptionRecord } from "~/server/db/retained-tables";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import {
  researchDuplicateReason,
  researchWaitReasons,
} from "~/server/generic/data-quality/repo/exception-reasons";
import type { ScoredTable } from "~/server/generic/data-quality/repo/registry";
import {
  livePublishedPair,
  RESEARCH_DUPLICATE_SCOPE,
} from "~/server/kernel/work-publication";

import { storedEntryFor } from "./entry";
import { storedCheckStateSql, storedGapCountSql } from "./stored-sql";

/**
 * Every builder here returns ONE parenthesized group. Callers embed these
 * under `NOT` and beside `OR`, and
 * `NOT a AND b` once emptied a production worklist because the group was a
 * bare conjunction. The unit test asserts the shape on the rendered SQL.
 *
 * Unrelated checks use indexed reads of the published quality value. Catalog
 * Research checks are read from their current evidence.
 */
const group = (inner: SQL): SQL => sql`(${inner})`;

export const checksOf = (entity: ScoredEntity): readonly DataCheck[] =>
  dataChecksByEntity[entity].options;

const state = (name: z.infer<typeof entityQualityCheckState>) =>
  sqlEnumConstant(entityQualityCheckState, name);

/** A published waiver; `null` when the check cannot be waived. */
export const activeExceptionSql = (
  entity: ScoredEntity,
  check: DataCheck,
  t: ScoredTable,
): SQL | null =>
  dataQualityExceptionEntities[entity] && dataCheckExemptible[check]
    ? group(sql`${storedCheckStateSql(entity, check, t)} = ${state("waived")}`)
    : null;

/** The same evidence fence serves catalog admission and published quality. */
export const currentQualityException =
  () => sql<boolean>`CASE WHEN ${dataExceptionRecord.reason} = ${researchDuplicateReason}
        THEN EXISTS (SELECT FROM "ScopeState" held
          WHERE held."scopeKind" = ${RESEARCH_DUPLICATE_SCOPE} AND held."mergedIntoKey" IS NULL
            AND (held.gaps @> jsonb_build_array(jsonb_build_object('actions', jsonb_build_array(
              jsonb_build_object('subject', ${outer(dataExceptionRecord.entityKind)} || ':' || ${outer(dataExceptionRecord.entityId)}::text))))
              OR held.gaps @> jsonb_build_array(jsonb_build_object('actions', jsonb_build_array(
                jsonb_build_object('field', ${outer(dataExceptionRecord.entityKind)} || ':' || ${outer(dataExceptionRecord.entityId)}::text)))))
            AND ${livePublishedPair(sql`held."scopeKind"`, sql`held."scopeKey"`)})
        WHEN ${dataExceptionRecord.reason} IN
        (${researchWaitReasons[0]}, ${researchWaitReasons[1]}) THEN NOT (
          EXISTS (SELECT FROM "AuditLog" change
            WHERE change."entityKind" = ${outer(dataExceptionRecord.entityKind)}
              AND change."entityId" = ${outer(dataExceptionRecord.entityId)}
              AND change."createdAt" > ${outer(dataExceptionRecord.updatedAt)}
              AND change.provenance IS NULL
              AND change.changes ?| ${textArrayParam(["name", "description", "model", "brandId", "vendorId", "orderId", "notes", "website", "externalIds", "aliases"])})
          OR EXISTS (SELECT FROM "EntityAttachment" evidence
            WHERE evidence."entityId" = ${outer(dataExceptionRecord.entityId)}
              AND evidence."createdAt" > ${outer(dataExceptionRecord.updatedAt)}
              AND ${notDeleted("evidence")})
          OR EXISTS (SELECT FROM "EntityExternalId" evidence
            WHERE evidence."entityId" = ${outer(dataExceptionRecord.entityId)}
              AND evidence."createdAt" > ${outer(dataExceptionRecord.updatedAt)}
              AND ${notDeleted("evidence")})
          OR EXISTS (SELECT FROM "Expense" line
            WHERE line."productId" = ${outer(dataExceptionRecord.entityId)}
              AND line."createdAt" > ${outer(dataExceptionRecord.updatedAt)}
              AND ${notDeleted("line")})
          OR EXISTS (SELECT FROM "Purchase" source
            WHERE source."vendorId" = ${outer(dataExceptionRecord.entityId)}
              AND ${notDeleted("source")}
              AND (source."createdAt" > ${outer(dataExceptionRecord.updatedAt)}
                OR EXISTS (SELECT FROM "AuditLog" change
                  WHERE change."entityKind" = ${"purchase"} AND change."entityId" = source.id
                    AND change."createdAt" > ${outer(dataExceptionRecord.updatedAt)}
                    AND change.provenance IS NULL AND change.changes ? 'vendorId')))
          OR EXISTS (SELECT FROM "EntityLink" source
            WHERE ${outer(dataExceptionRecord.entityId)} IN (source."fromEntityId", source."toEntityId")
              AND source.kind = ${"purchaseProduct"}
              AND source."createdAt" > ${outer(dataExceptionRecord.updatedAt)}
              AND ${notDeleted("source")})
        ) ELSE true END`;

/** Catalog Research is decided from the current record and evidence. */
export function liveQualityGap(
  entity: ScoredEntity,
  check: DataCheck,
  t: ScoredTable,
) {
  const predicate = storedEntryFor(entity).liveChecks?.(t)[check];
  if (!predicate) return undefined;
  return group(
    sql`${predicate} = ${state("gap")} AND NOT ${liveWaiver(entity, check, t)}`,
  );
}

function liveWaiver(entity: ScoredEntity, check: DataCheck, t: ScoredTable) {
  if (!dataCheckExemptible[check]) return sql`false`;
  return sql`EXISTS (
    SELECT FROM ${dataExceptionRecord}
    WHERE ${dataExceptionRecord.entityId} = ${outer(t.id)}
      AND ${dataExceptionRecord.entityKind} = ${entity}
      AND ${dataExceptionRecord.check} = ${check}
      AND ${currentQualityException()}
  )`;
}

/** Prefer the catalog Research check; other checks use their published state. */
export const gapCondition = (
  entity: ScoredEntity,
  check: DataCheck,
  t: ScoredTable = storedEntryFor(entity).table,
): SQL =>
  liveQualityGap(entity, check, t) ??
  group(
    sql`coalesce(${storedCheckStateSql(entity, check, t)} = ${state("gap")}, false)`,
  );

/** Start a positive gap filter on its publication and join the owning list by id. */
export const publishedGapMembership = (
  entity: ScoredEntity,
  check: DataCheck,
  t: ScoredTable,
): SQL => sql`${t.id} IN (
  SELECT dq."entityId" FROM "QualitySnapshot" dq
  WHERE dq.kind = ${entity} AND dq.checks->>${check} = ${state("gap")}
)`;

const orGroup = (conditions: readonly SQL[]): SQL =>
  conditions.length === 0
    ? group(sql`false`)
    : group(sql.join([...conditions], sql` OR `));

/** One integer per check and row; `QualityTerm.state` spelled for SQL. */
export const qualityStateCode = {
  not_applicable: 0,
  satisfied: 1,
  gap: 2,
  excepted: 3,
} as const satisfies Record<QualityTerm["state"], number>;

type StateTerm = Omit<QualityTerm, "state"> & { state: SQL };

const code = (state: QualityTerm["state"]) =>
  sql.raw(String(qualityStateCode[state]));

/** `qualityStatusOf` in SQL; the precedence order is the TS one. */
export const statusFromStates = (terms: readonly StateTerm[]): SQL => {
  const any = (
    pick: (term: StateTerm) => boolean,
    state: QualityTerm["state"],
  ) =>
    orGroup(
      terms.filter(pick).map((term) => sql`${term.state} = ${code(state)}`),
    );
  const weighted = orGroup(
    terms
      .filter((term) => term.assessed)
      .map((term) => sql`${term.state} <> ${code("not_applicable")}`),
  );
  return group(sql`CASE
  WHEN ${any((term) => term.defect, "gap")} THEN ${sqlEnumConstant(dataQualityStatus, "defect")}
  WHEN ${any(() => true, "gap")} THEN ${sqlEnumConstant(dataQualityStatus, "needs_data")}
  WHEN NOT ${weighted} THEN ${sqlEnumConstant(dataQualityStatus, "not_assessed")}
  WHEN ${any(() => true, "excepted")} THEN ${sqlEnumConstant(dataQualityStatus, "complete_with_exceptions")}
  ELSE ${sqlEnumConstant(dataQualityStatus, "complete")} END`);
};

/** What `entity.records` returns and `ORDER BY dataQuality` sorts on. */
export const gapCountSql = (
  entity: ScoredEntity,
  t: ScoredTable = storedEntryFor(entity).table,
): SQL => storedGapCountSql(entity, t);

/** Authoritative pill tone; a defect cannot be inferred from a gap count. */
export const statusSql = (
  entity: ScoredEntity,
  t: ScoredTable = storedEntryFor(entity).table,
): SQL =>
  statusFromStates(
    checksOf(entity).map((check) => ({
      assessed: dataCheckAssessed[check],
      defect: isDefectDataCheck(check),
      state: sql`CASE ${storedCheckStateSql(entity, check, t)}
      WHEN ${state("pass")} THEN ${code("satisfied")} WHEN ${state("gap")} THEN ${code("gap")}
      WHEN ${state("waived")} THEN ${code("excepted")} ELSE ${code("not_applicable")} END`,
    })),
  );

/** The `dataStatus` filter: the same status expression the row displays. */
export const statusCondition = (
  entity: ScoredEntity,
  status: DataQualityStatus,
  t: ScoredTable = storedEntryFor(entity).table,
): SQL => group(sql`${statusSql(entity, t)} = ${status}`);

/** Test the same live relationship used by hydration against published gaps. */
export const relatedGapCondition = (
  entity: ScoredEntity,
  check: DataCheck,
  t: ScoredTable = storedEntryFor(entity).table,
): SQL => {
  const target = dataCheckEntity[check];
  const link = storedEntryFor(entity).related?.[target];
  if (!link || link.detailOnly)
    throw new Error(`${entity} does not roll up ${target} list quality.`);
  return group(sql`EXISTS (
    SELECT 1 FROM (${link.pairs((ownerId) => sql`${ownerId} = ${t.id}`)}) pairs
    JOIN "QualitySnapshot" dq ON dq."entityId" = pairs."relatedId" AND dq.kind = ${target}
    WHERE dq.checks->>${check} = ${state("gap")}
  )`);
};

/** Own checks first, then each related entity's, matching the filter options. */
export const filterableChecks = (
  entity: ScoredEntity,
): readonly DataCheck[] => [
  ...checksOf(entity),
  ...relatedDataQualityEntities[entity].flatMap((related) => checksOf(related)),
];

const oneOrManyList = <T extends z.ZodType<string>>(schema: T) =>
  z
    .union([schema, z.array(schema)])
    .optional()
    .transform((value) => (value === undefined ? [] : [value].flat()));

/** Only the two keys this module owns; every other filter passes through. */
// `dataQualityExclude` / `dataGapsExclude` are the filters' generated
// Exclude keys (named for their column ids).
const dataQualityFilterValues = z
  .object({
    dataStatus: oneOrManyList(dataQualityStatus),
    dataGap: oneOrManyList(z.string()),
    dataQualityExclude: oneOrManyList(dataQualityStatus),
    dataGapsExclude: oneOrManyList(z.string()),
  })
  .passthrough();

/**
 * The `dataStatus` / `dataGap` list predicates for one entity, from filters
 * the generated schema already validated. Each is any-of. A `dataGap` naming a related
 * entity's check rolls up through `relatedGapCondition`; an unknown value
 * is dropped rather than matched against nothing.
 */
export const dataQualityFilterPredicates = <Filters extends object>(
  entity: ScoredEntity,
  t: ScoredTable,
  filters: Filters,
): SQL[] => {
  const values = dataQualityFilterValues.parse(filters);
  const statuses = (picked: readonly DataQualityStatus[]) =>
    picked.length === 0
      ? []
      : [orGroup(picked.map((status) => statusCondition(entity, status, t)))];
  const own = dataChecksByEntity[entity];
  const related = relatedDataQualityEntities[entity].map(
    (target) => dataChecksByEntity[target],
  );
  const gaps = (picked: readonly string[]) => {
    const conditions = picked.flatMap((value) => {
      const ownCheck = own.safeParse(value);
      if (ownCheck.success) return [gapCondition(entity, ownCheck.data, t)];
      const relatedCheck = related
        .map((schema) => schema.safeParse(value))
        .find((parsed) => parsed.success);
      return relatedCheck?.success
        ? [relatedGapCondition(entity, relatedCheck.data, t)]
        : [];
    });
    return conditions.length > 0 ? [orGroup(conditions)] : [];
  };
  // Exclude negates the include predicate; an unassessed row stays.
  const excluded = (include: SQL[]) =>
    include.length === 0 ? [] : [sql`NOT COALESCE((${include[0]}), false)`];
  return [
    ...statuses(values.dataStatus),
    ...gaps(values.dataGap),
    ...excluded(statuses(values.dataQualityExclude)),
    ...excluded(gaps(values.dataGapsExclude)),
  ];
};

const DATA_QUALITY_SORT = "dataQuality";

/** `resolve` for `buildOrderBy`: asc = most missing first, ordered by gap count. */
export const dataQualitySortResolver =
  (entity: ScoredEntity, t: ScoredTable) =>
  (sort: { orderBy: string; direction: string }): SQL[] | null =>
    sort.orderBy === DATA_QUALITY_SORT
      ? [
          // A not-assessed record (null) sorts after every assessed one either way.
          sql`${gapCountSql(entity, t)} ${sql.raw(sort.direction === "asc" ? "desc" : "asc")} NULLS LAST`,
        ]
      : null;
