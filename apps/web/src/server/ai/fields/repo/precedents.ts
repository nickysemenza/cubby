/**
 * Precedents (ADR 0028 item 5): values a person set for the same field on
 * records sharing a reference-valued basis key, corrections of Cubby first.
 * A person's value is one an assignment decision holds; Cubby's own values
 * are never precedents, so one wrong answer cannot teach the next. A
 * correction is a person's value on a record where they also ruled a value
 * out.
 */
import { entityRefKey } from "@cubby/schemas/entity";
import { entityFieldByKey } from "@cubby/schemas/entity-fields";
import {
  type ShortcodeEntity,
  shortcodeEntities,
} from "@cubby/schemas/entity-manifest";
import { answerProducer } from "@cubby/schemas/field-provenance";
import { parseEntityRef } from "@cubby/schemas/identifiers";
import { getTableColumns, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import {
  decisionChannel,
  decisionKind,
} from "~/server/ai/fields/repo/provenance-keys";
import { FIELD_SUGGESTION_FEATURE } from "~/server/ai/policy/features";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  repositoryQueries,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { SHORTCODE_TABLE } from "~/server/generated/shortcode-tables.gen";
import { lookupEntityLabels } from "~/server/generic/shortcode/repo/shortcode-resolver";

/** Precedents one prompt carries. */
const PRECEDENT_LIMIT = 8;
const LINE_LIMIT = 200;
const NAME = "name";
const shortcodeEntity = z.enum(shortcodeEntities);

export const precedentSchema = z.object({
  label: z.string().nullable(),
  value: z.json(),
  corrected: z.boolean(),
});
export type Precedent = z.infer<typeof precedentSchema>;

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
const personHeldAtSql = (entity: string, field: string, id: SQL) => sql`(
  SELECT CASE WHEN d.kind = ${SET} THEN date_trunc('milliseconds', d.at) END FROM "Decision" d
  WHERE d.channel = ${ASSIGNMENT} AND d.subject = ${subjectOf(entity, id)} AND d.slot = ${field}
  ORDER BY d.at DESC, d.id DESC LIMIT 1)`;

/** A person ruled a value of `field` out on the record `id`. */
const correctedSql = (entity: string, field: string, id: SQL) => sql`EXISTS (
  SELECT 1 FROM "Decision" v
  WHERE v.channel = ${VETO} AND v.subject = ${subjectOf(entity, id)}
    AND v.field = ${field} AND v.kind = ${VETOED})`;

/** The prompt's precedent lines; `labels` names reference values. */
function precedentLines(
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

/** One sibling query supplies both interactive and background questions. */
export async function readFieldPrecedents(
  db: RepositoryQueryInput,
  entity: ShortcodeEntity,
  field: string,
  recordId: string,
): Promise<Precedent[]> {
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
  if (!parents.length) return [];
  const sameParent = sql.join(
    parents.map(
      (column) =>
        sql`t.${sql.identifier(column)} = subject.${sql.identifier(column)}`,
    ),
    sql` OR `,
  );
  const corrected = correctedSql(entity, field, sql`t.id`);
  const rows = z.array(precedentSchema).parse(
    (
      await repositoryQueries(db).execute<Precedent>(sql`
        SELECT COALESCE(to_jsonb(t)->>${NAME}, to_jsonb(t)->>${"displayLabel"}) AS label,
          to_jsonb(t)->${field} AS value,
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
  return rows;
}

export async function renderFieldPrecedents(
  db: Database,
  reference: ShortcodeEntity | null,
  rows: readonly Precedent[],
) {
  const labels = new Map<string, string>();
  if (reference) {
    const ids = [
      ...new Set(
        rows.flatMap((row) =>
          typeof row.value === "string" ? [row.value] : [],
        ),
      ),
    ];
    if (ids.length) {
      const resolved = await lookupEntityLabels(
        db,
        ids.map((id) => parseEntityRef(reference, id)),
      );
      for (const id of ids) {
        const label = resolved.get(entityRefKey(reference, id));
        if (label) labels.set(id, label);
      }
    }
  }
  return precedentLines(rows, labels);
}

export async function fieldPrecedents(
  db: Database,
  entity: ShortcodeEntity,
  field: string,
  recordId: string,
) {
  const rows = await readFieldPrecedents(db, entity, field, recordId);
  const reference = shortcodeEntity.safeParse(
    entityFieldByKey(entity, field)?.reference?.entity,
  ).data;
  return renderFieldPrecedents(db, reference ?? null, rows);
}

export type PrecedentChange = {
  productId: string;
  /** The brand a move left; the current one is read after commit. */
  priorBrandId?: string;
  /** The category decision itself changed, so it may no longer be held. */
  decided?: boolean;
};

/** Read the prior answers affected by a change in brand examples. */
export async function categoryPrecedentPeers(
  db: Database,
  changes: PrecedentChange[],
) {
  if (!changes.length) return [];
  const decided = changes.flatMap((change) =>
    change.decided ? [change.productId] : [],
  );
  const { rows } = await repositoryQueries(db).execute<{
    id: string;
  }>(sql`
          SELECT DISTINCT peer.id
          FROM jsonb_to_recordset(${JSON.stringify(changes)}::jsonb) AS change("productId" uuid, "priorBrandId" uuid)
          JOIN "Product" source ON source.id = change."productId"
          JOIN "Product" peer ON peer."brandId" IN (source."brandId", change."priorBrandId")
            AND peer.id <> source.id AND ${notDeleted("peer")}
          WHERE (source.id = ANY(${uuidArrayParam(decided)})
              OR ${personHeldAtSql("product", "categoryId", sql`source.id`)} IS NOT NULL)
            AND EXISTS (
              SELECT FROM "Answer" a
              WHERE a."recordKey" = ${"product:"} || peer.id AND a.field = ${"categoryId"}
                AND a.feature = ${FIELD_SUGGESTION_FEATURE.feature} AND a.producer = ${answerProducer.enum.model})`);
  return rows;
}
