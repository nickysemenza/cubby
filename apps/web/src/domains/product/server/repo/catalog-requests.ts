import { parseEntityId, type ProductId } from "@cubby/schemas/identifiers";
import { purchaseTraceCatalog } from "@cubby/schemas/observability";
import { and, eq, gt, isNotNull, min, sql } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { runAfterCommit } from "~/server/db/helpers/core";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  repositoryQueries,
  repositoryAfterCommit,
} from "~/server/db/repository-access.boundary";
import { productCatalogLookup } from "~/server/db/schema";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import { qualityDirtyExistsSql } from "~/server/generic/data-quality/repo/stored";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";

const MAX_CATALOG_ATTEMPTS = 5;
const pendingStatus = purchaseTraceCatalog.shape.state.enum.awaiting_quality;
const awaitingQuality = sql`${productCatalogLookup.outcome}->>'status' = ${pendingStatus}`;
const currentQuality = () => sql`EXISTS(SELECT 1 FROM "QualitySnapshot" q
  WHERE q."entityId"=${productCatalogLookup.productId} AND q.kind=${"product"}
    AND q."rulesVersion"=${storedEntryFor("product").rulesVersion})`;

// Quality inputs include broad sweeps and changes keyed by a dependent row
// rather than by Product ID. Use the evaluator's full invalidation predicate.
const qualitySettled = () => sql`NOT ${qualityDirtyExistsSql("product")}`;

export async function requestCatalogLookup(
  db: Database,
  productId: ProductId,
  evidence: string,
) {
  return requestCatalogLookups(db, [productId], evidence);
}

export async function requestCatalogLookups(
  db: Database,
  productIds: readonly ProductId[],
  evidence: string,
) {
  if (!productIds.length) return;
  const inserted = await repositoryQueries(db)
    .insert(productCatalogLookup)
    .values(productIds.map((productId) => ({ productId, evidence })))
    .onConflictDoUpdate({
      target: productCatalogLookup.productId,
      set: {
        evidence,
        requestId: sql`gen_random_uuid()`,
        attempts: 0,
        nextAttemptAt: sql`now()`,
        requestedAt: sql`now()`,
        attemptedAt: null,
        outcome: null,
      },
      setWhere: sql`${productCatalogLookup.evidence} IS DISTINCT FROM ${evidence}`,
    })
    .returning({ id: productCatalogLookup.productId });
  if (inserted.length)
    await repositoryAfterCommit(db, wakeCatalogLookup, "product.catalog");
}

async function wakeCatalogLookup() {
  await enqueueBackgroundJob({
    version: BACKGROUND_JOB_MESSAGE_VERSION,
    kind: "product_cover_lookup",
  });
}

/** Recover parked requests, including legacy waits that used up their budget. */
export async function resumeCatalogQualityWaits(
  db: Database,
  ids: readonly string[],
) {
  if (!ids.length) return 0;
  const resumed = await repositoryQueries(db)
    .update(productCatalogLookup)
    .set({
      outcome: null,
      attempts: sql`least(${productCatalogLookup.attempts}, ${MAX_CATALOG_ATTEMPTS - 1})`,
      nextAttemptAt: sql`now()`,
    })
    .where(
      and(
        sql`${productCatalogLookup.productId} = ANY(${uuidArrayParam(ids)})`,
        awaitingQuality,
        qualitySettled(),
        currentQuality(),
      ),
    )
    .returning({ id: productCatalogLookup.productId });
  return resumed.length;
}

export async function wakeReadyCatalogQualityWaits(db: Database) {
  const [ready] = await repositoryQueries(db)
    .select({ id: productCatalogLookup.productId })
    .from(productCatalogLookup)
    .where(and(awaitingQuality, qualitySettled(), currentQuality()))
    .limit(1);
  if (ready) await wakeCatalogLookup();
}

export async function wakeCatalogOnQualityPublication(
  db: Database | DrizzleTransaction,
  ids: readonly string[],
) {
  // The claim also rechecks after parking. Whichever commit comes second
  // can see both the snapshot and the wait and make the request due.
  await runAfterCommit(db, {
    key: "product.catalog.quality",
    items: [...ids],
    flush: async (committedDb, published) => {
      if (await resumeCatalogQualityWaits(committedDb, published))
        await wakeCatalogLookup();
    },
  });
}

export async function nextCatalogLookupAt(
  db: Database,
  after?: Date,
): Promise<Date | null> {
  const [row] = await repositoryQueries(db)
    .select({ at: min(productCatalogLookup.nextAttemptAt) })
    .from(productCatalogLookup)
    .where(
      and(
        sql`(${awaitingQuality}) IS NOT TRUE`,
        after
          ? gt(productCatalogLookup.nextAttemptAt, after)
          : isNotNull(productCatalogLookup.nextAttemptAt),
      ),
    );
  return row?.at ?? null;
}

export async function claimCatalogLookups(db: Database, limit: number) {
  // Due work and recovery share a page budget. The due time also serves as
  // the lease if the worker exits after claim.
  const result = await repositoryQueries(db).execute<{
    published: boolean;
    expired: boolean;
    productId: string;
    requestId: string;
    attempts: number;
  }>(sql`
    WITH quality AS MATERIALIZED (SELECT ${qualitySettled()} AS settled),
    due AS (
      SELECT "productId", attempts >= ${MAX_CATALOG_ATTEMPTS} AND (${awaitingQuality}) IS NOT TRUE AS expired
      FROM "ProductCatalogLookup"
      WHERE "nextAttemptAt" <= now()
      ORDER BY "nextAttemptAt","productId" LIMIT ${limit} FOR UPDATE SKIP LOCKED
    ), recovered AS (
      SELECT "productId", false AS expired FROM "ProductCatalogLookup"
      WHERE (SELECT settled FROM quality) AND ("nextAttemptAt" IS NULL OR "nextAttemptAt" > now())
        AND ${awaitingQuality} AND (${currentQuality()})
      ORDER BY "productId" LIMIT (${limit} - (SELECT count(*) FROM due)) FOR UPDATE SKIP LOCKED
    ), selected AS (
      SELECT ready.*, NOT ready.expired AND (SELECT settled FROM quality) AND (${currentQuality()}) AS published
      FROM (SELECT * FROM due UNION ALL SELECT * FROM recovered) ready
      JOIN "ProductCatalogLookup" USING ("productId")
    )
    UPDATE "ProductCatalogLookup" lookup SET
      "attemptedAt"=CASE WHEN selected.published THEN now() ELSE lookup."attemptedAt" END,
      attempts=CASE WHEN selected.published THEN least(lookup.attempts + 1, ${MAX_CATALOG_ATTEMPTS}) ELSE lookup.attempts END,
      "requestId"=gen_random_uuid(),
      "nextAttemptAt"=CASE WHEN selected.published THEN now()+interval '15 minutes' END,
      outcome=CASE WHEN selected.expired THEN '{"status":"failed","reason":"attempt_interrupted"}'::jsonb
        WHEN NOT selected.published THEN jsonb_build_object('status', ${pendingStatus}::text)
        WHEN lookup.outcome->>'status' = ${pendingStatus} THEN NULL ELSE lookup.outcome END
    FROM selected WHERE selected."productId"=lookup."productId"
    RETURNING lookup."productId",lookup."requestId",lookup.attempts,selected.published,selected.expired`);
  return result.rows.map((row) => ({
    ...row,
    productId: parseEntityId("product", row.productId),
  }));
}

/** Check the deadline after acquiring the row, including time spent waiting for its lock. */
export function liveCatalogLeaseSql(productId: ProductId, requestId: string) {
  return sql`WITH held AS MATERIALIZED (
    SELECT "nextAttemptAt" FROM "ProductCatalogLookup"
    WHERE "productId" = ${productId} AND "requestId" = ${requestId}
    FOR UPDATE
  ) SELECT 1 AS held FROM held WHERE "nextAttemptAt" > clock_timestamp()`;
}

export async function finishCatalogLookup(
  db: Database,
  claim: { productId: ProductId; requestId: string; attempts: number },
  outcome: { status: string },
) {
  const retry =
    outcome.status === "failed" && claim.attempts < MAX_CATALOG_ATTEMPTS;
  await repositoryQueries(db)
    .update(productCatalogLookup)
    .set({
      outcome,
      nextAttemptAt: retry
        ? sql`now()+make_interval(mins=>${15 * 4 ** (claim.attempts - 1)}::int)`
        : null,
    })
    .where(
      and(
        eq(productCatalogLookup.productId, claim.productId),
        eq(productCatalogLookup.requestId, claim.requestId),
        sql`EXISTS (${liveCatalogLeaseSql(claim.productId, claim.requestId)})`,
      ),
    );
}
