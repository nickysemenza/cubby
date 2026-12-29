import { parseEntityId, type ProductId } from "@cubby/schemas/identifiers";
import { and, eq, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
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

const MAX_CATALOG_LOOKUP_ATTEMPTS = 5;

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
    await repositoryAfterCommit(db, async () => {
      await enqueueBackgroundJob({
        version: BACKGROUND_JOB_MESSAGE_VERSION,
        kind: "product_cover_lookup",
      });
    });
}

export async function claimCatalogLookups(db: Database, limit: number) {
  // The due time also serves as the lease if the worker exits after claim.
  await repositoryQueries(db)
    .update(productCatalogLookup)
    .set({
      outcome: { status: "failed", reason: "attempt_interrupted" },
      nextAttemptAt: null,
      requestId: sql`gen_random_uuid()`,
    })
    .where(
      sql`${productCatalogLookup.attempts} >= ${MAX_CATALOG_LOOKUP_ATTEMPTS} AND ${productCatalogLookup.nextAttemptAt} <= now()`,
    );
  const result = await repositoryQueries(db).execute<{
    published: boolean;
    productId: string;
    requestId: string;
    attempts: number;
  }>(sql`
    WITH due AS (SELECT "productId" FROM "ProductCatalogLookup"
    WHERE "nextAttemptAt" <= now() AND attempts < ${MAX_CATALOG_LOOKUP_ATTEMPTS}
    ORDER BY "nextAttemptAt","productId" LIMIT ${limit} FOR UPDATE SKIP LOCKED)
    UPDATE "ProductCatalogLookup" lookup SET "attemptedAt"=now(), attempts=attempts+1,
      "requestId"=gen_random_uuid(),"nextAttemptAt"=now()+interval '15 minutes'
    FROM due WHERE due."productId"=lookup."productId"
    RETURNING lookup."productId",lookup."requestId",lookup.attempts,
      EXISTS(SELECT 1 FROM "QualitySnapshot" q WHERE q."entityId"=lookup."productId" AND q.kind=${"product"} AND q."rulesVersion"=${storedEntryFor("product").rulesVersion}) AS published`);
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
    ["failed", "awaiting_quality"].includes(outcome.status) &&
    claim.attempts < MAX_CATALOG_LOOKUP_ATTEMPTS;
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
