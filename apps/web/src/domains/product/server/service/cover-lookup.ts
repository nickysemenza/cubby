/**
 * The `product.cover-lookup` Pass: automatic catalog covers, outside saves.
 *
 * Each page claims a few due `ProductCoverLookup` requests, asks the catalog
 * provider for an image, stages it outside any transaction and publishes it in
 * one fenced transaction that re-checks the request's input identity. A
 * provider or storage failure spends one bounded attempt, keeps its raw
 * message on the request and surfaces as the page's item error; it never
 * touches the Product or any derived read.
 *
 * An order-line request already names its image: the retained line's URL,
 * tried at full resolution first for a sized Shopify thumbnail. Its binding is
 * re-read before the fetch, and again under the money lock at publication.
 */
import { systemActor } from "@cubby/schemas/context";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";

import {
  discardStagedCatalogImage,
  stageCatalogImage,
  type StagedCatalogImage,
} from "~/domains/image/server/repo/image-storage";
import { nextCatalogLookupAt } from "~/domains/product/server/repo/catalog-requests";
import {
  cancelProductCoverLookup,
  claimDueProductCoverLookups,
  nextProductCoverLookupAt,
  type ProductCoverLookupClaim,
  productCoverLookupFence,
  productCoverLookupRefusal,
  publishProductCoverLookup,
  recordProductCoverLookupFailure,
  settleProductCoverLookupWithoutImage,
} from "~/domains/product/server/repo/cover-lookup";
import {
  isOrderLineCoverCode,
  upgradeShopifyThumbnailUrl,
} from "~/domains/product/server/repo/order-line-cover";
import {
  CATALOG_LOOKUP_PAGE_SIZE,
  runCatalogPage,
} from "~/domains/product/server/service/catalog-identity";
import { createUpcLookupService } from "~/domains/product/server/service/upc-lookup";
import type { Database } from "~/server/db";
import { createLogger } from "~/server/observability/log";

const log = createLogger("product-cover-lookup");

/** Each request may fetch and upload an image, so pages stay small. */
const PRODUCT_COVER_LOOKUP_PAGE_SIZE = 3;

/** The external seams: the catalog provider and object storage. */
export interface ProductCoverLookupPorts {
  /** The catalog image for a code, or null when it has none; throws on provider failure. */
  imageUrlFor(code: string): Promise<string | null>;
  stage(
    db: Database,
    input: { sourceUrl: string; filename: string },
  ): Promise<StagedCatalogImage>;
  discard(db: Database, staged: StagedCatalogImage): Promise<void>;
}

const productCoverLookupPorts = (db: Database): ProductCoverLookupPorts => {
  const upc = createUpcLookupService(db);
  return {
    imageUrlFor: async (code) => (await upc.lookup(code))?.imageUrl ?? null,
    stage: stageCatalogImage,
    discard: discardStagedCatalogImage,
  };
};

export type Fenced = <T>(work: (tx: Database) => Promise<T>) => Promise<T>;

export interface ProductCoverLookupPage {
  claimed: number;
  retired: number;
  failures: Error[];
  /** The page stopped before finding nothing due; more may be due now. */
  more: boolean;
  /** The earliest pending retry when nothing else is due. */
  nextAt: Date | null;
}

/** Stage an order-line image, preferring a sized Shopify thumbnail's original. */
async function stageOrderLineImage(
  db: Database,
  ports: ProductCoverLookupPorts,
  sourceUrl: string,
  filename: string,
): Promise<StagedCatalogImage> {
  const upgraded = upgradeShopifyThumbnailUrl(sourceUrl);
  if (upgraded) {
    try {
      return await ports.stage(db, { sourceUrl: upgraded, filename });
    } catch (error) {
      log.info("Full-resolution Shopify image unavailable; using thumbnail", {
        error,
      });
    }
  }
  return ports.stage(db, { sourceUrl, filename });
}

async function lookupAndPublish(
  db: Database,
  ports: ProductCoverLookupPorts,
  fenced: Fenced,
  claim: ProductCoverLookupClaim,
): Promise<void> {
  // Spend no provider call on a request an edit already overtook.
  const refusal = await productCoverLookupRefusal(db, claim);
  if (refusal) {
    await fenced((tx) => cancelProductCoverLookup(tx, claim, refusal));
    return;
  }
  const orderLine = isOrderLineCoverCode(claim.lookupCode);
  const sourceUrl = orderLine
    ? claim.sourceUrl
    : await ports.imageUrlFor(claim.lookupCode);
  if (!sourceUrl) {
    await fenced((tx) => settleProductCoverLookupWithoutImage(tx, claim));
    return;
  }
  const staged = orderLine
    ? await stageOrderLineImage(
        db,
        ports,
        sourceUrl,
        `order-line-${claim.productId}`,
      )
    : await ports.stage(db, {
        sourceUrl,
        filename: `upc-${claim.lookupCode}`,
      });
  let published = false;
  try {
    published = (
      await fenced((tx) =>
        publishProductCoverLookup(tx, claim, staged, systemActor()),
      )
    ).published;
  } finally {
    if (!published) await ports.discard(db, staged);
  }
}

/**
 * Claim and settle due requests one at a time, up to `limit`. Each claim
 * spends an attempt and pushes the row out, so a page claims the next row only
 * once it can work it: past the caller's deadline it stops with `more` and
 * leaves every unclaimed row due and unspent.
 */
export async function runProductCoverLookupPage(
  db: Database,
  ports: ProductCoverLookupPorts,
  fenced: Fenced,
  options: {
    limit: number;
    expired?: () => boolean;
    beforeItem?: () => Promise<void>;
    rethrowControl?: (error: unknown) => void;
  },
): Promise<ProductCoverLookupPage> {
  const failures: Error[] = [];
  let claimed = 0;
  let retired = 0;
  let drained = false;
  while (claimed + retired < options.limit) {
    if (claimed + retired > 0 && options.expired?.()) break;
    await options.beforeItem?.();
    const {
      claims: [claim],
      retired: newlyRetired,
    } = await fenced((tx) => claimDueProductCoverLookups(tx, 1));
    retired += newlyRetired;
    if (newlyRetired) continue;
    if (!claim) {
      drained = true;
      break;
    }
    claimed += 1;
    try {
      await lookupAndPublish(db, ports, fenced, claim);
    } catch (error) {
      options.rethrowControl?.(error);
      const message = `Cover lookup for ${claim.lookupCode} failed: ${getErrorMessage(error)}`;
      const outcome = await fenced((tx) =>
        recordProductCoverLookupFailure(tx, claim, message),
      );
      if (outcome === "superseded") continue;
      failures.push(
        new Error(
          `${message} (attempt ${claim.attempts}, ${outcome === "failed" ? "giving up" : "will retry"})`,
          { cause: error },
        ),
      );
    }
  }
  const more = !drained;
  return {
    claimed,
    retired,
    failures,
    more,
    nextAt: more ? null : await nextProductCoverLookupAt(db),
  };
}

/** Runs one bounded product cover lookup page directly (ADR 0036). */
export async function runDirectProductCoverLookup(
  db: Database,
  options: { skipOverdueWhenIdle?: boolean } = {},
): Promise<Omit<ProductCoverLookupPage, "more" | "retired">> {
  const claimCutoff = new Date();
  const catalogClaimed = await runCatalogPage(db);
  const page = await runProductCoverLookupPage(
    db,
    productCoverLookupPorts(db),
    productCoverLookupFence(db),
    { limit: PRODUCT_COVER_LOOKUP_PAGE_SIZE },
  );
  if (page.failures.length > 0)
    log.warn("Product cover lookup attempts failed", {
      failures: page.failures.map((failure) => failure.message),
      claimed: page.claimed,
    });
  const claimed = page.claimed + page.retired + catalogClaimed;
  const after =
    claimed === 0 && options.skipOverdueWhenIdle ? claimCutoff : undefined;
  const [catalogAt, coverAt] = await Promise.all([
    catalogClaimed === CATALOG_LOOKUP_PAGE_SIZE
      ? new Date()
      : nextCatalogLookupAt(db, after),
    page.more || after ? nextProductCoverLookupAt(db, after) : page.nextAt,
  ]);
  const nextAt =
    catalogAt && coverAt
      ? catalogAt <= coverAt
        ? catalogAt
        : coverAt
      : (catalogAt ?? coverAt);
  return {
    claimed,
    failures: page.failures,
    nextAt,
  };
}
