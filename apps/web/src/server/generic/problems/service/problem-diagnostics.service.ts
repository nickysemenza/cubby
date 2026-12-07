import type { DiagnosticKey } from "@cubby/schemas/entity-definitions/problems/problem-query";
/**
 * Derived Problem execution adapters.
 *
 * The Problem registry deliberately names a diagnostic instead of carrying a
 * callback.  This module is the other half of that seam: it maps every
 * DiagnosticKey to the focused repo/service implementation which owns its
 * SQL, graph traversal, or provider call.  In particular, adapters receive
 * an explicit sample or count intent. SQL-heavy adapters may share their
 * canonical relation internally, but count callers never invoke sample.
 */
import { problemQueryDeclarations } from "@cubby/schemas/entity-definitions/problems/problem-registry";
import { ProblemItem } from "@cubby/schemas/problems-raw-read";
import type { ProjectAttentionReport } from "@cubby/schemas/project";

import { isUnknownBrandName } from "~/lib/brand-name-utils";
import type { Database } from "~/server/db";
import {
  countImageMetadataOutcomes,
  listImageMetadataOutcomes,
} from "~/server/domains/image/repo/image";
import { readCachedUpcLookups } from "~/server/domains/product/repo/upc-lookup-cache";
import type { UpcLookupService } from "~/server/domains/product/service/upc-lookup";
import { computeAttentionItems } from "~/server/domains/project/repo/attention";
import { projectAttention } from "~/server/domains/project/repo/lookup";
import { findOrphanEntities } from "~/server/generic/entity-links/repo/entity-edge-source";
import { findPartiallyImportedCookbooks } from "~/server/generic/problems/repo/detectors-cookbook";
import {
  findIncompleteTransactionImports,
  findInvalidFinancialJson,
} from "~/server/generic/problems/repo/detectors-financial";
import {
  countDependencyCycles,
  countReferentialLivenessViolations,
  findCancellationConservationViolations,
  findCookbookSourceCoverageGaps,
  findDependencyCycles,
  findDuplicateIssuerOrderIds,
  findDuplicateSettledMoney,
  findExpenseLabelAndCategoryAnomalies,
  findRecordKeyLivenessViolations,
  findReferentialLivenessViolations,
  findShipmentFulfillmentAnomalies,
} from "~/server/generic/problems/repo/detectors-integrity";
import { findDuplicateVendors } from "~/server/generic/problems/repo/detectors-label-variants";
import {
  findDuplicateProductIdentities,
  findOrphanedProducts,
  findProductIdentifiersOutsideIssuer,
  findProductsWithUpcGaps,
  findProductsWithoutUnitMappings,
  findToolsUsedOutsideOwnership,
  findWeightSoldProducts,
} from "~/server/generic/problems/repo/detectors-product";
import { proposeSizeFromTitle } from "~/server/lib/title-unit-size";

type DiagnosticStatus =
  | { state: "healthy" }
  | { state: "stale"; message: string }
  | { state: "unavailable"; message: string };

type DiagnosticCountResult = { status: DiagnosticStatus; count: number };
type DiagnosticSampleResult = DiagnosticCountResult & {
  items: readonly unknown[];
};

export type UpcLookupBatchPort = Pick<UpcLookupService, "lookupBatch">;

export type DiagnosticRunOptions = {
  upcLookupClient?: UpcLookupBatchPort;
  /** Reuse the tracker lane's complete attention relation; never a page. */
  attentionItems?: ProjectAttentionReport;
};

/** Reuse a prepared diagnostic relation wherever the list declares the same context. */
export const diagnosticListSeeds = (
  options: DiagnosticRunOptions | undefined,
) =>
  options?.attentionItems
    ? [[projectAttention, options.attentionItems] as const]
    : [];

type DiagnosticAdapter = {
  sample: (
    db: Database,
    options: DiagnosticRunOptions,
    limit: number,
  ) => Promise<DiagnosticSampleResult>;
  count: (
    db: Database,
    options: DiagnosticRunOptions,
  ) => Promise<DiagnosticCountResult>;
};

const healthy = { state: "healthy" } as const;

/** A detector that returns its whole population: sample slices, count measures. */
const listed = (
  load: (
    db: Database,
    options: DiagnosticRunOptions,
  ) => Promise<readonly unknown[]>,
): DiagnosticAdapter => ({
  sample: async (db, options, limit) => {
    const items = await load(db, options);
    return {
      items: items.slice(0, limit),
      count: items.length,
      status: healthy,
    };
  },
  count: async (db, options) => ({
    count: (await load(db, options)).length,
    status: healthy,
  }),
});

/**
 * Products whose own title states a pack size they have no conversion for.
 * The repo hands back a DB-narrowed shortlist and this applies the real test.
 * `proposeSizeFromTitle` refuses anything carrying a pack count, because those
 * read 6-12x too small and always in the cheaper-looking direction.
 */
const runTitleSizeProposals = async (
  db: Database,
): Promise<ProblemItem<"productsWithTitleDerivableSize">[]> => {
  const candidates = await findProductsWithoutUnitMappings(db);
  return candidates.flatMap((row) => {
    const proposal = proposeSizeFromTitle(row.name);
    return proposal
      ? [
          {
            id: row.shortcode,
            name: row.name,
            brandName: row.brandName,
            category:
              row.category?.path.map((node) => node.name).join(" > ") ?? null,
            proposed: proposal.amount,
            token: proposal.token,
          },
        ]
      : [];
  });
};

/** Products whose stored UPC-sourced gaps a cached or fresh lookup could fill. */
const runUpcProposals = async (
  db: Database,
  options: DiagnosticRunOptions,
): Promise<unknown[]> => {
  const candidates = await findProductsWithUpcGaps(db);
  const lookups = await readCachedUpcLookups(
    db,
    candidates.map((candidate) => candidate.upc),
    (upcs) =>
      options.upcLookupClient
        ? options.upcLookupClient.lookupBatch(upcs)
        : Promise.reject(new Error("UPC enrichment client is unavailable.")),
  );
  return candidates.flatMap((candidate) => {
    const lookup = lookups.get(candidate.upc);
    if (!lookup) return [];
    const proposed = {
      brandName:
        isUnknownBrandName(candidate.brandName) &&
        !isUnknownBrandName(lookup.brand ?? lookup.manufacturer)
          ? (lookup.brand ?? lookup.manufacturer)
          : null,
      price:
        candidate.effectivePrice == null && lookup.priceDollars != null
          ? lookup.priceDollars
          : null,
      imageUrl: !candidate.hasImage && lookup.imageUrl ? lookup.imageUrl : null,
    };
    return proposed.brandName == null &&
      proposed.price == null &&
      proposed.imageUrl == null
      ? []
      : [
          {
            id: candidate.shortcode,
            name: candidate.name,
            brandName: candidate.brandName,
            upc: candidate.upc,
            proposed,
          },
        ];
  });
};

/** Date-window drift reads the tracker's attention relation; unknown inputs make it stale. */
const dateWindowDrift = async (db: Database, options: DiagnosticRunOptions) => {
  const report = options.attentionItems ?? (await computeAttentionItems(db));
  const missing = report.incompleteProjectIds.length;
  return {
    items: report.items.filter((item) => item.type === "date_window_drift"),
    status:
      missing > 0
        ? {
            state: "stale" as const,
            message: `Attention inputs are unavailable for ${missing} projects; this count includes known findings only.`,
          }
        : healthy,
  };
};

/** Exhaustive adapter registry: a new DiagnosticKey cannot be silently raw. */
export const diagnosticAdapters = {
  "product-identifiers-outside-issuer": listed((db) =>
    findProductIdentifiersOutsideIssuer(db),
  ),
  "duplicate-product-identities": listed((db) =>
    findDuplicateProductIdentities(db),
  ),
  "orphaned-products": listed((db) => findOrphanedProducts(db)),
  "unconnected-entities": {
    sample: async (db, _options, limit) => {
      const { items, count } = await findOrphanEntities(db, { limit });
      return { items, count, status: healthy };
    },
    // `findOrphanEntities` reports the true total via a window function
    // computed before its LIMIT is applied, so one row is enough to read it —
    // LIMIT 0 would return no rows at all, and with them the total.
    count: async (db) => ({
      count: (await findOrphanEntities(db, { limit: 1 })).count,
      status: healthy,
    }),
  },
  "partially-imported-cookbooks": listed((db) =>
    findPartiallyImportedCookbooks(db),
  ),
  "tools-used-outside-ownership": listed((db) =>
    findToolsUsedOutsideOwnership(db),
  ),
  "image-metadata-outcomes": {
    sample: listed((db) => listImageMetadataOutcomes(db)).sample,
    count: async (db) => {
      const counts = await countImageMetadataOutcomes(db);
      return {
        count: counts.original_missing + counts.extraction_failed,
        status: healthy,
      };
    },
  },
  "weight-sold-products": listed((db) => findWeightSoldProducts(db)),
  "duplicate-vendors": listed((db) => findDuplicateVendors(db)),
  "referential-liveness-violations": {
    sample: listed((db) => findReferentialLivenessViolations(db)).sample,
    count: async (db) => ({
      count: await countReferentialLivenessViolations(db),
      status: healthy,
    }),
  },
  "dependency-cycles": {
    sample: listed((db) => findDependencyCycles(db)).sample,
    count: async (db) => ({
      count: await countDependencyCycles(db),
      status: healthy,
    }),
  },
  "duplicate-settled-money": listed((db) => findDuplicateSettledMoney(db)),
  "record-key-liveness-violations": listed((db) =>
    findRecordKeyLivenessViolations(db),
  ),
  "duplicate-issuer-order-ids": listed((db) => findDuplicateIssuerOrderIds(db)),
  "shipment-fulfillment-anomalies": listed((db) =>
    findShipmentFulfillmentAnomalies(db),
  ),
  "cancellation-conservation-violations": listed((db) =>
    findCancellationConservationViolations(db),
  ),
  "expense-label-and-category-anomalies": listed((db) =>
    findExpenseLabelAndCategoryAnomalies(db),
  ),
  "cookbook-source-coverage-gaps": listed((db) =>
    findCookbookSourceCoverageGaps(db),
  ),
  "products-with-better-upc-data": listed(runUpcProposals),
  "title-derivable-unit-size": listed(runTitleSizeProposals),
  "invalid-financial-json": listed((db) => findInvalidFinancialJson(db)),
  "incomplete-transaction-imports": listed((db) =>
    findIncompleteTransactionImports(db),
  ),
  "project-date-window-drift": {
    sample: async (db, options, limit) => {
      const { items, status } = await dateWindowDrift(db, options);
      return { items: items.slice(0, limit), count: items.length, status };
    },
    count: async (db, options) => {
      const { items, status } = await dateWindowDrift(db, options);
      return { count: items.length, status };
    },
  },
} as const satisfies Record<DiagnosticKey, DiagnosticAdapter>;

/** Membership, grain, freshness and remediation policy share one registered declaration. */
export const diagnosticModules = new Map(
  problemQueryDeclarations().flatMap((definition) =>
    definition.source.kind === "derived"
      ? [
          [
            definition.source.diagnostic,
            {
              definition,
              adapter: diagnosticAdapters[definition.source.diagnostic],
            },
          ] as const,
        ]
      : [],
  ),
);

type DiagnosticIntent = { kind: "sample"; limit: number } | { kind: "count" };

export function runDiagnostic(
  db: Database,
  key: DiagnosticKey,
  options: DiagnosticRunOptions,
  intent: { kind: "sample"; limit: number },
): Promise<DiagnosticSampleResult>;
export function runDiagnostic(
  db: Database,
  key: DiagnosticKey,
  options: DiagnosticRunOptions,
  intent: DiagnosticIntent,
): Promise<DiagnosticCountResult>;
export async function runDiagnostic(
  db: Database,
  key: DiagnosticKey,
  options: DiagnosticRunOptions,
  intent: DiagnosticIntent,
): Promise<DiagnosticCountResult> {
  const module = diagnosticModules.get(key);
  if (!module)
    throw new Error(`Diagnostic ${key} has no registered module check.`);
  return intent.kind === "count"
    ? module.adapter.count(db, options)
    : module.adapter.sample(db, options, intent.limit);
}
