import { itemizationRef } from "@cubby/schemas/browser-repair";
import type { ActorContext } from "@cubby/schemas/context";
import {
  parseEntityId,
  parseShortcodeFor,
  type LedgerPartyId,
} from "@cubby/schemas/identifiers";
import type {
  SaveOrderPageRequest,
  SaveOrderPageResult,
} from "@cubby/schemas/repair-writes";
import { and, eq, sql } from "drizzle-orm";

import { orderNumberTouchesMail } from "~/domains/email/server/repo/email-purchase-links";
import { digestValue } from "~/domains/financial-transaction/server/policy/booking-fingerprint";
import { removeMadeProducts } from "~/domains/product/server/repo/repair-products";
import { readReceiptRepairs } from "~/domains/purchase-import/server/repo/receipt-repair-receipt";
import { undoImport } from "~/domains/purchase-import/server/repo/undo-import";
import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import {
  digestOtherPurchases,
  loadItemizationGraph,
  partyCents,
  readItemizations,
  undoPurchaseItemization,
  type ItemizationGraph,
} from "~/domains/purchase-money/server/repo/purchase-itemization";
import type { Database } from "~/server/db";
import {
  databaseForTransaction,
  withTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { purchase, sourceOrderObservation } from "~/server/db/schema";
import { entityBrowserMutationCommandSchema } from "~/server/entity-kernel/contracts";
import { executeEntity } from "~/server/entity-kernel/execute";
import { preloadEntityRuntime } from "~/server/entity-kernel/plugins";
import { AppError, constraintViolation } from "~/server/errors/app-error";
import { withAuditReceipts } from "~/server/generic/audit-log/repo/audit-receipts";

import { repairWritesEnabled } from "../repo/itemization-switch";
import {
  automaticOrderSource,
  orderMemoryKey,
  upsertOrderLocatorForRepair,
} from "../repo/order-memory";
import {
  isOrderTakenBack,
  refuseUnderLaterReceipt,
} from "../repo/order-number-guard";
import { ownedByReceipt } from "../repo/purchase-scope";
import {
  findRepairWrites,
  recordRepairUndo,
  readProductBookingTimes,
  recordRepairWrite,
  type RepairWrite,
} from "../repo/repair-writes";
import {
  restoreOrderLocatorInTx,
  undoProductCoverInTx,
  undoPurchaseMetadataInTx,
} from "./browser-repair";
import { undoProductLink } from "./link-products";
import {
  askAfter,
  assertSameRequest,
  enterToWrite,
  lockRepairTarget,
  readOrderPage,
  refuse,
  mustAsk,
  RepairDoubt,
  RepairRefused,
  repairUnauthorized,
  type EnterRepair,
  type RepairDispatch,
} from "./repair-target";
import { kernelContext } from "./staged-media";

type Target = typeof purchase.$inferSelect;

/**
 * Save the page a repair Run read as its purchase's order page, and fill the
 * purchase's order number when it has none. The link is the page's own
 * address, never one the caller supplies.
 */
export async function saveOrderPage(
  db: Database,
  actor: ActorContext,
  enter: EnterRepair,
  request: SaveOrderPageRequest,
): Promise<SaveOrderPageResult> {
  await preloadEntityRuntime("purchase");
  return enterToWrite(db, enter, async (tx, dispatch) => {
    try {
      return await withTransactionDatabase(tx, (inner) =>
        writeOrderPage(inner, actor, dispatch, request),
      );
    } catch (error) {
      if (!(error instanceof RepairRefused)) throw error;
      return await askAfter(tx, error);
    }
  });
}

export async function writeOrderPage(
  tx: Database,
  actor: ActorContext,
  dispatch: RepairDispatch,
  request: SaveOrderPageRequest,
): Promise<SaveOrderPageResult> {
  const scope = await lockRepairTarget(
    tx,
    actor,
    dispatch,
    request.purchaseShortcode,
    { capability: "save_order_page", verb: "changed", ofAccount: true },
  );
  const {
    loaded: { member, run },
    target,
    generation,
  } = scope;
  const { requestKey, ...asked } = request;
  const requestDigest = digestValue({
    ...asked,
    orderId: asked.orderId ?? null,
  });
  const [prior] = await findRepairWrites(tx, {
    runId: dispatch.runId,
    kind: "save_order_page",
    requestKey,
  });
  if (prior) {
    assertSameRequest(prior, requestDigest);
    return applied(target.shortcode, prior.receipt, true, prior.undone);
  }
  if (dispatch.confirmed !== "check" && !(await repairWritesEnabled(tx)))
    refuse("stopped", "A member has stopped changes from repair Runs.");

  if (
    target.orderId !== null &&
    request.orderId !== undefined &&
    normalizeOrderKey(target.orderId) !== normalizeOrderKey(request.orderId)
  )
    refuse("wrong_target", "This purchase has another order number.");
  const orderId = target.orderId ?? request.orderId;
  const orderKey = orderId && orderMemoryKey(orderId);
  if (!orderKey)
    return refuse(
      "unclear_evidence",
      "This purchase has no order number yet. Give the one the page prints.",
    );

  const { url: orderUrl, commandId } = await readOrderPage(
    tx,
    scope,
    request.pageRef,
    orderId,
  );

  const fill = target.orderId === null;
  const touchesMail = () =>
    orderNumberTouchesMail(tx, member.ledgerPartyId, target.vendorId, [
      orderId,
    ]);
  if (fill && (await touchesMail()))
    refuse("wrong_target", "Review the linked mail before adding this number.");
  // A page proves its own order, not that the order is this purchase. That
  // takes a recorded number, or a link saved for this purchase earlier.
  const locator = {
    vendorId: target.vendorId,
    purchaseId: target.id,
    orderId,
  };
  const { source, row } = await automaticOrderSource(tx, member, {
    ...locator,
    destination: orderUrl,
    requireSavedNumber: fill,
    lock: true,
  });
  const saved = row?.detailUrl ?? null;
  const other = saved !== null && saved !== orderUrl;
  const reason = [
    (await isOrderTakenBack(tx, target, orderId)) &&
      "Saving this order's page was undone or declined before.",
    other && "Another page is already saved for this order.",
    !source && !other && "Nothing saved ties this order to this purchase.",
  ]
    .filter(Boolean)
    .join(" ");
  // Its question would be closed from the start: see `openRepairAsk`.
  if (reason && !fill && saved === orderUrl && row?.verifiedAt)
    refuse("already_done", "This page is already saved for this order.");
  if (mustAsk(scope, reason))
    throw new RepairDoubt(
      scope,
      {
        slot: "order",
        pageRef: request.pageRef,
        seen: digestValue({ orderKey, orderUrl, saved }),
        title: `Order ${orderId}`,
        reason,
        choices: [
          {
            choice: "save",
            label: [
              fill ? "Yes, save this order's number and " : "Yes, ",
              other
                ? "replace the saved page"
                : fill
                  ? "page"
                  : "save its page",
            ].join(""),
          },
          { choice: "leave", label: "No, leave the purchase as it is" },
        ],
        order: { orderKey, orderId, url: orderUrl, saved, had: target.orderId },
      },
      row,
    );

  if (fill) {
    await fillOrderNumber(tx, actor, target, orderId);
    // The update can reconcile Mail itself, which undo could not reverse.
    if (await touchesMail())
      refuse(
        "wrong_target",
        "Review the linked mail before adding this number.",
      );
  }
  const link = await upsertOrderLocatorForRepair(tx, member, {
    ...locator,
    orderKey,
    detailUrl: orderUrl,
    // The member saw that another page was saved, and chose this one.
    requireMatchingLocator: !scope.confirmed,
  });
  if (!link.written)
    return refuse(
      "wrong_target",
      "Another page was saved for this order meanwhile. Nothing changed.",
    );
  const receipt = await recordRepairWrite(tx, actor, {
    kind: "save_order_page",
    runId: dispatch.runId,
    requestKey,
    requestDigest,
    generation,
    pageRef: request.pageRef,
    commandId,
    model: run.coordinatorModel,
    purchaseId: target.id,
    undo: {
      reversible: true,
      kind: "update_purchase_metadata",
      purchaseShortcode: target.shortcode,
      vendorId: target.vendorId,
      orderKey,
      before: {
        orderId: target.orderId,
        locatorExisted: link.before.existed,
        ...locatorFields(link.before),
      },
      after: { orderId, ...locatorFields(link.after) },
    },
  });
  return applied(target.shortcode, receipt, false, false);
}

const locatorFields = (locator: {
  detailUrl: string | null;
  verifiedAt: string | null;
  purchaseId: string | null;
  orderId: string | null;
}) => ({
  locatorDetailUrl: locator.detailUrl,
  locatorVerifiedAt: locator.verifiedAt,
  locatorPurchaseId: locator.purchaseId,
  locatorOrderId: locator.orderId,
});

/** Fill the number, and prove that nothing else about any money moved. */
async function fillOrderNumber(
  tx: Database,
  actor: ActorContext,
  target: Target,
  orderId: string,
) {
  const read = async () => {
    const graph = await loadItemizationGraph(tx, target.id, []);
    return {
      graph,
      parties: await partyCents(tx, graph),
      others: await digestOtherPurchases(tx, target.id),
    };
  };
  const before = await read();
  await executeEntity(
    kernelContext(tx, actor),
    entityBrowserMutationCommandSchema.parse({
      action: "update",
      entity: "purchase",
      id: target.shortcode,
      data: { orderId },
    }),
  );
  const after = await read();
  const known = new Set(before.graph.aliases.map(({ id }) => id));
  const kept = (graph: ItemizationGraph) => ({
    ...graph,
    purchase: { ...graph.purchase, orderId: null },
    aliases: graph.aliases.filter(({ id }) => known.has(id)),
  });
  if (
    digestValue({ ...before, graph: kept(before.graph) }) !==
    digestValue({ ...after, graph: kept(after.graph) })
  )
    throw repairUnauthorized(
      "Adding this order number would change more than the number, so nothing was saved.",
    );
}

/** Undo one repair receipt, all of it or nothing. */
const undoRepairReceipt = async (
  db: Database,
  actor: ActorContext,
  ledgerPartyId: LedgerPartyId,
  receipt: RepairWrite,
) => {
  await preloadEntityRuntime(["purchase", "expense", "product"]);
  return withTransaction(db, async (tx) => {
    const txDb = databaseForTransaction(tx);
    const { kind, line, undo, receiptProductBooking: booking } = receipt;
    if (line && booking) {
      const purchaseId = parseEntityId("purchase", receipt.purchaseId);
      const before = await readProductBookingTimes(
        txDb,
        purchaseId,
        line.expenseId,
      );
      const { result: decisionIds, auditIds } = await withAuditReceipts(() =>
        undoProductLink(txDb, actor, receipt, line),
      );
      await recordRepairUndo(txDb, actor, {
        ...receipt,
        receiptProductBooking: {
          ...booking,
          undo: {
            before,
            after: await readProductBookingTimes(
              txDb,
              purchaseId,
              line.expenseId,
            ),
            decisionIds,
            auditIds,
          },
        },
      });
      return;
    }
    if (line) await undoProductLink(txDb, actor, receipt, line);
    else {
      const kernel = kernelContext(txDb, actor);
      if (kind === "save_product_cover")
        await undoProductCoverInTx(txDb, kernel, undo);
      else
        await undoPurchaseMetadataInTx(tx, txDb, kernel, ledgerPartyId, undo);
    }
    await recordRepairUndo(txDb, actor, receipt);
  });
};

/** Undo what an itemization's page added to its Products, newest first. A
 * listing or cover that changed since is no longer the page's, and stays. */
async function undoBookedLinks(
  db: Database,
  actor: ActorContext,
  ledgerPartyId: LedgerPartyId,
  booked: { purchaseId: string; booking: string },
) {
  for (const { undone, receipt } of await findRepairWrites(db, booked)) {
    if (undone) continue;
    const { before, productShortcode } = receipt.undo;
    // One that linked the item itself has to go before the item can.
    const isLink =
      receipt.line && before?.productShortcode !== productShortcode;
    try {
      await undoRepairReceipt(db, actor, ledgerPartyId, receipt);
    } catch (error) {
      if (
        isLink ||
        !(error instanceof AppError && error.reason === "CONSTRAINT_VIOLATION")
      )
        throw error;
    }
  }
}

/**
 * Take back one direct write of a repair Run by its receipt. Ownership is
 * read under the money lock, so a purchase that changed hands while this
 * waited is refused. Each kind refuses when what it wrote changed since.
 */
export async function undoRepairWrite(
  db: Database,
  actor: ActorContext,
  ledgerPartyId: LedgerPartyId,
  input: { purchaseShortcode: string; receiptRef: string },
): Promise<{ replayed: boolean }> {
  const { receiptRef } = input;
  await preloadEntityRuntime(["purchase", "expense", "product"]);
  return withMoneyLock(db, async (locked) => {
    const isItemization = itemizationRef.safeParse(receiptRef).success;
    // A one-off receipt also linked the record it was found for, and may have
    // made the Purchase. Its own undo takes back all of that or nothing.
    const [imported] = isItemization
      ? await readReceiptRepairs(locked, { receiptRef })
      : [];
    if (imported) {
      const { purchaseId, operationId, runId, undone } = imported;
      if (
        imported.actorUserId !== actor.userId ||
        imported.ledgerPartyId !== ledgerPartyId
      )
        throw repairUnauthorized(
          "Only the member who started this receipt's repair can undo it.",
        );
      if (purchaseId !== input.purchaseShortcode)
        constraintViolation("This purchase has no such repair change.");
      if (!undone)
        await undoImport(locked, actor, ledgerPartyId, {
          purchaseId,
          operationId,
          runId,
        });
      return { replayed: undone };
    }
    const readTarget = () =>
      repositoryQueries(locked)
        .select({
          id: purchase.id,
          orderId: purchase.orderId,
          vendorId: purchase.vendorId,
          owned: sql<boolean>`${notDeleted(purchase)} AND ${ownedByReceipt({ ledgerPartyId: sql`${ledgerPartyId}` })}`,
        })
        .from(purchase)
        .where(eq(purchase.shortcode, input.purchaseShortcode))
        .for("no key update");
    const [target] = await readTarget();
    const itemization =
      target && isItemization
        ? (await readItemizations(locked, target.id)).find(
            ({ receipt }) => receipt.receiptRef === receiptRef,
          )
        : undefined;
    // Undo can remove the Purchase or its last ownership link. Only the
    // original member can acknowledge that receipt again without a live owner.
    if (
      itemization?.undone &&
      (await repositoryQueries(locked).$count(
        sourceOrderObservation,
        and(
          eq(sourceOrderObservation.id, itemization.receipt.observationId),
          eq(sourceOrderObservation.ledgerPartyId, ledgerPartyId),
        ),
      ))
    )
      return { replayed: true };
    const [direct] =
      target && !isItemization
        ? await findRepairWrites(locked, { purchaseId: target.id, receiptRef })
        : [];
    const custody = direct?.receipt.sharedReceiptProduct;
    if (target && direct?.receipt.kind === "link_products" && custody) {
      if (!direct.receipt.line || custody.starter !== actor.userId)
        throw repairUnauthorized(
          "Only the member who started this receipt's Product repair can undo it.",
        );
      if (
        !(await repositoryQueries(locked).$count(
          purchase,
          and(
            eq(purchase.id, target.id),
            notDeleted(purchase),
            ownedByReceipt({ ledgerPartyId: sql`${custody.purchaser}` }),
          ),
        ))
      )
        throw repairUnauthorized(
          "The recorded purchaser changed since this receipt's Product repair.",
        );
      if (!direct.undone) {
        await refuseUnderLaterReceipt(
          locked,
          target,
          direct.receipt.undo,
          receiptRef,
        );
        await undoRepairReceipt(locked, actor, ledgerPartyId, direct.receipt);
      }
      return { replayed: direct.undone };
    }
    if (!target?.owned || itemization?.undone)
      throw repairUnauthorized(
        "Only the member who owns this purchase can undo its repairs.",
      );
    const purchaseId = target.id;
    // A one-off receipt whose own undo is not known above also linked records
    // that this one would leave behind.
    if (itemization?.receipt.mail?.reuseExistingOrder)
      constraintViolation(
        "This receipt can no longer be undone as a whole, so nothing was undone.",
      );
    if (isItemization) {
      if (itemization) {
        const { purchaseBefore, orderLink } = itemization.receipt;
        await refuseUnderLaterReceipt(
          locked,
          target,
          {
            // Without its vendor, which may be a sibling of the purchase's.
            orderKey: orderLink?.orderKey,
            before: { orderId: purchaseBefore.orderId },
            after: {
              orderId: target.orderId,
              locatorVerifiedAt: orderLink?.after?.locatorVerifiedAt,
            },
          },
          receiptRef,
        );
        if (orderLink)
          await withTransaction(locked, (tx) =>
            restoreOrderLocatorInTx(tx, ledgerPartyId, orderLink),
          );
        await undoBookedLinks(locked, actor, ledgerPartyId, {
          purchaseId,
          booking: receiptRef,
        });
      }
      const undone = await undoPurchaseItemization(locked, actor, {
        purchaseId,
        receiptRef,
      });
      // Without the purchase its member could never undo another write on it.
      // What this booking brought and somebody changed since may stay behind.
      const [left] = await readTarget();
      const stranded = left?.owned
        ? undefined
        : (await findRepairWrites(locked, { purchaseId })).find(
            (write) => !write.undone && write.receipt.booking !== receiptRef,
          );
      if (stranded)
        constraintViolation(
          `Another change was saved on this purchase, which this undo would take from you. Undo ${stranded.receipt.receiptRef} first.`,
        );
      const made = itemization?.receipt.madeProducts;
      if (made)
        await withTransaction(locked, (tx) =>
          removeMadeProducts(databaseForTransaction(tx), actor, made),
        );
      return undone;
    }
    if (!direct)
      return constraintViolation("This purchase has no such repair change.");
    if (direct.undone) return { replayed: true };
    const { kind, undo } = direct.receipt;
    if (kind === "save_order_page" && target.orderId !== undo.after?.orderId)
      constraintViolation(
        "The order number was changed after this page was saved.",
      );
    await refuseUnderLaterReceipt(locked, target, undo, receiptRef);
    await undoRepairReceipt(locked, actor, ledgerPartyId, direct.receipt);
    return { replayed: false };
  });
}

const applied = (
  purchaseShortcode: string,
  { receiptRef, undo }: RepairWrite,
  replayed: boolean,
  undone: boolean,
): SaveOrderPageResult => ({
  status: "applied",
  receiptRef,
  purchaseShortcode: parseShortcodeFor("purchase", purchaseShortcode),
  orderId: undo.after?.orderId ?? "",
  orderUrl: undo.after?.locatorDetailUrl ?? "",
  replayed,
  undone,
});
