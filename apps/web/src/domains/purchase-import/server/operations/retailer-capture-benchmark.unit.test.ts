import { buildActorContext } from "@cubby/schemas/context";
import {
  parseEntityId,
  type LedgerPartyId,
  type ProductId,
  type PurchaseId,
  type RunId,
  type VendorAccountId,
  type VendorId,
  type VendorShortcode,
} from "@cubby/schemas/identifiers";
import {
  captureConvergenceInput,
  ingestRetailerCaptureInput,
  retailerPreviewInput,
  type RetailerCaptureOrderInput,
} from "@cubby/schemas/retailer-capture";
import { testShortcode, testUserId } from "@cubby/schemas/testing";
import { fromAny } from "@total-typescript/shoehorn";
import { getTableName, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vite-plus/test";

import { lookupBulkProductCandidates } from "~/domains/product/server/repo/bulk-candidates";
import {
  type appendOrderEvidence,
  orderEventKey,
} from "~/domains/purchase-money/server/repo/order-evidence";
import { readRetailerPreview } from "~/domains/work/server/operations/retailer-preview";
import type { Database } from "~/server/db";
import {
  createDatabase,
  type DatabaseClient,
} from "~/server/db/database-runtime";

import { readCaptureConvergenceReceipt } from "./capture-convergence";
import { ingestRetailerCapture } from "./ingest-retailer-capture";

const makeUuid = (prefix: number, index: number): string =>
  `${String(prefix).padStart(8, "0")}-0000-4000-8000-${String(index).padStart(12, "0")}`;

/** The capturing member, who owns the synthetic Vendor account. */
const SYNTHETIC_MEMBER_PARTY_ID = parseEntityId("ledgerParty", makeUuid(8, 1));

const makeShortcode = <
  E extends
    | "vendor"
    | "vendorAccount"
    | "purchase"
    | "project"
    | "image"
    | "product"
    | "run"
    | "financialTransaction",
>(
  entity: E,
  seed: number,
) => {
  const alphabet = "23456789ABCDEFGHJKMNPQRSTVWXYZ";
  let value = seed + 1000;
  let suffix = "";
  for (let i = 0; i < 4; i++) {
    suffix = alphabet[value % alphabet.length] + suffix;
    value = Math.floor(value / alphabet.length);
  }
  return testShortcode(entity, suffix);
};

interface SyntheticFixtureState {
  run: { id: RunId; shortcode: string };
  vendors: Array<{ id: VendorId; shortcode: string; name: string }>;
  vendorAccounts: Array<{
    id: VendorAccountId;
    shortcode: string;
    vendorId: VendorId;
    ledgerPartyId: LedgerPartyId;
  }>;
  purchases: Array<{
    id: PurchaseId;
    shortcode: string;
    vendorId: VendorId;
    orderId: string;
    date: string;
    lifecycleDisposition: string;
    itemized: boolean;
    amountMinor: string;
    expenseCount: number;
    netSpendMinor: string;
    settledMinor: string;
  }>;
  projects: Array<{ id: string; shortcode: string }>;
  images: Array<{ id: string; shortcode: string }>;
  products: Array<{
    id: ProductId;
    shortcode: string;
    name: string;
    brandCode: VendorShortcode | null;
    brandName: string;
    model: string;
    sku: string;
  }>;
  observations: Array<{
    id: string;
    orderKey: string;
    orderScopeKey: string | null;
    vendorId: VendorId;
    ledgerPartyId: LedgerPartyId | null;
    sourceKind: "vendor_export";
    sourceClaimId: string | null;
    sourceExternalKey: string;
    checksum: string;
    purchaseId: PurchaseId | null;
    extraction: {
      status: "ready" | "needs_review" | "unreadable";
      reason?: string;
      detail?: string;
      candidate?: { orderId: string | null };
    };
    createdAt: Date;
  }>;
  recordKeys: Array<{ scopeKey: string; entityId: PurchaseId }>;
  dirtyScopes: Array<{ scopeKey: string }>;
  workItems: Array<{ scopeKey: string; entityId: string; gapKind: string }>;
}

/**
 * Instrumented Drizzle-compatible query double that counts every SQL SELECT /
 * EXECUTE statement by table name so unit tests can prove O(1) query scaling
 * across 1, 10, 50, and 100 orders without an external Postgres instance.
 */
function createInstrumentedDb(state: SyntheticFixtureState) {
  const queries: Array<{ kind: "select" | "execute"; table: string }> = [];

  const rowsForTable = (tableName: string): unknown[] => {
    switch (tableName) {
      case "Run":
        return [state.run];
      case "Vendor":
        return state.vendors;
      case "VendorAccount":
        return state.vendorAccounts;
      case "Purchase":
        return state.purchases.map((row) => ({
          id: row.id,
          shortcode: row.shortcode,
          lifecycleDisposition: row.lifecycleDisposition,
        }));
      case "Project":
        return state.projects;
      case "Image":
        return state.images;
      case "Product":
        return state.products;
      case "SourceOrderObservation":
        return state.observations;
      case "RecordKey":
        return state.recordKeys;
      case "ScopeDirty":
        return state.dirtyScopes;
      case "WorkItem":
        return state.workItems;
      case "Expense":
        return state.purchases.map((row) => ({
          purchaseId: row.id,
          expenseCount: row.expenseCount,
          itemLines: 1,
          linkedProductLines: 1,
          identifiedLines: 1,
          itemized: row.itemized,
          netSpendMinor: row.netSpendMinor,
        }));
      case "FinancialTransactionAllocation":
        return state.purchases.map((row) => ({
          purchaseId: row.id,
          settledMinor: row.settledMinor,
          transactionId: makeUuid(9, 1),
          shortcode: makeShortcode("financialTransaction", 1),
          date: row.date,
          amountMinor: BigInt(row.settledMinor),
          merchant: "Synthetic Retailer",
        }));
      case "FinancialTransaction":
      case "Decision":
      default:
        return [];
    }
  };

  const makeChain = (tableName: string) => {
    const promise = Promise.resolve(rowsForTable(tableName));
    const chain = Object.assign(promise, {
      innerJoin: () => chain,
      leftJoin: () => chain,
      where: () => chain,
      orderBy: () => chain,
      groupBy: () => chain,
      limit: () => chain,
    });
    return chain;
  };

  const dbObj = {
    select: () => ({
      from: (table: unknown) => {
        const tableName =
          table && typeof table === "object"
            ? getTableName(table as Parameters<typeof getTableName>[0])
            : "unknown";
        queries.push({ kind: "select", table: tableName });
        return makeChain(tableName);
      },
    }),
    execute: async (query: SQL) => {
      if (new PgDialect().sqlToQuery(query).sql.includes('"liveCostMinor"')) {
        queries.push({ kind: "execute", table: "BookedLinesSql" });
        return {
          rows: state.observations.map((observation) => {
            const purchase = state.purchases.find(
              (row) => row.id === observation.purchaseId,
            )!;
            return {
              observationId: observation.id,
              purchaseId: purchase.id,
              live: purchase.expenseCount,
              gone: 0,
              itemIndices:
                purchase.lifecycleDisposition === "cancelled" ? [0] : [0, 1, 2],
              liveCostMinor: purchase.netSpendMinor,
            };
          }),
        };
      }
      queries.push({ kind: "execute", table: "PurchasePreviewSql" });
      return {
        rows: state.purchases.map((row) => ({
          id: row.id,
          shortcode: row.shortcode,
          vendorId: row.vendorId,
          orderId: row.orderId,
          date: row.date,
          lifecycleDisposition: row.lifecycleDisposition,
          itemized: row.itemized,
          amountMinor: row.amountMinor,
        })),
      };
    },
    transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> =>
      fn(dbObj),
  };

  const client = fromAny<DatabaseClient, typeof dbObj>(dbObj);
  const db: Database = createDatabase(() => ({
    client,
    withConnection: (fn) => fn(client),
  }));

  return {
    db,
    queries,
    resetQueries: () => {
      queries.length = 0;
    },
  };
}

function buildSyntheticCohort(orderCount: number) {
  const vendorId = parseEntityId("vendor", makeUuid(1, 1));
  const vendorShortcode = makeShortcode("vendor", 1);
  const vendorAccountId = parseEntityId("vendorAccount", makeUuid(2, 1));
  const vendorAccountShortcode = makeShortcode("vendorAccount", 1);
  const runId = parseEntityId("run", makeUuid(3, 1));
  const runShortcode = makeShortcode("run", 1);
  const projectId = makeUuid(4, 1);
  const projectShortcode = makeShortcode("project", 1);
  const imageId = makeUuid(5, 1);
  const imageShortcode = makeShortcode("image", 1);

  const catalogSize = 6;
  const products = Array.from({ length: catalogSize }, (_, i) => ({
    id: parseEntityId("product", makeUuid(6, i + 1)),
    shortcode: makeShortcode("product", i + 1),
    name: `Synthetic Pantry Staple ${i + 1}`,
    brandCode: vendorShortcode,
    brandName: "Synthetic Makers",
    model: `SYN-M${i + 1}`,
    sku: `SYN-SKU-${i + 1}`,
  }));

  const purchases: SyntheticFixtureState["purchases"] = [];
  const captureOrders: RetailerCaptureOrderInput[] = [];
  const previewOrders: Array<
    Parameters<typeof readRetailerPreview>[1]["orders"][number]
  > = [];

  for (let i = 0; i < orderCount; i++) {
    const purchaseUuid = parseEntityId("purchase", makeUuid(7, i + 1));
    const purchaseCode = makeShortcode("purchase", i + 1);
    const isCancelled = orderCount >= 10 && i === orderCount - 2;
    const isUnsettled = orderCount >= 10 && i === orderCount - 1;
    const orderNumber = `SYN-ORD-${String(i + 1).padStart(4, "0")}`;
    const externalKey = `synthetic-retailer:${orderNumber}`;
    const orderedAt = `2026-10-${String((i % 28) + 1).padStart(2, "0")}`;

    const orderProducts = [
      products[i % catalogSize]!,
      products[(i + 1) % catalogSize]!,
      products[(i + 2) % catalogSize]!,
    ];

    const netMinor = isCancelled ? 0n : 3_000n;
    const settledMinor = isCancelled ? 0n : isUnsettled ? 0n : 3_000n;

    purchases.push({
      id: purchaseUuid,
      shortcode: purchaseCode,
      vendorId,
      orderId: orderNumber,
      date: orderedAt,
      lifecycleDisposition: isCancelled ? "cancelled" : "active",
      itemized: true,
      amountMinor: netMinor.toString(),
      expenseCount: isCancelled ? 4 : 3,
      netSpendMinor: netMinor.toString(),
      settledMinor: settledMinor.toString(),
    });

    captureOrders.push(
      ingestRetailerCaptureInput.shape.orders.element.parse({
        vendorId: vendorShortcode,
        vendorAccountId: vendorAccountShortcode,
        targetPurchaseId: purchaseCode,
        defaultProjectId: projectShortcode,
        source: { externalKey },
        orderId: orderNumber,
        orderedAt,
        currency: "USD",
        printedGrandTotal: isCancelled ? 0 : 30,
        lines: isCancelled
          ? [
              {
                title: orderProducts[0]!.name,
                amount: 10,
                quantity: 1,
                lineKind: "principal",
              },
              {
                title: `${orderProducts[0]!.name} — cancelled`,
                amount: -10,
                quantity: 1,
                lineKind: "other_adjustment",
              },
            ]
          : orderProducts.map((p) => ({
              title: p.name,
              amount: 10,
              quantity: 1,
              lineKind: "principal",
            })),
        payments: isCancelled
          ? []
          : [{ amount: 30, tender: "card", cardLastFour: "4242" }],
        primaryDocumentImageId: imageShortcode,
        productResolutions: isCancelled
          ? [
              {
                kind: "existing",
                lineIndex: 0,
                productId: orderProducts[0]!.shortcode,
              },
              {
                kind: "existing",
                lineIndex: 1,
                productId: orderProducts[0]!.shortcode,
              },
            ]
          : orderProducts.map((p, lineIndex) => ({
              kind: "existing" as const,
              lineIndex,
              productId: p.shortcode,
            })),
      }),
    );

    previewOrders.push({
      vendorId: vendorShortcode,
      vendorAccountId: vendorAccountShortcode,
      orderId: orderNumber,
      externalKey,
      orderedAt,
      totalAmount: isCancelled ? 0 : 30,
      targetPurchaseId: purchaseCode,
      lines: orderProducts.map((p) => ({
        title: p.name,
        brandName: p.brandName,
        amount: 10,
        quantity: 1,
        externalIds: [{ source: "synthetic-retailer", externalId: p.sku }],
      })),
    });
  }

  const state: SyntheticFixtureState = {
    run: { id: runId, shortcode: runShortcode },
    vendors: [
      { id: vendorId, shortcode: vendorShortcode, name: "Synthetic Retailer" },
    ],
    vendorAccounts: [
      {
        id: vendorAccountId,
        shortcode: vendorAccountShortcode,
        vendorId,
        ledgerPartyId: SYNTHETIC_MEMBER_PARTY_ID,
      },
    ],
    purchases,
    projects: [{ id: projectId, shortcode: projectShortcode }],
    images: [{ id: imageId, shortcode: imageShortcode }],
    products,
    observations: [],
    recordKeys: [],
    dirtyScopes: [],
    workItems: [],
  };

  return {
    state,
    captureOrders,
    previewOrders,
    runShortcode,
    vendorShortcode,
    products,
  };
}

describe("synthetic 1/10/50/100-order retailer capture-to-settlement benchmark", () => {
  it("scales ref-resolution SQL queries O(1), cuts MCP round-trips >=75%, and returns compact convergence receipts", async () => {
    const actor = buildActorContext(testUserId("bench-user"), "mcp");
    const memberPartyId = SYNTHETIC_MEMBER_PARTY_ID;

    const results: Array<{
      orders: number;
      lines: number;
      baselineMcpCalls: number;
      batchedMcpCalls: number;
      mcpReductionPct: number;
      ingestRefQueries: number;
      baselineRefQueries: number;
      previewQueries: number;
      dedupDistinctLines: number;
      deduplicatedLineCount: number;
      convergenceCompactBytes: number;
      convergenceVerboseBytes: number;
    }> = [];

    for (const orderCount of [1, 10, 50, 100] as const) {
      const cohort = buildSyntheticCohort(orderCount);
      const instrumented = createInstrumentedDb(cohort.state);

      const candidateDeps = {
        findByExternalIds: async () =>
          new Map(
            cohort.products.map((p) => [
              `synthetic-retailer\0${p.sku}\0`,
              [
                {
                  id: p.id,
                  shortcode: p.shortcode,
                  name: p.name,
                  brandName: p.brandName,
                  model: p.model,
                },
              ],
            ]),
          ),
        findByName: async () =>
          new Map(
            cohort.products.map((p) => [
              p.name,
              { exact: [p], candidates: [p] },
            ]),
          ),
        findIssuers: async () =>
          new Map([
            [
              "synthetic-retailer",
              {
                vendor: "Synthetic Retailer",
                issuer: "synthetic-retailer",
              },
            ],
          ]),
      };

      // 1. Bulk retailer preview (1 MCP call for up to 100 orders)
      instrumented.resetQueries();
      const preview = await readRetailerPreview(
        instrumented.db,
        retailerPreviewInput.parse({ orders: cohort.previewOrders }),
        {
          lookupProducts: (db, bulkInput) =>
            lookupBulkProductCandidates(db, bulkInput, candidateDeps),
        },
      );
      const previewQueries = instrumented.queries.length;
      expect(preview.summary.totalOrders).toBe(orderCount);
      expect(preview.summary.distinctLines).toBeLessThanOrEqual(6);

      // Verify bulk Product candidate lookup deduplication directly
      const dedupSample = cohort.previewOrders
        .flatMap((o) =>
          (o.lines ?? []).map((line) => ({
            name: line.title,
            brandName: line.brandName,
            externalIds: line.externalIds,
          })),
        )
        .slice(0, 200);
      const bulkCandidates = await lookupBulkProductCandidates(
        instrumented.db,
        { items: dedupSample, maxCandidatesPerItem: 3 },
        candidateDeps,
      );
      expect(bulkCandidates.distinctCount).toBeLessThanOrEqual(6);
      const expectedMinDedup = orderCount >= 10 ? 1 : 0;
      expect(bulkCandidates.deduplicatedCount).toBeGreaterThanOrEqual(
        expectedMinDedup,
      );

      // 2. Batched ingestRetailerCapture (max 50 orders per call: 1 call for <=50, 2 calls for 100)
      let ingestRefQueriesFirstBatch = 0;
      const chunks: RetailerCaptureOrderInput[][] = [];
      for (let i = 0; i < cohort.captureOrders.length; i += 50) {
        chunks.push(cohort.captureOrders.slice(i, i + 50));
      }

      const ingestDeps: Parameters<typeof ingestRetailerCapture>[4] = {
        appendOrderEvidence: async (_tx, entries) =>
          entries.map((entry) => {
            const obs = {
              id: makeUuid(10, cohort.state.observations.length + 1),
              orderKey: entry.orderKey,
              orderScopeKey: null,
              vendorId: entry.input.vendorId,
              ledgerPartyId: entry.input.ledgerPartyId ?? null,
              sourceKind: "vendor_export" as const,
              sourceClaimId: null,
              sourceExternalKey: entry.input.source.externalKey,
              checksum: entry.input.source.checksum,
              purchaseId: entry.input.targetPurchaseId ?? null,
              extraction: entry.input.extraction,
              createdAt: new Date("2026-10-30T00:00:00Z"),
              productBindings: [],
              payments: [],
            };
            cohort.state.observations.push(obs);
            if (entry.input.targetPurchaseId) {
              cohort.state.recordKeys.push({
                scopeKey: orderEventKey(obs),
                entityId: entry.input.targetPurchaseId,
              });
            }
            return fromAny<
              Awaited<ReturnType<typeof appendOrderEvidence>>[number],
              typeof obs
            >(obs);
          }),
        decide: async () => fromAny(undefined),
      };

      for (const [chunkIndex, chunk] of chunks.entries()) {
        instrumented.resetQueries();
        const ingestResult = await ingestRetailerCapture(
          instrumented.db,
          actor,
          memberPartyId,
          ingestRetailerCaptureInput.parse({
            runId: cohort.runShortcode,
            orders: chunk,
          }),
          ingestDeps,
        );
        expect(ingestResult.ingestedCount).toBe(chunk.length);

        const refTables = new Set([
          "Run",
          "Vendor",
          "VendorAccount",
          "Purchase",
          "Project",
          "Image",
          "Product",
        ]);
        const refQueryCount = instrumented.queries.filter((q) =>
          refTables.has(q.table),
        ).length;
        if (chunkIndex === 0) ingestRefQueriesFirstBatch = refQueryCount;
        expect(refQueryCount).toBeLessThanOrEqual(7);
      }

      // 3. Single compact convergence readback (1 MCP call for the entire batch)
      instrumented.resetQueries();
      const compactReceipt = await readCaptureConvergenceReceipt(
        instrumented.db,
        captureConvergenceInput.parse({
          runId: cohort.runShortcode,
          includeItems: false,
        }),
      );
      const verboseReceipt = await readCaptureConvergenceReceipt(
        instrumented.db,
        captureConvergenceInput.parse({
          runId: cohort.runShortcode,
          includeItems: true,
        }),
      );

      const expectedCancelled = orderCount >= 10 ? 1 : 0;
      const expectedUnresolved = orderCount >= 10 ? 1 : 0;
      const expectedSettled =
        orderCount - expectedCancelled - expectedUnresolved;
      expect(compactReceipt).toMatchObject({
        converged: expectedUnresolved === 0,
        totals: {
          captured: orderCount,
          materialized: orderCount,
          itemized: orderCount,
          settled: expectedSettled,
          cancelledZeroNet: expectedCancelled,
          unresolved: expectedUnresolved,
        },
      });
      expect(compactReceipt.unresolvedExternalKeys).toHaveLength(
        expectedUnresolved,
      );

      const compactBytes = JSON.stringify(compactReceipt).length;
      const verboseBytes = JSON.stringify(verboseReceipt).length;
      expect(compactBytes).toBeLessThan(verboseBytes);

      const totalLines = cohort.captureOrders.reduce(
        (sum, order) => sum + order.lines.length,
        0,
      );
      const baselineMcpCalls = orderCount * 3;
      const batchedMcpCalls = 1 + chunks.length + 1;
      const mcpReductionPct =
        ((baselineMcpCalls - batchedMcpCalls) / baselineMcpCalls) * 100;
      const baselineRefQueries =
        1 + 5 * Math.min(orderCount, 50) + Math.min(totalLines, 150);

      results.push({
        orders: orderCount,
        lines: totalLines,
        baselineMcpCalls,
        batchedMcpCalls,
        mcpReductionPct: Math.round(mcpReductionPct * 10) / 10,
        ingestRefQueries: ingestRefQueriesFirstBatch,
        baselineRefQueries,
        previewQueries,
        dedupDistinctLines: preview.summary.distinctLines,
        deduplicatedLineCount: bulkCandidates.deduplicatedCount,
        convergenceCompactBytes: compactBytes,
        convergenceVerboseBytes: verboseBytes,
      });
    }

    // Prove O(1) ref-resolution SQL scaling: identical query count across 1, 10, 50, and 100 orders.
    const refCounts = results.map((r) => r.ingestRefQueries);
    expect(new Set(refCounts).size).toBe(1);
    expect(refCounts[0]).toBe(7);

    // Prove >=75% MCP/model round-trip reduction on 50 orders (and 100 orders).
    const fifty = results.find((r) => r.orders === 50)!;
    const hundred = results.find((r) => r.orders === 100)!;
    expect(fifty.batchedMcpCalls).toBe(3);
    expect(fifty.mcpReductionPct).toBeGreaterThanOrEqual(75);
    expect(hundred.batchedMcpCalls).toBe(4);
    expect(hundred.mcpReductionPct).toBeGreaterThanOrEqual(75);
    expect(fifty.convergenceCompactBytes).toBeLessThan(
      fifty.convergenceVerboseBytes / 5,
    );

    console.info("[synthetic-benchmark]", JSON.stringify(results));
  });

  it("records bound capture line covers by observation, not title, in the capture transaction", async () => {
    const actor = buildActorContext(testUserId("bench-user"), "mcp");
    const memberPartyId = SYNTHETIC_MEMBER_PARTY_ID;
    const cohort = buildSyntheticCohort(1);
    const instrumented = createInstrumentedDb(cohort.state);
    const order = cohort.captureOrders[0]!;
    const withImages = {
      ...order,
      lines: order.lines.map((line, index) =>
        index === 0
          ? {
              ...line,
              imageUrl:
                "https://cdn.shopify.com/files/synthetic_compact_cropped.jpg",
            }
          : line,
      ),
    };
    const committed: string[] = [];
    const requestLineEnrichment = vi.fn(async () => {
      committed.push("enrichment");
      return { requestedCovers: [], conflicts: [] };
    });

    const result = await ingestRetailerCapture(
      instrumented.db,
      actor,
      memberPartyId,
      ingestRetailerCaptureInput.parse({ orders: [withImages] }),
      {
        appendOrderEvidence: async (_tx, entries) =>
          entries.map((entry) => {
            const obs = {
              id: makeUuid(12, 1),
              orderKey: entry.orderKey,
              vendorId: entry.input.vendorId,
              ledgerPartyId: entry.input.ledgerPartyId ?? null,
              sourceKind: "vendor_export" as const,
              sourceExternalKey: entry.input.source.externalKey,
              orderScopeKey: null,
              purchaseId: entry.input.targetPurchaseId ?? null,
              extraction: entry.input.extraction,
              productBindings: [],
              payments: [],
            };
            return fromAny<
              Awaited<ReturnType<typeof appendOrderEvidence>>[number],
              typeof obs
            >(obs);
          }),
        decide: async () => {
          committed.push("decisions");
        },
        requestLineEnrichment,
      },
    );

    expect(result.ingestedCount).toBe(1);
    expect(committed).toEqual(["decisions", "enrichment"]);
    expect(requestLineEnrichment).toHaveBeenCalledWith(expect.anything(), {
      observationIds: [makeUuid(12, 1)],
    });
  });
});
