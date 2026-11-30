import {
  imageDisplayabilityExclusions,
  type DisplayableFile,
} from "@cubby/schemas/image";
import { productImagePurpose } from "@cubby/schemas/image-summary";
import { and, type SQL, type SQLWrapper, sql } from "drizzle-orm";

import { notDeleted } from "~/server/db/helpers/predicates";
import { columnArrayParam } from "~/server/db/helpers/query";
import { image } from "~/server/db/retained-tables";
import { sqlEnumConstant } from "~/server/db/sql-enum";

const labelPurpose = sqlEnumConstant(
  productImagePurpose,
  productImagePurpose.enum.label,
);

/** Keep typed columns for Drizzle's relational-query alias rewriting. */
const displayableImagePredicate = (
  column: (field: keyof DisplayableFile) => SQLWrapper,
): SQL =>
  and(
    ...imageDisplayabilityExclusions.map(({ field, values }) => {
      const value = column(field);
      return sql`(${value} IS NULL OR NOT (${value} = ANY(${columnArrayParam(values)})))`;
    }),
  )!;

export const displayableImageSql = (alias: string): SQL =>
  displayableImagePredicate(
    (field) => sql`${sql.identifier(alias)}.${sql.identifier(field)}`,
  );

export const displayableImageWhere = displayableImagePredicate(
  (field) => image[field],
);

/**
 * Whether a Product has a photo the thumbnail cell would render: a live
 * attachment to a live, displayable Image, excluding `label` attachments (a
 * photo of packaging text, not a representative picture). The one definition
 * behind the `product_image` data-quality check, the image presence filter,
 * the no-image backfill selections, and the UPC-gap detector — hand-copied
 * variants omitted the Image soft-delete or the `label` exclusion, so a
 * product could be "imageless" in one worklist and "imaged" in another.
 * `matching` narrows which of those photos count.
 */
export const productHasDisplayableImageSql = (
  productId: SQLWrapper,
  matching?: (image: { id: SQL; sha256: SQL }) => SQL,
): SQL =>
  sql`EXISTS (
    SELECT 1 FROM "EntityAttachment" dimg_att
    JOIN "Image" dimg_img
      ON dimg_img."id" = dimg_att."imageId" AND ${notDeleted("dimg_img")}
    WHERE dimg_att."entityId" = ${productId}
      AND ${notDeleted("dimg_att")}
      AND dimg_att."purpose" IS DISTINCT FROM ${labelPurpose}
      AND ${displayableImageSql("dimg_img")}
      ${
        matching
          ? sql`AND ${matching({
              id: sql`dimg_img."id"`,
              sha256: sql`dimg_img."sha256"`,
            })}`
          : sql``
      }
  )`;
