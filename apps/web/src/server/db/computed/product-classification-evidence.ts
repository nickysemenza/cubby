import { entitySchema } from "@cubby/schemas/entity-core";
import type { ProductId } from "@cubby/schemas/identifiers";
import { productImagePurpose } from "@cubby/schemas/image";
import { type SQL, sql } from "drizzle-orm";

import { notDeleted } from "~/server/db/helpers/predicates";
import {
  repositoryQueries as unwrapDb,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import { sqlEnumConstant } from "~/server/db/sql-enum";

const packagingPurpose = sqlEnumConstant(
  productImagePurpose,
  productImagePurpose.enum.packaging,
);

/** Browsing never schedules vision. Null descriptions drop out of string_agg
 * along with their purpose prefix, leaving only usable photo evidence.
 * Packaging photos hide the item and must not drive classification or identity. */
export const productClassificationEvidenceSql = (
  productId: SQL,
) => sql<string>`COALESCE((
    SELECT string_agg(COALESCE(pi."purpose", ${productImagePurpose.enum.item}) || ': ' ||
      COALESCE(
        CASE WHEN "Image"."descriptionContentHash" = "Image".sha256
          AND "Image"."confirmedDescription" ~ '[^[:space:]]'
          THEN "Image"."confirmedDescription" || ' [confirmed correction]' END,
        analysis.description
      ), E'\n' ORDER BY pi."sortOrder", pi."createdAt", pi."imageId")
    FROM "EntityAttachment" pi JOIN "Image" ON "Image"."id" = pi."imageId" AND ${notDeleted("Image")}
    LEFT JOIN LATERAL (
      SELECT a.result->>'description' AS description
      FROM "AiAnalysis" a
      WHERE a."entityKind" = ${entitySchema.enum.image} AND a."entityId" = "Image".id
        AND a.feature = 'image-description' AND ${notDeleted("a")}
        AND CASE WHEN pg_input_is_valid(a."inputFingerprint", ${"jsonb"})
          THEN a."inputFingerprint"::jsonb->>'sourceContentHash' END = "Image".sha256
        AND jsonb_typeof(a.result->'description') = 'string'
        AND a.result->>'description' ~ '[^[:space:]]'
      ORDER BY a."createdAt" DESC, a.id DESC LIMIT 1
    ) analysis ON true
    WHERE pi."entityKind" = ${entitySchema.enum.product} AND pi."entityId" = ${productId} AND ${notDeleted("pi")} AND pi."purpose" IS DISTINCT FROM ${packagingPurpose}
  ), '')`;

export const getProductClassificationEvidence = async (
  db: RepositoryQueryInput,
  id: ProductId,
): Promise<string> => {
  const rows = await unwrapDb(db).execute<{ evidence: string }>(
    sql`SELECT ${productClassificationEvidenceSql(sql`${id}::uuid`)} AS evidence`,
  );
  return rows.rows[0]?.evidence ?? "";
};
