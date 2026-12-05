import type { PurchaseId } from "@cubby/schemas/identifiers";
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

type ThumbnailPorts = {
  importImage: (
    db: Database,
    params: { sourceUrl: string; filenamePrefix: string },
  ) => Promise<{ imageId: string; created: boolean } | null>;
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
  for (const raw of lines) {
    // A title two lines share cannot name one Product; skip rather than guess.
    if ((titleCount.get(raw.title) ?? 0) > 1) continue;
    const imageUrl = verifyImageUrl(raw);
    if (!imageUrl) continue;
    try {
      const productId = await lineProduct(db, purchaseId, raw.title);
      if (!productId || (await hasImage(db, productId))) continue;
      const imported = await ports.importImage(db, {
        sourceUrl: imageUrl,
        filenamePrefix: `order-line-${productId}`,
      });
      if (!imported) continue;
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
              sourcePageUrl: raw.productUrl ?? null,
              sourceName: raw.productUrl
                ? new URL(raw.productUrl).hostname
                : null,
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
    } catch (error) {
      log.warn("Order line thumbnail skipped", {
        purchaseId,
        title: raw.title,
        error,
      });
    }
  }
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
