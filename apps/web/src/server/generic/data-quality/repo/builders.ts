import {
  dataChecksByEntity,
  type ScoredEntity,
} from "@cubby/schemas/data-quality";
import type { EntityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import { and, sql, type SQL } from "drizzle-orm";
import type { PgTable, SelectedFields, AnyPgColumn } from "drizzle-orm/pg-core";

import { hasText } from "~/lib/text-whitespace";
import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { needsYouQuestionStatus } from "~/server/db/tables/needs-you";
import { entityDisplayImagePresenceSql } from "~/server/entity-kernel/repo/entity-display-image";

type CheckState = Exclude<EntityQualityCheckState, "waived">;
export type QualityCheck<Record> = (record: Record) => CheckState;

/** Shared predicates consume a batch-loaded record and never perform I/O. */
const observed =
  <R>(predicate: (record: R) => boolean): QualityCheck<R> =>
  (record) =>
    predicate(record) ? "pass" : "gap";

const required = <R>(field: keyof R): QualityCheck<R> =>
  observed((record) => {
    const value = record[field];
    return (
      value !== null &&
      value !== undefined &&
      (typeof value !== "string" || hasText(value))
    );
  });

const hasRelated = <R>(
  read: (record: R) => readonly unknown[],
): QualityCheck<R> => observed((record) => read(record).length > 0);

const hasImage = observed<{ hasDisplayImage: boolean }>(
  (record) => record.hasDisplayImage,
);

const when =
  <R>(
    applies: (record: R) => boolean,
    check: QualityCheck<R>,
  ): QualityCheck<R> =>
  (record) =>
    applies(record) ? check(record) : "not_applicable";

/** Ordinary check loaders share identity, liveness, bounded IDs and image presence.
 * Entity-specific joins and aggregate loaders retain their own query. */
const records =
  <
    T extends PgTable & {
      id: AnyPgColumn<{ data: string; notNull: true }>;
      shortcode: AnyPgColumn<{ data: string; notNull: true }>;
    },
    C extends SelectedFields,
  >(
    entity: ScoredEntity,
    table: T,
    columns: C | (() => Promise<C>),
  ) =>
  async (db: Database | DrizzleTransaction, ids: readonly string[]) => {
    if (!ids.length) return [];
    const source: PgTable = table;
    const resolvedColumns =
      typeof columns === "function" ? await columns() : columns;
    return unwrapDb(db)
      .select({
        ...resolvedColumns,
        id: table.id,
        shortcode: table.shortcode,
        // Retained evidence without a media check should never traverse the
        // transaction, purchase and product image graph on every refresh.
        hasDisplayImage: dataChecksByEntity[entity].options.some((check) =>
          check.endsWith("_display_image"),
        )
          ? sql<boolean>`${await entityDisplayImagePresenceSql(entity, sql`${table.id}`)}`
          : sql<boolean>`false`,
      })
      .from(source)
      .where(
        and(notDeleted(table), sql`${table.id} = ANY(${uuidArrayParam(ids)})`),
      );
  };

/** True when an unresolved NeedsYouQuestion references this record as primary or secondary. */
export const hasOpenNeedsYouQuestionSql = (
  entity: ScoredEntity,
  idExpr: SQL,
) => sql<boolean>`EXISTS (
  SELECT 1 FROM "NeedsYouQuestion" dq_nyq
  WHERE dq_nyq."status" = ${sqlEnumConstant(needsYouQuestionStatus, needsYouQuestionStatus.enum.open)}
    AND NOT coalesce(dq_nyq.metadata ? 'repairAsks', false)
    AND (
      (dq_nyq."primaryEntity" = ${entity} AND dq_nyq."primaryEntityId" = ${idExpr})
      OR (dq_nyq."secondaryEntity" = ${entity} AND dq_nyq."secondaryEntityId" = ${idExpr})
    )
)`;

/** Shared check construction API for entity ports. */
export const qualityCheck = {
  required,
  hasRelated,
  hasImage,
  observed,
  when,
  records,
};
