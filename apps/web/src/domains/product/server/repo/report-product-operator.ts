import { entityAttachmentStorage } from "@cubby/schemas/entity-attachment";
import type {
  EntityReportOut,
  OperatorHealth,
  ReportBlock,
  ReportCommand,
  ReportRecordRow,
} from "@cubby/schemas/entity-report";
import { worseOperatorHealth } from "@cubby/schemas/entity-report";
import { ImageRenderStatus, ImageStorageStatus } from "@cubby/schemas/image";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";

import { operationCommandRequest } from "~/contracts/define";
import { productContract } from "~/domains/product/product.contract";
import { isOrderLineCoverCode } from "~/domains/product/server/repo/order-line-cover";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { ingredient, product as productTable } from "~/server/db/schema";
import { PHOTO_PURCHASE_DUPLICATE_CLUSTER } from "~/server/generic/data-quality/repo/sql";
import {
  httpLink,
  isoText,
  operatorRows,
} from "~/server/generic/entity-report/repo/operator-baseline";

const coverRow = z.object({
  status: z.string(),
  gtin: z.string(),
  lookupCode: z.string(),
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

const attachedImageCounts = z.object({
  total: z.number(),
  missing: z.number(),
  mismatched: z.number(),
  broken: z.number(),
  unverified: z.number(),
});

const emptyImageCounts = {
  total: 0,
  missing: 0,
  mismatched: 0,
  broken: 0,
  unverified: 0,
};

const groupEntryRow = z.object({
  shortcode: z.string(),
  name: z.string(),
  own: z.boolean(),
  model: z.string().nullable(),
  runShortcode: z.string().nullable(),
  tableTitle: z.string().nullable(),
  catalogRunShortcode: z.string().nullable(),
  updatedAt: z.string().nullable(),
});

const duplicateQuestionRow = z.object({
  id: z.string(),
  peerShortcode: z.string().nullable(),
  prompt: z.string(),
  createdAt: z.string().nullable(),
});

const preBoundProposalRow = z.object({
  runShortcode: z.string(),
  groupKey: z.string(),
  basis: z.string().nullable(),
  matchedAt: z.string().nullable(),
});

/** A bounded display of live attached files and integrity counts for the entire set. */
export const readAttachedImages = async (
  db: Database,
  entity: string,
  entityId: string,
) => {
  const rows = await operatorRows(
    db,
    attachedImageSchema.extend({ counts: attachedImageCounts }),
    sql`SELECT i.shortcode, i.filename, a.purpose, a.role, i."storageStatus", i."renderStatus",
      ${isoText(sql`i."verifiedAt"`)} AS "verifiedAt", i.source, i."sourcePageUrl", i.width, i.height,
      jsonb_build_object(
        'total', count(*) OVER (),
        'missing', count(*) FILTER (WHERE i."storageStatus" = ${ImageStorageStatus.enum.missing}) OVER (),
        'mismatched', count(*) FILTER (WHERE i."storageStatus" = ${ImageStorageStatus.enum.metadata_mismatch}) OVER (),
        'broken', count(*) FILTER (WHERE i."renderStatus" = ${ImageRenderStatus.enum.failed}) OVER (),
        'unverified', count(*) FILTER (
          WHERE i."storageStatus" IS NULL OR i."storageStatus" = ${ImageStorageStatus.enum.unverified}
        ) OVER ()
      ) AS counts
    FROM ${sql.identifier(entityAttachmentStorage.table)} a JOIN "Image" i ON i.id = a."imageId"
    WHERE a."entityId" = ${entityId}::uuid AND a."entityKind" = ${entity} AND ${notDeleted("a")} AND ${notDeleted("i")}
    ORDER BY a."sortOrder", a."createdAt" LIMIT 24`,
  );
  const counts = rows[0]?.counts ?? emptyImageCounts;
  return {
    images: rows.map(({ counts: _counts, ...image }) => image),
    total: counts.total,
    integrity: attachedImageHealth(counts),
  };
};

/** The worst integrity state among attached files, worded for a summary. */
const attachedImageHealth = ({
  missing,
  mismatched,
  broken,
  unverified,
}: z.infer<typeof attachedImageCounts>): {
  health: OperatorHealth;
  notes: string[];
} => {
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
  const [product] = await repositoryQueries(db)
    .select({
      id: productTable.id,
      kind: productTable.kind,
      usdaUnavailable: productTable.usdaUnavailable,
      hasLabelNutrition: sql<boolean>`${productTable.labelNutrition} IS NOT NULL`,
      ingredient: ingredient.shortcode,
      ingredientName: ingredient.name,
    })
    .from(productTable)
    .leftJoin(
      ingredient,
      and(eq(ingredient.id, productTable.ingredientId), notDeleted(ingredient)),
    )
    .where(and(eq(productTable.shortcode, code), notDeleted(productTable)))
    .limit(1);
  if (!product)
    return {
      blocks: [
        { kind: "note", text: "This product is deleted.", tone: "muted" },
      ],
    };
  const [
    [catalog],
    [cover],
    { images, integrity, total: imageCount },
    duplicateQuestions,
    preBoundProposals,
    groupEntries,
  ] = await Promise.all([
    operatorRows(
      db,
      z.object({
        attempts: z.number(),
        status: z.string(),
        retry: z.string().nullable(),
        source: z.string().nullable(),
        recorded: z.string().nullable(),
        candidate: z.string().nullable(),
        reason: z.string().nullable(),
      }),
      sql`SELECT attempts,coalesce(outcome->>'status',${"pending"}) as status,
      ${isoText(sql`"nextAttemptAt"`)} as retry, coalesce(outcome->>'sourceUrl',outcome#>>'{catalog,sourceUrl}') as source, outcome#>>'{recorded,gtin}' as recorded,
      coalesce(outcome->>'gtin',outcome#>>'{catalog,gtin}') as candidate,coalesce(outcome->>'reason',outcome->>'error',outcome#>>'{waits,0,reason}') as reason FROM "ProductCatalogLookup" WHERE "productId"=${product.id}::uuid`,
    ),
    operatorRows(
      db,
      coverRow,
      sql`SELECT c.status, c.gtin, c."lookupCode", c.attempts, c."lastError", c."sourceUrl",
          ${isoText(sql`c."requestedAt"`)} AS "requestedAt", ${isoText(sql`c."completedAt"`)} AS "completedAt", i.shortcode AS image
        FROM "ProductCoverLookup" c LEFT JOIN "Image" i ON i.id = c."imageId"
        WHERE c."productId" = ${product.id}::uuid`,
    ),
    readAttachedImages(db, "product", product.id),
    operatorRows(
      db,
      duplicateQuestionRow,
      sql`SELECT q.id::text AS id,
          CASE WHEN q."primaryEntityId" = ${product.id}::uuid THEN q."secondaryShortcode" ELSE q."primaryShortcode" END AS "peerShortcode",
          q.prompt, ${isoText(sql`q."createdAt"`)} AS "createdAt"
        FROM "NeedsYouQuestion" q
        WHERE q."clusterKey" = ${PHOTO_PURCHASE_DUPLICATE_CLUSTER}
          AND q.status = ${"open"}
          AND (q."primaryEntityId" = ${product.id}::uuid OR q."secondaryEntityId" = ${product.id}::uuid)
        ORDER BY q."createdAt" DESC LIMIT 10`,
    ),
    operatorRows(
      db,
      preBoundProposalRow,
      sql`SELECT r.shortcode AS "runShortcode", p."groupKey",
          p.review->'provenMatch'->>'basis' AS basis,
          p.review->'provenMatch'->>'matchedAt' AS "matchedAt"
        FROM "PhotoGroupProposal" p
        JOIN "Run" r ON r.id = p."runId"
        WHERE p."productId" = ${product.id}::uuid
          AND p.state = ${"proposed"}
          AND p.review->'provenMatch'->>'productId' IS NOT NULL
          AND r.status IN (${"running"}, ${"needs_review"})
          AND ${notDeleted("r")}
        ORDER BY p."updatedAt" DESC LIMIT 10`,
    ),
    operatorRows(
      db,
      groupEntryRow,
      sql`SELECT peer.shortcode, peer.name, peer.id = held."productId" AS own,
          answer.model, run.shortcode AS "runShortcode",
          ct.title AS "tableTitle", crun.shortcode AS "catalogRunShortcode",
          ${isoText(sql`entry."updatedAt"`)} AS "updatedAt"
        FROM "ProductCatalogEntry" held
        JOIN "ProductCatalogEntry" entry ON entry."productId" = held."productId"
          OR entry."groupKey" = held."groupKey"
        JOIN "Product" peer ON peer.id = entry."productId" AND ${notDeleted("peer")}
          AND peer."brandId" IS NOT DISTINCT FROM (SELECT own."brandId" FROM "Product" own WHERE own.id = held."productId")
        LEFT JOIN "Answer" answer ON answer."inputHash" = entry."answerHash"
        LEFT JOIN "Run" run ON run.id = entry."runId"
        LEFT JOIN "CatalogTable" ct ON ct.id = entry."tableId" AND ct."categoryId" = peer."categoryId"
        LEFT JOIN "Run" crun ON crun.id = entry."catalogRunId"
        WHERE held."productId" = ${product.id}::uuid
        ORDER BY own DESC, peer.name LIMIT 25`,
    ),
  ]);

  let health = integrity.health;
  const notes = [...integrity.notes];
  const reviewCatalog =
    catalog &&
    [
      "failed",
      "ambiguous",
      "conflict",
      "possible_duplicate",
      "review",
    ].includes(catalog.status);
  if (reviewCatalog) {
    health = worseOperatorHealth(health, "warning");
    notes.push("Check catalog identity");
  }
  if (cover?.status === "failed") {
    health = worseOperatorHealth(health, "warning");
    notes.push("Cover lookup failed");
  }
  const food = product.kind === "consumable";
  if (food && !product.ingredient && !product.usdaUnavailable) {
    health = worseOperatorHealth(health, "warning");
    notes.push("No food identity");
  }
  if (duplicateQuestions.length) {
    health = worseOperatorHealth(health, "warning");
    notes.push(
      `${countLabel(duplicateQuestions.length, "possible duplicate")} to review`,
    );
  }
  if (preBoundProposals.length)
    notes.push(
      `${countLabel(preBoundProposals.length, "open photo proposal")} pre-bound`,
    );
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
          title: isOrderLineCoverCode(cover.lookupCode)
            ? "Order line image"
            : `GTIN ${cover.gtin}`,
          trailing: countLabel(cover.attempts, "attempt"),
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

  if (catalog)
    coverRows.push({
      key: "catalog",
      title: "Catalog identity",
      entity: null,
      id: null,
      trailing: countLabel(catalog.attempts, "attempt"),
      state: {
        kind:
          catalog.status === "review"
            ? "skipped"
            : reviewCatalog
              ? "failed"
              : catalog.retry
                ? "running"
                : catalog.status === "filled"
                  ? "done"
                  : "skipped",
        label: catalog.status.replaceAll("_", " "),
      },
      lines: [
        ...(catalog.recorded
          ? [{ text: "Recorded GTIN " + catalog.recorded }]
          : []),
        ...(catalog.candidate
          ? [{ text: "Catalog GTIN " + catalog.candidate }]
          : []),
        ...(catalog.reason
          ? [{ text: catalog.reason.replaceAll("_", " ") }]
          : []),
        ...(catalog.retry ? [{ text: "Next attempt " + catalog.retry }] : []),
      ],
      externalLink: httpLink("Source", catalog.source),
    });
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

  const convergenceRows: ReportRecordRow[] = [
    ...duplicateQuestions.map((question): ReportRecordRow => ({
      entity: question.peerShortcode ? "product" : null,
      id: question.peerShortcode,
      key: `duplicate:${question.id}`,
      title: question.prompt,
      trailing: null,
      state: { kind: "warning", label: "Review duplicate" },
      lines: question.createdAt
        ? [{ text: `Opened ${question.createdAt}`, tone: "muted" as const }]
        : [],
    })),
    ...preBoundProposals.map((proposal): ReportRecordRow => ({
      entity: "run",
      id: proposal.runShortcode,
      key: `proposal:${proposal.runShortcode}:${proposal.groupKey}`,
      title: `Photo proposal ${proposal.groupKey}`,
      trailing: null,
      state: { kind: "running", label: "Pre-bound" },
      badges: proposal.basis
        ? [{ label: proposal.basis.replaceAll("_", " ") }]
        : [],
      lines: proposal.matchedAt
        ? [{ text: `Matched ${proposal.matchedAt}`, tone: "muted" as const }]
        : [],
    })),
  ];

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
    ...(convergenceRows.length
      ? [
          {
            kind: "records" as const,
            key: "operator:convergence",
            title: "Identity convergence",
            empty: "",
            rows: convergenceRows,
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
            title: "Catalog and covers",
            empty: "",
            rows: coverRows,
          },
        ]
      : []),
    ...(groupEntries.length
      ? [
          {
            kind: "records" as const,
            key: "operator:group",
            title: "Product group",
            empty: "",
            rows: groupEntries.map((entry): ReportRecordRow => ({
              entity: "product",
              id: entry.shortcode,
              key: `group:${entry.shortcode}`,
              title: entry.name,
              trailing: entry.updatedAt,
              state:
                groupEntries.length > 1
                  ? { kind: "done", label: entry.own ? "This one" : "Grouped" }
                  : { kind: "not_reached", label: "Ungrouped" },
              lines: [
                {
                  text: entry.runShortcode
                    ? `Placed by ${entry.runShortcode}`
                    : entry.model
                      ? `Placed automatically by ${entry.model}`
                      : "Placed without a model",
                  tone: "muted" as const,
                },
                ...(entry.own && entry.tableTitle
                  ? [
                      {
                        text: entry.catalogRunShortcode
                          ? `Catalog table: ${entry.tableTitle} (${entry.catalogRunShortcode})`
                          : `Catalog table: ${entry.tableTitle}`,
                        tone: "muted" as const,
                      },
                    ]
                  : []),
              ],
            })),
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
          : `${countLabel(imageCount, "image")} verified`,
      sentryUrl: null,
      cloudflareUrl: null,
      durationMs: null,
      runId: null,
    },
  };
}
