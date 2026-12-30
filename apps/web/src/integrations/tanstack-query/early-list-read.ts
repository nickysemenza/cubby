import { browserOperationPath } from "~/lib/browser-operation-path";
import { operationTraceHeaders } from "~/lib/operation-observability";
import { STRONG_READ_HEADER } from "~/lib/read-consistency";

/**
 * The first reads of each browser-rendered list at its plain URL, exactly as the
 * route loader sends them. `early-list-read.unit.test.ts` holds the two together.
 */
export const EARLY_LIST_READS = {
  "/products": [
    {
      operation: "entity.list",
      input: {
        entity: "product",
        filters: {},
        sort: [{ orderBy: "createdAt", direction: "desc" }],
        pagination: { pageIndex: 0, pageSize: 100 },
        includeCount: false,
        includeTotals: false,
        includeSummaries: false,
        foldGroups: true,
        includeActions: false,
        fields: [
          "brandId",
          "brandName",
          "category",
          "categoryId",
          "displayCover",
          "id",
          "machinery",
          "model",
          "name",
        ],
      },
    },
    {
      operation: "entity.list",
      input: {
        entity: "product",
        filters: {},
        sort: [{ orderBy: "createdAt", direction: "desc" }],
        pagination: { pageIndex: 0, pageSize: 100 },
        includeCount: false,
        includeTotals: true,
        foldGroups: true,
        fields: [
          "brandId",
          "brandName",
          "category",
          "categoryId",
          "classificationEvidence",
          "componentCount",
          "cost",
          "dataQuality",
          "displayCover",
          "expenseCount",
          "id",
          "ingredient",
          "inventoryEntry",
          "machinery",
          "model",
          "name",
          "notes",
          "owners",
          "price",
          "primaryGtin",
          "primaryPlacement",
          "purchaseDate",
          "stockStatus",
          "unitPrice",
          "unitPriceLabel",
        ],
      },
    },
  ],
  "/purchases": [
    {
      operation: "entity.list",
      input: {
        entity: "purchase",
        filters: {
          purchaserId: ["@me"],
          purchaserIdPresenceFilter: "none",
        },
        sort: [{ orderBy: "date", direction: "desc" }],
        pagination: { pageIndex: 0, pageSize: 100 },
        groupBy: [{ key: "phase" }],
        includeCount: true,
        includeTotals: true,
        fields: [
          "bookingCoverage",
          "dataQuality",
          "date",
          "displayCover",
          "displayLabel",
          "displayName",
          "documentCoverage",
          "expenseCount",
          "expenseCountLabel",
          "expenseTotal",
          "financialReconciliation",
          "financialReconciliationLabel",
          "id",
          "itemizationCoverage",
          "itemizationExpectation",
          "machinery",
          "notes",
          "orderId",
          "orderUrl",
          "products",
          "productsCoverage",
          "purchaserId",
          "reconciliation",
          "reconciliationLabel",
          "spendingCategoryId",
          "spendingCategoryName",
          "spendingCategorySummary",
          "statedTotal",
          "vendorId",
          "vendorLogo",
          "vendorName",
        ],
      },
    },
  ],
} as const;

type EarlyRead = {
  url: string;
  body: string;
  at: number;
  response: Promise<Response>;
};

/** Only the inline script below sets it. */
type EarlyReadWindow = Window & { __cubbyEarlyReads?: EarlyRead[] };

const requests = Object.fromEntries(
  Object.entries(EARLY_LIST_READS).map(([path, reads]) => [
    path,
    reads.map((read) => ({
      url: browserOperationPath(read.operation),
      body: JSON.stringify(read),
      headers: {
        ...operationTraceHeaders({
          operation: read.operation,
          kind: "query",
          entity: read.input.entity,
        }),
        "content-type": "application/json",
        "x-cubby-surface": "browser",
      },
    })),
  ]),
);

/**
 * Inlined into <head> so a list's rows are on their way while the browser
 * still loads the code that would ask for them. A URL with any search or
 * filter reads the ordinary way.
 */
export const earlyListReadScript = `(function(){if(location.search)return;var r=${JSON.stringify(requests)}[location.pathname];if(!r)return;window.__cubbyEarlyReads=r.map(function(r){var p=fetch(r.url,{method:"POST",headers:r.headers,body:r.body});p.catch(function(){});return{url:r.url,body:r.body,at:performance.now(),response:p}})})()`;

const EARLY_READ_MAX_AGE_MS = 30_000;

/**
 * Hand a document's early read to the first identical request, once. A
 * refetch after a write is never answered by it, and a failed early read is
 * simply sent again.
 */
export function claimEarlyRead(
  url: string,
  init: RequestInit,
): Promise<Response> | undefined {
  if (typeof window === "undefined") return undefined;
  const page: EarlyReadWindow = window;
  const reads = page.__cubbyEarlyReads ?? [];
  const early = reads.find(
    (read) => read.url === url && read.body === init.body,
  );
  if (!early) return undefined;
  page.__cubbyEarlyReads = reads.filter((read) => read !== early);
  if (
    performance.now() - early.at > EARLY_READ_MAX_AGE_MS ||
    new Headers(init.headers).has(STRONG_READ_HEADER)
  )
    return undefined;
  return early.response.then(
    (response) => (response.ok ? response : fetch(url, init)),
    () => fetch(url, init),
  );
}
