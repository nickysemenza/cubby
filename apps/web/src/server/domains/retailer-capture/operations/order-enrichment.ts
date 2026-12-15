import type {
  BrowserEnrichmentOutcome,
  BrowserLineEvidence,
} from "@cubby/schemas/browser-companion";
import { expenseLineBasisSchema } from "@cubby/schemas/expense-line-kind";
import {
  parseEntityId,
  parseShortcodeFor,
  type ImageShortcode,
  type ProductId,
  type ProductShortcode,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";

import { verifiedPageUrl } from "~/lib/vendor/safe-page-url";
import type { Database } from "~/server/db";
import type { BrowserLineLinkProposal } from "~/server/db/browser-companion-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { expense } from "~/server/db/schema";
import { requestOrderLineEnrichment } from "~/server/domains/purchase-import/repo/order-line-enrichment";
import { productHasDisplayableImageSql } from "~/server/entity-kernel/repo/image-media-sql";
import { product } from "~/server/generated/identity-storage-tables.gen";

import { sameStoreOrigin } from "../policy/domain-scope";
import type { CaptureMember } from "../repo/grants";
import { orderMemoryKey, recordLineLinkProposals } from "../repo/order-memory";
import { recordProductEvidence } from "../repo/product-evidence";
import {
  titlesMatch,
  type ClipPurchase,
  type ClipStoreVendor,
} from "./clip-handler";

type OrderLine = {
  expenseId: string;
  name: string;
  cost: bigint | null;
  lineKind: string;
  productQuantity: number | null;
  productId: string | null;
  productShortcode: string | null;
  hasCover: boolean;
};

export type LinkLineProductOutcome =
  | {
      kind: "linked";
      productId: ProductId;
      productShortcode: ProductShortcode;
      hasCover: boolean;
    }
  | {
      kind: "already_linked";
      productId: ProductId;
      productShortcode: ProductShortcode;
      hasCover: boolean;
    }
  | { kind: "ambiguous" }
  | { kind: "defer_proposal" }
  | { kind: "skipped" };

const centsOf = (value: number) => BigInt(Math.round(value * 100));

function unitPriceFor(
  costMinor: bigint | null,
  expenseQty: number | null,
  rowQty: number | undefined,
): number | null {
  if (costMinor === null || costMinor <= 0n) return null;
  const qty =
    expenseQty !== null && expenseQty > 0
      ? expenseQty
      : rowQty !== undefined && rowQty > 0
        ? rowQty
        : 1;
  const unitCents = Math.round(Number(costMinor) / qty);
  return unitCents > 0 ? unitCents / 100 : null;
}

/**
 * Pair submitted rows with the Purchase's existing item lines one to one: a
 * row pairs with the one line whose title it prints (and amount, when both
 * have one), and only when no other row claims that line. Anything else is
 * ambiguous or unmatched and is left alone, never guessed.
 */
function pairLines(
  rows: readonly BrowserLineEvidence[],
  lines: readonly Pick<OrderLine, "name" | "cost">[],
): { pairs: Map<number, number>; ambiguous: number; unmatched: number } {
  const candidates = rows.map((row) =>
    lines.flatMap((line, index) =>
      titlesMatch(row.title, line.name) &&
      (row.amount === undefined ||
        line.cost === null ||
        centsOf(row.amount) === line.cost)
        ? [index]
        : [],
    ),
  );
  const claims = new Map<number, number>();
  for (const found of candidates)
    for (const index of found) claims.set(index, (claims.get(index) ?? 0) + 1);
  const pairs = new Map<number, number>();
  let ambiguous = 0;
  let unmatched = 0;
  candidates.forEach((found, rowIndex) => {
    if (found.length === 0) unmatched++;
    else if (found.length > 1 || claims.get(found[0]!) !== 1) ambiguous++;
    else pairs.set(rowIndex, found[0]!);
  });
  return { pairs, ambiguous, unmatched };
}

/**
 * Enrich an itemized Purchase from browser-observed rows: each row paired to
 * exactly one existing line gives that line's Product a literal listing URL
 * on the store's own origin and, when the Product has no cover, the row's
 * staged thumbnail (consumed from this browser's reservation under the key's
 * fence). Catalog and cover lookups are queued for the paired Products.
 *
 * On an explicit member-clicked enrich (`linkUnlinkedProducts: true`), a paired
 * unlinked item line resolves an existing Product (by URL, SKU, or exact name)
 * or creates one and links only `Expense.productId` atomically under the
 * browser key's fence — never creating a duplicate when multiple Products match
 * and never touching money columns. On automatic/passive enrichment
 * (`linkUnlinkedProducts: false`), unlinked lines only stage advisory
 * Product-link proposals on the order's memory.
 *
 * Money is out of reach by construction: nothing here writes a Purchase, an
 * Expense amount/lineKind/allocation, or a settlement.
 */
export async function enrichOrderLines(
  deps: {
    db: Database;
    member: CaptureMember;
    /** Attach a staged upload to a Product and pin it as its cover. */
    attachCover(
      productShortcode: string,
      uploadId: ImageShortcode,
      sourcePageUrl: string,
    ): Promise<ImageShortcode>;
    /**
     * Resolve an existing Product or create one and link `Expense.productId`
     * atomically under the browser key's fence. Never writes money columns.
     */
    linkLineProduct?(input: {
      purchaseId: string;
      expenseId: string;
      name: string;
      rowTitle: string;
      rowAmount?: number | undefined;
      price: number | null;
      url: string | null;
      sku: string | null;
      vendorId: VendorId;
      vendorIds: readonly VendorId[];
      exactVendorIds: readonly VendorId[];
      sourcePageUrl: string;
    }): Promise<LinkLineProductOutcome>;
    /** Run a write under the browser key's fence. */
    fenced<T>(write: (tx: Database) => Promise<T>): Promise<T>;
    /** Mark a staged upload as retained in a line-link proposal so post-clip cleanup keeps it. */
    onRetainStagedMedia?: (key: ImageShortcode) => void;
  },
  input: {
    purchase: ClipPurchase;
    vendor: ClipStoreVendor;
    lines: readonly BrowserLineEvidence[];
    pageUrl: string;
    linkUnlinkedProducts?: boolean;
  },
): Promise<BrowserEnrichmentOutcome & { attachedMedia: ImageShortcode[] }> {
  const { db, member } = deps;
  const rows = await repositoryQueries(db)
    .select({
      expenseId: expense.id,
      name: expense.name,
      cost: expense.cost,
      lineKind: expense.lineKind,
      productQuantity: expense.productQuantity,
      productId: expense.productId,
      productShortcode: product.shortcode,
      hasCover: productHasDisplayableImageSql(sql.raw('"Expense"."productId"')),
    })
    .from(expense)
    .leftJoin(
      product,
      and(eq(product.id, expense.productId), isNull(product.deletedAt)),
    )
    .where(
      and(
        eq(expense.purchaseId, parseEntityId("purchase", input.purchase.id)),
        isNull(expense.deletedAt),
        eq(expense.lineBasis, expenseLineBasisSchema.enum.item_line),
        inArray(expense.lineKind, ["principal", "unclassified"]),
      ),
    );
  const lines: OrderLine[] = rows.map((row) => ({
    expenseId: row.expenseId,
    name: row.name,
    cost: row.cost,
    lineKind: row.lineKind,
    productQuantity: row.productQuantity,
    productId: row.productShortcode ? (row.productId as string | null) : null,
    productShortcode: row.productShortcode,
    hasCover: !!row.hasCover,
  }));
  const { pairs, ambiguous, unmatched } = pairLines(input.lines, lines);
  const pageHost = new URL(input.pageUrl).hostname;
  const enriched = new Set<string>();
  const linkedProducts = new Set<string>();
  const covered = new Set<string>();
  const attachedMedia: ImageShortcode[] = [];
  const productIds = new Set<ProductId>();
  const proposals: Omit<BrowserLineLinkProposal, "observedAt">[] = [];
  // A staged upload is promoted once: two lines sharing one thumbnail key
  // cover only the first Product, never fail the second on a spent key.
  const promoted = new Set<string>();

  // Rows paired to a line but carrying nothing usable (an unlinked line with
  // no store URL, no safe thumbnail and no SKU on a passive/proposal-only run)
  // enrich nothing: they are counted as unmatched, never as matched.
  let skipped = 0;
  let extraAmbiguous = 0;
  for (const [rowIndex, lineIndex] of pairs) {
    const row = input.lines[rowIndex]!;
    const line = lines[lineIndex]!;
    const productUrl = row.productUrl ? verifiedPageUrl(row.productUrl) : null;
    const storeUrl =
      productUrl && sameStoreOrigin(new URL(productUrl).hostname, pageHost)
        ? productUrl
        : null;
    // A staged thumbnail is promoted only beside a verified non-denied image
    // URL (already filtered by `safeLineEvidence`).
    const stagedMediaKey =
      row.stagedMediaKey && row.imageUrl && verifiedPageUrl(row.imageUrl)
        ? row.stagedMediaKey
        : null;
    let resolvedProductId: ProductId | null =
      line.productId && line.productShortcode
        ? parseEntityId("product", line.productId)
        : null;
    let resolvedShortcode: string | null = line.productShortcode;
    let hasCover = line.hasCover;

    if (!resolvedProductId || !resolvedShortcode) {
      if (
        input.linkUnlinkedProducts &&
        line.lineKind === "principal" &&
        deps.linkLineProduct
      ) {
        const outcome = await deps.linkLineProduct({
          purchaseId: input.purchase.id,
          expenseId: line.expenseId,
          name: line.name,
          rowTitle: row.title,
          ...(row.amount !== undefined ? { rowAmount: row.amount } : {}),
          price: unitPriceFor(line.cost, line.productQuantity, row.quantity),
          url: storeUrl,
          sku: row.sku ?? null,
          vendorId: input.vendor.vendorId,
          vendorIds: input.vendor.vendorIds,
          exactVendorIds: [input.vendor.vendorId],
          sourcePageUrl: input.pageUrl,
        });
        if (outcome.kind === "linked" || outcome.kind === "already_linked") {
          resolvedProductId = outcome.productId;
          resolvedShortcode = outcome.productShortcode;
          hasCover = outcome.hasCover;
          if (outcome.kind === "linked") {
            linkedProducts.add(outcome.productId);
            enriched.add(outcome.productId);
          }
        } else if (outcome.kind === "defer_proposal") {
          if (storeUrl || stagedMediaKey || row.sku)
            proposals.push({
              expenseId: line.expenseId,
              title: line.name,
              productUrl: storeUrl,
              sku: row.sku ?? null,
              stagedMediaKey,
            });
          else skipped++;
          continue;
        } else if (outcome.kind === "ambiguous") {
          if (storeUrl || stagedMediaKey || row.sku)
            proposals.push({
              expenseId: line.expenseId,
              title: line.name,
              productUrl: storeUrl,
              sku: row.sku ?? null,
              stagedMediaKey,
            });
          else extraAmbiguous++;
          continue;
        } else {
          skipped++;
          continue;
        }
      } else {
        // A SKU alone is still evidence: it is staged as a proposal under this
        // exact Vendor, never compared against a sibling store's SKUs.
        if (storeUrl || stagedMediaKey || row.sku)
          proposals.push({
            expenseId: line.expenseId,
            title: line.name,
            productUrl: storeUrl,
            sku: row.sku ?? null,
            stagedMediaKey,
          });
        else skipped++;
        continue;
      }
    }

    productIds.add(resolvedProductId);
    if (
      storeUrl &&
      (await deps.fenced((tx) =>
        recordProductEvidence(tx, member, {
          vendorId: input.vendor.vendorId,
          productId: resolvedProductId,
          url: storeUrl,
          sku: row.sku ?? null,
        }),
      ))
    )
      enriched.add(resolvedProductId);
    if (
      stagedMediaKey &&
      !hasCover &&
      !covered.has(resolvedProductId) &&
      !promoted.has(stagedMediaKey)
    ) {
      promoted.add(stagedMediaKey);
      attachedMedia.push(
        await deps.attachCover(
          parseShortcodeFor("product", resolvedShortcode),
          stagedMediaKey,
          input.pageUrl,
        ),
      );
      covered.add(resolvedProductId);
      enriched.add(resolvedProductId);
    }
  }
  const queued = productIds.size
    ? await deps.fenced((tx) =>
        requestOrderLineEnrichment(tx, { productIds: [...productIds] }),
      )
    : { requestedCovers: [] };
  const orderKey = input.purchase.orderId
    ? orderMemoryKey(input.purchase.orderId)
    : null;
  const staged = proposals.length
    ? await deps.fenced((tx) =>
        recordLineLinkProposals(tx, member, {
          vendorId: input.vendor.vendorId,
          orderKey: orderKey ?? `page:purchase:${input.purchase.id}`,
          orderId: input.purchase.orderId,
          purchaseId: input.purchase.id,
          proposals,
        }),
      )
    : 0;
  for (const proposal of proposals) {
    if (proposal.stagedMediaKey) {
      deps.onRetainStagedMedia?.(
        parseShortcodeFor("image", proposal.stagedMediaKey),
      );
    }
  }
  return {
    matchedLineCount: pairs.size - skipped - extraAmbiguous,
    ambiguousLineCount: ambiguous + extraAmbiguous,
    unmatchedLineCount: unmatched + skipped,
    enrichedProductsCount: enriched.size,
    linkedProductsCount: linkedProducts.size,
    attachedCoversCount: covered.size,
    queuedEnrichmentCount: queued.requestedCovers.length + staged,
    attachedMedia,
  };
}
