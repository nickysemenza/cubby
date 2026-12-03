/** Persistence seam for the catalog-wide conversion projection. */
import { productCoverageProblemQueries } from "@cubby/schemas/entity-definitions/problems/queries/product-coverage";
import { parseEntityId, type ProductId } from "@cubby/schemas/identifiers";
import { sourceActor, type KernelGap } from "@cubby/schemas/kernel/stage";
import type { ProductConversionCoverageFreshness } from "@cubby/schemas/problems";
import { and, asc, eq, gt, inArray, lte, sql } from "drizzle-orm";
import { z } from "zod";

import { type Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { type RepositoryQueryTransaction as DrizzleTransaction } from "~/server/db/repository-access.boundary";
import {
  repositoryQueries as getDb,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import {
  product,
  productConversionCoverage,
} from "~/server/db/retained-tables";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { recordChange } from "~/server/generic/changes/repo/change";
import { publishDerivedWorkGaps } from "~/server/generic/data-quality/repo/work-gaps";

export const PRODUCT_CONVERSION_EVIDENCE_WAIT =
  "Waiting for a source-backed conversion that connects this Product’s measurement units.";

const PRODUCT_CONVERSION_COVERAGE_ENGINE_VERSION = "conversion-coverage-v1";
const productConversionCoverageStatusSchema = z.enum(["ready", "unavailable"]);
const readyCoverage = sqlEnumConstant(
  productConversionCoverageStatusSchema,
  productConversionCoverageStatusSchema.enum.ready,
);
const unavailableCoverage = sqlEnumConstant(
  productConversionCoverageStatusSchema,
  productConversionCoverageStatusSchema.enum.unavailable,
);

// USDA is an external input to the shared conversion graph. We do not get an
// upstream change feed, so a bounded refresh window is the durable invalidation
// policy for otherwise unchanged product rows.
const PRODUCT_CONVERSION_COVERAGE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export const currentProductConversionCoverageCondition = () =>
  and(
    eq(productConversionCoverage.status, "ready"),
    eq(
      productConversionCoverage.engineVersion,
      PRODUCT_CONVERSION_COVERAGE_ENGINE_VERSION,
    ),
    sql`${productConversionCoverage.computedAt} >= now() - interval '7 days'`,
  );

export type ProductConversionCoverageProjection = {
  productId: ProductId;
  coverageTier: string;
  coveredKinds: string[];
  applicableKinds: string[];
  islandCount: number;
  status: "ready" | "unavailable";
};

/**
 * Re-exported so existing importers (`product/index.ts`,
 * `problem-views.service.ts`, `problems.service.ts`) don't need to reach past
 * this repo seam into `@cubby/schemas/problems` directly.
 */
export type { ProductConversionCoverageFreshness };

/**
 * Read only the small projection metadata relation. This never evaluates the
 * conversion graph or calls USDA; rebuilds remain in the dedicated coverage
 * lane/backfill workflow.
 */
export const getProductConversionCoverageFreshness = async (
  db: Database,
  now = new Date(),
): Promise<ProductConversionCoverageFreshness> => {
  const freshAfter = new Date(
    now.getTime() - PRODUCT_CONVERSION_COVERAGE_MAX_AGE_MS,
  );
  const [row] = await getDb(db)
    .select({
      computedAt:
        sql<Date | null>`max(${productConversionCoverage.computedAt})`.mapWith(
          productConversionCoverage.computedAt,
        ),
      readyCount: sql<number>`count(*) filter (where ${productConversionCoverage.status} = ${readyCoverage} and ${productConversionCoverage.engineVersion} = ${PRODUCT_CONVERSION_COVERAGE_ENGINE_VERSION} and ${productConversionCoverage.computedAt} >= ${freshAfter})::int`,
      staleCount: sql<number>`count(*) filter (where ${productConversionCoverage.status} is not null and ${productConversionCoverage.status} <> ${unavailableCoverage} and (${productConversionCoverage.status} <> ${readyCoverage} or ${productConversionCoverage.engineVersion} <> ${PRODUCT_CONVERSION_COVERAGE_ENGINE_VERSION} or ${productConversionCoverage.computedAt} is null or ${productConversionCoverage.computedAt} < ${freshAfter}))::int`,
      unavailableCount: sql<number>`count(*) filter (where ${productConversionCoverage.status} = ${unavailableCoverage})::int`,
      missingCount: sql<number>`count(*) filter (where ${productConversionCoverage.status} is null)::int`,
    })
    .from(product)
    .leftJoin(
      productConversionCoverage,
      eq(productConversionCoverage.productId, product.id),
    )
    .where(notDeleted(product));

  const readyCount = row?.readyCount ?? 0;
  const staleCount = row?.staleCount ?? 0;
  const unavailableCount = row?.unavailableCount ?? 0;
  const missingCount = row?.missingCount ?? 0;

  return {
    state:
      unavailableCount > 0
        ? "unavailable"
        : staleCount > 0 || missingCount > 0
          ? "stale"
          : "fresh",
    computedAt: row?.computedAt ?? null,
    expectedEngineVersion: PRODUCT_CONVERSION_COVERAGE_ENGINE_VERSION,
    readyCount,
    staleCount,
    unavailableCount,
    missingCount,
  };
};

/**
 * Bounded presentation hydration for rows already selected by a canonical
 * projection-backed list query. This deliberately has no predicate semantics:
 * callers must not use it to decide membership or order.
 */
export const loadProductConversionCoverageProjection = async (
  db: Database,
  productIds: readonly ProductId[],
): Promise<Map<ProductId, ProductConversionCoverageProjection>> => {
  if (productIds.length === 0) return new Map();
  const rows = await getDb(db)
    .select({
      productId: productConversionCoverage.productId,
      coverageTier: productConversionCoverage.coverageTier,
      coveredKinds: productConversionCoverage.coveredKinds,
      applicableKinds: productConversionCoverage.applicableKinds,
      islandCount: productConversionCoverage.islandCount,
      status: productConversionCoverage.status,
    })
    .from(productConversionCoverage)
    .where(inArray(productConversionCoverage.productId, [...productIds]));
  return new Map(
    rows.map((row) => [
      row.productId,
      {
        ...row,
        status: productConversionCoverageStatusSchema.parse(row.status),
      },
    ]),
  );
};

async function publishConversionWork(
  db: Database,
  rows: readonly ProductConversionCoverageProjection[],
  publishedAt: Date,
) {
  const [partialCoverage, islandedMappings] = productCoverageProblemQueries;
  const productIds = rows.map((row) => row.productId);
  const until = new Date(
    publishedAt.getTime() + PRODUCT_CONVERSION_COVERAGE_MAX_AGE_MS,
  ).toISOString();
  await publishDerivedWorkGaps(
    getDb(db),
    "productConversion",
    productIds,
    rows.map((row) => {
      const gaps: KernelGap[] =
        row.status === "ready"
          ? [
              {
                definition: partialCoverage,
                open: row.coverageTier === "partial",
              },
              { definition: islandedMappings, open: row.islandCount >= 2 },
            ].flatMap(({ definition, open }) =>
              open
                ? [
                    {
                      kind: "evidence",
                      actor: sourceActor("the Product or its packaging"),
                      workClass: "evidence_wait",
                      cohort: definition.key,
                      input: PRODUCT_CONVERSION_EVIDENCE_WAIT,
                      since: publishedAt.toISOString(),
                      until,
                      inputHash: null,
                      actions: [],
                    },
                  ]
                : [],
            )
          : [];
      return { key: row.productId, gaps };
    }),
  );
}

export const writeProductConversionCoverageProjection = async (
  db: Database,
  rows: readonly ProductConversionCoverageProjection[],
): Promise<void> => {
  if (rows.length === 0) return;
  await repositoryTransactionDatabase(db, (tx) => writeCoverage(tx, rows));
};

async function writeCoverage(
  db: Database,
  rows: readonly ProductConversionCoverageProjection[],
): Promise<void> {
  const now = new Date();
  const changed = await getDb(db)
    .insert(productConversionCoverage)
    .values(
      rows.map((row) => ({
        ...row,
        engineVersion: PRODUCT_CONVERSION_COVERAGE_ENGINE_VERSION,
        computedAt: now,
      })),
    )
    .onConflictDoUpdate({
      target: productConversionCoverage.productId,
      set: {
        coverageTier: sql`excluded."coverageTier"`,
        coveredKinds: sql`excluded."coveredKinds"`,
        applicableKinds: sql`excluded."applicableKinds"`,
        islandCount: sql`excluded."islandCount"`,
        status: sql`excluded."status"`,
        engineVersion: PRODUCT_CONVERSION_COVERAGE_ENGINE_VERSION,
        computedAt: now,
      },
      setWhere: sql`(${productConversionCoverage.coverageTier}, ${productConversionCoverage.coveredKinds}, ${productConversionCoverage.applicableKinds}, ${productConversionCoverage.islandCount}, ${productConversionCoverage.status}, ${productConversionCoverage.engineVersion}) IS DISTINCT FROM (excluded."coverageTier", excluded."coveredKinds", excluded."applicableKinds", excluded."islandCount", excluded."status", excluded."engineVersion") OR ${productConversionCoverage.computedAt} < now() - interval '7 days'`,
    })
    .returning({ id: productConversionCoverage.productId });
  if (changed.length) {
    const changedIds = new Set(changed.map(({ id }) => id));
    await publishConversionWork(
      db,
      rows.filter(({ productId }) => changedIds.has(productId)),
      now,
    );
    await recordChange(db, {
      kind: "projection",
      categories: ["product", "problems"],
    });
  }
}

/** Kit and ingredient effects converge through the broad conversions pass. */
export const markProductConversionCoverageInputStale = async (
  db: Database | DrizzleTransaction,
  productIds: readonly ProductId[],
): Promise<void> => {
  if (productIds.length)
    await recordChange(db, { kind: "source", categories: ["product"] });
};

/** Products a broad pass covers; `createdBefore` is its frozen cutoff. */
const coverageSourceWhere = (createdBefore?: string) =>
  and(
    notDeleted(product),
    createdBefore ? lte(product.createdAt, new Date(createdBefore)) : undefined,
  );

/** A broad pass pages product owners, independently of changed endpoints. */
export async function selectProductCoverageIdsPage(
  db: Database,
  options: { after?: string; limit: number; createdBefore?: string },
) {
  return getDb(db)
    .select({ id: product.id })
    .from(product)
    .where(
      and(
        coverageSourceWhere(options.createdBefore),
        options.after
          ? gt(product.id, parseEntityId("product", options.after))
          : undefined,
      ),
    )
    .orderBy(asc(product.id))
    .limit(Math.max(1, Math.min(options.limit, 25)));
}
