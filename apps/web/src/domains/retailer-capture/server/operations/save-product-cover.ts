import {
  browserHostMatchesDomain,
  normalizeBrowserDomain,
} from "@cubby/schemas/browser-companion";
import { browserEvidenceRef } from "@cubby/schemas/browser-repair";
import type { ActorContext } from "@cubby/schemas/context";
import { parseShortcodeFor, type VendorId } from "@cubby/schemas/identifiers";
import type {
  SaveProductCoverRequest,
  SaveProductCoverResult,
} from "@cubby/schemas/repair-writes";
import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";
import { and, eq, sql } from "drizzle-orm";

import { digestValue } from "~/domains/financial-transaction/server/policy/booking-fingerprint";
import { releaseBoundImageUpload } from "~/domains/image/server/repo/image-storage";
import { siblingRetailerDomains } from "~/domains/purchase-money/server/policy/sibling-retailers";
import type { Database } from "~/server/db";
import { runAfterCommit } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { expense, product } from "~/server/db/schema";
import { productHasDisplayableImageSql } from "~/server/entity-kernel/repo/image-media-sql";
import { AppError } from "~/server/errors/app-error";

import { orderItemEvidence } from "../policy/order-item-evidence";
import { coverReceipt } from "../repo/cover-receipt";
import { repairWritesEnabled } from "../repo/itemization-switch";
import {
  findRepairWrites,
  productOf,
  recordRepairWrite,
  type RepairWrite,
} from "../repo/repair-writes";
import {
  attachPreboundImageInTx,
  computeStagedMediaDigests,
  prebindValidatedStagedImages,
} from "./browser-repair";
import { differ } from "./link-products";
import {
  assertMayWrite,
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
    const photo = {
      kind: "attach_product_cover" as const,
      id: coverKey,
      productShortcode,
      label: item.name,
      rationale: "",
      stagedMediaKey: coverKey,
    };
    const covers = await prebindValidatedStagedImages(
      db,
      loaded.member,
      new Map([[coverKey, await browserEvidenceRef(commandId)]]),
      await computeStagedMediaDigests(db, loaded.run.id, generation, [
        photo,
      ]).catch(unusable),
      [photo],
      new Set([coverKey]),
    );
    const cover = covers.get(coverKey);
    if (!cover) return refuse("photo_unusable", "The photo is gone.");
    let committed = false;
    try {
      return await enterToWrite(db, enter, async (tx, dispatch) => {
        await runAfterCommit(tx, async () => {
          committed = true;
        });
        const now = await checkCover(tx, actor, dispatch, request);
        if (now.replay) return now.replay;
        if (now.item.name !== item.name)
          refuse("failed", "The Product was renamed meanwhile. Try again.");
        const image = await attachPreboundImageInTx(
          tx,
          loaded.member,
          covers,
          actor,
          productShortcode,
          coverKey,
        );
        if (!image) return refuse("photo_unusable", "The photo is gone.");
        const receipt = await recordRepairWrite(tx, actor, {
          kind: "save_product_cover",
          runId: dispatch.runId,
          requestKey: request.requestKey,
          requestDigest: now.requestDigest,
          generation: now.generation,
          pageRef: request.pageRef,
          commandId: now.commandId,
          model: now.loaded.run.coordinatorModel,
          purchaseId: now.target.id,
          undo: {
            reversible: true,
            kind: "attach_product_cover",
            purchaseShortcode: now.target.shortcode,
            productShortcode,
            ...(await coverReceipt(tx, productShortcode, image)),
          },
        });
        return applied(receipt, false, false);
      });
    } finally {
      // Until it is attached, the staged photo stays for another try.
      await releaseBoundImageUpload(
        db,
        cover.bound,
        committed && cover.linked ? "attached" : "failed",
      );
    }
  } catch (error) {
    if (!(error instanceof RepairRefused)) throw error;
    return { status: "refused", reason: error.reason, detail: error.detail };
  }
}

/** A photo that is not the Product's is a refusal. A lost browser or a stale
 * dispatch is not. */
function unusable(error: unknown): never {
  if (
    error instanceof AppError &&
    (error.reason === "OPERATION_KIND_UNSUPPORTED" ||
      error.reason === "IMAGE_ATTACH_FAILED")
  )
    refuse("photo_unusable", error.message);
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
  assertMayWrite(scope);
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

  const q = repositoryQueries(tx);
  const [item] = await q
    .select({ id: product.id, name: product.name, size: product.size })
    .from(product)
    .where(and(eq(product.shortcode, productShortcode), notDeleted(product)))
    .for("no key update");
  const lines = await q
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
      "not_on_purchase",
      "No item on this purchase is linked to this Product.",
    );
  const earlier = await findRepairWrites(tx, {
    kind,
    undo: { productShortcode },
  });
  if (earlier.some(({ undone }) => undone))
    refuse("held", "A member took a cover off this Product before.");
  // Its own statement, to see a cover that was added while this waited.
  const [cover] = await q
    .select({ has: productHasDisplayableImageSql(sql.raw('"Product"."id"')) })
    .from(product)
    .where(eq(product.id, item.id));
  if (cover?.has) refuse("has_cover", "This Product already has a cover.");

  const { page, commandId } = await readRunPage(tx, scope, request.pageRef);
  if (!page.images.some((image) => image.stagedMediaKey === request.coverKey))
    refuse("photo_unusable", "That page did not show this photo.");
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
      "wrong_listing",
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
      "wrong_listing",
      "This page's address cannot be saved as a listing.",
    );
  // Whichever store it is saved under, the same address is the same listing.
  const { rows } = await repositoryQueries(tx).execute<{
    productId: string;
    url: string;
    vendorId: VendorId | null;
  }>(sql`
    SELECT held.* FROM (
      SELECT x."entityId" AS "productId", x.url, source."vendorId"
      FROM "EntityExternalId" x
      LEFT JOIN "ExternalSource" source ON source.slug = x.source
      WHERE ${notDeleted("x")} AND x.url IS NOT NULL
      UNION ALL
      SELECT "productId", url, "vendorId" FROM "BrowserProductEvidence"
      WHERE "ledgerPartyId" = ${scope.loaded.member.ledgerPartyId}
    ) held JOIN "Product" item ON item.id = held."productId"
    WHERE ${notDeleted("item")}`);
  const holders = rows.filter((row) => verifiedPageUrl(row.url) === url);
  if (holders.some((row) => row.productId !== productId))
    refuse("wrong_listing", "Another Product has this page as its listing.");
  if (holders.length) return;
  const domains = [...vendor.domains, ...siblingRetailerDomains(vendor)];
  const isHere = (row: (typeof rows)[number]) =>
    (row.vendorId && vendor.vendorIds.includes(row.vendorId)) ||
    domains.some((domain) =>
      browserHostMatchesDomain(normalizeBrowserDomain(row.url) ?? "", domain),
    );
  if (rows.some((row) => row.productId === productId && isHere(row)))
    refuse("wrong_listing", "This Product has another listing at this store.");

  const { orderId } = scope.target;
  if (!orderPageRef || !orderId)
    return refuse(
      "wrong_listing",
      "No listing is saved for this Product. Give the order page that links it.",
    );
  const order = await readOrderPage(tx, scope, orderPageRef, orderId);
  const links = its.some((name) => {
    const { destinations, listing, alsoLinks } = orderItemEvidence(
      order.page,
      order.pages,
      name,
      others,
    );
    return destinations === 1 && listing === url && !alsoLinks;
  });
  if (!links)
    refuse(
      "wrong_listing",
      "The order page does not link this item to this listing alone.",
    );
}
