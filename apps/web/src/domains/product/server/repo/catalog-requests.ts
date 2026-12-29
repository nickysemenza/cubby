import { parseEntityId, type ProductId } from "@cubby/schemas/identifiers";
import { and, eq, min, sql } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { runAfterCommit } from "~/server/db/helpers/core";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  repositoryQueries,
  repositoryAfterCommit,
} from "~/server/db/repository-access.boundary";
import { productCatalogLookup } from "~/server/db/schema";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";

const MAX_CATALOG_ATTEMPTS = 5;
const awaitingQuality = sql`${productCatalogLookup.outcome}->>'status' = 'awaiting_quality'`;
const currentQuality = () => sql`EXISTS(SELECT 1 FROM "QualitySnapshot" q
  WHERE q."entityId"=${productCatalogLookup.productId} AND q.kind=${"product"}
    AND q."rulesVersion"=${storedEntryFor("product").rulesVersion})`;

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
  ids?: readonly string[],
) {
  if (ids?.length === 0) return 0;
  const resumed = await repositoryQueries(db)
    .update(productCatalogLookup)
    .set({
      outcome: null,
      attempts: sql`least(${productCatalogLookup.attempts}, ${MAX_CATALOG_ATTEMPTS - 1})`,
      nextAttemptAt: sql`now()`,
    })
    .where(
      and(
        ids
          ? sql`${productCatalogLookup.productId} = ANY(${uuidArrayParam(ids)})`
          : undefined,
        awaitingQuality,
        currentQuality(),
      ),
    )
    .returning({ id: productCatalogLookup.productId });
  return resumed.length;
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

export async function nextCatalogLookupAt(db: Database): Promise<Date | null> {
  const [row] = await repositoryQueries(db)
    .select({ at: min(productCatalogLookup.nextAttemptAt) })
    .from(productCatalogLookup)
    .where(
      sql`(${awaitingQuality}) IS NOT TRUE AND ${productCatalogLookup.nextAttemptAt} IS NOT NULL`,
    );
  return row?.at ?? null;
}

export async function claimCatalogLookups(db: Database, limit: number) {
  // The due time also serves as the lease if the worker exits after claim.
  await repositoryQueries(db)
    .update(productCatalogLookup)
    .set({
      outcome: { status: "failed", reason: "attempt_interrupted" },
      requestId: sql`gen_random_uuid()`,
      nextAttemptAt: null,
    })
    .where(
      sql`${productCatalogLookup.attempts} >= ${MAX_CATALOG_ATTEMPTS}
        AND ${productCatalogLookup.nextAttemptAt} <= now()
        AND (${awaitingQuality}) IS NOT TRUE`,
    );
  const result = await repositoryQueries(db).execute<{
    published: boolean;
    productId: string;
    requestId: string;
    attempts: number;
  }>(sql`
    WITH due AS (
      SELECT "productId", ${currentQuality()} AS published FROM "ProductCatalogLookup"
      WHERE "nextAttemptAt" <= now()
        AND (attempts < ${MAX_CATALOG_ATTEMPTS} OR ${awaitingQuality})
      ORDER BY "nextAttemptAt","productId" LIMIT ${limit} FOR UPDATE SKIP LOCKED
    )
    UPDATE "ProductCatalogLookup" lookup SET
      "attemptedAt"=CASE WHEN due.published THEN now() ELSE lookup."attemptedAt" END,
      attempts=CASE WHEN due.published THEN least(lookup.attempts + 1, ${MAX_CATALOG_ATTEMPTS}) ELSE lookup.attempts END,
      "requestId"=gen_random_uuid(),
      "nextAttemptAt"=CASE WHEN due.published THEN now()+interval '15 minutes' END,
      outcome=CASE WHEN NOT due.published THEN '{"status":"awaiting_quality"}'::jsonb
        WHEN lookup.outcome->>'status' = 'awaiting_quality' THEN NULL ELSE lookup.outcome END
    FROM due WHERE due."productId"=lookup."productId"
    RETURNING lookup."productId",lookup."requestId",lookup.attempts,due.published`);
  return result.rows.map((row) => ({
    ...row,
    productId: parseEntityId("product", row.productId),
  }));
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
      ),
    );
}
