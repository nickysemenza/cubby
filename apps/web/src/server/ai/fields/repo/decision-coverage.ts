/**
 * How far saved answers cover each field of the Decisions catalog: one
 * set-based read over live records, their newest field prediction and the
 * decisions in force.
 */
import { suggestFieldKeys } from "@cubby/schemas/entity-fields";
import { answerProducer } from "@cubby/schemas/field-provenance";
import { sql } from "drizzle-orm";
import { z } from "zod";

import {
  decisionChannel,
  decisionKind,
} from "~/server/ai/fields/repo/provenance-keys";
import { FIELD_SUGGESTION_FEATURE } from "~/server/ai/policy/features";
import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sqlEnumConstant } from "~/server/db/sql-enum";

import { fieldPlan, type FieldsRow } from "./plan";

const ASSIGNMENT = sqlEnumConstant(decisionChannel, "assignment");
const SET = sqlEnumConstant(decisionKind, "set");
const MODEL = sqlEnumConstant(answerProducer, "model");

const coverageRow = z.object({
  /** The catalog key, `entity.field`. */
  key: z.string(),
  /** Live records of the entity: `suggested + abstained + tbd`. */
  total: z.number().int(),
  /** Records whose newest saved answer picks a value. */
  suggested: z.number().int(),
  /**
   * Records whose assignment in force names a saved answer. Null when none
   * does: accepting a reviewed suggestion is an ordinary edit that records no
   * link, so a zero would claim nobody accepts.
   */
  accepted: z.number().int().nullable(),
  /** Not measured here. */
  redundant: z.number().int().nullable(),
  /** Newest saved answers, abstentions included, from another prompt version. */
  stale: z.number().int().nullable(),
  /** Records with no saved answer. */
  tbd: z.number().int(),
  /** Records whose newest saved answer picks no value. */
  abstained: z.number().int(),
});
type DecisionCoverage = z.infer<typeof coverageRow>;

/**
 * Coverage of every catalog field, in catalog order. Only field predictions
 * count: a Member session's research and interactive suggestions are not the
 * catalog decision's saved answers.
 */
export async function readDecisionCoverage(
  db: Database,
): Promise<DecisionCoverage[]> {
  const slots = suggestFieldKeys.map((key, ord) => {
    const [entity = "", field = ""] = key.split(".");
    const undecided = fieldPlan(entity, field)?.field.undecided ?? null;
    return { ord, key, entity, field, undecided };
  });
  const entities = slots.map((slot) => slot.entity);
  const fields = slots.map((slot) => slot.field);
  const { feature, promptVersion } = FIELD_SUGGESTION_FEATURE;
  const { rows } = await repositoryQueries(db).execute<FieldsRow>(sql`
    WITH slot AS (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(slots)}::jsonb)
        AS s(ord int, key text, entity text, field text, undecided text)
    ), live AS (
      SELECT e.kind, count(*)::int AS total FROM "Entity" e
      WHERE e.kind = ANY(${textArrayParam(entities)}) AND ${notDeleted("e")}
      GROUP BY e.kind
    ), latest AS (
      SELECT DISTINCT ON (a."recordKey", a.field)
        a."recordKey", a.field, a."promptVersion", a.output->'proposal'->'value' AS value
      FROM "Answer" a
      WHERE a.feature = ${feature} AND a.producer = ${MODEL}
        AND a."recordKey" IS NOT NULL AND a.field = ANY(${textArrayParam(fields)})
      ORDER BY a."recordKey", a.field, a."createdAt" DESC, a."inputHash" DESC
    ), answered AS (
      SELECT slot.key, count(*)::int AS answers,
        count(*) FILTER (WHERE CASE jsonb_typeof(latest.value)
          WHEN 'string' THEN btrim(latest.value #>> '{}') NOT IN ('', coalesce(slot.undecided, ''))
          WHEN 'array' THEN jsonb_array_length(latest.value) > 0
          ELSE false END)::int AS suggested,
        count(*) FILTER (WHERE latest."promptVersion" <> ${promptVersion})::int AS stale
      FROM latest
      JOIN "Entity" e ON latest."recordKey" = e.kind || ':' || e.id
        AND e.kind = ANY(${textArrayParam(entities)}) AND ${notDeleted("e")}
      JOIN slot ON slot.entity = e.kind AND slot.field = latest.field
      GROUP BY slot.key
    ), linked AS (
      SELECT slot.key, count(*)::int AS accepted
      FROM slot
      JOIN "DecisionCurrentState" d ON d."subjectType" = slot.entity
        AND d.channel = ${ASSIGNMENT} AND d.slot = slot.field AND d.kind = ${SET}
        AND d."proposalHash" IS NOT NULL
      JOIN "Answer" a ON a."inputHash" = d."proposalHash"
        AND a."recordKey" = d.subject AND a.field = d.slot
        AND a.feature = ${feature} AND a.producer = ${MODEL}
      JOIN "Entity" e ON d.subject = e.kind || ':' || e.id
        AND e.kind = slot.entity AND ${notDeleted("e")}
      GROUP BY slot.key
    )
    SELECT slot.key, coalesce(live.total, 0) AS total,
      coalesce(answered.suggested, 0) AS suggested,
      linked.accepted, NULL::int AS redundant,
      coalesce(answered.stale, 0) AS stale,
      coalesce(live.total, 0) - coalesce(answered.answers, 0) AS tbd,
      coalesce(answered.answers - answered.suggested, 0) AS abstained
    FROM slot
    LEFT JOIN live ON live.kind = slot.entity
    LEFT JOIN answered ON answered.key = slot.key
    LEFT JOIN linked ON linked.key = slot.key
    ORDER BY slot.ord`);
  return z.array(coverageRow).parse(rows);
}
