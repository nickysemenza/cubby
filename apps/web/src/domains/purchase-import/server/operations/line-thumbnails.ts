import type { PurchaseId } from "@cubby/schemas/identifiers";
import { and, eq, isNotNull } from "drizzle-orm";

import { importImageFromUrl } from "~/domains/image/server/repo/image-storage";
import { lockProductIdentifierParents } from "~/domains/product/server/repo/identifier-locks";
import { upgradeShopifyThumbnailUrl } from "~/domains/product/server/repo/order-line-cover";
import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb, withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { entityAttachment, expense, image } from "~/server/db/schema";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { createLogger } from "~/server/observability/log";

import { retainLiteralLineLinks } from "./agents/extract";

const log = createLogger("order-line-thumbnails");

type ThumbnailLine = { title: string; imageUrl?: string; productUrl?: string };

type ImportedThumbnail = { imageId: string; created: boolean };

/** The Product a line names and its cover, read and written in the database by default. */
type ThumbnailCovers = {
  lineProduct: (
    purchaseId: PurchaseId,
    title: string,
  ) => Promise<string | null>;
  hasCover: (productId: string) => Promise<boolean>;
  /** Attach under the Product lock only if the line still names that Product. */
  attachCover: (input: {
    purchaseId: PurchaseId;
    title: string;
    productId: string;
    imported: ImportedThumbnail;
    productUrl: string | undefined;
  }) => Promise<void>;
};

type ThumbnailPorts = {
  importImage: (
    db: Database,
    params: { sourceUrl: string; filenamePrefix: string },
  ) => Promise<ImportedThumbnail | null>;
  covers?: ThumbnailCovers;
};

const THUMBNAIL_ATTACHMENT_PREFIX = "order-line-thumbnail:";
/**
 * After a mail import commits, give each image-less Product its confirmation
 * line's thumbnail as the item cover. Its attachment marker is provisional: a
 * verified catalog image from enrichment later takes cover ahead of it. Runs
 * outside the import transaction because it fetches over the network, and is
 * best-effort per line: a failed fetch never fails the import.
 *
 * Mail and Shop lines reach their Product by title, so a title shared by two
 * lines, or by Expenses bound to different Products, is skipped rather than
 * guessed, and the Product is re-read under its lock before attaching so a
 * concurrent relink wins. Retailer captures and settled Shop orders also get
 * binding-keyed durable requests (`order-line-enrichment.ts`).
 */
export async function attachOrderLineThumbnails(
  db: Database,
  input: {
    purchaseId: PurchaseId;
    mailContent: { bodyHtml: string | null; bodyText: string | null };
    lines: readonly ThumbnailLine[];
  },
  ports: ThumbnailPorts = { importImage: importImageFromUrl },
) {
  await attachVerifiedThumbnails(
    db,
    input.purchaseId,
    input.lines,
    (raw) =>
      retainLiteralLineLinks(raw, input.mailContent, []).imageUrl ?? null,
    ports,
  );
}

/**
 * After a Shop sync commits, give each image-less Product its Shopify CDN line
 * thumbnail as the item cover. Runs outside the sync transaction, best-effort.
 */
export async function attachShopOrderLineThumbnails(
  db: Database,
  input: {
    purchaseId: PurchaseId;
    lines: readonly ThumbnailLine[];
  },
  ports: ThumbnailPorts = { importImage: importImageFromUrl },
) {
  await attachVerifiedThumbnails(
    db,
    input.purchaseId,
    input.lines,
    (raw) => {
      if (!raw.imageUrl || !URL.canParse(raw.imageUrl)) return null;
      const parsed = new URL(raw.imageUrl);
      return parsed.origin === "https://cdn.shopify.com" ? parsed.href : null;
    },
    ports,
  );
}

/** Import the full-resolution twin first, falling back to the URL as given. */
async function importThumbnail(
  db: Database,
  imageUrl: string,
  filenamePrefix: string,
  ports: ThumbnailPorts,
) {
  const upgraded = upgradeShopifyThumbnailUrl(imageUrl);
  if (upgraded) {
    try {
      const imported = await ports.importImage(db, {
        sourceUrl: upgraded,
        filenamePrefix,
      });
      if (imported) return imported;
    } catch (error) {
      log.info("Full-resolution Shopify image unavailable; using thumbnail", {
        error,
      });
    }
  }
  return ports.importImage(db, { sourceUrl: imageUrl, filenamePrefix });
}

async function attachVerifiedThumbnails(
  db: Database,
  purchaseId: PurchaseId,
  lines: readonly ThumbnailLine[],
  verifyImageUrl: (line: ThumbnailLine) => string | null,
  ports: ThumbnailPorts,
) {
  const titleCount = new Map<string, number>();
  for (const line of lines)
    titleCount.set(line.title, (titleCount.get(line.title) ?? 0) + 1);
  const covers = ports.covers ?? databaseCovers(db);
  for (const raw of lines) {
    if ((titleCount.get(raw.title) ?? 0) > 1) continue;
    const imageUrl = verifyImageUrl(raw);
    if (!imageUrl) continue;
    try {
      const productId = await covers.lineProduct(purchaseId, raw.title);
      if (!productId || (await covers.hasCover(productId))) continue;
      const imported = await importThumbnail(
        db,
        imageUrl,
        `order-line-${productId}`,
        ports,
      );
      if (!imported) continue;
      await covers.attachCover({
        purchaseId,
        title: raw.title,
        productId,
        imported,
        productUrl: raw.productUrl,
      });
    } catch (error) {
      log.warn("Order line thumbnail skipped", {
        purchaseId,
        title: raw.title,
        error,
      });
    }
  }
}

function databaseCovers(db: Database): ThumbnailCovers {
  return {
    lineProduct: (purchaseId, title) => lineProduct(db, purchaseId, title),
    hasCover: (productId) => hasImage(db, productId),
    async attachCover({ purchaseId, title, productId, imported, productUrl }) {
      const imageId = await resolveOrThrow(db, "image", imported.imageId);
      await withTransaction(db, async (tx) => {
        await lockProductIdentifierParents(tx, [
          { entityId: productId, entityKind: "product" },
        ]);
        // A concurrent edit may have added an image, or relinked the line to
        // another Product, while the image was fetched.
        if (await hasImage(tx, productId)) return;
        if ((await lineProduct(tx, purchaseId, title)) !== productId) return;
        if (imported.created) {
          const validProductUrl =
            productUrl && URL.canParse(productUrl) ? productUrl : null;
          await tx
            .update(image)
            .set({
              source: "catalog",
              sourcePageUrl: validProductUrl,
              sourceName: validProductUrl
                ? new URL(validProductUrl).hostname
                : null,
            })
            .where(eq(image.id, imageId));
        }
        await tx.insert(entityAttachment).values({
          entityId: productId,
          entityKind: "product",
          role: "attachment",
          imageId,
          sortOrder: 0,
          purpose: "item",
          idempotencyKey: `${THUMBNAIL_ATTACHMENT_PREFIX}${purchaseId}:${productId}`,
        });
      });
    },
  };
}

/** The one Product the Purchase's same-titled Expenses name, or null when none or several. */
async function lineProduct(
  db: Database | DrizzleTransaction,
  purchaseId: PurchaseId,
  title: string,
) {
  const rows = await unwrapDb(db)
    .selectDistinct({ productId: expense.productId })
    .from(expense)
    .where(
      and(
        eq(expense.purchaseId, purchaseId),
        eq(expense.name, title),
        isNotNull(expense.productId),
        notDeleted(expense),
      ),
    )
    .limit(2);
  return rows.length === 1 ? rows[0]!.productId : null;
}

async function hasImage(db: Database | DrizzleTransaction, productId: string) {
  const [row] = await unwrapDb(db)
    .select({ id: entityAttachment.id })
    .from(entityAttachment)
    .where(
      and(
        eq(entityAttachment.entityId, productId),
        // Neither a label nor a packaging photo counts as an item cover.
        eq(entityAttachment.purpose, "item"),
        notDeleted(entityAttachment),
      ),
    )
    .limit(1);
  return Boolean(row);
}
