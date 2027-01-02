import {
  dataCheck,
  dataCheckExemptible,
  type DataCheck,
  type DataQualityStatus,
  dataCheckEntity,
  dataChecksByEntity,
  dataCheckAssessed,
  dataQualityExceptionEntities,
  dataQualityScoreBand,
  dataQualityScoreBandFloor,
  type DataQualityScoreBand,
  dataQualityStatus,
  isDefectDataCheck,
  qualityScoringOptionsFor,
  type QualityScoringOptions,
  type QualityTerm,
  relatedDataQualityEntities,
  scoredEntities,
  type ScoredEntity,
} from "@cubby/schemas/data-quality";
import { entityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import { entitySchema } from "@cubby/schemas/entity-core";
import { financialTransactionStatus } from "@cubby/schemas/financial-transaction-fields";
import { getTableName, type SQL, sql } from "drizzle-orm";
import { z } from "zod";

import { historyHeldEmailSql } from "~/server/db/computed/mail-history";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { outer } from "~/server/db/helpers/related";
import { dataExceptionRecord } from "~/server/db/retained-tables";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import {
  researchDuplicateReason,
  researchDistinctReason,
  waitingQualitySql,
} from "~/server/generic/data-quality/repo/exception-reasons";
import type { ScoredTable } from "~/server/generic/data-quality/repo/registry";

import { storedEntryFor } from "./entry";
import type { PurchaseVisibility } from "./stored-registry";
import {
  heldHistoryChecks,
  storedCheckStateSql,
  storedGapCountSql,
  storedQualitySortKeySql,
  storedScoreBandSql,
  storedScoreSql,
  checklistStatesSql,
} from "./stored-sql";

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

/** The `NeedsYouQuestion.clusterKey` of an open Product or Vendor duplicate pair. */
export const RESEARCH_DUPLICATE_CLUSTER = "researchDuplicate";

/** Cluster of quiet review cards opened for inferred photo <-> purchase duplicate Products. */
export const PHOTO_PURCHASE_DUPLICATE_CLUSTER = "photoPurchaseProductDuplicate";

/** Both records of an open research duplicate pair are still live and unmerged. */
const liveQuestionRecord = (entity: SQL, id: SQL) => sql`EXISTS (
  SELECT FROM "Entity" e WHERE e.id = ${id} AND e.kind = ${entity}
    AND ${notDeleted("e")} AND e."mergedIntoId" IS NULL)`;

/** An open, live research duplicate `NeedsYouQuestion` names this record. */
export const openResearchDuplicateSql = (entity: SQL, id: SQL) => sql`EXISTS (
  SELECT FROM "NeedsYouQuestion" held
  WHERE held.status = ${"open"} AND held."clusterKey" = ${RESEARCH_DUPLICATE_CLUSTER}
    AND held."primaryEntity" = ${entity}
    AND ${id} IN (held."primaryEntityId", held."secondaryEntityId")
    AND ${liveQuestionRecord(sql`held."primaryEntity"`, sql`held."primaryEntityId"`)}
    AND ${liveQuestionRecord(sql`held."secondaryEntity"`, sql`held."secondaryEntityId"`)})`;

/** The latest identity decision between two live roots, in either orientation. */
export const currentPairDecisionSql = (
  kind: "product" | "vendor",
  left: SQL,
  right: SQL,
) => sql`
  WITH RECURSIVE aliases(root, id) AS (
    VALUES (1, ${left}::uuid), (2, ${right}::uuid)
    UNION
    SELECT aliases.root, e.id FROM aliases
    JOIN "Entity" e ON e."mergedIntoId" = aliases.id AND e.kind = ${kind}
  )
  SELECT d.kind, d.id::text FROM "Decision" d
  JOIN aliases a ON d.subject = ${kind} || ':' || a.id::text
  JOIN aliases b ON d.slot = ${kind} || ':' || b.id::text AND a.root <> b.root
  WHERE d.channel = ${"identity"} ORDER BY d.at DESC, d.id DESC LIMIT 1
`;

const changedAuditFields = (fields: SQL) => sql`EXISTS (
  SELECT FROM jsonb_each(change.changes) AS field(key, value)
  WHERE field.key IN (SELECT unnest(${fields}))
    AND field.value->'from' IS DISTINCT FROM field.value->'to'
)`;

export const checksOf = (entity: ScoredEntity): readonly DataCheck[] =>
  dataChecksByEntity[entity].options;

const state = (name: z.infer<typeof entityQualityCheckState>) =>
  sqlEnumConstant(entityQualityCheckState, name);

const productEntity = sqlEnumConstant(entitySchema, entitySchema.enum.product);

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
export const currentQualityException = (visible?: PurchaseVisibility) => {
  const entityId = outer(dataExceptionRecord.entityId);
  const updatedAt = outer(dataExceptionRecord.updatedAt);
  // An optional batch Member session Run (`clientKey IS NULL`) suppresses its own writes until it completes or ends.
  const ownWrite = (at: SQL, writer: SQL) => sql`EXISTS (
    SELECT FROM "AuditLog" park
    JOIN "Run" assignment_run ON assignment_run.id =
      coalesce((park.changes #>> '{researchAssignment,to}')::uuid, park."runId")
    LEFT JOIN "RunOperation" assignment ON assignment."runId" = assignment_run.id
      AND assignment.kind = 'member_session_assignment'
      AND assignment.result->>'entityId' = ${entityId}::text
      AND assignment."startedAt" <= park."createdAt"
    WHERE ${notDeleted("assignment_run")}
      AND assignment_run.purpose = 'member_session'
      AND assignment_run."clientKey" IS NULL
      AND park."entityId" = ${entityId} AND park."createdAt" = ${updatedAt}
      AND park."runId" = ${writer} AND park.changes ? 'dataExceptions'
      AND (
        (assignment."completedAt" IS NULL AND assignment_run."endedAt" IS NULL)
        OR ${at} <= least(assignment."completedAt", assignment_run."endedAt")
      ))`;
  const recordEvidence = (
    row: string,
    fields: readonly string[],
  ) => sql`NOT EXISTS (SELECT FROM "AuditLog" own
      WHERE own."entityId" = ${entityId} AND own."createdAt" = ${sql.identifier(row)}."createdAt"
        AND own.changes ?| ${textArrayParam(fields)}
        AND ${ownWrite(sql`own."createdAt"`, sql`own."runId"`)})`;
  // A "never issued" answer belongs to one identity. Keep the receipt for
  // history if a later correction removes the identifier that disproved it.
  const absenceStillCurrent = sql`NOT EXISTS (
    SELECT FROM "AuditLog" change
    WHERE change."entityId" = ${entityId}
      AND change."entityKind" = ${outer(dataExceptionRecord.entityKind)}
      AND change."createdAt" > ${updatedAt}
      AND ${changedAuditFields(sql`CASE ${outer(dataExceptionRecord.check)}
        WHEN ${dataCheck.enum.product_external_id} THEN ${textArrayParam(["brandId", "model", "externalIds"])}
        WHEN ${dataCheck.enum.product_unpurchased} THEN ${textArrayParam(["acquisitionOrigin", "brandId", "model"])}
        WHEN ${dataCheck.enum.order_id} THEN ${textArrayParam(["vendorId", "vendorAccountId", "orderId"])}
        WHEN ${dataCheck.enum.stated_total} THEN ${textArrayParam(["vendorId", "vendorAccountId", "orderId", "statedTotal"])}
        WHEN ${dataCheck.enum.ledger_transfer_transaction} THEN ${textArrayParam(["amount", "fromPartyId", "toPartyId", "date", "evidenceTransactionIds"])}
        ELSE ARRAY[]::text[] END`)}
  )
  -- includes-deleted: an identifier withdrawn later still disproves never issued
  AND NOT EXISTS (
    SELECT FROM "EntityExternalId" evidence
    WHERE ${outer(dataExceptionRecord.check)} = ${dataCheck.enum.product_external_id}
      AND evidence."entityId" = ${entityId} AND evidence."createdAt" > ${updatedAt}
  )
  -- includes-deleted: a removed acquisition calls for fresh confirmation
  AND NOT EXISTS (
    SELECT FROM "Expense" line WHERE ${outer(dataExceptionRecord.check)}=${dataCheck.enum.product_unpurchased}
      AND ${visible ? sql`${visible.expense(sql`line."purchaseId"`, sql`line."bookingTransactionCode"`)} AND` : sql``} line."productId"=${entityId} AND line."createdAt" > ${updatedAt}
  )
  -- includes-deleted: an unlinked purchase supersedes the original absence assertion
  AND NOT EXISTS (
    SELECT FROM "EntityLink" link WHERE ${outer(dataExceptionRecord.check)}=${dataCheck.enum.product_unpurchased}
      AND ${visible ? sql`${visible.includes(sql`link."fromEntityId"`)} AND` : sql``} link.kind=${"purchaseProduct"} AND ${entityId} IN (link."fromEntityId",link."toEntityId")
      AND link."createdAt" > ${updatedAt}
  )
  -- includes-deleted: a withdrawn bank record requires fresh transfer review
  AND NOT EXISTS (
    SELECT FROM "FinancialTransaction" charge WHERE ${outer(dataExceptionRecord.check)}=${dataCheck.enum.ledger_transfer_transaction}
      AND charge."ledgerTransferId"=${entityId} AND charge."createdAt" > ${updatedAt}
      AND charge.status <> ${financialTransactionStatus.enum.void}
  )`;
  // This predicate only interpolates code-owned constants and SQL identifiers.
  return sql<boolean>`CASE WHEN ${outer(dataExceptionRecord.reason)} = ${researchDistinctReason} THEN EXISTS (
      WITH RECURSIVE endpoints(side, id, merged_into) AS (
        SELECT endpoint.side, e.id, e."mergedIntoId"
        FROM "Decision" answer
        CROSS JOIN LATERAL (VALUES (1, answer.subject), (2, answer.slot)) endpoint(side, ref)
        JOIN "Entity" e ON e.kind = ${productEntity} AND e.id = CASE
          WHEN split_part(endpoint.ref, ':', 1) = ${productEntity}
            AND pg_input_is_valid(split_part(endpoint.ref, ':', 2), 'uuid')
            AND split_part(endpoint.ref, ':', 3) = ''
          THEN split_part(endpoint.ref, ':', 2)::uuid END
        WHERE answer.id = CASE WHEN pg_input_is_valid(split_part(${outer(dataExceptionRecord.note)}, 'Decision ', 2), 'uuid')
          THEN split_part(${outer(dataExceptionRecord.note)}, 'Decision ', 2)::uuid END
          AND answer.kind = ${"distinct"} AND answer.channel = ${"identity"}
        UNION
        SELECT endpoints.side, e.id, e."mergedIntoId"
        FROM endpoints JOIN "Entity" e ON e.id = endpoints.merged_into AND e.kind = ${productEntity}
      )
      SELECT FROM endpoints owner
      JOIN endpoints other ON other.side <> owner.side AND other.merged_into IS NULL
      JOIN "Product" peer ON peer.id = other.id AND ${notDeleted("peer")}
      JOIN LATERAL (${currentPairDecisionSql("product", entityId, sql`peer.id`)}) latest ON true
      WHERE owner.id = ${entityId} AND owner.merged_into IS NULL AND peer.id <> owner.id
        AND latest.kind = ${"distinct"}
        AND latest.id = split_part(${outer(dataExceptionRecord.note)}, 'Decision ', 2)
        AND NOT EXISTS (SELECT FROM "AuditLog" change
          WHERE change."entityId" IN (${entityId}, peer.id) AND change."createdAt" > ${updatedAt}
            AND ${changedAuditFields(textArrayParam(["name", "brandId", "model", "externalIds"]))})
    ) WHEN ${outer(dataExceptionRecord.reason)} = ${researchDuplicateReason}
        THEN ${openResearchDuplicateSql(outer(dataExceptionRecord.entityKind), outer(dataExceptionRecord.entityId))}
        WHEN ${outer(dataExceptionRecord.reason)} = ${"not_issued"} THEN ${absenceStillCurrent}
        WHEN ${waitingQualitySql(sql`"DataException"`)} THEN NOT (
          EXISTS (SELECT FROM "AuditLog" change
            WHERE change."entityKind" = ${outer(dataExceptionRecord.entityKind)}
              AND change."entityId" = ${outer(dataExceptionRecord.entityId)}
              AND change."createdAt" > ${outer(dataExceptionRecord.updatedAt)}
              AND change.provenance IS NULL
              AND NOT ${ownWrite(sql`change."createdAt"`, sql`change."runId"`)}
              AND (${changedAuditFields(sql`${textArrayParam(["name", "description", "notes", "aliases"])} || CASE ${outer(dataExceptionRecord.check)}
                  WHEN ${"product_brand"} THEN ${textArrayParam(["brandId", "model", "externalIds"])}
                  WHEN ${"product_external_id"} THEN ${textArrayParam(["brandId", "model", "externalIds"])}
                  WHEN ${"product_category"} THEN ${textArrayParam(["categoryId", "model", "externalIds"])}
                  WHEN ${"product_image"} THEN ${textArrayParam(["brandId", "model", "externalIds", "imageOrder"])}
                  WHEN ${"vendor_website"} THEN ${textArrayParam(["kind", "website"])}
                  WHEN ${"vendor_logo"} THEN ${textArrayParam(["kind", "website", "logoImageId"])}
                  ELSE ${textArrayParam(["model", "brandId", "vendorId", "orderId", "website", "externalIds"])}
                END`)}))
          OR EXISTS (SELECT FROM "EntityAttachment" evidence
            WHERE evidence."entityId" = ${outer(dataExceptionRecord.entityId)}
              AND evidence."createdAt" > ${outer(dataExceptionRecord.updatedAt)}
              AND ${notDeleted("evidence")} AND ${recordEvidence("evidence", ["images", "imageOrder", "logoImageId"])})
          OR EXISTS (SELECT FROM "EntityExternalId" evidence
            WHERE evidence."entityId" = ${outer(dataExceptionRecord.entityId)}
              AND evidence."createdAt" > ${outer(dataExceptionRecord.updatedAt)}
              AND ${notDeleted("evidence")} AND ${recordEvidence("evidence", ["externalIds"])})
          OR EXISTS (SELECT FROM "Expense" line
            WHERE ${visible ? sql`${visible.expense(sql`line."purchaseId"`, sql`line."bookingTransactionCode"`)} AND` : sql``} line."productId" = ${outer(dataExceptionRecord.entityId)}
              AND line."createdAt" > ${outer(dataExceptionRecord.updatedAt)}
              AND ${notDeleted("line")})
          OR EXISTS (SELECT FROM "Purchase" source
            WHERE ${visible ? sql`${visible.includes(sql`source.id`)} AND` : sql``} source."vendorId" = ${outer(dataExceptionRecord.entityId)}
              AND ${notDeleted("source")}
              AND (source."createdAt" > ${outer(dataExceptionRecord.updatedAt)}
                OR EXISTS (SELECT FROM "AuditLog" change
                  WHERE change."entityKind" = ${"purchase"} AND change."entityId" = source.id
                    AND change."createdAt" > ${outer(dataExceptionRecord.updatedAt)}
                    AND change.changes ? 'vendorId')))
          OR EXISTS (SELECT FROM "EntityLink" source
            WHERE ${outer(dataExceptionRecord.entityId)} IN (source."fromEntityId", source."toEntityId")
              AND ${visible ? sql`${visible.includes(sql`source."fromEntityId"`)} AND` : sql``} source.kind = ${"purchaseProduct"}
              AND source."createdAt" > ${outer(dataExceptionRecord.updatedAt)}
              AND ${notDeleted("source")})
        ) ELSE true END`.inlineParams();
};

/** Catalog Research is decided from the current record and evidence. */
export function liveQualityGap(
  entity: ScoredEntity,
  check: DataCheck,
  t: ScoredTable,
  visible?: PurchaseVisibility,
) {
  const predicate = storedEntryFor(entity).liveChecks?.(t, visible)[check];
  if (!predicate) return undefined;
  return group(
    sql`${predicate} = ${state("gap")} AND NOT ${liveWaiver(entity, check, t, visible)}`,
  );
}

export function liveWaiver(
  entity: ScoredEntity,
  check: DataCheck,
  t: ScoredTable,
  visible?: PurchaseVisibility,
) {
  if (!dataCheckExemptible[check]) return sql`false`;
  return sql`EXISTS (
    SELECT FROM ${dataExceptionRecord}
    WHERE ${dataExceptionRecord.entityId} = ${outer(t.id)}
      AND ${dataExceptionRecord.entityKind} = ${entity}
      AND ${dataExceptionRecord.check} = ${check}
      AND ${currentQualityException(visible)}
  )`;
}

/**
 * Semi-join against the published gap snapshot so PostgreSQL can drive gap
 * filters and Problem counts from `QualitySnapshot_gap_checks_gin_idx`
 * instead of scanning every row of the owning table.
 */
const storedGapCondition = (
  entity: ScoredEntity,
  check: DataCheck,
  t: ScoredTable,
): SQL => {
  const probe = JSON.stringify({ [check]: entityQualityCheckState.enum.gap });
  const rawGap = sql`EXISTS (
    SELECT 1 FROM "QualitySnapshot" dq
    WHERE dq.kind = ${entity} AND dq."rulesVersion" = ${storedEntryFor(entity).rulesVersion}
      AND dq."entityId" = ${t.id}
      AND jsonb_path_exists(dq.checks, '$.* ? (@ == "gap")')
      AND dq.checks @> ${probe}::jsonb
  )`;
  if (entity === "email" && heldHistoryChecks.some((held) => held === check)) {
    return group(
      sql`${rawGap} AND NOT ${historyHeldEmailSql(getTableName(t))}`,
    );
  }
  return group(rawGap);
};

/** Prefer the catalog Research check; other checks use their published state. */
export const gapCondition = (
  entity: ScoredEntity,
  check: DataCheck,
  t: ScoredTable = storedEntryFor(entity).table,
): SQL =>
  liveQualityGap(entity, check, t) ?? storedGapCondition(entity, check, t);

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
export const statusFromStates = (
  terms: readonly StateTerm[],
  options: QualityScoringOptions = {},
): SQL => {
  const any = (
    pick: (term: StateTerm) => boolean,
    state: QualityTerm["state"],
  ) =>
    orGroup(
      terms.filter(pick).map((term) => sql`${term.state} = ${code(state)}`),
    );
  if (options.problemOnly) {
    const applicableDefect = orGroup(
      terms
        .filter((term) => term.defect)
        .map((term) => sql`${term.state} <> ${code("not_applicable")}`),
    );
    const requiredSatisfied = options.requiredPassCheck
      ? orGroup(
          terms
            .filter((term) => term.check === options.requiredPassCheck)
            .map((term) => sql`${term.state} = ${code("satisfied")}`),
        )
      : null;
    return group(sql`CASE
  WHEN ${any((term) => term.defect, "gap")} THEN ${sqlEnumConstant(dataQualityStatus, "defect")}
  WHEN ${any(() => true, "gap")} THEN ${sqlEnumConstant(dataQualityStatus, "needs_data")}${
    requiredSatisfied
      ? sql`
  WHEN NOT ${requiredSatisfied} THEN ${sqlEnumConstant(dataQualityStatus, "not_assessed")}`
      : sql``
  }
  WHEN NOT ${applicableDefect} THEN ${sqlEnumConstant(dataQualityStatus, "not_assessed")}
  WHEN ${any(() => true, "excepted")} THEN ${sqlEnumConstant(dataQualityStatus, "complete_with_exceptions")}
  ELSE ${sqlEnumConstant(dataQualityStatus, "complete")} END`);
  }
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

/** The exact `dataQuality.score` a row displays; null when unassessed. */
export const scoreSql = (
  entity: ScoredEntity,
  t: ScoredTable = storedEntryFor(entity).table,
): SQL => group(storedScoreSql(entity, t));

/** `qualityScoreBand` in SQL, one snapshot read per row; null unscored. */
export const scoreBandSql = (
  entity: ScoredEntity,
  t: ScoredTable = storedEntryFor(entity).table,
): SQL => group(storedScoreBandSql(entity, t, dataQualityScoreBandFloor));

/**
 * The row is in any of `bands` (a defect outranks the score's band). Many
 * bands still read the snapshot once: `band = ANY(...)`.
 */
export const scoreBandCondition = (
  entity: ScoredEntity,
  bands: DataQualityScoreBand | readonly DataQualityScoreBand[],
  t: ScoredTable = storedEntryFor(entity).table,
): SQL => {
  const picked = typeof bands === "string" ? [bands] : bands;
  return group(
    sql`${scoreBandSql(entity, t)} = ANY(${textArrayParam(picked)})`,
  );
};

/**
 * Authoritative pill tone; a defect cannot be inferred from a gap count.
 * Reads `QualitySnapshot` once per row via a single correlated PK lookup
 * instead of probing once per check per CASE clause.
 */
export const statusSql = (
  entity: ScoredEntity,
  t: ScoredTable = storedEntryFor(entity).table,
): SQL => {
  const visibleChecks = checklistStatesSql(entity, t);
  const statusExpr = statusFromStates(
    checksOf(entity).map((check) => ({
      check,
      assessed: dataCheckAssessed[check],
      defect: isDefectDataCheck(check),
      state: sql`CASE v.checks->>${check}
      WHEN ${state("pass")} THEN ${code("satisfied")} WHEN ${state("gap")} THEN ${code("gap")}
      WHEN ${state("waived")} THEN ${code("excepted")} ELSE ${code("not_applicable")} END`,
    })),
    qualityScoringOptionsFor(entity),
  );
  return group(sql`COALESCE(
    (SELECT ${statusExpr}
     FROM "QualitySnapshot" dq,
     LATERAL (SELECT ${visibleChecks} AS checks) v
     WHERE dq."entityId" = ${t.id} AND dq.kind = ${entity} AND dq."rulesVersion" = ${storedEntryFor(entity).rulesVersion}),
    ${sqlEnumConstant(dataQualityStatus, "not_assessed")}
  )`);
};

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
  const scoredTarget = scoredEntities.find((kind) => kind === target);
  if (!scoredTarget)
    throw new Error(`${entity} does not roll up ${target} list quality.`);
  const link = storedEntryFor(entity).related?.[scoredTarget];
  if (!link || link.detailOnly)
    throw new Error(`${entity} does not roll up ${scoredTarget} list quality.`);
  const probe = JSON.stringify({ [check]: entityQualityCheckState.enum.gap });
  return group(sql`EXISTS (
    SELECT 1 FROM (${link.pairs((ownerId) => sql`${ownerId} = ${t.id}`)}) pairs
    JOIN "QualitySnapshot" dq ON dq."entityId" = pairs."relatedId" AND dq.kind = ${scoredTarget} AND dq."rulesVersion" = ${storedEntryFor(scoredTarget).rulesVersion}
    WHERE jsonb_path_exists(dq.checks, '$.* ? (@ == "gap")')
      AND dq.checks @> ${probe}::jsonb
  )`);
};

const oneOrManyList = <T extends z.ZodType<string>>(schema: T) =>
  z
    .union([schema, z.array(schema)])
    .optional()
    .transform((value) => (value === undefined ? [] : [value].flat()));

// `dataQualityExclude` / `dataGapsExclude` are the filters' generated
// Exclude keys (named for their column ids).
const dataQualityFilterValues = z
  .object({
    dataStatus: oneOrManyList(dataQualityStatus),
    dataGap: oneOrManyList(z.string()),
    dataQualityExclude: oneOrManyList(dataQualityStatus),
    dataGapsExclude: oneOrManyList(z.string()),
    dataScoreBand: oneOrManyList(dataQualityScoreBand),
    dataScoreExclude: oneOrManyList(dataQualityScoreBand),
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
      : picked.length === 1
        ? [statusCondition(entity, picked[0]!, t)]
        : [
            group(
              sql`${statusSql(entity, t)} = ANY(${textArrayParam(picked)})`,
            ),
          ];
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
  const bands = (picked: readonly DataQualityScoreBand[]) =>
    picked.length === 0 ? [] : [scoreBandCondition(entity, picked, t)];
  // Exclude negates the include predicate; an unassessed row stays.
  const excluded = (include: SQL[]) =>
    include.length === 0 ? [] : [sql`NOT COALESCE((${include[0]}), false)`];
  return [
    ...statuses(values.dataStatus),
    ...gaps(values.dataGap),
    ...excluded(statuses(values.dataQualityExclude)),
    ...excluded(gaps(values.dataGapsExclude)),
    ...bands(values.dataScoreBand),
    ...excluded(bands(values.dataScoreExclude)),
  ];
};

const DATA_QUALITY_SORT = "dataQuality";

/**
 * `resolve` for `buildOrderBy`. asc is the worklist: unresolved defects
 * first, then the lowest numeric score (50/100 before 85/100). desc is the
 * best records first, 100 down to 0. A not-assessed record (null score)
 * sorts after every assessed one either way.
 */
export const dataQualitySortResolver =
  (entity: ScoredEntity, t: ScoredTable) =>
  (sort: { orderBy: string; direction: string }): SQL[] | null => {
    if (sort.orderBy !== DATA_QUALITY_SORT) return null;
    const direction = sort.direction === "asc" ? "asc" : "desc";
    // One snapshot read per row folds defect rank and score into one key.
    return [
      sql`${qualitySortKeySql(entity, t, direction)} ${sql.raw(direction)} NULLS LAST`,
    ];
  };

/** The single `ORDER BY dataQuality` key; see `storedQualitySortKeySql`. */
export const qualitySortKeySql = (
  entity: ScoredEntity,
  t: ScoredTable,
  direction: "asc" | "desc",
): SQL => group(storedQualitySortKeySql(entity, t, direction));
