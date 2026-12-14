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
} from "@cubby/schemas/identifiers";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import type { BrowserLineLinkProposal } from "~/server/db/browser-companion-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { expense } from "~/server/db/schema";
import { requestOrderLineEnrichment } from "~/server/domains/purchase-import/repo/order-line-enrichment";
import { productHasDisplayableImageSql } from "~/server/entity-kernel/repo/image-media-sql";
import { product } from "~/server/generated/identity-storage-tables.gen";

import { sameStoreOrigin, verifiedPageUrl } from "../policy/domain-scope";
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
  productId: string | null;
  productShortcode: string | null;
  hasCover: boolean;
};

const centsOf = (value: number) => BigInt(Math.round(value * 100));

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
 * fence). Catalog and cover lookups are queued for the paired Products. A
 * paired line with no Product yet is never skipped silently: its row's
 * listing URL, SKU and staged thumbnail key are staged as a Product-link
 * proposal on the order's memory, counted as queued.
 *
 * Money is out of reach by construction: nothing here writes a Purchase, an
 * Expense, an allocation or a settlement; only Product evidence, images,
 * proposals and lookup requests.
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
    /** Run a write under the browser key's fence. */
    fenced<T>(write: (tx: Database) => Promise<T>): Promise<T>;
  },
  input: {
    purchase: ClipPurchase;
    vendor: ClipStoreVendor;
    lines: readonly BrowserLineEvidence[];
    pageUrl: string;
  },
): Promise<BrowserEnrichmentOutcome & { attachedMedia: ImageShortcode[] }> {
  const { db, member } = deps;
  const rows = await repositoryQueries(db)
    .select({
      expenseId: expense.id,
      name: expense.name,
      cost: expense.cost,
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
    productId: row.productShortcode ? (row.productId as string | null) : null,
    productShortcode: row.productShortcode,
    hasCover: !!row.hasCover,
  }));
  const { pairs, ambiguous, unmatched } = pairLines(input.lines, lines);
  const pageHost = new URL(input.pageUrl).hostname;
  const enriched = new Set<string>();
  const covered = new Set<string>();
  const attachedMedia: ImageShortcode[] = [];
  const productIds = new Set<ProductId>();
  const proposals: Omit<BrowserLineLinkProposal, "observedAt">[] = [];
  // A staged upload is promoted once: two lines sharing one thumbnail key
  // cover only the first Product, never fail the second on a spent key.
  const promoted = new Set<string>();

  for (const [rowIndex, lineIndex] of pairs) {
    const row = input.lines[rowIndex]!;
    const line = lines[lineIndex]!;
    const productUrl = row.productUrl ? verifiedPageUrl(row.productUrl) : null;
    const storeUrl =
      productUrl && sameStoreOrigin(new URL(productUrl).hostname, pageHost)
        ? productUrl
        : null;
    if (!line.productId || !line.productShortcode) {
      if (storeUrl || row.stagedMediaKey)
        proposals.push({
          expenseId: line.expenseId,
          title: line.name,
          productUrl: storeUrl,
          sku: row.sku ?? null,
          stagedMediaKey: row.stagedMediaKey ?? null,
        });
      continue;
    }
    const productId = parseEntityId("product", line.productId);
    productIds.add(productId);
    if (
      storeUrl &&
      (await deps.fenced((tx) =>
        recordProductEvidence(tx, member, {
          vendorId: input.vendor.vendorId,
          productId,
          url: storeUrl,
          sku: row.sku ?? null,
        }),
      ))
    )
      enriched.add(line.productId);
    if (
      row.stagedMediaKey &&
      !line.hasCover &&
      !covered.has(line.productId) &&
      !promoted.has(row.stagedMediaKey)
    ) {
      promoted.add(row.stagedMediaKey);
      attachedMedia.push(
        await deps.attachCover(
          parseShortcodeFor("product", line.productShortcode),
          row.stagedMediaKey,
          input.pageUrl,
        ),
      );
      covered.add(line.productId);
      enriched.add(line.productId);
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
  return {
    matchedLineCount: pairs.size,
    ambiguousLineCount: ambiguous,
    unmatchedLineCount: unmatched,
    enrichedProductsCount: enriched.size,
    attachedCoversCount: covered.size,
    queuedEnrichmentCount: queued.requestedCovers.length + staged,
    attachedMedia,
  };
}
