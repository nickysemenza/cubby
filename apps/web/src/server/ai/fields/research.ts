/**
 * A Member session's researched answer for one field (ADR 0031). It is a
 * field Answer under its own identity, never the decision model's: the input
 * is the field's basis as stored when the session recorded it, so research
 * that adds evidence (a sourced note) is a new question, and a later basis
 * change retires it. The `fields` reconciler reads it before asking the
 * decision model and applies it under the same rules (ADR 0028); it is
 * Cubby's value, never a member's decision. Recording it gives up Cubby's own
 * queued or unknown Asks for that field, which nothing reads any more.
 */
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import { fieldResearchSource } from "@cubby/schemas/field-authority";
import { getTableColumns, sql } from "drizzle-orm";
import { z } from "zod";

import {
  FIELD_RESEARCH_FEATURE,
  fieldAnswer,
} from "~/server/ai/fields/repo/field-answer";
import { fieldJson } from "~/server/ai/policy/field-rules";
import {
  effectiveSourceSql,
  inheritedFieldOfColumn,
} from "~/server/db/computed/effective-field";
import type { Database } from "~/server/db/database";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { defineAsk } from "~/server/kernel/declare";

import type { EntityFieldsPlan, FieldPlan, FieldsRow } from "./repo/plan";

const fieldResearchInput = z.object({
  entity: z.string(),
  field: z.string(),
  recordId: z.uuid(),
  /** The field's basis columns as stored, without the field itself. */
  row: z.record(z.string(), z.json()),
});
type FieldResearchInput = z.infer<typeof fieldResearchInput>;

const fieldResearchAnswer = fieldAnswer.extend({
  sources: z.array(fieldResearchSource).min(1).max(10),
});
export type FieldResearchAnswer = z.infer<typeof fieldResearchAnswer>;

/** Answered only by a Member session, through `field_authority.research`. */
export const fieldResearchAsk = defineAsk({
  feature: FIELD_RESEARCH_FEATURE,
  producer: "model",
  promptVersion: "1",
  input: fieldResearchInput,
  output: fieldResearchAnswer,
  label: "A member session's research",
});

/** The research question for a field over the record's current basis. */
export const fieldResearchQuestion = (
  entity: ShortcodeEntity,
  recordId: string,
  field: FieldPlan,
  row: FieldsRow,
): FieldResearchInput => ({
  entity,
  field: field.key,
  recordId,
  row: Object.fromEntries(
    field.basis
      .filter((key) => key !== field.key)
      .map((key) => [key, fieldJson(row[key])]),
  ),
});

/** The fill fields an inheritance chain can decide. */
export function inheritedFillFields(plan: EntityFieldsPlan): FieldPlan[] {
  const columns = getTableColumns(plan.table);
  return plan.fields.filter((field) => {
    const column = columns[field.key];
    return Boolean(
      field.mode === "fill" &&
      column &&
      inheritedFieldOfColumn(plan.entity, column.name),
    );
  });
}

/**
 * Per record, the fill fields whose value another record decides through the
 * field's `resolution.inherit` chain (`effectiveSourceSql`): research never
 * overrides an inherited value, when recorded or when applied.
 */
export async function loadInheritedFields(
  db: Database,
  plan: EntityFieldsPlan,
  ids: readonly string[],
): Promise<Map<string, Set<string>>> {
  const inherited = new Map<string, Set<string>>();
  const fields = inheritedFillFields(plan);
  if (!fields.length || !ids.length) return inherited;
  const rows = await repositoryQueries(db).execute<{
    id: string;
    field: string;
  }>(
    sql.join(
      fields.map(
        (
          field,
        ) => sql`SELECT ${plan.table.id}::text AS id, ${field.key}::text AS field
        FROM ${plan.table} WHERE ${plan.table.id} = ANY(${uuidArrayParam(ids)})
          AND coalesce((${effectiveSourceSql(plan.entity, field.key)}->>'position')::int, 0) > 0`,
      ),
      sql` UNION ALL `,
    ),
  );
  for (const row of rows.rows)
    inherited.set(row.id, (inherited.get(row.id) ?? new Set()).add(row.field));
  return inherited;
}
