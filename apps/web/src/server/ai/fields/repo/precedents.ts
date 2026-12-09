/**
 * Precedents (ADR 0028 item 5): values a person set for the same field on
 * records sharing a reference-valued basis key, corrections of Cubby first.
 * A person's value is one an assignment decision holds; Cubby's own values
 * are never precedents, so one wrong answer cannot teach the next. A
 * correction is a person's value on a record where they also ruled a value
 * out.
 */
import { entityFieldByKey } from "@cubby/schemas/entity-fields";
import {
  type ShortcodeEntity,
  shortcodeEntities,
} from "@cubby/schemas/entity-manifest";
import { getTableColumns, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import {
  decisionChannel,
  decisionKind,
} from "~/server/ai/fields/repo/provenance-keys";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { SHORTCODE_TABLE } from "~/server/generated/shortcode-tables.gen";

/** Precedents one prompt carries. */
export const PRECEDENT_LIMIT = 8;
const LINE_LIMIT = 200;
const NAME = "name";
const shortcodeEntity = z.enum(shortcodeEntities);

export const precedentSchema = z.object({
  label: z.string().nullable(),
  value: z.json(),
  corrected: z.boolean(),
});
export type Precedent = z.infer<typeof precedentSchema>;

const precedentRow = z.object({
  label: z.string().nullable(),
  value: z.json(),
  valueLabel: z.string().nullable(),
  corrected: z.boolean(),
});

const ASSIGNMENT = sqlEnumConstant(decisionChannel, "assignment");
const VETO = sqlEnumConstant(decisionChannel, "veto");
const SET = sqlEnumConstant(decisionKind, "set");
const VETOED = sqlEnumConstant(decisionKind, "veto");

const subjectOf = (entity: string, id: SQL) =>
  sql`${`${entity}:`} || ${id}::text`;

/**
 * When a person set the value the record `id` holds for `field`: the time of
 * its newest assignment when that is `set`, else null. Precedents rank by it,
 * never by the record's `updatedAt`, so an unrelated write to a record (its
 * notes) cannot reorder every sibling's precedents and change their questions.
 */
export const personHeldAtSql = (entity: string, field: string, id: SQL) => sql`(
  SELECT CASE WHEN d.kind = ${SET} THEN date_trunc('milliseconds', d.at) END FROM "Decision" d
  WHERE d.channel = ${ASSIGNMENT} AND d.subject = ${subjectOf(entity, id)} AND d.slot = ${field}
  ORDER BY d.at DESC, d.id DESC LIMIT 1)`;

/** A person ruled a value of `field` out on the record `id`. */
export const correctedSql = (
  entity: string,
  field: string,
  id: SQL,
) => sql`EXISTS (
  SELECT 1 FROM "Decision" v
  WHERE v.channel = ${VETO} AND v.subject = ${subjectOf(entity, id)}
    AND v.field = ${field} AND v.kind = ${VETOED})`;

/** The prompt's precedent lines; `labels` names reference values. */
export function precedentLines(
  precedents: readonly Precedent[],
  labels: ReadonlyMap<string, string>,
): string | null {
  if (!precedents.length) return null;
  return precedents
    .map((precedent) => {
      const raw =
        typeof precedent.value === "string"
          ? precedent.value
          : JSON.stringify(precedent.value);
      const value = labels.get(raw) ?? raw;
      const line = `- ${precedent.label ?? "Unnamed record"} -> ${value}${precedent.corrected ? " (a person corrected Cubby here)" : ""}`;
      return line.slice(0, LINE_LIMIT);
    })
    .join("\n");
}

/**
 * A saved record's precedent lines for an in-line question (an edit form's
 * saved record); the `fields` scope loads the same precedents through its
 * keyed reads. Records sharing one of the field's reference-valued basis
 * keys (its parents, such as a Product's brand) supply them.
 */
export async function fieldPrecedents(
  db: Database,
  entity: ShortcodeEntity,
  field: string,
  recordId: string,
): Promise<string | null> {
  const model = entityFieldByKey(entity, field);
  const basis = model?.control?.suggest?.basis ?? [];
  const table = SHORTCODE_TABLE[entity];
  const columns = getTableColumns(table);
  // Parents are reference-valued basis keys stored as real columns, so the
  // sibling join uses their indexes.
  const parents = basis.flatMap((key) => {
    const column = Object.entries(columns).find(([name]) => name === key)?.[1];
    return entityFieldByKey(entity, key)?.reference && column
      ? [column.name]
      : [];
  });
  if (!model || !parents.length) return null;
  const referenced = shortcodeEntity.safeParse(model.reference?.entity).data;
  const referenceTable = referenced ? SHORTCODE_TABLE[referenced] : null;
  const valueLabel = referenceTable
    ? sql`(SELECT to_jsonb(r)->>${NAME} FROM ${referenceTable} r WHERE r.id::text = to_jsonb(t)->>${field})`
    : sql`NULL::text`;
  const sameParent = sql.join(
    parents.map(
      (column) =>
        sql`t.${sql.identifier(column)} = subject.${sql.identifier(column)}`,
    ),
    sql` OR `,
  );
  const corrected = correctedSql(entity, field, sql`t.id`);
  const rows = z.array(precedentRow).parse(
    (
      await getDb(db).execute<z.input<typeof precedentRow>>(sql`
        SELECT COALESCE(to_jsonb(t)->>${NAME}, to_jsonb(t)->>${"displayLabel"}) AS label,
          to_jsonb(t)->${field} AS value, ${valueLabel} AS "valueLabel",
          ${corrected} AS corrected
        FROM ${table} subject
        JOIN ${table} t ON t.id <> subject.id AND (${sameParent})
        WHERE subject.id = ${recordId}::uuid
          AND to_jsonb(t)->${field} IS NOT NULL
          AND to_jsonb(t)->>${field} <> ''
          AND to_jsonb(t)->>${"deletedAt"} IS NULL
          AND ${personHeldAtSql(entity, field, sql`t.id`)} IS NOT NULL
        ORDER BY ${corrected} DESC, ${personHeldAtSql(entity, field, sql`t.id`)} DESC, t.id
        LIMIT ${PRECEDENT_LIMIT}
      `)
    ).rows,
  );
  const labels = new Map(
    rows.flatMap((row) =>
      row.valueLabel && typeof row.value === "string"
        ? [[row.value, row.valueLabel] as const]
        : [],
    ),
  );
  return precedentLines(rows, labels);
}
