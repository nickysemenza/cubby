import { entityRefKey } from "@cubby/schemas/entity";
import type {
  EntityReportOut,
  ReportBlock,
  ReportRecordRow,
} from "@cubby/schemas/entity-report";
import type { ProductId } from "@cubby/schemas/identifiers";
import type { ProductOwnershipEvidenceOut } from "@cubby/schemas/product";
import {
  isServiceProductCategory,
  type RawProductCategorySummary,
} from "@cubby/schemas/product-category-fields";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { and, count, eq, sql } from "drizzle-orm";
import { z } from "zod";

import { formatPlainDate } from "~/lib/date-format";
import { formatCurrency } from "~/lib/number-format";
import type { ProductOwnershipTimeline } from "~/lib/tool-timeline";
import type { Database } from "~/server/db";
import { getDb, unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { entityAttachment, image } from "~/server/db/schema";
import { resolvePublicEntityDisplayImages } from "~/server/entity-kernel/repo/entity-display-image";

import { loadProductOwnershipTimelines } from "./ownership";
import type { ProductQuantityProjection } from "./quantity-ledger";

/** Resolve one bounded page together; never fan out one history read per row. */
export async function loadProductOwnershipEvidenceBatch(
  db: Database,
  products: readonly {
    id: ProductId;
    category: RawProductCategorySummary | null;
  }[],
  quantities: ReadonlyMap<ProductId, ProductQuantityProjection>,
): Promise<Map<ProductId, ProductOwnershipEvidenceOut>> {
  const ids = products
    .filter((row) => !isServiceProductCategory(row.category))
    .map((row) => row.id);
  const timelines = await loadProductOwnershipTimelines(getDb(db), ids);
  return new Map(
    products.map((row): [ProductId, ProductOwnershipEvidenceOut] => {
      if (isServiceProductCategory(row.category))
        return [
          row.id,
          {
            state: "not_applicable",
            acquiredAt: null,
            exitedAt: null,
            confidenceLostAt: null,
          },
        ];
      const timeline = timelines.get(row.id);
      const quantity = quantities.get(row.id);
      if (!timeline || !quantity)
        throw new Error("Product ownership evidence omitted its row");
      return [
        row.id,
        productOwnershipEvidence(
          timeline,
          quantity.ownExpectedQuantity,
          quantity.hasKitContributions,
        ),
      ];
    }),
  );
}

/** Compare the direct interval fold only with its own Expense balance.
 * Kit projections cannot prove a dated exit from these direct intervals. */
export function productOwnershipEvidence(
  timeline: ProductOwnershipTimeline,
  directExpectedQuantity: number,
  hasKitContributions = false,
): ProductOwnershipEvidenceOut {
  // Dated acquisitions followed only by undated quantified exits that bring
  // the balance to zero: the item is gone, on a date nobody recorded.
  if (
    !hasKitContributions &&
    directExpectedQuantity === 0 &&
    timeline.undatedExits &&
    timeline.acquiredAt !== null
  )
    return {
      state: "exited",
      acquiredAt: timeline.acquiredAt,
      exitedAt: null,
      confidenceLostAt: timeline.confidenceLostAt,
    };
  const certain =
    !hasKitContributions &&
    directExpectedQuantity >= 0 &&
    timeline.confidenceLostAt === null &&
    timeline.intervals.length > 0;
  const state = certain
    ? directExpectedQuantity === 0
      ? "exited"
      : "owned"
    : "uncertain";
  return {
    state,
    acquiredAt: timeline.acquiredAt,
    exitedAt:
      state === "exited" ? (timeline.intervals.at(-1)?.end ?? null) : null,
    confidenceLostAt: timeline.confidenceLostAt,
  };
}

interface ProductOwnershipPurchaseSummary {
  readonly id: string;
  readonly orderId: string | null;
  readonly displayLabel: string | null;
  readonly date: string | null;
  readonly statedTotalMinor: number | null;
  readonly vendorName: string | null;
  readonly imageUrl?: string;
}

const ownershipPurchaseRow = z.object({
  id: z.string(),
  orderId: z.string().nullable(),
  displayLabel: z.string().nullable(),
  date: z.string().nullable(),
  statedTotalMinor: z.coerce.number().nullable(),
  vendorName: z.string().nullable(),
  totalCount: z.coerce.number(),
});

/** Reads own-photo count and recent linked purchases for `product.ownership`. */
export async function loadProductOwnershipReportData(
  db: Database,
  productId: ProductId,
): Promise<{
  ownPhotos: number;
  purchases: ProductOwnershipPurchaseSummary[];
  totalPurchases: number;
}> {
  const [[photoRow], rawPurchases] = await Promise.all([
    getDb(db)
      .select({ count: count() })
      .from(entityAttachment)
      .innerJoin(image, eq(entityAttachment.imageId, image.id))
      .where(
        and(
          eq(entityAttachment.entityId, productId),
          notDeleted(entityAttachment),
          notDeleted(image),
          eq(image.source, "own"),
        ),
      ),
    unwrapDb(db).execute(
      sql`
      SELECT p."shortcode" AS id,
        p."orderId",
        p."displayLabel",
        p."date"::text AS date,
        p."statedTotalMinor"::text AS "statedTotalMinor",
        v."name" AS "vendorName",
        count(*) OVER ()::int AS "totalCount"
      FROM "Purchase" p
      LEFT JOIN "Vendor" v ON v."id" = p."vendorId" AND ${notDeleted("v")}
      WHERE ${notDeleted("p")}
        AND (
          EXISTS (
            SELECT 1 FROM "Expense" e
            WHERE e."purchaseId" = p."id"
              AND e."productId" = ${productId}
              AND ${notDeleted("e")}
          )
          OR EXISTS (
            SELECT 1 FROM "EntityLink" el
            WHERE el."kind" = 'purchaseProduct'
              AND el."fromEntityId" = p."id"
              AND el."toEntityId" = ${productId}
              AND ${notDeleted("el")}
          )
        )
      ORDER BY p."date" DESC NULLS LAST, p."id" DESC
      LIMIT 10
    `,
      "objects",
    ),
  ]);
  const parsed = z.array(ownershipPurchaseRow).parse(rawPurchases);
  const covers = parsed.length
    ? await resolvePublicEntityDisplayImages(
        db,
        parsed.map(({ id }) => ({ entityKind: "purchase", entityId: id })),
      )
    : new Map<string, { url: string }>();
  return {
    ownPhotos: photoRow?.count ?? 0,
    totalPurchases: parsed[0]?.totalCount ?? 0,
    purchases: parsed.map((row) => ({
      id: row.id,
      orderId: row.orderId,
      displayLabel: row.displayLabel,
      date: row.date,
      statedTotalMinor: row.statedTotalMinor,
      vendorName: row.vendorName,
      imageUrl: covers.get(entityRefKey("purchase", row.id))?.url,
    })),
  };
}

function ownershipStatusCopy(evidence: ProductOwnershipEvidenceOut): {
  status: string;
  note: string;
} {
  switch (evidence.state) {
    case "not_applicable":
      return {
        status: "Tracked via expenses",
        note: "Actual Expenses record charge history; bill amounts may vary.",
      };
    case "exited": {
      const formattedExit = evidence.exitedAt
        ? formatPlainDate(evidence.exitedAt)
        : null;
      return {
        status: formattedExit ? `Exited ${formattedExit}` : "Ownership ended",
        note: `Recorded ownership ended${formattedExit ? ` on ${formattedExit}` : ""}.`,
      };
    }
    case "owned":
      return {
        status: "Owned",
        note: "Recorded movements establish ownership.",
      };
    case "uncertain":
      return {
        status: "Ownership uncertain",
        note: "Ownership is uncertain: recorded movements do not establish the current quantity.",
      };
  }
}

function ownershipChecklistBlock(
  state: ProductOwnershipEvidenceOut["state"],
  ownPhotos: number,
  hasInventory: boolean,
): ReportBlock {
  const inventoryLine = hasInventory
    ? "Inventory recorded"
    : state === "uncertain"
      ? "Confirm whether you still own it before recording stock"
      : "Record where it lives";
  return {
    kind: "records",
    rows: [
      {
        entity: null,
        id: null,
        key: "own-photos",
        title: "Your photos",
        trailing: null,
        state: {
          kind: ownPhotos > 0 ? "done" : "not_reached",
          label: ownPhotos > 0 ? "Done" : "Not yet",
        },
        lines: [
          {
            text:
              ownPhotos > 0
                ? countLabel(ownPhotos, "own photo")
                : "Add an item photo",
          },
        ],
      },
      {
        entity: null,
        id: null,
        key: "inventory",
        title: "Inventory",
        trailing: null,
        state: {
          kind: hasInventory ? "done" : "not_reached",
          label: hasInventory ? "Done" : "Not yet",
        },
        lines: [{ text: inventoryLine }],
      },
    ],
    empty: "",
  };
}

function toOwnershipPurchaseRecordRow(
  row: ProductOwnershipPurchaseSummary,
): ReportRecordRow {
  const label = row.displayLabel?.trim();
  const title =
    label ||
    (row.orderId
      ? `Order ${row.orderId}`
      : row.vendorName
        ? `Purchase from ${row.vendorName}`
        : `Purchase ${row.id}`);
  return {
    entity: "purchase",
    id: row.id,
    imageUrl: row.imageUrl,
    title,
    trailing:
      row.statedTotalMinor !== null
        ? formatCurrency(row.statedTotalMinor / 100)
        : null,
    time: row.date ? { kind: "date", value: row.date } : undefined,
    ...(row.vendorName && !title.includes(row.vendorName)
      ? { lines: [{ text: row.vendorName, tone: "muted" as const }] }
      : {}),
  };
}

/**
 * Single server-owned composition of the `product.ownership` detail report
 * (status prose, folded digest, checklist, and purchase evidence) so Web and
 * Apple render identical ownership verdicts without client-side derivation.
 */
export function buildProductOwnershipReport({
  code,
  evidence,
  ownPhotos,
  inventoryEntryCount,
  onHandUnits,
  purchases,
  totalPurchases,
}: {
  code: string;
  evidence: ProductOwnershipEvidenceOut;
  ownPhotos: number;
  inventoryEntryCount: number;
  onHandUnits: number | null;
  purchases: readonly ProductOwnershipPurchaseSummary[];
  totalPurchases: number;
}): EntityReportOut {
  const service = evidence.state === "not_applicable";
  const hasInventory =
    inventoryEntryCount > 0 || (onHandUnits !== null && onHandUnits > 0);
  const { status, note } = ownershipStatusCopy(evidence);
  const digest = [
    status,
    !service && ownPhotos > 0 ? countLabel(ownPhotos, "photo") : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const blocks: ReportBlock[] = [{ kind: "note", strong: true, text: note }];
  if (!service && evidence.state !== "exited") {
    blocks.push(
      ownershipChecklistBlock(evidence.state, ownPhotos, hasInventory),
    );
  }

  const purchasesListLink = {
    entity: "purchase",
    filters: { productId: code },
  };
  blocks.push({
    kind: "records",
    title: "Purchase evidence",
    rows: purchases.map(toOwnershipPurchaseRecordRow),
    totalCount: totalPurchases,
    listLink: purchasesListLink,
    empty: "No purchases linked to this product.",
  });
  if (service || evidence.state !== "exited") {
    blocks.push({
      kind: "records",
      rows: [
        {
          entity: null,
          id: null,
          key: "review-purchase-evidence",
          title: "Review purchase evidence",
          trailing:
            totalPurchases > 0
              ? countLabel(totalPurchases, "purchase")
              : "Open purchases",
          listLink: purchasesListLink,
        },
      ],
      empty: "",
    });
  }

  return { blocks, digest };
}
