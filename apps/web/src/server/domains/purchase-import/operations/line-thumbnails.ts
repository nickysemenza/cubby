import type { PurchaseId } from "@cubby/schemas/identifiers";
import { validateExternalHttpUrl } from "@cubby/shared/external-fetch";
import { createLogger } from "@cubby/worker-tracing";
import { and, eq, isNotNull } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { getDb, unwrapDb, withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { entityAttachment, expense, image } from "~/server/db/schema";
import { importImageFromUrl } from "~/server/domains/image/repo/image-storage";
import { lockProductIdentifierParents } from "~/server/domains/product/repo/identifier-locks";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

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
  attachCover: (input: {
    purchaseId: PurchaseId;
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

/**
 * After a retailer capture commits against a known Purchase, give each
 * image-less Product its capture line image as the item cover: the order
 * line shows the exact variant bought. Only a public `https:` URL is taken;
 * the importer re-validates it against the external-fetch SSRF policy. Runs
 * outside the capture transaction, best-effort per line.
 */
export async function attachRetailerCaptureLineThumbnails(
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
      if (!raw.imageUrl) return null;
      try {
        const url = validateExternalHttpUrl(raw.imageUrl);
        return url.protocol === "https:" ? url.href : null;
      } catch {
        return null;
      }
    },
    ports,
  );
}

// Shopify's legacy size suffixes, e.g. `name_compact_cropped.jpg` or
// `name_100x100.jpg`; the unsuffixed file is the full-resolution original.
const SHOPIFY_THUMBNAIL_SUFFIX =
  /_(?:pico|icon|thumb|small|compact|medium|\d{2,4}x\d{0,4})(?:_crop(?:ped|_center))?(?=\.[a-z0-9]{2,5}$)/iu;

/**
 * The full-resolution twin of a Shopify CDN thumbnail URL, or null when the
 * URL is not a sized Shopify thumbnail. The query (`?v=`) is kept.
 */
export function upgradeShopifyThumbnailUrl(imageUrl: string): string | null {
  if (!URL.canParse(imageUrl)) return null;
  const url = new URL(imageUrl);
  if (url.protocol !== "https:" || url.hostname !== "cdn.shopify.com")
    return null;
  const upgraded = url.pathname.replace(SHOPIFY_THUMBNAIL_SUFFIX, "");
  if (upgraded === url.pathname) return null;
  url.pathname = upgraded;
  return url.href;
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
    // A title two lines share cannot name one Product; skip rather than guess.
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
    async attachCover({ purchaseId, productId, imported, productUrl }) {
      const imageId = await resolveOrThrow(db, "image", imported.imageId);
      await withTransaction(db, async (tx) => {
        await lockProductIdentifierParents(tx, [
          { entityId: productId, entityKind: "product" },
        ]);
        // A concurrent edit may have added an image since the check above.
        if (await hasImage(tx, productId)) return;
        if (imported.created)
          await tx
            .update(image)
            .set({
              source: "catalog",
              sourcePageUrl: productUrl ?? null,
              sourceName: productUrl ? new URL(productUrl).hostname : null,
            })
            .where(eq(image.id, imageId));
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

async function lineProduct(
  db: Database,
  purchaseId: PurchaseId,
  title: string,
) {
  const [row] = await getDb(db)
    .select({ productId: expense.productId })
    .from(expense)
    .where(
      and(
        eq(expense.purchaseId, purchaseId),
        eq(expense.name, title),
        isNotNull(expense.productId),
        notDeleted(expense),
      ),
    )
    .limit(1);
  return row?.productId ?? null;
}

async function hasImage(db: Database | DrizzleTransaction, productId: string) {
  const [row] = await unwrapDb(db)
    .select({ id: entityAttachment.id })
    .from(entityAttachment)
    .where(
      and(
        eq(entityAttachment.entityId, productId),
        // A label photo is never a cover, so it does not count as one.
        eq(entityAttachment.purpose, "item"),
        notDeleted(entityAttachment),
      ),
    )
    .limit(1);
  return Boolean(row);
}
