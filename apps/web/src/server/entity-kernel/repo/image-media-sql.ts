import {
  imageDisplayabilityExclusions,
  type DisplayableFile,
} from "@cubby/schemas/image";
import {
  type ImageRepresentations,
  productImagePurpose,
} from "@cubby/schemas/image-summary";
import {
  and,
  asc,
  eq,
  inArray,
  type SQL,
  type SQLWrapper,
  sql,
} from "drizzle-orm";
import { z } from "zod";

import { getR2PublicUrl } from "~/server/clients/r2-public-url";
import {
  type ImageReadScope,
  imageScopeSql,
} from "~/server/db/computed/image-read-scope";
import { notDeleted } from "~/server/db/helpers/predicates";
import { columnArrayParam } from "~/server/db/helpers/query";
import {
  entityAttachment,
  image,
  imageDerivative,
} from "~/server/db/retained-tables";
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
 * Whether a Product has an eligible direct image attachment: the attachment
 * and image are live, the image is displayable, and the attachment is not a label.
 * Resolved covers also apply cover settings and inherited image sources.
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

// Revision 3 removes cast shadows, opens holes and cleans edge colour.
export const IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION = 3;
// Earlier cutouts stay displayable until a newer one replaces them.
export const compatibleSubjectLiftOutputs = [
  1,
  2,
  IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION,
];

export const imageRepresentationRow = z.object({
  shortcode: z.string(),
  key: z.string(),
  useOriginal: z.boolean(),
  derivativeKey: z.string().nullable(),
});

/** The ready, current-hash cutout of one Image row. */
export const readyCutoutWhere = (
  source: { id: SQLWrapper; sha256: SQLWrapper },
  revisions: readonly number[],
): SQL =>
  and(
    eq(imageDerivative.imageId, source.id),
    eq(imageDerivative.purpose, "transparent"),
    eq(imageDerivative.sourceContentHash, source.sha256),
    inArray(imageDerivative.processorRevision, [...revisions]),
    eq(imageDerivative.status, "ready"),
  )!;

/** The same ready/current-hash policy serves standalone and embedded media reads. */
export function imageRepresentationRowsSql(
  source: ImageReadScope | { attachedTo: SQL },
  revisions: readonly number[],
): SQL {
  const matching =
    "attachedTo" in source
      ? sql`${image.id} IN (
        SELECT ${entityAttachment.imageId} FROM ${entityAttachment}
        WHERE ${entityAttachment.entityId} = ${source.attachedTo}
          AND ${notDeleted(entityAttachment)})`
      : imageScopeSql(source);
  return sql`
    SELECT ${image.shortcode} AS shortcode, ${image.key} AS key,
      ${image.useOriginal} AS "useOriginal", ${imageDerivative.key} AS "derivativeKey"
    FROM ${image}
    LEFT JOIN ${imageDerivative} ON ${readyCutoutWhere(image, revisions)}
    WHERE ${and(matching, notDeleted(image))}
    ORDER BY ${asc(imageDerivative.processorRevision)}, ${asc(imageDerivative.createdAt)}`;
}

export function imageRepresentationsFromRows(
  rows: readonly z.infer<typeof imageRepresentationRow>[],
): Map<string, ImageRepresentations> {
  return new Map(
    rows.map((row) => {
      const original = getR2PublicUrl(row.key);
      const transparent = row.derivativeKey
        ? getR2PublicUrl(row.derivativeKey)
        : null;
      const representations: ImageRepresentations = {
        original,
        transparent,
        preferred: !row.useOriginal && transparent ? transparent : original,
        preferredKind:
          !row.useOriginal && transparent ? "transparent" : "original",
      };
      return [row.shortcode, representations] as const;
    }),
  );
}
