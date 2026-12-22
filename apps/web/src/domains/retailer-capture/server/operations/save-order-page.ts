import { itemizationRef } from "@cubby/schemas/browser-repair";
import type { ActorContext } from "@cubby/schemas/context";
import {
  parseShortcodeFor,
  type LedgerPartyId,
} from "@cubby/schemas/identifiers";
import type {
  SaveOrderPageRequest,
  SaveOrderPageResult,
} from "@cubby/schemas/repair-writes";
import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";
import { and, eq, ne, or, sql } from "drizzle-orm";

import { orderNumberTouchesMail } from "~/domains/email/server/repo/email-purchase-links";
import { digestValue } from "~/domains/financial-transaction/server/policy/booking-fingerprint";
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
import { browserOrderLocator } from "~/server/db/browser-companion-schema";
import {
  databaseForTransaction,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { purchase } from "~/server/db/schema";
import { entityBrowserMutationCommandSchema } from "~/server/entity-kernel/contracts";
import { executeEntity } from "~/server/entity-kernel/execute";
import { constraintViolation } from "~/server/errors/app-error";
import { buildCrudServices } from "~/server/http/request-context";

import { supportsOrderFinding } from "../policy/order-finding";
import type { CaptureMember } from "../repo/grants";
import { repairWritesEnabled } from "../repo/itemization-switch";
import {
  automaticOrderSource,
  orderMemoryKey,
  upsertOrderLocatorForRepair,
} from "../repo/order-memory";
import { memberOwnsPurchase } from "../repo/purchase-scope";
import {
  findRepairWrites,
  recordRepairUndo,
  recordRepairWrite,
  type RepairWrite,
} from "../repo/repair-writes";
import { undoPurchaseMetadataInTx } from "./browser-repair";
import {
  assertSameRequest,
  lockRepairTarget,
  purchaseStore,
  readRunPage,
  refuse,
  RepairRefused,
  repairUnauthorized,
  type EnterRepair,
  type RepairDispatch,
} from "./repair-target";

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
  try {
    return await withMoneyLock(
      db,
      (locked) =>
        enter(locked, (tx, dispatch) =>
          writeOrderPage(tx, actor, dispatch, request),
        ),
      { limits: "queued" },
    );
  } catch (error) {
    if (!(error instanceof RepairRefused)) throw error;
    return { status: "refused", reason: error.reason, detail: error.detail };
  }
}

async function writeOrderPage(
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
  if (!(await repairWritesEnabled(tx)))
    refuse("stopped", "A member has stopped changes from repair Runs.");

  const { page, commandId, pages } = await readRunPage(
    tx,
    scope,
    request.pageRef,
  );
  await purchaseStore(tx, scope, page.finalUrl, refuse);
  if (
    target.orderId !== null &&
    request.orderId !== undefined &&
    normalizeOrderKey(target.orderId) !== normalizeOrderKey(request.orderId)
  )
    refuse("different_purchase", "This purchase has another order number.");
  const orderId = target.orderId ?? request.orderId;
  const orderKey = orderId && orderMemoryKey(orderId);
  if (!orderKey)
    return refuse(
      "number_missing",
      "This purchase has no order number yet. Give the one the page prints.",
    );

  // The cited page must prove the order by itself, and no other page of this
  // Run may contradict it.
  const orderUrl = verifiedPageUrl(page.finalUrl);
  const proves = (pages: Parameters<typeof supportsOrderFinding>[0]) =>
    orderUrl !== null &&
    supportsOrderFinding(pages, orderUrl, { orderId }, "complete_detail");
  if (!orderUrl || !proves([page]) || !proves(pages))
    return refuse(
      "page_unusable",
      "The page is not one complete order with this purchase's order number.",
    );
  if (await isAnotherPurchasesPage(tx, member, target, { orderKey, orderUrl }))
    refuse(
      "different_purchase",
      "This order page belongs to another purchase.",
    );

  // A member who undid this very page decided about it. Setting the number
  // by hand answers that undo, so then only the link is new.
  if (
    (
      await findRepairWrites(tx, {
        kind: "save_order_page",
        purchaseId: target.id,
      })
    ).some(
      ({ undone, receipt: { undo } }) =>
        undone &&
        undo.after?.locatorDetailUrl === orderUrl &&
        (undo.before?.orderId ?? null) === target.orderId,
    )
  )
    refuse(
      "needs_choice",
      "A member undid saving this page. Only a member can save it again.",
    );

  const fill = target.orderId === null;
  const touchesMail = () =>
    orderNumberTouchesMail(tx, member.ledgerPartyId, target.vendorId, [
      orderId,
    ]);
  if (fill && (await touchesMail()))
    refuse("touches_mail", "Review the linked mail before adding this number.");
  // A page proves its own order, not that the order is this purchase. That
  // takes a recorded number, or a link saved for this purchase earlier.
  const locator = {
    vendorId: target.vendorId,
    purchaseId: target.id,
    orderId,
  };
  const source = await automaticOrderSource(tx, member, {
    ...locator,
    destination: orderUrl,
    requireSavedNumber: fill,
    lock: true,
  });
  if (!source)
    refuse(
      "needs_choice",
      "Nothing saved ties this order to the purchase, or another link is saved for it. A member must confirm.",
    );

  if (fill) {
    await fillOrderNumber(tx, actor, target, orderId);
    // The update can reconcile Mail itself, which undo could not reverse.
    if (await touchesMail())
      refuse(
        "touches_mail",
        "Review the linked mail before adding this number.",
      );
  }
  const link = await upsertOrderLocatorForRepair(tx, member, {
    ...locator,
    orderKey,
    detailUrl: orderUrl,
    requireMatchingLocator: true,
  });
  if (!link.written)
    return refuse("needs_choice", "Another link is saved for this order.");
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

/** Whether the order or its page is saved for another live Purchase. */
async function isAnotherPurchasesPage(
  tx: Database,
  member: CaptureMember,
  target: Target,
  { orderKey, orderUrl }: { orderKey: string; orderUrl: string },
) {
  const [other] = await repositoryQueries(tx)
    .select({ id: purchase.id })
    .from(browserOrderLocator)
    .innerJoin(purchase, eq(purchase.id, browserOrderLocator.purchaseId))
    .where(
      and(
        eq(browserOrderLocator.ledgerPartyId, member.ledgerPartyId),
        eq(browserOrderLocator.vendorId, target.vendorId),
        or(
          eq(browserOrderLocator.orderKey, orderKey),
          eq(browserOrderLocator.detailUrl, orderUrl),
        ),
        ne(purchase.id, target.id),
        notDeleted(purchase),
      ),
    )
    .limit(1);
  return other !== undefined;
}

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
    { ...buildCrudServices(tx), db: tx, actorContext: actor },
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
  return withMoneyLock(db, async (locked) => {
    const [target] = await repositoryQueries(locked)
      .select({ id: purchase.id, orderId: purchase.orderId })
      .from(purchase)
      .where(
        and(
          eq(purchase.shortcode, input.purchaseShortcode),
          notDeleted(purchase),
          memberOwnsPurchase({ ledgerPartyId: sql`${ledgerPartyId}` }),
        ),
      )
      .for("no key update");
    if (!target)
      throw repairUnauthorized(
        "Only the member who owns this purchase can undo its repairs.",
      );
    const purchaseId = target.id;
    if (itemizationRef.safeParse(receiptRef).success)
      return undoPurchaseItemization(locked, actor, { purchaseId, receiptRef });
    const [found] = await findRepairWrites(locked, { purchaseId, receiptRef });
    if (!found)
      return constraintViolation("This purchase has no such repair change.");
    if (found.undone) return { replayed: true };
    const { undo } = found.receipt;
    if (target.orderId !== undo.after?.orderId)
      constraintViolation(
        "The order number was changed after this page was saved.",
      );
    // An itemization made since restores the whole purchase as it found it,
    // this number included, so it has to go first.
    if (
      undo.before?.orderId !== undo.after?.orderId &&
      (await readItemizations(locked, purchaseId)).some(
        (entry) => !entry.undone,
      )
    )
      constraintViolation(
        "The purchase was itemized after its order number was added. Undo that first.",
      );
    await withTransaction(locked, async (tx) => {
      const txDb = databaseForTransaction(tx);
      await undoPurchaseMetadataInTx(
        tx,
        txDb,
        { ...buildCrudServices(txDb), db: txDb, actorContext: actor },
        ledgerPartyId,
        undo,
      );
      await recordRepairUndo(txDb, actor, found.receipt);
    });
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
