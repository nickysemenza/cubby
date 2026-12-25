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
import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";

import { requestOrderLineEnrichment } from "~/domains/purchase-import/server/repo/order-line-enrichment";
import { readItemizations } from "~/domains/purchase-money/server/repo/purchase-itemization";
import type { BrowserExtractedOrder } from "~/server/ai/policy/prompts/browser-clip";
import type { Database } from "~/server/db";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { expense } from "~/server/db/schema";
import { productHasDisplayableImageSql } from "~/server/entity-kernel/repo/image-media-sql";
import { product } from "~/server/generated/identity-storage-tables.gen";

import {
  bookedLineTitle,
  type StoredPart,
} from "../policy/ai-receipt-extraction";
import { sameStoreOrigin } from "../policy/domain-scope";
import { pairMutuallyUnique } from "../policy/pair-lines";
import {
  matchesProductTitles,
  titleEvidenceTokenSet,
} from "../policy/repair-title-proof";
import type { CaptureMember } from "../repo/grants";
import {
  listingSkuConflict,
  recordProductEvidence,
} from "../repo/product-evidence";
import { recordedPayments } from "../repo/recorded-payments";
import {
  titlesMatch,
  type ClipPurchase,
  type ClipStoreVendor,
} from "./clip-handler";

type OrderLine = {
  expenseId: string;
  name: string;
  cost: bigint | null;
  lineKind: typeof expense.$inferSelect.lineKind;
  productName: string | null;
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
  rows: readonly Pick<BrowserLineEvidence, "title" | "amount">[],
  lines: readonly Pick<OrderLine, "name" | "cost">[],
): { pairs: Map<number, number>; ambiguous: number; unmatched: number } {
  return pairMutuallyUnique(
    rows,
    lines,
    (row, line) =>
      titlesMatch(row.title, line.name) &&
      (row.amount === undefined ||
        line.cost === null ||
        centsOf(row.amount) === line.cost),
  );
}

const itemLinesOf = (purchase: Pick<ClipPurchase, "id">) =>
  and(
    eq(expense.purchaseId, parseEntityId("purchase", purchase.id)),
    isNull(expense.deletedAt),
    eq(expense.lineBasis, expenseLineBasisSchema.enum.item_line),
    inArray(expense.lineKind, ["principal", "unclassified"]),
  );

/**
 * Whether the page prints exactly the Purchase's item lines, and one posted
 * bank charge paid exactly the page's total, on the card if it prints one.
 * With `stored`, whatever paid it, if it was booked with that same part.
 */
export async function isRecordedInFull(
  db: Database,
  purchase: Pick<ClipPurchase, "id">,
  order: {
    total: number | null;
    lines: readonly Pick<
      BrowserExtractedOrder["lines"][number],
      "title" | "quantity" | "unit" | "amount"
    >[];
    payments: readonly { cardLastFour?: string | null | undefined }[];
  },
  stored: Pick<StoredPart, "label" | "storedMinor"> | null = null,
): Promise<boolean> {
  if (stored) {
    const booked = (
      await readItemizations(db, parseEntityId("purchase", purchase.id))
    ).find(({ undone }) => !undone)?.receipt.stored;
    if (booked?.minor !== stored.storedMinor || booked.label !== stored.label)
      return false;
  }
  const lines = await repositoryQueries(db)
    .select({ name: expense.name, cost: expense.cost })
    .from(expense)
    .where(itemLinesOf(purchase));
  const rows = order.lines.map((line) => ({
    title: bookedLineTitle(line),
    amount: line.amount ?? undefined,
  }));
  const [paid, ...more] = await recordedPayments(
    db,
    parseEntityId("purchase", purchase.id),
  );
  const total = centsOf(order.total ?? 0);
  const card = order.payments[0]?.cardLastFour;
  return (
    order.lines.every((line) => line.amount !== null) &&
    lines.every((line) => line.cost !== null) &&
    rows.length === lines.length &&
    pairLines(rows, lines).pairs.size === lines.length &&
    (stored !== null ||
      (more.length === 0 &&
        paid?.status === "posted" &&
        paid.amountMinor === total &&
        paid.chargeMinor === total &&
        (!card || !paid.known.length || paid.known.includes(card))))
  );
}

// A shared listing or a previous Expense assignment can point at another
// variant. Require the same order, line and catalog names for both paths.
export async function matchesOrderVariant(
  tx: Database,
  member: CaptureMember,
  productId: ProductId,
  input: {
    name: string;
    rowTitle: string;
    url: string | null;
    sku: string | null;
    vendorId: VendorId;
  },
) {
  const [current] = await repositoryQueries(tx)
    .select({ name: product.name })
    .from(product)
    .where(and(eq(product.id, productId), isNull(product.deletedAt)))
    .for("share");
  if (
    !current ||
    !matchesProductTitles(titleEvidenceTokenSet(input.rowTitle), [
      input.name,
      current.name,
    ])
  )
    return false;
  return (
    !input.url ||
    !input.sku ||
    !(await listingSkuConflict(tx, member, {
      productId,
      vendorId: input.vendorId,
      url: input.url,
      sku: input.sku,
    }))
  );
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
      stillMatches: (tx: Database) => Promise<boolean>,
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
      productName: product.name,
      hasCover: productHasDisplayableImageSql(sql.raw('"Expense"."productId"')),
    })
    .from(expense)
    .leftJoin(
      product,
      and(eq(product.id, expense.productId), isNull(product.deletedAt)),
    )
    .where(itemLinesOf(input.purchase));
  const lines: OrderLine[] = rows.map((row) => ({
    expenseId: row.expenseId,
    name: row.name,
    cost: row.cost,
    lineKind: row.lineKind,
    productQuantity: row.productQuantity,
    productId: row.productShortcode ? (row.productId as string | null) : null,
    productShortcode: row.productShortcode,
    productName: row.productName,
    hasCover: !!row.hasCover,
  }));
  const { pairs, ambiguous, unmatched } = pairLines(input.lines, lines);
  const pageHost = new URL(input.pageUrl).hostname;
  const enriched = new Set<string>();
  const linkedProducts = new Set<string>();
  const covered = new Set<string>();
  const attachedMedia: ImageShortcode[] = [];
  const productIds = new Set<ProductId>();
  // A staged upload is promoted once: two lines sharing one thumbnail key
  // cover only the first Product, never fail the second on a spent key.
  const promoted = new Set<string>();

  // Rows paired to an unlinked line when passive/ambiguous enrich nothing
  // directly (Pi repair handles unlinked catalog resolution with approval).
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
    // URL (already filtered by `resolveEvidenceBindings`).
    const stagedMediaKey =
      row.stagedMediaKey && row.imageUrl && verifiedPageUrl(row.imageUrl)
        ? row.stagedMediaKey
        : null;
    if (
      line.productName !== null &&
      !matchesProductTitles(titleEvidenceTokenSet(row.title), [
        line.name,
        line.productName,
      ])
    ) {
      extraAmbiguous++;
      continue;
    }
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
        } else if (outcome.kind === "ambiguous") {
          extraAmbiguous++;
          continue;
        } else {
          skipped++;
          continue;
        }
      } else {
        skipped++;
        continue;
      }
    }

    const productId = resolvedProductId;
    const stillMatches = async (tx: Database) => {
      const [current] = await repositoryQueries(tx)
        .select({ cost: expense.cost })
        .from(expense)
        .where(
          and(
            eq(expense.id, parseEntityId("expense", line.expenseId)),
            eq(
              expense.purchaseId,
              parseEntityId("purchase", input.purchase.id),
            ),
            eq(expense.productId, productId),
            eq(expense.name, line.name),
            eq(expense.lineKind, line.lineKind),
            eq(expense.lineBasis, "item_line"),
            isNull(expense.deletedAt),
          ),
        )
        .for("share");
      return (
        !!current &&
        current.cost === line.cost &&
        matchesOrderVariant(tx, member, productId, {
          name: line.name,
          rowTitle: row.title,
          vendorId: input.vendor.vendorId,
          url: storeUrl,
          sku: row.sku ?? null,
        })
      );
    };
    const saved = storeUrl
      ? await deps.fenced(async (tx) => {
          if (!(await stillMatches(tx))) return null;
          return recordProductEvidence(tx, member, {
            vendorId: input.vendor.vendorId,
            productId,
            url: storeUrl,
            sku: row.sku ?? null,
          });
        })
      : false;
    if (saved === null) {
      extraAmbiguous++;
      continue;
    }
    productIds.add(productId);
    if (saved) enriched.add(productId);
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
          stillMatches,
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
  return {
    matchedLineCount: pairs.size - skipped - extraAmbiguous,
    ambiguousLineCount: ambiguous + extraAmbiguous,
    unmatchedLineCount: unmatched + skipped,
    enrichedProductsCount: enriched.size,
    linkedProductsCount: linkedProducts.size,
    attachedCoversCount: covered.size,
    queuedEnrichmentCount: queued.requestedCovers.length,
    attachedMedia,
  };
}
