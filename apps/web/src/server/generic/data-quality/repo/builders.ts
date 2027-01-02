import {
  dataChecksByEntity,
  type ScoredEntity,
} from "@cubby/schemas/data-quality";
import { and, sql, type SQL } from "drizzle-orm";
import type { PgTable, SelectedFields, AnyPgColumn } from "drizzle-orm/pg-core";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import {
  isPossibleDuplicateQuestionSql,
  isRetiredPurchaseDuplicateQuestionSql,
  needsYouQuestionStatus,
} from "~/server/db/tables/needs-you";
import { entityDisplayImagePresenceSql } from "~/server/entity-kernel/repo/entity-display-image";
import { displayableImageSql } from "~/server/entity-kernel/repo/image-media-sql";
/** Ordinary check loaders share identity, liveness, bounded IDs and image presence.
 * Entity-specific joins and aggregate loaders retain their own query. */
export const qualityRecords =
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
    AND NOT coalesce(dq_nyq.metadata ? 'repairAsk' OR dq_nyq.metadata ? 'repairAsks', false)
    AND NOT ${isPossibleDuplicateQuestionSql("dq_nyq")}
    AND NOT ${isRetiredPurchaseDuplicateQuestionSql("dq_nyq")}
    AND (
      (dq_nyq."primaryEntity" = ${entity} AND dq_nyq."primaryEntityId" = ${idExpr})
      OR (dq_nyq."secondaryEntity" = ${entity} AND dq_nyq."secondaryEntityId" = ${idExpr})
    )
)`;

/** A live, displayable attachment with the requested owner and role. */
export const hasDisplayableAttachmentRoleSql = (
  entityId: SQL,
  role: SQL,
) => sql<boolean>`EXISTS (
  SELECT FROM "EntityAttachment" attachment
  JOIN "Image" attached_image ON attached_image.id = attachment."imageId"
  WHERE attachment."entityId" = ${entityId} AND attachment.role = ${role}
    AND ${notDeleted("attachment")} AND ${notDeleted("attached_image")}
    AND ${displayableImageSql("attached_image")}
)`;
