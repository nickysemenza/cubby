import { entityAttachmentStorage } from "@cubby/schemas/entity-attachment";
import type {
  EntityReportOut,
  OperatorHealth,
  ReportBlock,
  ReportCommand,
  ReportRecordRow,
} from "@cubby/schemas/entity-report";
import { worseOperatorHealth } from "@cubby/schemas/entity-report";
import { countLabel } from "@cubby/shared/pluralize";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { operationCommandRequest } from "~/contracts/define";
import { productContract } from "~/contracts/product.contract";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  httpLink,
  isoText,
  operatorRows,
} from "~/server/generic/entity-report/repo/operator-baseline";

const productRow = z.object({
  id: z.uuid(),
  kind: z.string(),
  stockTracked: z.boolean(),
  usdaUnavailable: z.boolean(),
  hasLabelNutrition: z.boolean(),
  ingredient: z.string().nullable(),
  ingredientName: z.string().nullable(),
});

const coverRow = z.object({
  status: z.string(),
  gtin: z.string(),
  attempts: z.number(),
  lastError: z.string().nullable(),
  sourceUrl: z.string().nullable(),
  requestedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  image: z.string().nullable(),
});

const attachedImageSchema = z.object({
  shortcode: z.string(),
  filename: z.string().nullable(),
  purpose: z.string().nullable(),
  role: z.string(),
  storageStatus: z.string().nullable(),
  renderStatus: z.string().nullable(),
  verifiedAt: z.string().nullable(),
  source: z.string().nullable(),
  sourcePageUrl: z.string().nullable(),
  width: z.number().nullable(),
  height: z.number().nullable(),
});
export type AttachedImage = z.infer<typeof attachedImageSchema>;

/** One record's live attached files with their R2 integrity state, primary first. */
export const readAttachedImages = (
  db: Database,
  entity: string,
  entityId: string,
) =>
  operatorRows(
    db,
    attachedImageSchema,
    sql`SELECT i.shortcode, i.filename, a.purpose, a.role, i."storageStatus", i."renderStatus",
      ${isoText(sql`i."verifiedAt"`)} AS "verifiedAt", i.source, i."sourcePageUrl", i.width, i.height
    FROM ${sql.identifier(entityAttachmentStorage.table)} a JOIN "Image" i ON i.id = a."imageId"
    WHERE a."entityId" = ${entityId}::uuid AND a."entityKind" = ${entity} AND ${notDeleted("a")} AND ${notDeleted("i")}
    ORDER BY a."sortOrder", a."createdAt" LIMIT 24`,
  );

/** The worst integrity state among attached files, worded for a summary. */
export const attachedImageHealth = (
  images: readonly AttachedImage[],
): { health: OperatorHealth; notes: string[] } => {
  const missing = images.filter(
    (image) => image.storageStatus === "missing",
  ).length;
  const mismatched = images.filter(
    (image) => image.storageStatus === "metadata_mismatch",
  ).length;
  const broken = images.filter(
    (image) => image.renderStatus === "failed",
  ).length;
  const unverified = images.filter(
    (image) => !image.storageStatus || image.storageStatus === "unverified",
  ).length;
  const notes = [
    ...(missing ? [`${countLabel(missing, "file")} missing from storage`] : []),
    ...(mismatched ? [`${mismatched} metadata mismatch`] : []),
    ...(broken ? [`${broken} failed to render`] : []),
    ...(unverified ? [`${unverified} unverified`] : []),
  ];
  return {
    health: missing || broken ? "error" : mismatched ? "warning" : "ok",
    notes,
  };
};

export const attachedImageRow = (image: AttachedImage): ReportRecordRow => {
  const bad =
    image.storageStatus === "missing" || image.renderStatus === "failed";
  const verified = image.storageStatus === "available";
  return {
    entity: "image",
    id: image.shortcode,
    title: image.filename ?? image.shortcode,
    trailing:
      image.width && image.height ? `${image.width}×${image.height}` : null,
    state: bad
      ? {
          kind: "failed",
          label:
            image.storageStatus === "missing" ? "Missing" : "Render failed",
        }
      : image.storageStatus === "metadata_mismatch"
        ? { kind: "warning", label: "Mismatch" }
        : verified
          ? { kind: "done", label: "Verified" }
          : { kind: "not_reached", label: "Unverified" },
    badges: [
      { label: image.purpose ?? image.role },
      ...(image.source ? [{ label: image.source }] : []),
    ],
    lines: [
      ...(image.renderStatus
        ? [{ text: `Render ${image.renderStatus}`, tone: "muted" as const }]
        : []),
      ...(image.verifiedAt
        ? [{ text: `Checked ${image.verifiedAt}`, tone: "muted" as const }]
        : []),
    ],
    externalLink: httpLink("Source page", image.sourcePageUrl),
  };
};

/**
 * `product.operator`: the enrichment pipeline behind a Product — its food identity (Ingredient,
 * label nutrition, USDA availability), the GTIN cover lookup, and each attached file's R2
 * integrity. GTINs and other identifiers ride the baseline's external-ID block.
 */
export async function productOperatorReport(
  db: Database,
  code: string,
): Promise<EntityReportOut> {
  const [product] = await operatorRows(
    db,
    productRow,
    sql`SELECT p.id::text AS id, p.kind, p."stockTracked", p."usdaUnavailable", p."labelNutrition" IS NOT NULL AS "hasLabelNutrition",
      g.shortcode AS ingredient, g.name AS "ingredientName"
    FROM "Product" p LEFT JOIN "Ingredient" g ON g.id = p."ingredientId" AND ${notDeleted("g")}
    WHERE p.shortcode = ${code} AND ${notDeleted("p")} LIMIT 1`,
  );
  if (!product)
    return {
      blocks: [
        { kind: "note", text: "This product is deleted.", tone: "muted" },
      ],
    };
  const [[cover], images] = await Promise.all([
    operatorRows(
      db,
      coverRow,
      sql`SELECT c.status, c.gtin, c.attempts, c."lastError", c."sourceUrl",
        ${isoText(sql`c."requestedAt"`)} AS "requestedAt", ${isoText(sql`c."completedAt"`)} AS "completedAt", i.shortcode AS image
      FROM "ProductCoverLookup" c LEFT JOIN "Image" i ON i.id = c."imageId"
      WHERE c."productId" = ${product.id}::uuid`,
    ),
    readAttachedImages(db, "product", product.id),
  ]);

  const integrity = attachedImageHealth(images);
  let health = integrity.health;
  const notes = [...integrity.notes];
  if (cover?.status === "failed") {
    health = worseOperatorHealth(health, "warning");
    notes.push("Cover lookup failed");
  }
  const food = product.kind === "consumable";
  if (food && !product.ingredient && !product.usdaUnavailable) {
    health = worseOperatorHealth(health, "warning");
    notes.push("No food identity");
  }
  if (!images.length) notes.push("No images");

  const foodRows: ReportRecordRow[] = food
    ? [
        {
          entity: product.ingredient ? "ingredient" : null,
          id: product.ingredient,
          key: "ingredient",
          title: product.ingredientName ?? "No ingredient",
          trailing: null,
          state: product.ingredient
            ? { kind: "done", label: "Linked" }
            : product.usdaUnavailable
              ? { kind: "skipped", label: "USDA unavailable" }
              : { kind: "warning", label: "Unresolved" },
        },
        {
          entity: null,
          id: null,
          key: "label",
          title: "Label nutrition",
          trailing: null,
          state: product.hasLabelNutrition
            ? { kind: "done", label: "Captured" }
            : { kind: "not_reached", label: "None" },
        },
      ]
    : [];
  const coverRows: ReportRecordRow[] = cover
    ? [
        {
          entity: cover.image ? "image" : null,
          id: cover.image,
          key: "cover",
          title: `GTIN ${cover.gtin}`,
          trailing: `${countLabel(cover.attempts, "attempt")}`,
          state:
            cover.status === "attached"
              ? { kind: "done", label: "Attached" }
              : cover.status === "pending"
                ? { kind: "running", label: "Pending" }
                : cover.status === "failed"
                  ? { kind: "failed", label: "Failed" }
                  : {
                      kind: "skipped",
                      label: cover.status.replaceAll("_", " "),
                    },
          lines: [
            ...(cover.requestedAt
              ? [
                  {
                    text: `Requested ${cover.requestedAt}`,
                    tone: "muted" as const,
                  },
                ]
              : []),
            ...(cover.completedAt
              ? [
                  {
                    text: `Completed ${cover.completedAt}`,
                    tone: "muted" as const,
                  },
                ]
              : []),
            ...(cover.lastError
              ? [{ text: cover.lastError, tone: "warning" as const }]
              : []),
          ],
          externalLink: httpLink("Source", cover.sourceUrl),
        },
      ]
    : [];

  const commands: ReportCommand[] = images.length
    ? [
        {
          id: `operator:verify-images:${code}`,
          label: "Verify images",
          prominent: health !== "ok",
          confirm: null,
          request: operationCommandRequest(productContract, "verifyImages", {
            id: code,
          }),
        },
      ]
    : [];

  const blocks: ReportBlock[] = [
    ...(foodRows.length
      ? [
          {
            kind: "records" as const,
            key: "operator:food",
            title: "Food identity",
            empty: "",
            rows: foodRows,
          },
        ]
      : []),
    {
      kind: "records",
      key: "operator:images",
      title: "Image integrity",
      empty: "No files are attached.",
      rows: images.map(attachedImageRow),
      commands,
    },
    ...(coverRows.length
      ? [
          {
            kind: "records" as const,
            key: "operator:cover",
            title: "Cover lookup",
            empty: "",
            rows: coverRows,
          },
        ]
      : []),
  ];
  return {
    blocks,
    operator: {
      health,
      summary:
        notes.length > 0
          ? notes.join(" · ")
          : `${countLabel(images.length, "image")} verified`,
      sentryUrl: null,
      cloudflareUrl: null,
      durationMs: null,
      runId: null,
    },
  };
}
