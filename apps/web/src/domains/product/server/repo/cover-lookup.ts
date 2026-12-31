/**
 * Durable automatic catalog cover requests (`ProductCoverLookup`).
 *
 * A Product create that names a catalog code records one row in its own
 * transaction and wakes `product.cover-lookup` after commit. The wake is
 * best-effort: the Pass also runs at every daytime slot, and it reads due rows
 * from here rather than from the wake, so a lost wake only delays the cover.
 *
 * A row's input identity is the Product, its primary GTIN and its gallery
 * fingerprint. Publication re-reads all three under the Product lock, so a
 * deleted Product, a changed code or any explicit gallery write (including
 * clearing it) cancels a late automatic result instead of racing it. Deleting
 * an Image erases its attachment rows, so that path cancels directly
 * (`cover-lookup-intent.ts`).
 *
 * An order-line request (`order-line-cover.ts`) is keyed by its line evidence
 * instead of the GTIN: it publishes the retained line image only while the
 * line still binds the Product, re-read under the money lock relinks take.
 */
import type { ActorContext } from "@cubby/schemas/context";
import {
  parseEntityId,
  type ImageId,
  type ProductId,
} from "@cubby/schemas/identifiers";
import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNotNull,
  lte,
  min,
  sql,
} from "drizzle-orm";

import {
  linkStagedCatalogImageToProduct,
  type StagedCatalogImage,
} from "~/domains/image/server/repo/image-storage";
import { GALLERY_CHANGED_MESSAGE } from "~/domains/product/server/repo/cover-lookup-intent";
import { loadPrimaryGtins } from "~/domains/product/server/repo/gtin";
import {
  isOrderLineCoverCode,
  orderLineCoverBindingChanged,
  orderLineCoverCode,
  type OrderLineCoverPlan,
} from "~/domains/product/server/repo/order-line-cover";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyScope } from "~/server/db/money-lock";
import {
  repositoryAfterCommit,
  repositoryQueries,
  repositoryTransactionDatabase,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import {
  entityAttachment,
  entityHiddenImage,
  entityImagePreference,
  product,
  productCoverLookup,
} from "~/server/db/schema";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";

/** Automatic attempts per input identity; the last failure stays visible. */
const PRODUCT_COVER_LOOKUP_MAX_ATTEMPTS = 5;

/**
 * Minutes before the next attempt after attempt `n` (1-based): 30 min, 2 h,
 * 8 h, then a day, so a provider's daily quota can reset in between.
 */
const retryDelayMinutes = sql`least(30 * power(4, ${productCoverLookup.attempts}), 1440)`;

/** Order in which product cover lookup claims pending retries. */
export const PRODUCT_COVER_NEXT_ITEM_RULE = "Earliest due retry first.";

export type ProductCoverLookupClaim = {
  productId: ProductId;
  gtin: string;
  lookupCode: string;
  galleryFingerprint: string;
  attempts: number;
  requestId: string;
  /** An order-line request's retained image URL; null for a catalog code. */
  sourceUrl: string | null;
};

export type ProductCoverLookupRefusal =
  | "product_deleted"
  | "code_changed"
  | "gallery_changed"
  | "binding_changed";

export const ORDER_LINE_BINDING_CHANGED_MESSAGE =
  "The order line no longer binds this Product to that image";

const REFUSAL_MESSAGE: Record<ProductCoverLookupRefusal, string> = {
  product_deleted: "The Product was deleted before its cover arrived",
  code_changed: "The Product's catalog code changed before its cover arrived",
  gallery_changed: GALLERY_CHANGED_MESSAGE,
  binding_changed: ORDER_LINE_BINDING_CHANGED_MESSAGE,
};

/**
 * Everything a member can do to a Product gallery, including detaching
 * (Product attachments keep tombstones), reordering, hiding and choosing or
 * clearing a cover. Hard-deleted Images drop their rows and change it too.
 */
async function productGalleryFingerprint(
  db: RepositoryQueryInput,
  productId: ProductId,
): Promise<string> {
  const { rows } = await repositoryQueries(db).execute<{
    fingerprint: string;
  }>(sql`
    SELECT md5(
      coalesce((
        SELECT string_agg(
          concat_ws('|', ${entityAttachment.id}, ${entityAttachment.imageId},
            ${entityAttachment.role}, ${entityAttachment.sortOrder},
            ${entityAttachment.purpose}, ${entityAttachment.deletedAt}),
          ',' ORDER BY ${entityAttachment.id})
        FROM ${entityAttachment}
        WHERE ${entityAttachment.entityId} = ${productId}
      ), '')
      || '#' || coalesce((
        SELECT concat_ws('|', ${entityImagePreference.coverMode},
          ${entityImagePreference.coverImageId})
        FROM ${entityImagePreference}
        WHERE ${entityImagePreference.entityId} = ${productId}
      ), '')
      || '#' || coalesce((
        SELECT string_agg(${entityHiddenImage.imageId}::text, ','
          ORDER BY ${entityHiddenImage.imageId})
        FROM ${entityHiddenImage}
        WHERE ${entityHiddenImage.entityId} = ${productId}
      ), '')
    ) AS fingerprint
  `);
  const fingerprint = rows[0]?.fingerprint;
  if (!fingerprint) throw new Error("Gallery fingerprint query returned none");
  return fingerprint;
}

/** A live item image; neither a label nor a packaging photo counts as an item cover. */
async function hasLiveItemCover(
  db: RepositoryQueryInput,
  productId: ProductId,
): Promise<boolean> {
  const [row] = await repositoryQueries(db)
    .select({ id: entityAttachment.id })
    .from(entityAttachment)
    .where(
      and(
        eq(entityAttachment.entityId, productId),
        eq(entityAttachment.purpose, "item"),
        notDeleted(entityAttachment),
      ),
    )
    .limit(1);
  return row !== undefined;
}

async function hasLiveGalleryAttachment(
  db: RepositoryQueryInput,
  productId: ProductId,
): Promise<boolean> {
  const [row] = await repositoryQueries(db)
    .select({ id: entityAttachment.id })
    .from(entityAttachment)
    .where(
      and(
        eq(entityAttachment.entityId, productId),
        notDeleted(entityAttachment),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * Record an automatic cover request inside the create's transaction, then wake
 * the Pass after commit. A Product created with its own images already carries
 * explicit gallery intent and gets no automatic cover.
 */
export async function requestProductCoverLookup(
  db: Database,
  productId: ProductId,
  lookupCode: string,
): Promise<boolean> {
  const gtin = (await loadPrimaryGtins(db, [productId])).get(productId);
  if (!gtin || (await hasLiveGalleryAttachment(db, productId))) return false;
  const galleryFingerprint = await productGalleryFingerprint(db, productId);
  const request = {
    gtin,
    lookupCode,
    galleryFingerprint,
    status: "pending" as const,
    attempts: 0,
    nextAttemptAt: sql`now()`,
    lastError: null,
    sourceUrl: null,
    imageId: null,
    requestId: sql`gen_random_uuid()`,
    requestedAt: sql`now()`,
    completedAt: null,
  };
  await repositoryQueries(db)
    .insert(productCoverLookup)
    .values({ productId, ...request })
    .onConflictDoUpdate({ target: productCoverLookup.productId, set: request });
  await repositoryAfterCommit(db, async () => {
    await enqueueBackgroundJob({
      version: BACKGROUND_JOB_MESSAGE_VERSION,
      kind: "product_cover_lookup",
      productId,
    });
  });
  return true;
}

const wakeCoverLookupAfterCommit = (db: Database) =>
  repositoryAfterCommit(db, async () => {
    await enqueueBackgroundJob({
      version: BACKGROUND_JOB_MESSAGE_VERSION,
      kind: "product_cover_lookup",
    });
  });

/**
 * Record order-line cover requests in the caller's transaction (the one that
 * wrote the line binding), then wake the Pass after commit; the scheduled Pass
 * repairs a lost wake. Only a Product with no item cover is asked for. An
 * new binding supersedes a pending request by rotating its request id, so
 * a stale worker cannot publish. Replays and gallery edits stay untouched.
 */
export async function requestOrderLineCoverLookups(
  db: Database,
  plans: readonly OrderLineCoverPlan[],
): Promise<ProductId[]> {
  if (plans.length === 0) return [];
  const productIds = plans.map((plan) => plan.productId);
  const gtins = await loadPrimaryGtins(db, productIds);
  const requested: ProductId[] = [];
  for (const plan of plans) {
    if (await hasLiveItemCover(db, plan.productId)) continue;
    const request = {
      gtin: gtins.get(plan.productId) ?? "",
      lookupCode: orderLineCoverCode(plan.observationId, plan.lineKey),
      galleryFingerprint: await productGalleryFingerprint(db, plan.productId),
      status: "pending" as const,
      attempts: 0,
      nextAttemptAt: sql`now()`,
      lastError: null,
      sourceUrl: plan.sourceUrl,
      imageId: null,
      requestId: sql`gen_random_uuid()`,
      requestedAt: sql`now()`,
      completedAt: null,
    };
    const rows = await repositoryQueries(db)
      .insert(productCoverLookup)
      .values({ productId: plan.productId, ...request })
      .onConflictDoUpdate({
        target: productCoverLookup.productId,
        set: request,
        setWhere: sql`${productCoverLookup.lookupCode} IS DISTINCT FROM excluded."lookupCode"
          AND ${productCoverLookup.galleryFingerprint} = excluded."galleryFingerprint"
          AND (${inArray(productCoverLookup.status, ["pending", "no_image", "failed"])}
            OR (${productCoverLookup.status} = ${"cancelled"}
              AND ${productCoverLookup.lastError} IS DISTINCT FROM ${GALLERY_CHANGED_MESSAGE}))`,
      })
      .returning({ productId: productCoverLookup.productId });
    if (rows.length > 0) requested.push(plan.productId);
  }
  if (requested.length > 0) await wakeCoverLookupAfterCommit(db);
  return requested;
}

const claimColumns = {
  productId: productCoverLookup.productId,
  gtin: productCoverLookup.gtin,
  lookupCode: productCoverLookup.lookupCode,
  galleryFingerprint: productCoverLookup.galleryFingerprint,
  attempts: productCoverLookup.attempts,
  requestId: productCoverLookup.requestId,
  sourceUrl: productCoverLookup.sourceUrl,
};

const sameRequest = (claim: ProductCoverLookupClaim) =>
  and(
    eq(productCoverLookup.productId, claim.productId),
    eq(productCoverLookup.requestId, claim.requestId),
    eq(productCoverLookup.attempts, claim.attempts),
    eq(productCoverLookup.status, "pending"),
  );

/**
 * Claim up to `limit` due requests by spending one attempt each and pushing
 * their next attempt out. A crash after the claim therefore retries later and
 * still counts, so a poisoned request cannot loop past the cap.
 */
export async function claimDueProductCoverLookups(db: Database, limit: number) {
  const q = repositoryQueries(db);
  const expired = q
    .select({ productId: productCoverLookup.productId })
    .from(productCoverLookup)
    .where(
      and(
        eq(productCoverLookup.status, "pending"),
        lte(productCoverLookup.nextAttemptAt, sql`now()`),
        sql`${productCoverLookup.attempts} >= ${PRODUCT_COVER_LOOKUP_MAX_ATTEMPTS}`,
      ),
    )
    .orderBy(asc(productCoverLookup.nextAttemptAt))
    .limit(limit)
    .for("update", { skipLocked: true });
  const retired = await q
    .update(productCoverLookup)
    .set({
      status: "failed",
      nextAttemptAt: null,
      completedAt: sql`now()`,
      lastError: sql`coalesce(${productCoverLookup.lastError}, 'Attempt interrupted')`,
    })
    .where(sql`${productCoverLookup.productId} IN ${expired}`)
    .returning({ productId: productCoverLookup.productId });
  if (retired.length === limit) return { retired: retired.length, claims: [] };
  const due = q
    .select({ productId: productCoverLookup.productId })
    .from(productCoverLookup)
    .where(
      and(
        eq(productCoverLookup.status, "pending"),
        lte(productCoverLookup.nextAttemptAt, sql`now()`),
        sql`${productCoverLookup.attempts} < ${PRODUCT_COVER_LOOKUP_MAX_ATTEMPTS}`,
      ),
    )
    .orderBy(asc(productCoverLookup.nextAttemptAt))
    .limit(limit - retired.length)
    .for("update", { skipLocked: true });
  const rows = await q
    .update(productCoverLookup)
    .set({
      attempts: sql`${productCoverLookup.attempts} + 1`,
      nextAttemptAt: sql`now() + make_interval(mins => ${retryDelayMinutes}::int)`,
    })
    .where(sql`${productCoverLookup.productId} IN ${due}`)
    .returning(claimColumns);
  return {
    retired: retired.length,
    claims: rows.map((row) => ({
      ...row,
      productId: parseEntityId("product", row.productId),
    })),
  };
}

/** The earliest pending retry, so the Pass can ask to be woken then. */
export async function nextProductCoverLookupAt(
  db: Database,
  after?: Date,
): Promise<Date | null> {
  const [row] = await repositoryQueries(db)
    .select({ at: min(productCoverLookup.nextAttemptAt) })
    .from(productCoverLookup)
    .where(
      and(
        eq(productCoverLookup.status, "pending"),
        after
          ? gt(productCoverLookup.nextAttemptAt, after)
          : isNotNull(productCoverLookup.nextAttemptAt),
      ),
    );
  return row?.at ?? null;
}

/** Why this request may no longer publish; publication holds the Product lock. */
export async function productCoverLookupRefusal(
  db: RepositoryQueryInput,
  claim: ProductCoverLookupClaim,
): Promise<ProductCoverLookupRefusal | null> {
  const [live] = await repositoryQueries(db)
    .select({ id: product.id })
    .from(product)
    .where(and(eq(product.id, claim.productId), notDeleted(product)));
  if (!live) return "product_deleted";
  if (isOrderLineCoverCode(claim.lookupCode)) {
    if (await orderLineCoverBindingChanged(db, claim)) return "binding_changed";
  } else {
    const gtin = (await loadPrimaryGtins(db, [claim.productId])).get(
      claim.productId,
    );
    if (gtin !== claim.gtin) return "code_changed";
  }
  if (
    (await productGalleryFingerprint(db, claim.productId)) !==
    claim.galleryFingerprint
  )
    return "gallery_changed";
  return null;
}

/** Settle a request that will never publish; false when it already moved on. */
async function settle(
  db: RepositoryQueryInput,
  claim: ProductCoverLookupClaim,
  values: {
    status: "no_image" | "cancelled" | "failed";
    lastError: string | null;
  },
): Promise<boolean> {
  const rows = await repositoryQueries(db)
    .update(productCoverLookup)
    .set({ ...values, nextAttemptAt: null, completedAt: sql`now()` })
    .where(sameRequest(claim))
    .returning({ productId: productCoverLookup.productId });
  return rows.length > 0;
}

export const cancelProductCoverLookup = (
  db: RepositoryQueryInput,
  claim: ProductCoverLookupClaim,
  refusal: ProductCoverLookupRefusal,
) =>
  settle(db, claim, {
    status: "cancelled",
    lastError: REFUSAL_MESSAGE[refusal],
  });

/** The provider has no image for this code: terminal for this identity. */
export const settleProductCoverLookupWithoutImage = (
  db: RepositoryQueryInput,
  claim: ProductCoverLookupClaim,
) => settle(db, claim, { status: "no_image", lastError: null });

/**
 * Keep the raw failure. Before the cap the claim's next attempt stands; at the
 * cap the request fails visibly and stops.
 */
export async function recordProductCoverLookupFailure(
  db: RepositoryQueryInput,
  claim: ProductCoverLookupClaim,
  error: string,
): Promise<"retrying" | "failed" | "superseded"> {
  if (claim.attempts >= PRODUCT_COVER_LOOKUP_MAX_ATTEMPTS) {
    return (await settle(db, claim, { status: "failed", lastError: error }))
      ? "failed"
      : "superseded";
  }
  const rows = await repositoryQueries(db)
    .update(productCoverLookup)
    .set({ lastError: error })
    .where(sameRequest(claim))
    .returning({ productId: productCoverLookup.productId });
  return rows.length > 0 ? "retrying" : "superseded";
}

/** The Pass's fence: each claim, settlement and publication is one transaction. */
export const productCoverLookupFence =
  (db: Database) =>
  <T>(work: (tx: Database) => Promise<T>): Promise<T> =>
    repositoryTransactionDatabase(db, work);

type PublishOutcome =
  | { published: true; imageId: ImageId }
  | { published: false; refusal: ProductCoverLookupRefusal | "superseded" };

/**
 * Publish a staged cover in one transaction: lock the request and the Product,
 * re-check the input identity, attach, and record the Product/Image endpoints
 * and the attachment's input (code and source URL) on the request. An
 * order-line request first takes the Product's money scope: a relink holds
 * `cubby:money` exclusively, so its binding re-read cannot interleave with a
 * rebind. The image was fetched before.
 */
export async function publishProductCoverLookup(
  tx: Database,
  claim: ProductCoverLookupClaim,
  staged: StagedCatalogImage,
  actor: ActorContext,
): Promise<PublishOutcome> {
  if (isOrderLineCoverCode(claim.lookupCode))
    return withMoneyScope(tx, [`product:${claim.productId}`], (locked) =>
      publishLocked(locked, claim, staged, actor),
    );
  return publishLocked(tx, claim, staged, actor);
}

async function publishLocked(
  tx: Database,
  claim: ProductCoverLookupClaim,
  staged: StagedCatalogImage,
  actor: ActorContext,
): Promise<PublishOutcome> {
  // Product first, as member gallery writes take it: an Image delete that
  // cancels this request then queues behind us instead of deadlocking.
  await repositoryQueries(tx)
    .select({ id: product.id })
    .from(product)
    .where(eq(product.id, claim.productId))
    .for("update");
  const [current] = await repositoryQueries(tx)
    .select({ productId: productCoverLookup.productId })
    .from(productCoverLookup)
    .where(sameRequest(claim))
    .for("update");
  if (!current) return { published: false, refusal: "superseded" };
  const refusal = await productCoverLookupRefusal(tx, claim);
  if (refusal) {
    await cancelProductCoverLookup(tx, claim, refusal);
    return { published: false, refusal };
  }
  const imageId = await linkStagedCatalogImageToProduct(
    tx,
    staged,
    claim.productId,
    actor,
  );
  await repositoryQueries(tx)
    .update(productCoverLookup)
    .set({
      status: "attached",
      imageId,
      sourceUrl: staged.sourceUrl,
      lastError: null,
      nextAttemptAt: null,
      completedAt: sql`now()`,
    })
    .where(sameRequest(claim));
  return { published: true, imageId };
}
