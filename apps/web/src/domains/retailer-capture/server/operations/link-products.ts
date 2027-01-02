import type { ActorContext } from "@cubby/schemas/context";
import { productQuantityUnitSchema } from "@cubby/schemas/expense-fields";
import { externalIdKind } from "@cubby/schemas/external-id";
import {
  parseEntityId,
  parseShortcodeFor,
  type PurchaseId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import {
  ratingProfileFor,
  variantAttributeKeys,
} from "@cubby/schemas/product-rating-profiles";
import type { ExtractedPurchaseLine } from "@cubby/schemas/purchase-import";
import type {
  LinkProductsRequest,
  LinkProductsResult,
} from "@cubby/schemas/repair-writes";
import { untrackedPageUrl } from "@cubby/schemas/values/safe-page-url";
import { and, eq, inArray, ne, sql, type SQL } from "drizzle-orm";

import {
  memberClearedProductLink,
  productLinkHeld,
  repairLineSubject,
  repairLinkTakenBack,
} from "~/domains/expense/server/repo/product-link-hold";
import { digestValue } from "~/domains/financial-transaction/server/policy/booking-fingerprint";
import {
  compareNetQuantities,
  compareVariantQualifiers,
  extractNetQuantities,
  extractVariantQualifiers,
} from "~/domains/product/server/policy/product-identity-variant-guards";
import {
  evaluateProvenIdentityMatch,
  leavesVariantUnstated,
  type ProvenIdentityFields,
} from "~/domains/product/server/repo/proven-identity";
import {
  normalizeProductSnapshotRow,
  productRows,
} from "~/domains/product/server/repo/repair-products";
import {
  isAmbiguousReceiptTitle,
  lineProductName,
  namesStock,
} from "~/domains/purchase-import/server/policy/receipt-product";
import { readAcceptedReceiptProductLine } from "~/domains/purchase-import/server/repo/accepted-receipt-product";
import { resolveAcceptedReceiptProduct } from "~/domains/purchase-import/server/repo/writer";
import { decisionActor } from "~/domains/purchase-money/server/repo/itemization-undo";
import {
  loadItemizationGraph,
  partyCents,
} from "~/domains/purchase-money/server/repo/purchase-itemization";
import {
  needsProductBrandReview,
  resolveProductBrandName,
} from "~/domains/vendor/server/repo/product-brand";
import type { Database } from "~/server/db";
import { browserProductEvidence } from "~/server/db/browser-companion-schema";
import { effectiveFieldSql } from "~/server/db/computed/effective-field";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { decisionCurrentState, expense, product } from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { entityBrowserMutationCommandSchema } from "~/server/entity-kernel/contracts";
import { executeEntity } from "~/server/entity-kernel/execute";
import { preloadEntityRuntime } from "~/server/entity-kernel/plugins";
import { AppError, constraintViolation } from "~/server/errors/app-error";
import { withAuditReceipts } from "~/server/generic/audit-log/repo/audit-receipts";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { buildCrudServices } from "~/server/http/request-context";

import {
  codesDiffer,
  codeText,
  foldTitle,
  labelledCodes,
  orderItemEvidence,
  partsOf,
  printsName,
  uncutTitle,
  type OrderItemEvidence,
} from "../policy/order-item-evidence";
import {
  amountsDiffer,
  hasFirstWord,
  isCut,
  isFullName,
  sameWords,
  sharesTitleWord,
  statesMore,
  titleHasProduct,
} from "../policy/repair-title-proof";
import { isUnattended } from "../policy/unattended-repair";
import type { CaptureMember } from "../repo/grants";
import { repairWritesEnabled } from "../repo/itemization-switch";
import { printedCounts } from "../repo/printed-counts";
import { listingHeldBy, recordProductEvidence } from "../repo/product-evidence";
import {
  captureProductExpectedSql,
  captureReceiptProductEligibleSql,
} from "../repo/product-link-policy";
import type { RepairAsk } from "../repo/repair-ask";
import {
  findRepairWrites,
  linkedLine,
  recordRepairWrite,
  readProductBookingTimes,
  type RepairWrite,
} from "../repo/repair-writes";
import { resolveStoreVendor } from "../repo/store-resolver";
import { undoLinkExpenseProductInTx } from "./browser-repair";
import {
  askAfter,
  assertSameRequest,
  enterToWrite,
  lockRepairTarget,
  mustAsk,
  readOrderPage,
  refuse,
  RepairDoubt,
  RepairRefused,
  type EnterRepair,
  type RepairDispatch,
  type RepairScope,
} from "./repair-target";
import { kernelCreate } from "./staged-media";

export const SAME_TITLE_DOUBT_REASON =
  "Another item on this purchase has the same title.";

type Line = LinkProductsRequest["lines"][number];
type LineResult = LinkProductsResult["lines"][number];
type Cited = Awaited<ReturnType<typeof readOrderPage>>;

/**
 * Link item lines of a repair Run's purchase to the Products whose listings
 * its order page links. Each line is written or refused by itself.
 */
export async function linkProducts(
  db: Database,
  actor: ActorContext,
  enter: EnterRepair,
  request: LinkProductsRequest,
): Promise<LinkProductsResult> {
  await preloadEntityRuntime(["expense", "product"]);
  return enterToWrite(db, enter, (tx, dispatch) =>
    linkLines(tx, actor, dispatch, request),
  );
}

export async function linkLines(
  tx: Database,
  actor: ActorContext,
  dispatch: RepairDispatch,
  request: LinkProductsRequest,
): Promise<LinkProductsResult> {
  const { purchaseShortcode, lines, pageRef, acceptedReceipt } = request;
  if (Boolean(pageRef) === Boolean(acceptedReceipt))
    return constraintViolation(
      "Choose the accepted receipt or cite a completed order page.",
    );
  const scope = await lockRepairTarget(tx, actor, dispatch, purchaseShortcode, {
    capability: "link_products",
    verb: "changed",
    ofAccount: !acceptedReceipt,
    byReceipt: acceptedReceipt,
    acceptedReceiptProducts: acceptedReceipt,
  });
  const { requestKey, ...asked } = request;
  const identity = {
    kind: "link_products" as const,
    runId: dispatch.runId,
    requestKey,
    pageRef: pageRef ?? "accepted-receipt",
    requestDigest: digestValue(asked),
    generation: scope.generation,
    model: scope.loaded.run.coordinatorModel,
    purchaseId: scope.target.id,
  };
  const prior = await findRepairWrites(tx, {
    runId: dispatch.runId,
    kind: "link_products",
    requestKey,
  });
  for (const earlier of prior)
    assertSameRequest(earlier, identity.requestDigest);
  const isCheck = dispatch.confirmed === "check";
  const enabled = isCheck || (await repairWritesEnabled(tx));
  // Read the page once, outside the lines' savepoints: a line that rolls back
  // must not release the locks another line relies on.
  let cited: Promise<Cited> | undefined;

  const attempt = async (line: Line): Promise<LineResult> => {
    const { expenseShortcode } = line;
    const earlier = prior.find(
      ({ receipt }) => receipt.undo.expenseShortcode === expenseShortcode,
    );
    if (earlier) {
      if (
        scope.receiptPurchaser &&
        (!earlier.receipt.line ||
          !(await acceptedReceiptLine(
            tx,
            scope,
            earlier.receipt.line.expenseId,
          )))
      )
        return {
          status: "refused",
          expenseShortcode,
          reason: "unavailable",
          detail: "The accepted receipt is no longer available.",
        };
      return applied(earlier.receipt, true, earlier.undone);
    }
    try {
      if (!enabled)
        refuse("stopped", "A member has stopped changes from repair Runs.");
      const page = pageRef
        ? await (cited ??= citedPage(tx, scope, pageRef))
        : null;
      const write = async (inner: Database) =>
        applied(
          page
            ? await linkLine(inner, actor, scope, page, identity, line)
            : await linkAcceptedReceiptLine(
                inner,
                actor,
                scope,
                identity,
                line,
              ),
          false,
          false,
        );
      // A check writes nothing, and what it locked stays locked for the save.
      return await (isCheck ? write(tx) : withTransactionDatabase(tx, write));
    } catch (error) {
      if (dispatch.confirmed) throw error;
      if (error instanceof RepairRefused)
        return { expenseShortcode, ...(await askAfter(tx, error)) };
      if (!(error instanceof AppError)) throw error;
      return {
        status: "refused",
        expenseShortcode,
        reason: "unavailable",
        detail: error.message,
      };
    }
  };
  const results: LineResult[] = [];
  for (const line of lines) results.push(await attempt(line));
  return { purchaseShortcode, lines: results };
}

const applied = (
  receipt: RepairWrite,
  replayed: boolean,
  undone: boolean,
): LineResult => ({
  status: "applied",
  ...linkedLine(receipt),
  receiptRef: receipt.receiptRef,
  created: receipt.undo.createdProductShortcode !== undefined,
  replayed,
  undone,
});

const acceptedReceiptLine = (
  tx: Database,
  scope: RepairScope,
  expenseId: string,
) =>
  readAcceptedReceiptProductLine(
    tx,
    scope.target.id,
    expenseId,
    scope.receiptPurchaser
      ? {
          userId: scope.loaded.member.userId,
          purchaser: scope.receiptPurchaser,
        }
      : undefined,
  );

/** A fresh repair can finish an item without reopening its accepted mail or booking. */
async function linkAcceptedReceiptLine(
  tx: Database,
  actor: ActorContext,
  scope: RepairScope,
  identity: Omit<RepairWrite, "receiptRef" | "commandId" | "undo" | "line">,
  line: Line,
) {
  const [choice, rival] = line.choices;
  if (!choice || rival)
    return refuse("held", "Several Products could be this receipt item.");
  const item = await openLine(tx, scope.target.id, line, {
    acceptedReceipt: true,
  });
  if (item.linked)
    return refuse("already_done", "This item already has a Product.");
  if (item.doubt) return refuse("held", item.doubt);
  const accepted = await acceptedReceiptLine(tx, scope, item.id);
  if (!accepted || !scope.target.vendorId)
    return refuse("held", "No verified receipt line matches this booked item.");
  if (
    "create" in choice &&
    !scope.confirmed &&
    isAmbiguousReceiptTitle(accepted.line.title)
  )
    return refuse(
      "held",
      "The accepted receipt prints an ambiguous or unresolved product title, so no Product was made.",
    );
  const resolution =
    "create" in choice
      ? { kind: "new" as const }
      : { kind: "existing" as const, productId: choice.existing };
  const productForLine = () =>
    resolveAcceptedReceiptProduct(
      tx,
      actor,
      scope.target.vendorId,
      accepted.line,
      resolution,
    );
  return saveLink(
    tx,
    actor,
    scope,
    {
      ...identity,
      commandId: accepted.observationId,
      ...(scope.receiptPurchaser && {
        sharedReceiptProduct: {
          starter: actor.userId,
          purchaser: scope.receiptPurchaser,
        },
      }),
    },
    item,
    resolution.kind === "new" ? productForLine : await productForLine(),
    null,
    {
      quantity: accepted.line.quantity,
      quantityUnit: accepted.line.quantityUnit,
      importRef: accepted.importReceiptRef,
    },
  );
}

/** The purchase's own order page, as saving it would accept it. */
async function citedPage(
  tx: Database,
  scope: RepairScope,
  pageRef: string,
): Promise<Cited> {
  const { orderId } = scope.target;
  if (!orderId)
    return refuse("unclear_evidence", "This purchase has no order number yet.");
  const cited = await readOrderPage(tx, scope, pageRef, orderId);
  // Such a Run keeps an item's link only once the item is recorded. Without
  // it every Product would lack a listing the page does have.
  const reads = cited.pages.filter(
    ({ finalUrl }) => finalUrl === cited.page.finalUrl,
  );
  if (
    isUnattended(scope.loaded.run) &&
    !scope.confirmed &&
    !cited.page.links.length &&
    (reads.length < 2 || reads.some(({ links }) => links.length))
  )
    refuse(
      "source_unusable",
      "This page was read before its items were saved. Read it again with browser_reread and cite that page.",
    );
  return cited;
}

async function linkLine(
  tx: Database,
  actor: ActorContext,
  scope: RepairScope,
  cited: Cited,
  identity: Omit<RepairWrite, "receiptRef" | "commandId" | "undo" | "line">,
  line: Line,
): Promise<RepairWrite> {
  const {
    target,
    loaded: { member },
  } = scope;
  const { expenseShortcode } = line;
  const saved = await openLine(tx, target.id, line);
  const others = saved.others.map(({ name }) => name);
  // The line keeps its cut name, by which the order's next mail finds it.
  // Keep same-title doubt active only while re-checking an ask raised with it,
  // so answering the first twin does not invalidate the sibling's digest
  // without changing what repair Runs do on already-linked twins.
  const item = {
    ...saved,
    name: uncutTitle(cited.page, saved.name, others),
    doubt:
      saved.doubt ??
      (scope.sameTitle &&
      !saved.productId &&
      saved.others.some(
        (other) => foldTitle(other.name) === foldTitle(saved.name),
      )
        ? SAME_TITLE_DOUBT_REASON
        : null),
  };
  const evidence = orderItemEvidence(
    cited.page,
    cited.pages,
    item.name,
    others,
  );
  const found = await weighListing(
    tx,
    member,
    cited,
    target,
    item,
    evidence,
    line.choices.flatMap((one) => nameOf(one) ?? []),
  );
  // An address another item is linked to as well proves neither.
  const listing = scope.shared ? null : found.listing;
  const isNew = listing && line.choices.some((one) => "create" in one);
  const its = line.choices.filter((one) => found.isIts(nameOf(one)));
  const fitting = its.length
    ? its
    : line.choices.filter(
        (one) =>
          !found.deniedBy(nameOf(one)) &&
          !(isNew && found.isStandIn(nameOf(one))),
      );
  const [first, ...more] = fitting.length ? fitting : line.choices;
  if (!first) return constraintViolation("Name a Product for this item.");
  // A member who asks for a new one gets it.
  const choice =
    "create" in first && found.namesake && scope.confirmed !== "save"
      ? { existing: parseShortcodeFor("product", found.namesake) }
      : first;
  // A member could not tell either, so this waits for a page that says more.
  if (
    "create" in choice &&
    !more.length &&
    !scope.confirmed &&
    (isAmbiguousReceiptTitle(item.name) ||
      (found.unlisted &&
        !(
          evidence.standsAlone &&
          isFullName(item.name) &&
          namesStock(item.name) &&
          Number(item.cost) > 0
        )))
  )
    refuse(
      "held",
      isAmbiguousReceiptTitle(item.name)
        ? "The line prints an ambiguous or unresolved product title, so no Product was made."
        : "The page links no listing for this item and prints no full product name for it, so no Product was made.",
    );
  const doubts = [
    item.doubt ?? [],
    more.length ? "Several Products could be this item." : [],
    found.doubtsOf(nameOf(choice), item.linked !== null),
  ].flat();
  // The Product an item already has only gains the store page it lacks.
  if (
    item.linked &&
    (!listing || doubts.length || !(await found.lacksPage(item.linked)))
  )
    refuse("already_done", "This item already has a Product.");
  if (mustAsk(scope, doubts.join(" "))) {
    const proposed: Line["choices"] = [];
    for (const one of line.choices)
      proposed.push(
        "create" in one && !(await printedBrand(tx, evidence, one.create.brand))
          ? { create: {} }
          : one,
      );
    const { choices, products } = await offeredChoices(
      tx,
      found,
      proposed,
      doubts,
    );
    throw new RepairDoubt(
      scope,
      {
        slot: expenseShortcode,
        pageRef: identity.pageRef,
        // Not the page's text or the catalog, which change by themselves.
        seen: digestValue([foldTitle(item.name), evidence.listing]),
        title: item.name,
        reason: doubts.join(" "),
        choices,
        item: {
          id: item.id,
          shortcode: expenseShortcode,
          choices: proposed,
          listing: evidence.listing,
        },
      },
      { item: item.row, page: cited.url, products },
    );
  }

  // The member's choice teaches the listing, so the next purchase links.
  return saveLink(
    tx,
    actor,
    scope,
    { ...identity, commandId: cited.commandId },
    item,
    "create" in choice
      ? async () => {
          const brandId = await printedBrand(tx, evidence, choice.create.brand);
          return kernelCreate(tx, actor, "product", {
            name: lineProductName(item.name),
            ...(brandId && { brandId }),
          });
        }
      : choice.existing,
    listing
      ? { vendorId: cited.vendor.vendorId, url: listing, sku: null }
      : null,
  );
}

/**
 * Give an open line this Product, or only give the Product it has a listing it
 * lacks, and keep the receipt that takes back exactly that. Refused when it
 * would change anything else about the purchase.
 */
export async function saveLink(
  tx: Database,
  actor: ActorContext,
  { target, loaded: { member } }: Pick<RepairScope, "target" | "loaded">,
  identity: Omit<RepairWrite, "receiptRef" | "kind" | "undo" | "line">,
  item: Awaited<ReturnType<typeof openLine>>,
  /** The Product, or how to make it. */
  choice: string | (() => Promise<string>),
  listing: { vendorId: VendorId; url: string; sku: string | null } | null,
  acceptedReceipt?: Pick<ExtractedPurchaseLine, "quantity" | "quantityUnit"> & {
    importRef: string;
  },
): Promise<RepairWrite> {
  const { shortcode: expenseShortcode } = item;
  const decisionsBefore = await lineDecisions(tx, item.id);
  const before = await booksWithout(tx, target.id, item.id);
  const bookingBefore =
    acceptedReceipt && (await readProductBookingTimes(tx, target.id, item.id));
  const isNew = typeof choice !== "string";
  const productShortcode = isNew ? await choice() : choice;
  const isTaught =
    listing !== null &&
    (await recordProductEvidence(tx, member, {
      ...listing,
      productId: parseEntityId(
        "product",
        await resolveOrThrow(tx, "product", productShortcode),
      ),
    }));
  const rows =
    isNew || isTaught ? await productRows(tx, [productShortcode]) : [];
  const linkExpense = async () => {
    if (item.linked) return;
    const isDecided = decisionsBefore.some(
      ({ slot, kind }) =>
        slot === "productQuantity" && kind !== null && kind !== "release",
    );
    const count = isDecided
      ? undefined
      : (acceptedReceipt?.quantity ??
        (await printedCounts(tx, [item.id])).get(item.id));
    await executeEntity(
      { ...buildCrudServices(tx), db: tx, actorContext: actor },
      entityBrowserMutationCommandSchema.parse({
        action: "update",
        entity: "expense",
        id: expenseShortcode,
        // Left out, not null, which would replace what a member decided.
        data: {
          productId: productShortcode,
          ...(count && { productQuantity: count }),
          ...(count &&
          count === acceptedReceipt?.quantity &&
          acceptedReceipt?.quantityUnit
            ? { productQuantityUnit: acceptedReceipt.quantityUnit }
            : {}),
        },
      }),
    );
  };
  const auditIds = bookingBefore
    ? (await withAuditReceipts(linkExpense)).auditIds
    : (await linkExpense(), []);
  const [linked] = await repositoryQueries(tx)
    .select({
      productId: product.id,
      productQuantity: expense.productQuantity,
      productQuantityUnit: expense.productQuantityUnit,
    })
    .from(expense)
    .innerJoin(product, eq(product.id, expense.productId))
    .where(
      and(eq(expense.id, item.id), eq(product.shortcode, productShortcode)),
    );
  if (!linked || (await booksWithout(tx, target.id, item.id)) !== before)
    return constraintViolation(
      "Linking this item would change more than its Product, so it was left as it was.",
    );
  const decisionsAfter = await decisionRevisions(tx, item.id);
  return recordRepairWrite(tx, actor, {
    ...identity,
    kind: "link_products",
    ...(acceptedReceipt &&
      bookingBefore && {
        receiptProductBooking: {
          importRef: acceptedReceipt.importRef,
          link: {
            before: bookingBefore,
            after: await readProductBookingTimes(tx, target.id, item.id),
            auditIds,
            decisionIds: decisionsAfter.filter(
              (id): id is string =>
                id !== null &&
                !decisionsBefore.some(({ decisionId }) => decisionId === id),
            ),
          },
        },
      }),
    undo: {
      reversible: true,
      kind: "link_expense_product",
      purchaseShortcode: target.shortcode,
      expenseShortcode,
      productShortcode,
      ...(isNew && { createdProductShortcode: productShortcode }),
      before: {
        productId: item.productId,
        productShortcode: item.linked,
        productQuantity: item.productQuantity,
        productQuantityUnit: productQuantityUnitSchema
          .nullable()
          .parse(item.productQuantityUnit),
      },
      after: {
        ...linked,
        productQuantityUnit: productQuantityUnitSchema
          .nullable()
          .parse(linked.productQuantityUnit),
      },
    },
    line: {
      expenseId: item.id,
      decisionsBefore,
      decisionsAfter,
      createdRows: isNew
        ? rows
        : rows.filter(
            ({ row }) =>
              row.url === listing?.url &&
              row.ledgerPartyId === member.ledgerPartyId,
          ),
    },
  });
}

const nameOf = (choice: Line["choices"][number]) =>
  "existing" in choice ? choice.existing : null;

/** The likeliest Products first, then a new one, then none. Each says what
 * speaks against it, unless the question does. */
async function offeredChoices(
  tx: Database,
  { likely, rows: held, doubtsOf }: Awaited<ReturnType<typeof weighListing>>,
  choices: Line["choices"],
  stated: readonly string[],
) {
  const codes = [
    ...new Set([
      ...likely.slice(0, 1),
      ...choices.flatMap((one) => nameOf(one) ?? []),
      ...likely,
      ...held.flatMap((row) => (row.named || row.printed ? row.shortcode : [])),
    ]),
  ];
  const offered = codes
    .flatMap((code) => held.find(({ shortcode }) => shortcode === code) ?? [])
    .slice(0, 4);
  const labelled = (label: string, existing: string | null) =>
    [
      label,
      ...doubtsOf(existing, true).filter((doubt) => !stated.includes(doubt)),
    ].join(". ");
  const offers: RepairAsk["choices"] = [
    ...offered.map(({ shortcode, name }) => ({
      choice: { existing: parseShortcodeFor("product", shortcode) },
      label: labelled(`Use ${name}`, shortcode),
    })),
    {
      choice: choices.find((one) => "create" in one) ?? { create: {} },
      label: labelled("Add it as a new Product", null),
    },
    { choice: "leave", label: "Leave it without a Product" },
  ];
  const offeredCodes = offered.map(({ shortcode }) => shortcode);
  return { choices: offers, products: await productRows(tx, offeredCodes) };
}

/** The brand a new Product gets. One that the item's lines do not print, or
 * that is unknown, is left for later, never made up. */
const printedBrand = async (
  tx: Database,
  { own }: OrderItemEvidence,
  brand: string | undefined,
) =>
  brand &&
  printsName(own.join("\n"), brand) &&
  !(await needsProductBrandReview(tx, brand))
    ? resolveProductBrandName(tx, brand, { existingOnly: true })
    : null;

/** The line, locked, when it still waits for a Product, and why a member has
 * to choose that one. */
export async function openLine(
  tx: Database,
  purchaseId: PurchaseId,
  line: Line,
  { acceptedReceipt = false } = {},
) {
  const q = repositoryQueries(tx);
  const [row] = await q
    .select({
      id: expense.id,
      shortcode: expense.shortcode,
      name: expense.name,
      row: sql<object>`to_jsonb(${expense}) - '{createdAt,updatedAt}'::text[]
        - CASE WHEN ${expense.productQuantityUnit} IS NULL THEN 'productQuantityUnit' ELSE '' END`,
      productId: expense.productId,
      linked: product.shortcode,
      productQuantity: expense.productQuantity,
      productQuantityUnit: expense.productQuantityUnit,
      cost: expense.cost,
      takenBack: repairLinkTakenBack,
      cleared: memberClearedProductLink,
      eligible: acceptedReceipt
        ? captureReceiptProductEligibleSql(memberClearedProductLink)
        : captureProductExpectedSql(memberClearedProductLink),
    })
    .from(expense)
    .leftJoin(product, eq(product.id, expense.productId))
    .where(
      and(
        eq(expense.shortcode, line.expenseShortcode),
        eq(expense.purchaseId, purchaseId),
        notDeleted(expense),
      ),
    )
    .for("update", { of: expense });
  if (!row) return refuse("wrong_target", "This item is not on the purchase.");
  if (row.productId && line.choices.map(nameOf).join() !== row.linked)
    refuse("already_done", "This item already has a Product.");
  if (row.productId && row.takenBack)
    refuse("held", "A member undid what a Run saved for this item.");
  if (!row.productId && row.cleared)
    refuse("held", "A member left this item without a Product.");
  if (!row.productId && !row.eligible)
    refuse("wrong_target", "This item does not call for a Product.");
  // Two lines of one title can be two variants, and a Product made for the
  // first would then match the second by name alone.
  const others = await q
    .select({ name: expense.name, productId: expense.productId })
    .from(expense)
    .where(
      and(
        eq(expense.purchaseId, purchaseId),
        eq(expense.lineKind, "principal"),
        ne(expense.id, row.id),
        notDeleted(expense),
      ),
    );
  const doubt = row.takenBack
    ? "A link for this item was undone or declined before."
    : others.some(
          (other) =>
            !other.productId && foldTitle(other.name) === foldTitle(row.name),
        )
      ? SAME_TITLE_DOUBT_REASON
      : null;
  return { ...row, others, doubt };
}

/**
 * The listing that proves this choice, or why none does: the one address at
 * this store that the order page links from the item's title. A new Product
 * must be the first with that listing. An existing one must be the only one
 * with it or, while nobody has it, the only one with the store code printed
 * for the item, under the item's own title, with nothing on the page against
 * it. Otherwise codes, sizes and names only stop a Product: when the pages
 * name two codes for the item, or a code, size or version that is not the
 * Product's. Where the page links no listing at all, the names decide: an
 * existing Product the title names, or else a new one. What the title says of
 * a size or version stands, whatever the lines around it say. The listing is
 * returned only while no Product has it and no other item is linked to it, so
 * that no answer can teach what it does not prove.
 */
async function weighListing(
  tx: Database,
  member: CaptureMember,
  { vendor }: Cited,
  target: RepairScope["target"],
  item: Awaited<ReturnType<typeof openLine>>,
  evidence: OrderItemEvidence,
  proposed: readonly string[],
) {
  const { vendorId } = vendor;
  const { destinations, own, lines, mine, shared } = evidence;
  const url = destinations > 1 ? null : evidence.listing;
  const store = url && (await resolveStoreVendor(tx, member, url));
  const listing =
    store && store.kind === "resolved" && store.vendor.vendorId === vendorId
      ? url
      : null;
  const around = [...own, ...mine, ...shared];
  const printed = codeText([...around, listing ?? ""].join("\n"));
  // Dates, prices and postcodes print short numbers too, so one that no store
  // Cubby knows issued is a code only where the page calls it one.
  const labelled = around
    .flatMap(labelledCodes)
    .map(({ first }) => first)
    .join("");
  const folded = (name: SQL) =>
    sql`regexp_replace(lower(${name}), '[^[:alnum:]]+', '', 'g')`;
  const title = item.name.trim().toLowerCase();
  const titleAmbiguous = isAmbiguousReceiptTitle(item.name);
  const named = titleAmbiguous
    ? sql`false`
    : sql`${folded(sql`item.name`)} = ${folded(sql`${lineProductName(item.name)}::text`)}`;
  const rememberedExpr = titleAmbiguous
    ? sql`false`
    : sql`item.id::text IN (SELECT id FROM title)`;
  // Every code this store may have issued, and this member's own sightings.
  // A stored address may be spelled otherwise, so each is read as the page's.
  const { rows } = await repositoryQueries(tx).execute<{
    id: string;
    shortcode: string;
    name: string;
    size: string | null;
    color: string | null;
    model: string | null;
    attributes: ProvenIdentityFields["attributes"];
    ratingProfile: ProvenIdentityFields["ratingProfile"];
    url: string | null;
    barcode: boolean | null;
    issued: boolean | null;
    words: string | null;
    digits: string | null;
    named: boolean;
    remembered: boolean;
    printed: boolean;
    otherBrand: boolean | null;
    standIn: boolean;
  }>(sql`
    WITH maker AS (
      SELECT id, ' ' || btrim(
        regexp_replace(lower(name), '[^[:alnum:]]+', ' ', 'g')) || ' ' AS words
      FROM "Vendor" maker WHERE ${notDeleted("maker")}
    -- "Pinecraft" in a title is also the brand "Pinecraft Supply".
    ), brand AS (
      SELECT id FROM maker WHERE EXISTS (
        SELECT FROM maker short
        WHERE id IN (SELECT "brandId" FROM "Product" item WHERE ${notDeleted("item")})
          AND strpos(${codeText(item.name).words}::text, short.words) > 0
          AND starts_with(maker.words, short.words))
    ), code AS (
      SELECT x."entityId" AS id, x."externalId" AS code, x.url,
        x.kind = ${externalIdKind.enum.gtin_14} AS barcode,
        source."vendorId" IS NOT NULL AS issued
      FROM "EntityExternalId" x
      LEFT JOIN "ExternalSource" source ON source.slug = x.source
      WHERE ${notDeleted("x")}
        AND (source."vendorId" IS NULL OR source."vendorId" = ${vendorId})
      UNION ALL
      SELECT "productId", sku, url, false, sku IS NOT NULL
      FROM "BrowserProductEvidence"
      WHERE "vendorId" = ${vendorId} AND "ledgerPartyId" = ${member.ledgerPartyId}
      -- Saved under any other store, the same address is the same listing.
      -- Its codes say nothing here.
      UNION ALL
      SELECT x."entityId", NULL, x.url, false, false
      FROM "EntityExternalId" x
      JOIN "ExternalSource" source ON source.slug = x.source
      WHERE ${notDeleted("x")} AND x.url IS NOT NULL
        AND source."vendorId" <> ${vendorId}
      UNION ALL
      SELECT "productId", NULL, url, false, false
      FROM "BrowserProductEvidence"
      WHERE "vendorId" <> ${vendorId} AND "ledgerPartyId" = ${member.ledgerPartyId}
    ), held AS (
      SELECT *, nullif(ltrim(code, '0'), '') AS digits, nullif(btrim(
        regexp_replace(lower(code), '[^[:alnum:]]+', ' ', 'g')), '') AS words
      FROM code
    -- What this very title meant on the store's other purchases, if it only
    -- ever meant one Product and nobody took a link for it back. A name a mail
    -- cut short can speak against that, but is no proof of it.
    ), past AS (
      SELECT past.id, past."productId", past.name = ${title}::text AS same
      FROM (SELECT past.id, past."productId", lower(btrim(past.name)) AS name
        FROM "Expense" past JOIN "Purchase" bought ON bought.id = past."purchaseId"
        WHERE ${notDeleted("past")} AND ${notDeleted("bought")}
          AND bought."vendorId" = ${target.vendorId} AND bought.id <> ${target.id}) past
      WHERE past.name = ${title}::text
        OR (past.name ~ '([.]{2}|\u2026)$'
          AND starts_with(${title}::text, nullif(rtrim(past.name, '.\u2026 '), '')))
    ), title AS (
      SELECT min("productId"::text) AS id FROM past
      HAVING count(DISTINCT "productId") = 1
        AND bool_or(same AND "productId" IS NOT NULL)
        AND NOT bool_or("productId" IS NULL AND ${productLinkHeld(sql`past.id`)})
    ), item AS (
      SELECT item.id, item.shortcode, item.name, item.size,
        item.color, item.model, item.attributes,
        ${effectiveFieldSql("productCategory", "ratingProfile", { id: sql`item."categoryId"` })} AS "ratingProfile",
        held.url, held.barcode, held.issued,
        held.words, held.digits, ${named} AS named,
        ${rememberedExpr} AS remembered,
        coalesce(strpos(CASE WHEN held.issued OR held.words !~ '^[0-9 ]{1,5}$'
            THEN ${printed.words}::text ELSE ${labelled}::text END,
            ' ' || held.words || ' ') > 0
          OR (held.barcode AND strpos(${printed.digits}::text, held.digits) > 0),
          false) AS printed,
        item."brandId" NOT IN (SELECT id FROM brand)
          AND EXISTS (SELECT FROM brand) AS "otherBrand",
        item."ingredientId" IS NOT NULL AND item."brandId" IS NULL
          AND held.id IS NULL AND NOT item.commodity
          AND ${effectiveFieldSql("productCategory", "commodity", { id: sql`item."categoryId"` })} IS NOT TRUE
          AND NOT EXISTS (SELECT FROM "Expense" bought
            WHERE bought."productId" = item.id AND ${notDeleted("bought")}) AS "standIn"
      FROM "Product" item LEFT JOIN held ON held.id = item.id
      WHERE ${notDeleted("item")}
    )
    SELECT * FROM item WHERE named OR remembered OR printed OR url IS NOT NULL
      OR shortcode = ANY(${textArrayParam(proposed)})`);

  const isHere = ({ url }: { url: string | null }) =>
    url !== null && listing !== null && untrackedPageUrl(url) === listing;
  const holders = [
    ...new Map(rows.filter(isHere).map((row) => [row.shortcode, row.name])),
  ];
  const [holder] = holders;
  const isCode = (
    { barcode, issued, digits, words }: (typeof rows)[number],
    { kind, code, first }: ReturnType<typeof labelledCodes>[number],
  ) =>
    barcode
      ? kind === "barcode" && first === ` ${digits} `
      : issued === true &&
        kind !== "barcode" &&
        code.startsWith(` ${words} `) &&
        first.length <= ` ${words} `.length;
  // The Product with the item's code is the best one to offer.
  const pathOf = (url: string | null) =>
    (URL.parse(url ?? "")?.pathname.split("/") ?? []).map(
      (part) => codeText(part).words,
    );
  const parts = pathOf(listing);
  const codedBy = (texts: readonly string[], inAddress = false) => {
    const found = texts.flatMap(labelledCodes);
    return rows.filter(
      (row) =>
        found.some((one) => isCode(row, one)) ||
        // A short number in an address is as likely a year or a page.
        (inAddress &&
          row.issued &&
          !/^ [\d ]{1,5} $/u.test(` ${row.words} `) &&
          parts.includes(` ${row.words} `)),
    );
  };
  const productsOf = (held: typeof rows) => [
    ...new Map(held.map((row) => [row.shortcode, row.name])),
  ];
  const ownCodes = codedBy(own, true);
  const coded = productsOf(ownCodes);
  const below = productsOf(codedBy(lines));
  /** What Cubby has of a Product that the item's own title denies. */
  const deniedByRow = (known: (typeof rows)[number]) =>
    differ([item.name, known.name, known.size ?? ""]) ??
    (known.otherBrand ? "brand" : null);
  const deniedBy = (existing: string | null) => {
    const known = rows.find(({ shortcode }) => shortcode === existing);
    return known ? deniedByRow(known) : null;
  };
  /** Whether the page says of the item what is not this Product's. A labelled
   * part that is not below the title counts where none there has its label. */
  const contradicts = (existing: string | null) => {
    const known = rows.find(({ shortcode }) => shortcode === existing);
    if (!known || deniedByRow(known)) return true;
    const label = /\b(size|colou?r|flavou?r|pack|model)\s*[:#].*/iu;
    const labelOf = (text: string) => label.exec(text)?.[1]?.toLowerCase();
    const below = partsOf(lines.join("\n").replaceAll(item.name, "\n"));
    const stated = new Set([undefined, ...below.map(labelOf)]);
    const around = [...mine, ...shared].flatMap(partsOf);
    const said = [
      ...below,
      ...around.filter((part) => !stated.has(labelOf(part))),
    ];
    const packs = (text = "") =>
      text.replace(/\bpack\s*[:#]\s*(\d+)/iu, "$1 pack");
    const record = `${known.name}, ${packs(known.size ?? "")}`;
    return (
      amountsDiffer(item.name, said.map(packs), record) ||
      [item.name, ...said].some((part) => {
        const model = /\bmodel(?:\s*[:#]\s*|\s+(?=\S*\d))(\S+)/iu.exec(
          part,
        )?.[1];
        return evaluateProvenIdentityMatch(
          {
            name: packs(label.exec(part)?.[0]) || `${item.name} ${part}`,
            model,
          },
          // One part never states the variant; `doubtsOf` reads the title for it.
          { ...known, name: record, size: null, attributes: null },
        ).variantConflict;
      })
    );
  };
  const exact = (name = "") =>
    foldTitle(name.replace(/(?<=[\p{L}\p{N}])\+(?!\w)/gu, " plus"));
  /** Where an address has a code: what is before it, and what after. */
  const placeOf = (path: string[], { words }: (typeof rows)[number]) => {
    const at = path.indexOf(` ${words} `);
    const after = path.slice(at + 1).join("");
    return [path[at - 1], after.trim()];
  };
  /** Whether an address of this Product has each parameter of the item's. */
  const listingParams = [...(URL.parse(listing ?? "")?.searchParams ?? [])];
  const hasParams = ({ url }: (typeof rows)[number]) => {
    if (!listingParams.length) return true;
    const candidateParams = URL.parse(url ?? "")?.searchParams;
    if (!candidateParams) return false;
    return listingParams.every(
      ([key, value]) => candidateParams.get(key) === value,
    );
  };
  /** Whether this is the item bought before, on a page nobody saved. The page
   * calls the code the item's and the names are equal. Or the address has it
   * exactly where another listing of this store does, and the names agree. */
  const isRepeat = (existing: string | null) =>
    coded.length === 1 &&
    rows.some((row) => row.shortcode === existing && hasParams(row)) &&
    ownCodes.some((code) => {
      const [before, after] = placeOf(parts, code);
      return (
        code.shortcode === existing &&
        code.issued &&
        ((exact(code.name) === exact(item.name) &&
          own.flatMap(labelledCodes).some((one) => isCode(code, one))) ||
          (/\d/u.test(code.words ?? "") &&
            titleHasProduct(item.name, code.name) &&
            rows.some((saved) => {
              const [first, last] = placeOf(pathOf(saved.url), saved);
              return (
                saved.issued &&
                before &&
                first === before &&
                (!after || last === after)
              );
            })))
      );
    }) &&
    !contradicts(existing);
  const unlisted = destinations < 2 && !listing;
  const namesakes = productsOf(rows.filter((row) => row.named));
  /** Whether the title the page prints names this Product, and no other by its
   * whole name. */
  const isNamed = (existing: string) =>
    evidence.standsAlone &&
    !isCut(item.name) &&
    !titleAmbiguous &&
    namesakes.every(([code]) => code === existing) &&
    rows.some(
      (row) => row.shortcode === existing && sameWords(item.name, row.name),
    ) &&
    !contradicts(existing);
  /** Whether a Product has no page at this store, and this one is its own.
   * An old link can be wrong, so their names have to share a word. */
  const lacksPage = async (shortcode: string) => {
    const known = rows.find((row) => row.shortcode === shortcode);
    return (
      known !== undefined &&
      listing !== null &&
      sharesTitleWord(item.name, known.name) &&
      !contradicts(shortcode) &&
      (await listingHeldBy(tx, member, vendor, known.id, listing)) === "free"
    );
  };
  /** The one Product the item's whole title always meant at this store, unless
   * another item, listing or Product's name, or the page, says otherwise. */
  const sameTitle = rows.find((row) => row.remembered);
  const remembered =
    sameTitle &&
    evidence.standsAlone &&
    isFullName(item.name) &&
    item.others.every(({ name }) => foldTitle(name) !== foldTitle(item.name)) &&
    namesakes.every(([code]) => code === sameTitle.shortcode) &&
    sharesTitleWord(item.name, sameTitle.name) &&
    !contradicts(sameTitle.shortcode) &&
    !partsOf(lines.join("\n")).some((part) =>
      statesMore(
        part,
        [
          item.name,
          sameTitle.name,
          sameTitle.size,
          sameTitle.color,
          sameTitle.model,
        ].join(" "),
      ),
    ) &&
    (unlisted || (!holder && (await lacksPage(sameTitle.shortcode))))
      ? sameTitle.shortcode
      : null;
  const isRemembered = (existing: string | null) =>
    existing !== null && remembered === existing;
  /** What speaks against one choice. A Product the member is offered needs no
   * word that it lacks the listing: choosing it is what says so. */
  const doubtsOf = (existing: string | null, isOffer = false) => {
    const doubts: string[] = [];
    /** The Products whose claim to this item has been said, or is chosen. */
    const said = new Set([existing]);
    const ask = (doubt: string, about = existing) => {
      doubts.push(doubt);
      said.add(about);
    };
    const known = rows.filter(({ shortcode }) => shortcode === existing);
    const chosen = known[0]?.name ?? "its title";
    const alike =
      coded.length === 1 ? coded[0] : below.find(([code]) => code === existing);
    if (destinations > 1)
      ask("The page links this item to more than one listing.");
    else if (
      unlisted &&
      existing &&
      !isOffer &&
      !isNamed(existing) &&
      !isRemembered(existing)
    )
      ask(
        `The page links no listing for this item, and its name does not settle that it is ${chosen}.`,
      );
    else if (evidence.alsoLinks)
      ask("The page links another item of this purchase to the same listing.");
    if (holders.length > 1)
      ask("More than one Product has this item's listing.");
    else if (holder && holder[0] !== existing)
      ask(`${holder[1]} already has this item's listing.`, holder[0]);
    else if (holder && !sharesTitleWord(item.name, holder[1]))
      ask(
        `${holder[1]} has this item's listing, but their names share no word.`,
      );
    // A store reuses one listing, code and title for every vintage.
    if (known[0] && leavesVariantUnstated({ name: item.name }, known[0]))
      ask(
        `The item's title does not say it is this variant of ${chosen}: ${variantAttributeKeys(
          ratingProfileFor(known[0].ratingProfile),
        )
          .flatMap((key) => known[0]?.attributes?.[key] ?? [])
          .join(", ")}.`,
      );
    if (listing && !holder && !isRepeat(existing) && !isRemembered(existing)) {
      if (alike && !(isOffer && alike[0] === existing))
        ask(
          `${alike[1]} looks like the same item, but its store page isn't saved yet.`,
          alike[0],
        );
      else if (existing && !isOffer)
        ask(`${chosen} does not have the listing this page links.`);
      if (known[0]?.otherBrand)
        ask(`The item's title names another brand than ${chosen} has.`);
    }
    if (!existing && rows.some((row) => row.named))
      ask("There is already a Product with this name.");
    if (rows.some((row) => !said.has(row.shortcode) && row.printed))
      ask("The page prints another Product's code near this item.");
    if (shared.some((text) => labelledCodes(text).length))
      ask("The page prints a code that could be this item's or another's.");

    const codes = [...own, ...mine].flatMap(labelledCodes);
    for (const isBarcode of [true, false]) {
      const found = codes.filter(
        ({ kind }) => (kind === "barcode") === isBarcode,
      );
      const its = known.filter(
        ({ barcode, issued }) => barcode === isBarcode && (isBarcode || issued),
      );
      // A Product can have several listings, each with its own code.
      const here = its.filter(isHere);
      const isIts = (one: (typeof found)[number]) =>
        (here.length ? here : its).some((row) => isCode(row, one));
      // A model number that matches does not excuse another SKU.
      const skus = found.filter(({ kind }) => kind === "sku");
      if (
        its.length &&
        found.length &&
        !(skus.length ? skus : found).some(isIts)
      )
        ask(`Near this item, the page prints another code than ${chosen} has.`);
    }
    if (codes.some((one) => codes.some((other) => codesDiffer(one, other))))
      ask("The page shows two codes near this item.");
    // Beside the title, a line adds only what the title leaves out. That
    // matters where the Product has it. A new Product has just the title.
    const record = known[0] ? [known[0].name, known[0].size ?? ""] : [];
    const other = lines
      .map((line) => differ([`${item.name} ${line}`, ...record]))
      .find(Boolean);
    if (lines.some((line) => offersSeveral(line, item.name, record)))
      ask("The page offers several sizes or versions near this item.");
    else if (other)
      ask(
        `Near this item, the page shows another ${other} than ${chosen} has.`,
      );
    if (!doubts.length && holder && contradicts(existing))
      ask(`${chosen} has this item's listing, but the page describes another.`);
    return doubts;
  };
  return {
    listing: holder || evidence.alsoLinks ? null : listing,
    unlisted,
    /** The one Product that is this item by name, or by what its title meant. */
    namesake:
      (unlisted && namesakes.map(([code]) => code).find(isNamed)) ||
      remembered ||
      null,
    lacksPage,
    /** Whether the listing, or its code, leaves only this Product. */
    isIts: (existing: string | null) =>
      holder
        ? !holders[1] && holder[0] === existing
        : isRepeat(existing) || isRemembered(existing),
    /** Whether this only stands for a recipe's ingredient: never bought, with
     * no brand, code or listing. A name with the title's first word, mostly
     * the brand, can still be the item, and so can loose goods. */
    isStandIn: (existing: string | null) =>
      rows.some(
        ({ shortcode, standIn, name }) =>
          shortcode === existing && standIn && !hasFirstWord(item.name, name),
      ),
    doubtsOf,
    deniedBy,
    rows,
    likely: [
      ...holders.map(([code]) => code),
      ...(remembered ? [remembered] : []),
      ...[...coded, ...below].map(([code]) => code),
    ],
  };
}

/** Whether a line gives several sizes, or variants, where the Product has one
 * that the title does not. The one that agrees would hide the other. */
function offersSeveral(line: string, title: string, record: string[]) {
  const stated = extractNetQuantities([title]);
  const sizes = extractNetQuantities(record);
  const variants = extractVariantQualifiers([title]);
  const more = (texts: string[]) =>
    [...extractVariantQualifiers(texts)].filter((word) => !variants.has(word));
  return (
    [...extractNetQuantities([line])].some(
      ([kind, found]) =>
        found.length > 1 && sizes.has(kind) && !stated.has(kind),
    ) ||
    (more(record).length > 0 && more([line]).length > 1)
  );
}

/** What two of these statements about one item differ in, if anything. */
export function differ(statements: readonly string[]) {
  const values = [...new Set(statements)].map((text) => ({
    size: extractNetQuantities([text]),
    variant: extractVariantQualifiers([text]),
  }));
  const some = (differs: (one: Value, other: Value) => boolean) =>
    values.some((one) => values.some((other) => differs(one, other)));
  type Value = (typeof values)[number];
  if (some((a, b) => compareNetQuantities(a.size, b.size) === "different"))
    return "size";
  return some(
    (a, b) => compareVariantQualifiers(a.variant, b.variant) === "different",
  )
    ? "version"
    : null;
}

/** Digest the purchase and each person's cents, except the line's own link and
 * what else of the line may change. */
export async function booksWithout(
  tx: Database,
  purchaseId: PurchaseId,
  expenseId: string,
  changing: Partial<Record<"name" | "lineBasis", string>> = {},
) {
  const graph = await loadItemizationGraph(tx, purchaseId, []);
  return digestValue({
    parties: await partyCents(tx, graph),
    graph: {
      ...graph,
      expenses: graph.expenses.map((row) => {
        if (row.id !== expenseId) return row;
        const { productQuantityUnit: _unit, ...rest } = row;
        return { ...rest, productId: null, productQuantity: null, ...changing };
      }),
      decisions: graph.decisions.filter(
        ({ subject }) => subject !== `expense:${expenseId}`,
      ),
    },
  });
}

/** The line's Product and measurement decisions, which a link and its undo
 * both rewrite. */
export async function lineDecisions(tx: Database, expenseId: string) {
  const subject = `expense:${expenseId}`;
  const slots = ["productId", "productQuantity", "productQuantityUnit"];
  const rows = await repositoryQueries(tx)
    .select({
      subject: decisionCurrentState.subject,
      slot: decisionCurrentState.slot,
      decisionId: decisionCurrentState.decisionId,
      kind: decisionCurrentState.kind,
      value: decisionCurrentState.value,
      actorKind: decisionCurrentState.actorKind,
      actorId: decisionCurrentState.actorId,
    })
    .from(decisionCurrentState)
    .where(
      and(
        eq(decisionCurrentState.subject, subject),
        eq(decisionCurrentState.channel, "assignment"),
        inArray(decisionCurrentState.slot, slots),
      ),
    );
  return slots.map(
    (slot) =>
      rows.find((row) => row.slot === slot) ?? {
        subject,
        slot,
        decisionId: null,
        kind: null,
        value: null,
      },
  );
}

export const decisionRevisions = async (tx: Database, expenseId: string) =>
  (await lineDecisions(tx, expenseId)).map(({ decisionId }) => decisionId);

/**
 * Take one link back. The line's decisions return to what they were, so an
 * itemization below it can be undone next, and a hold of its own keeps every
 * automatic link off the line. A member's decision made since, even for the
 * same Product, stands.
 */
export async function undoProductLink(
  tx: Database,
  actor: ActorContext,
  { undo, purchaseId, receiptRef }: RepairWrite,
  line: NonNullable<RepairWrite["line"]>,
) {
  const q = repositoryQueries(tx);
  const here = and(
    eq(expense.id, parseEntityId("expense", line.expenseId)),
    eq(expense.purchaseId, parseEntityId("purchase", purchaseId)),
    notDeleted(expense),
  );
  if (!(await q.$count(expense, here)))
    constraintViolation("This item is no longer on the purchase.");
  const currentDecisions = await decisionRevisions(tx, line.expenseId);
  // Receipts written before the unit column have only the first two slots.
  const expectedDecisions =
    line.decisionsAfter.length === 2
      ? [...line.decisionsAfter, null]
      : line.decisionsAfter;
  if (digestValue(currentDecisions) !== digestValue(expectedDecisions))
    constraintViolation(
      "This item's Product or quantity was decided again since. Undo is refused.",
    );
  const rows = line.createdRows.length
    ? await productRows(tx, [undo.productShortcode ?? ""])
    : [];
  const kept = new Set(rows.map(digestValue));
  const changed = line.createdRows.filter(
    (row) => !kept.has(digestValue(normalizeProductSnapshotRow(row))),
  );
  if (changed.some(({ id }) => id !== undo.after?.productId))
    constraintViolation(
      "The codes or listing saved with this link were changed since. Undo is refused.",
    );
  await undoLinkExpenseProductInTx(
    tx,
    { ...buildCrudServices(tx), db: tx, actorContext: actor },
    // An edited Product is no longer this link's to remove.
    changed.length ? { ...undo, createdProductShortcode: undefined } : undo,
    line.createdRows.map(({ id }) => id),
  );
  const inverseDecisions = await decisionRevisions(tx, line.expenseId);
  await q.delete(browserProductEvidence).where(
    inArray(
      browserProductEvidence.id,
      line.createdRows.map(({ id }) => id),
    ),
  );
  const hold = {
    subject: `${repairLineSubject}:${line.expenseId}`,
    slot: "productId",
    kind: "none" as const,
    value: { receiptRef },
  };
  // One that was never made is released. Each has to be the current decision
  // of its slot, also right after the one this undo just replaced.
  const restored = await q
    .insert(decision)
    .values(
      [...line.decisionsBefore, hold].map((state) => ({
        ...decisionActor(actor),
        ...state,
        channel: "assignment" as const,
        field: state.slot,
        kind: state.kind ?? ("release" as const),
        at: sql`greatest(now()::timestamp, (
        SELECT ${decisionCurrentState.at} + interval '1 microsecond'
        FROM ${decisionCurrentState}
        WHERE ${decisionCurrentState.subject} = ${state.subject}
          AND ${decisionCurrentState.channel} = ${"assignment"}
          AND ${decisionCurrentState.slot} = ${state.slot}))`,
      })),
    )
    .returning({ id: decision.id });
  return [
    ...inverseDecisions.filter(
      (id): id is string => id !== null && !line.decisionsAfter.includes(id),
    ),
    ...restored.map(({ id }) => id),
  ];
}
