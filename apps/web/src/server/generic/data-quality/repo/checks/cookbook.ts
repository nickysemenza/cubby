import { imageAssociationRole } from "@cubby/schemas/image-processing";
import { and, sql } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { cookbook } from "~/server/db/retained-tables";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { loadFieldExplanationEvidenceHooks } from "~/server/entity-kernel/plugins";
import { entityDisplayImagePresenceSql } from "~/server/entity-kernel/repo/entity-display-image";
import { displayableImageSql } from "~/server/entity-kernel/repo/image-media-sql";
import { qualityCheck } from "~/server/generic/data-quality/repo/builders";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

const coverRole = sqlEnumConstant(
  imageAssociationRole,
  imageAssociationRole.enum.cover,
);

const COOKBOOK_QUALITY_RULES_VERSION = 3;

type CookbookQualityRecord = Awaited<
  ReturnType<typeof loadCookbookQualityRecords>
>[number];
const observed = qualityCheck.observed<CookbookQualityRecord>;
const cookbookColumn = (column: string) =>
  sql`"Cookbook".${sql.identifier(column)}`;

export const cookbookChecks = defineStoredEntityChecks({
  entity: "cookbook",
  table: cookbook,
  rulesVersion: COOKBOOK_QUALITY_RULES_VERSION,
  load: loadCookbookQualityRecords,
  checks: {
    cookbook_display_image: qualityCheck.hasImage,
    cookbook_import_incomplete: observed(
      (record) => record.sourceRecipeCount <= record.liveRecipeCount,
    ),
    cookbook_cover: observed((record) => record.hasDisplayableCover),
    cookbook_product: observed((record) => record.productId !== null),
  },
});

async function loadCookbookQualityRecords(
  db: Database | DrizzleTransaction,
  ids: readonly string[],
) {
  if (!ids.length) return [];
  const { cookbookSourceRecipeCountSql } =
    await loadFieldExplanationEvidenceHooks();
  return unwrapDb(db)
    .select({
      id: cookbook.id,
      shortcode: cookbook.shortcode,
      productId: cookbook.productId,
      sourceRecipeCount: cookbookSourceRecipeCountSql(cookbook.rawJson),
      liveRecipeCount: sql<number>`(
        SELECT count(DISTINCT coalesce(
          dq_cookbook_recipe."cookbookSourceRecipeId",
          'legacy:' || lower(trim(dq_cookbook_recipe.name))
        ))::int FROM "Recipe" dq_cookbook_recipe
        WHERE dq_cookbook_recipe."cookbookId" = ${cookbookColumn("id")}
          AND ${notDeleted("dq_cookbook_recipe")}
      )`,
      hasDisplayableCover: sql<boolean>`EXISTS (
        SELECT 1 FROM "EntityAttachment" dq_cookbook_attachment
        JOIN "Image" dq_cookbook_image
          ON dq_cookbook_image."id" = dq_cookbook_attachment."imageId"
        WHERE dq_cookbook_attachment."entityId" = ${cookbookColumn("id")}
          AND dq_cookbook_attachment."role" = ${coverRole}
          AND ${notDeleted("dq_cookbook_attachment")}
          AND ${notDeleted("dq_cookbook_image")}
          AND ${displayableImageSql("dq_cookbook_image")}
      )`,
      hasDisplayImage: sql<boolean>`${await entityDisplayImagePresenceSql(
        "cookbook",
        cookbookColumn("id"),
      )}`,
    })
    .from(cookbook)
    .where(
      and(
        notDeleted(cookbook),
        sql`${cookbook.id} = ANY(${uuidArrayParam(ids)})`,
      ),
    );
}
