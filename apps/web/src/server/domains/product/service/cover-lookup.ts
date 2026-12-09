/**
 * The `product.cover-lookup` Pass: automatic catalog covers, outside saves.
 *
 * Each page claims a few due `ProductCoverLookup` requests, asks the catalog
 * provider for an image, stages it outside any transaction and publishes it in
 * one fenced transaction that re-checks the request's input identity. A
 * provider or storage failure spends one bounded attempt, keeps its raw
 * message on the request and surfaces as the page's item error; it never
 * touches the Product or any derived read.
 */
import { systemActor } from "@cubby/schemas/context";
import { getErrorMessage } from "@cubby/shared";

import { scrubErrorMessage } from "~/lib/error-diagnostics";
import type { Database } from "~/server/db";
import {
  discardStagedCatalogImage,
  stageCatalogImage,
  type StagedCatalogImage,
} from "~/server/domains/image/repo/image-storage";
import {
  cancelProductCoverLookup,
  claimDueProductCoverLookups,
  nextProductCoverLookupAt,
  type ProductCoverLookupClaim,
  productCoverLookupRefusal,
  publishProductCoverLookup,
  recordProductCoverLookupFailure,
  settleProductCoverLookupWithoutImage,
} from "~/server/domains/product/repo/cover-lookup";
import { createUpcLookupService } from "~/server/domains/product/service/upc-lookup";

/** Each request may fetch and upload an image, so pages stay small. */
export const PRODUCT_COVER_LOOKUP_PAGE_SIZE = 3;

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

export const productCoverLookupPorts = (
  db: Database,
): ProductCoverLookupPorts => {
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
  failures: Error[];
  /** The page stopped before finding nothing due; more may be due now. */
  more: boolean;
  /** The earliest pending retry when nothing else is due. */
  nextAt: Date | null;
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
  const sourceUrl = await ports.imageUrlFor(claim.lookupCode);
  if (!sourceUrl) {
    await fenced((tx) => settleProductCoverLookupWithoutImage(tx, claim));
    return;
  }
  const staged = await ports.stage(db, {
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
  let drained = false;
  while (claimed < options.limit) {
    if (claimed > 0 && options.expired?.()) break;
    await options.beforeItem?.();
    const [claim] = await fenced((tx) => claimDueProductCoverLookups(tx, 1));
    if (!claim) {
      drained = true;
      break;
    }
    claimed += 1;
    try {
      await lookupAndPublish(db, ports, fenced, claim);
    } catch (error) {
      options.rethrowControl?.(error);
      const message = scrubErrorMessage(
        `Cover lookup for ${claim.lookupCode} failed: ${getErrorMessage(error)}`,
      );
      const outcome = await fenced((tx) =>
        recordProductCoverLookupFailure(tx, claim, message),
      );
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
    failures,
    more,
    nextAt: more ? null : await nextProductCoverLookupAt(db),
  };
}

/** Runs one bounded product cover lookup page directly (ADR 0036). */
export async function runDirectProductCoverLookup(
  db: Database,
): Promise<ProductCoverLookupPage> {
  return runProductCoverLookupPage(
    db,
    productCoverLookupPorts(db),
    async (work) => work(db),
    { limit: PRODUCT_COVER_LOOKUP_PAGE_SIZE },
  );
}
