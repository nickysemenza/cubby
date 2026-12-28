import { browserEvidenceRef } from "@cubby/schemas/browser-repair";
import type { ActorContext } from "@cubby/schemas/context";
import {
  parseShortcodeFor,
  type ImageShortcode,
  type ProductId,
  type ProductShortcode,
} from "@cubby/schemas/identifiers";
import type {
  SaveProductCoverRequest,
  SaveProductCoverResult,
} from "@cubby/schemas/repair-writes";
import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";
import { and, eq, sql } from "drizzle-orm";

import { digestValue } from "~/domains/financial-transaction/server/policy/booking-fingerprint";
import { releaseBoundImageUpload } from "~/domains/image/server/repo/image-storage";
import type { Database } from "~/server/db";
import { runAfterCommit } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { expense, product } from "~/server/db/schema";
import { productHasDisplayableImageSql } from "~/server/entity-kernel/repo/image-media-sql";
import { AppError } from "~/server/errors/app-error";

import { orderItemEvidence } from "../policy/order-item-evidence";
import { coverReceipt } from "../repo/cover-receipt";
import type { CaptureMember } from "../repo/grants";
import { repairWritesEnabled } from "../repo/itemization-switch";
import { listingHeldBy } from "../repo/product-evidence";
import {
  findRepairWrites,
  productOf,
  recordRepairWrite,
  type RepairWrite,
} from "../repo/repair-writes";
import {
  attachCoverInTx,
  bindCoverPhoto,
  verifiedCoverDigest,
} from "./browser-repair";
import { differ } from "./link-products";
import {
  assertSameRequest,
  enterToWrite,
  lockRepairTarget,
  purchaseStore,
  readOrderPage,
  readRunPage,
  refuse,
  RepairRefused,
  type EnterRepair,
  type RepairDispatch,
  type RepairScope,
} from "./repair-target";

/**
 * Give a Product without a cover one photo from its own listing. A model has
 * to recognize the Product in it. That runs between two transactions, so the
 * second one checks everything again.
 */
export async function saveProductCover(
  db: Database,
  actor: ActorContext,
  enter: EnterRepair,
  request: SaveProductCoverRequest,
): Promise<SaveProductCoverResult> {
  const { coverKey, productShortcode } = request;
  try {
    const plan = await enter(db, (tx, dispatch) =>
      checkCover(tx, actor, dispatch, request),
    );
    if (plan.replay) return plan.replay;
    const { loaded, generation, item, commandId } = plan;
    const sha256 = await verifiedCoverDigest(
      db,
      loaded.run.id,
      generation,
      coverKey,
      item.name.trim(),
    ).catch(unusable);
    return await writeCover(
      db,
      actor,
      enter,
      { member: loaded.member, commandId, coverKey, productShortcode, sha256 },
      async (tx, dispatch, attach) => {
        const now = await checkCover(tx, actor, dispatch, request);
        if (now.replay) return now.replay;
        if (now.item.name !== item.name)
          refuse(
            "unavailable",
            "The Product was renamed meanwhile. Try again.",
          );
        const receipt = await attach(now.target, {
          runId: dispatch.runId,
          requestKey: request.requestKey,
          requestDigest: now.requestDigest,
          generation: now.generation,
          pageRef: request.pageRef,
          commandId: now.commandId,
          model: now.loaded.run.coordinatorModel,
          purchaseId: now.target.id,
        });
        return applied(receipt, false, false);
      },
    );
  } catch (error) {
    if (!(error instanceof RepairRefused)) throw error;
    return { status: "refused", reason: error.reason, detail: error.detail };
  }
}

/** A staged photo that failed to bind or attach can be tried again. */
export class UnusableCoverPhoto extends RepairRefused {
  constructor(detail: string) {
    super("source_unusable", detail);
  }
}

/**
 * Copy a staged photo outside any transaction, then run `work` under the money
 * lock. That checks everything again, and attaches the photo as the Product's
 * cover with the receipt that takes off exactly this one.
 */
export async function writeCover<T>(
  db: Database,
  actor: ActorContext,
  enter: EnterRepair,
  {
    member,
    commandId,
    coverKey,
    productShortcode,
    sha256,
  }: {
    member: CaptureMember;
    commandId: string;
    coverKey: ImageShortcode;
    productShortcode: ProductShortcode;
    /** The photo a model looked at, where one did. */
    sha256?: string;
  },
  work: (
    tx: Database,
    dispatch: RepairDispatch,
    attach: (
      target: { shortcode: string },
      identity: Omit<RepairWrite, "receiptRef" | "kind" | "undo" | "line">,
    ) => Promise<RepairWrite>,
  ) => Promise<T>,
): Promise<T> {
  const cover = await bindCoverPhoto(
    db,
    member,
    coverKey,
    await browserEvidenceRef(commandId),
    sha256,
  );
  if (!cover) throw new UnusableCoverPhoto("The photo is gone.");
  let committed = false;
  try {
    return await enterToWrite(db, enter, async (tx, dispatch) => {
      await runAfterCommit(tx, async () => {
        committed = true;
      });
      return work(tx, dispatch, async (target, identity) => {
        const image = await attachCoverInTx(
          tx,
          member,
          cover,
          actor,
          productShortcode,
        );
        if (!image) throw new UnusableCoverPhoto("The photo is gone.");
        return recordRepairWrite(tx, actor, {
          ...identity,
          kind: "save_product_cover",
          undo: {
            reversible: true,
            kind: "attach_product_cover",
            purchaseShortcode: target.shortcode,
            productShortcode,
            ...(await coverReceipt(tx, productShortcode, image)),
          },
        });
      });
    });
  } finally {
    // Until it is attached, the staged photo stays for another try.
    await releaseBoundImageUpload(
      db,
      cover.bound,
      committed && cover.linked ? "attached" : "failed",
    );
  }
}

/** The Product, locked, so that nobody else gives it a cover meanwhile. */
export async function lockProduct(tx: Database, shortcode: ProductShortcode) {
  const [item] = await repositoryQueries(tx)
    .select({ id: product.id, name: product.name, size: product.size })
    .from(product)
    .where(and(eq(product.shortcode, shortcode), notDeleted(product)))
    .for("no key update");
  return item;
}

/** Refuse a cover for a locked Product that has one, or that a member took one
 * off before. */
export async function refuseSecondCover(
  tx: Database,
  { id }: { id: ProductId },
  productShortcode: ProductShortcode,
) {
  const earlier = await findRepairWrites(tx, {
    kind: "save_product_cover",
    undo: { productShortcode },
  });
  if (earlier.some(({ undone }) => undone))
    refuse("held", "A member took a cover off this Product before.");
  // Its own statement, to see a cover that was added while this waited.
  const [cover] = await repositoryQueries(tx)
    .select({ has: productHasDisplayableImageSql(sql.raw('"Product"."id"')) })
    .from(product)
    .where(eq(product.id, id));
  if (cover?.has) refuse("already_done", "This Product already has a cover.");
}

/** A photo that is not the Product's is a refusal. A lost browser or a stale
 * dispatch is not. */
function unusable(error: unknown): never {
  if (
    error instanceof AppError &&
    (error.reason === "OPERATION_KIND_UNSUPPORTED" ||
      error.reason === "IMAGE_ATTACH_FAILED")
  )
    refuse("source_unusable", error.message);
  throw error;
}

const applied = (
  receipt: RepairWrite,
  replayed: boolean,
  undone: boolean,
): SaveProductCoverResult => ({
  status: "applied",
  receiptRef: receipt.receiptRef,
  productShortcode: productOf(receipt),
  imageShortcode: parseShortcodeFor(
    "image",
    receipt.undo.attachedImageShortcode ?? "",
  ),
  replayed,
  undone,
});

/** Everything but the photo itself, under the purchase's and Product's lock. */
async function checkCover(
  tx: Database,
  actor: ActorContext,
  dispatch: RepairDispatch,
  request: SaveProductCoverRequest,
) {
  const { requestKey, purchaseShortcode, productShortcode } = request;
  const scope = await lockRepairTarget(tx, actor, dispatch, purchaseShortcode, {
    capability: "save_product_cover",
    verb: "changed",
    ofAccount: true,
  });
  const kind = "save_product_cover" as const;
  const requestDigest = digestValue({ ...request, requestKey: null });
  const [prior] = await findRepairWrites(tx, {
    runId: dispatch.runId,
    kind,
    requestKey,
  });
  if (prior) {
    assertSameRequest(prior, requestDigest);
    return { replay: applied(prior.receipt, true, prior.undone) };
  }
  if (!(await repairWritesEnabled(tx)))
    refuse("stopped", "A member has stopped changes from repair Runs.");

  const item = await lockProduct(tx, productShortcode);
  const lines = await repositoryQueries(tx)
    .select({ name: expense.name, productId: expense.productId })
    .from(expense)
    .where(
      and(
        eq(expense.purchaseId, scope.target.id),
        eq(expense.lineKind, "principal"),
        notDeleted(expense),
      ),
    );
  const its = lines.filter(({ productId }) => productId === item?.id);
  if (!item || !its.length)
    return refuse(
      "wrong_target",
      "No item on this purchase is linked to this Product.",
    );
  await refuseSecondCover(tx, item, productShortcode);

  const { page, commandId } = await readRunPage(tx, scope, request.pageRef);
  if (!page.images.some((image) => image.stagedMediaKey === request.coverKey))
    refuse("source_unusable", "That page did not show this photo.");
  await proveListing(tx, scope, request, page.finalUrl, item.id, {
    its: its.map(({ name }) => name),
    others: lines
      .filter(({ productId }) => productId !== item.id)
      .map(({ name }) => name),
  });
  // Also a saved listing can be another size's.
  const other = differ([
    item.name,
    item.size ?? "",
    page.title,
    ...its.map(({ name }) => name),
  ]);
  if (other)
    refuse(
      "wrong_target",
      `The listing, the item and ${item.name} do not all name the same ${other}.`,
    );
  return { ...scope, item, commandId, requestDigest };
}

/**
 * The page has to be the listing saved on this Product and no other. If none
 * is saved for it at this store, the purchase's own order page has to link
 * the item to exactly this one.
 */
async function proveListing(
  tx: Database,
  scope: RepairScope,
  { orderPageRef }: SaveProductCoverRequest,
  pageUrl: string,
  productId: string,
  { its, others }: { its: string[]; others: string[] },
) {
  const { vendor } = await purchaseStore(tx, scope, pageUrl, refuse);
  const url = verifiedPageUrl(pageUrl);
  if (!url)
    return refuse(
      "wrong_target",
      "This page's address cannot be saved as a listing.",
    );
  const held = await listingHeldBy(
    tx,
    scope.loaded.member,
    vendor,
    productId,
    url,
  );
  if (held === "own") return;
  if (held === "other_product")
    refuse("wrong_target", "Another Product has this page as its listing.");
  if (held === "other_listing")
    refuse("wrong_target", "This Product has another listing at this store.");

  const { orderId } = scope.target;
  if (!orderPageRef || !orderId)
    return refuse(
      "wrong_target",
      "No listing is saved for this Product. Give the order page that links it.",
    );
  const order = await readOrderPage(tx, scope, orderPageRef, orderId);
  const links = its.some(
    (name) =>
      orderItemEvidence(order.page, order.pages, name, others).ownListing ===
      url,
  );
  if (!links)
    refuse(
      "wrong_target",
      "The order page does not link this item to this listing alone.",
    );
}
