/**
 * Order-line covers: a retained order line's image as its bound Product's
 * cover, carried by the durable `ProductCoverLookup` machinery.
 *
 * The line, not its title, names the Product: an accepted line resolves to the
 * Expense its `line-record` decision chose, and that Expense's current
 * `productId` is the Product. A request records the observation (the evidence
 * version), the stable line key and the image URL in `lookupCode` and
 * `sourceUrl`; the Product is the row key. The `product.cover-lookup` Pass
 * re-reads that binding before it fetches and again, under the money lock
 * relinks take, before it publishes, so a rebind, a deleted Expense, a changed
 * line or a second variant bound to the same Product refuses the cover.
 */
import {
  parseEntityId,
  type ExpenseId,
  type ProductId,
} from "@cubby/schemas/identifiers";
import { sql, type SQL } from "drizzle-orm";

import {
  acceptedOrderLinesBoundToSql,
  acceptedOrderLinesForObservationsSql,
} from "~/domains/purchase-money/server/repo/accepted-order-read";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  repositoryQueries,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import { validateExternalHttpUrl } from "~/server/external-fetch";

const ORDER_LINE_CODE_PREFIX = "order-line:";
const ORDER_LINE_CODE =
  /^order-line:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(.+)$/u;

/** The request's `lookupCode`: the observation (evidence version) and its stable line. */
export const orderLineCoverCode = (observationId: string, lineKey: string) =>
  `${ORDER_LINE_CODE_PREFIX}${observationId}:${lineKey}`;

export const isOrderLineCoverCode = (code: string) =>
  code.startsWith(ORDER_LINE_CODE_PREFIX);

export function parseOrderLineCoverCode(
  code: string,
): { observationId: string; lineKey: string } | null {
  const match = ORDER_LINE_CODE.exec(code);
  return match ? { observationId: match[1]!, lineKey: match[2]! } : null;
}

const SHOPIFY_CDN = "cdn.shopify.com";

/**
 * The line image URL a retained source proves, or null. A retailer capture
 * (`vendor_export`) records the page's own image, admitted when it is public
 * `https:` under the external-fetch SSRF policy; a Shop order admits only the
 * Shopify CDN. Mail, photo and browser lines carry model-extracted links that
 * only the mail import's literal check can admit, so they never enter here.
 */
export function orderLineCoverUrl(
  sourceKind: string,
  raw: string | null | undefined,
): string | null {
  if (!raw) return null;
  if (sourceKind === "vendor_export") {
    try {
      const url = validateExternalHttpUrl(raw);
      return url.protocol === "https:" ? url.href : null;
    } catch {
      return null;
    }
  }
  if (sourceKind === "shop_order") {
    if (!URL.canParse(raw)) return null;
    const url = new URL(raw);
    return url.protocol === "https:" && url.hostname === SHOPIFY_CDN
      ? url.href
      : null;
  }
  return null;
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
  if (url.protocol !== "https:" || url.hostname !== SHOPIFY_CDN) return null;
  const upgraded = url.pathname.replace(SHOPIFY_THUMBNAIL_SUFFIX, "");
  if (upgraded === url.pathname) return null;
  url.pathname = upgraded;
  return url.href;
}

/** One accepted line bound, through its Expense, to a live Product. */
export type OrderLineCoverBinding = {
  observationId: string;
  lineKey: string;
  expenseId: ExpenseId;
  productId: ProductId;
  sourceKind: string;
  imageUrl: string | null;
  productUrl?: string | null;
  /** The line's own catalog identifiers; distinct ones on one Product are a conflict. */
  identifiers: string[];
};

export type OrderLineCoverScope =
  | { observationIds: readonly string[] }
  | { productIds: readonly ProductId[] };

/**
 * Accepted lines of the scoped observations (or bound to the scoped Products)
 * whose current Expense names a live Product. Lines without a `line-record`
 * choice or a legacy Expense have no binding and are absent.
 */
export async function readOrderLineCoverBindings(
  db: RepositoryQueryInput,
  scope: OrderLineCoverScope,
): Promise<OrderLineCoverBinding[]> {
  let lines: SQL;
  let restrict: SQL = sql`true`;
  if ("observationIds" in scope) {
    if (scope.observationIds.length === 0) return [];
    lines = acceptedOrderLinesForObservationsSql(
      sql`observation.id = ANY(${uuidArrayParam(scope.observationIds)})`,
    );
  } else {
    if (scope.productIds.length === 0) return [];
    const { productIds } = scope;
    lines = acceptedOrderLinesBoundToSql(
      (
        purchaseId,
      ) => sql`${purchaseId} IN (SELECT bound."purchaseId" FROM "Expense" bound
        WHERE bound."productId" = ANY(${uuidArrayParam(productIds)}) AND ${notDeleted("bound")})`,
    );
    restrict = sql`expense."productId" = ANY(${uuidArrayParam(productIds)})`;
  }
  const { rows } = await repositoryQueries(db).execute<{
    observationId: string;
    lineKey: string;
    expenseId: string;
    productId: string;
    sourceKind: string;
    imageUrl: string | null;
    productUrl?: string | null;
    identifiers: string[] | null;
  }>(sql`
    SELECT line."sourceOrderId" AS "observationId", line."lineKey",
      expense.id AS "expenseId", expense."productId", observation."sourceKind",
      line.extraction->'candidate'->'lines'->line."lineIndex"->>'imageUrl' AS "imageUrl",
      line.extraction->'candidate'->'lines'->line."lineIndex"->>'productUrl' AS "productUrl",
      array_remove(ARRAY[
        nullif(line.extraction->'candidate'->'lines'->line."lineIndex"->>'sku', ''),
        nullif(line.extraction->'candidate'->'lines'->line."lineIndex"->>'itemNumber', '')
      ], NULL) AS identifiers
    FROM ${lines} line
    JOIN "SourceOrderObservation" observation ON observation.id = line."sourceOrderId"
    JOIN "Expense" expense ON expense.id = line."expenseId"
      AND expense."purchaseId" = line."purchaseId"
      AND expense."productId" IS NOT NULL
      AND ${notDeleted("expense")}
    JOIN "Product" item ON item.id = expense."productId" AND ${notDeleted("item")}
    WHERE ${restrict}
    ORDER BY line."sourceOrderId", line."lineKey"`);
  return rows.map((row) => ({
    observationId: row.observationId,
    lineKey: row.lineKey,
    expenseId: parseEntityId("expense", row.expenseId),
    productId: parseEntityId("product", row.productId),
    sourceKind: row.sourceKind,
    imageUrl: row.imageUrl,
    productUrl: row.productUrl,
    identifiers: row.identifiers ?? [],
  }));
}

export type OrderLineCoverPlan = {
  productId: ProductId;
  observationId: string;
  lineKey: string;
  sourceUrl: string;
};

export type OrderLineCoverConflict = {
  productId: ProductId;
  reason: "variant_images" | "variant_identifiers";
};

/**
 * One cover per Product from its bound lines. A Product bound to lines that
 * show different images or carry different identifiers is a conflicting
 * variant: it gets no automatic cover rather than a guessed one. Among lines
 * that agree, the first by observation and line key is the evidence recorded.
 */
export function planOrderLineCovers(
  bindings: readonly OrderLineCoverBinding[],
): { plans: OrderLineCoverPlan[]; conflicts: OrderLineCoverConflict[] } {
  const byProduct = new Map<ProductId, OrderLineCoverBinding[]>();
  for (const binding of bindings) {
    const rows = byProduct.get(binding.productId) ?? [];
    rows.push(binding);
    byProduct.set(binding.productId, rows);
  }
  const plans: OrderLineCoverPlan[] = [];
  const conflicts: OrderLineCoverConflict[] = [];
  for (const [productId, rows] of byProduct) {
    const identifierSets = new Set(
      rows
        .filter((row) => row.identifiers.length > 0)
        .map((row) => [...new Set(row.identifiers)].sort().join("\u0000")),
    );
    if (identifierSets.size > 1) {
      conflicts.push({ productId, reason: "variant_identifiers" });
      continue;
    }
    const proven = rows.flatMap((row) => {
      const sourceUrl = orderLineCoverUrl(row.sourceKind, row.imageUrl);
      return sourceUrl ? [{ row, sourceUrl }] : [];
    });
    if (proven.length === 0) continue;
    if (new Set(proven.map((entry) => entry.sourceUrl)).size > 1) {
      conflicts.push({ productId, reason: "variant_images" });
      continue;
    }
    const [first] = proven.toSorted(
      (a, b) =>
        a.row.observationId.localeCompare(b.row.observationId) ||
        a.row.lineKey.localeCompare(b.row.lineKey),
    );
    plans.push({
      productId,
      observationId: first!.row.observationId,
      lineKey: first!.row.lineKey,
      sourceUrl: first!.sourceUrl,
    });
  }
  return {
    plans: plans.toSorted((a, b) => a.productId.localeCompare(b.productId)),
    conflicts,
  };
}

/**
 * Why a recorded order-line request may no longer publish: the Product's
 * bound lines no longer plan exactly this line and image. Callers hold the
 * money lock for the publishing check so a concurrent relink cannot pass it.
 */
export async function orderLineCoverBindingChanged(
  db: RepositoryQueryInput,
  claim: { productId: ProductId; lookupCode: string; sourceUrl: string | null },
): Promise<boolean> {
  const key = parseOrderLineCoverCode(claim.lookupCode);
  if (!key || !claim.sourceUrl) return true;
  const bindings = await readOrderLineCoverBindings(db, {
    productIds: [claim.productId],
  });
  const line = bindings.find(
    (row) =>
      row.observationId === key.observationId && row.lineKey === key.lineKey,
  );
  if (
    !line ||
    orderLineCoverUrl(line.sourceKind, line.imageUrl) !== claim.sourceUrl
  )
    return true;
  const { plans } = planOrderLineCovers(bindings);
  const plan = plans.find((row) => row.productId === claim.productId);
  return !plan || plan.sourceUrl !== claim.sourceUrl;
}
