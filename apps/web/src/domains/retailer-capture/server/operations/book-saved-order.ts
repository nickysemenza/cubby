import {
  normalizeBrowserDomain,
  type BrowserEnrichmentOutcome,
} from "@cubby/schemas/browser-companion";
import type { BrowserCommandObservation } from "@cubby/schemas/browser-repair";
import type { CaptureRefusal } from "@cubby/schemas/capture-refusal";
import type { ActorContext } from "@cubby/schemas/context";
import {
  parseEntityId,
  parseShortcodeFor,
  type ImageShortcode,
  type ProductId,
  type ProductShortcode,
  type PurchaseId,
  type PurchaseShortcode,
  type RunId,
} from "@cubby/schemas/identifiers";
import { browserHoldDetail } from "@cubby/schemas/purchase-import";
import { readOrderMarkup } from "@cubby/schemas/values/browser-order";
import { minorToMoney, moneyToMinor } from "@cubby/schemas/values/money";
import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";
import { and, eq, isNull, sql } from "drizzle-orm";

import { digestValue } from "~/domains/financial-transaction/server/policy/booking-fingerprint";
import { createPurchaseEventRecords } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { findUnstatedVariants } from "~/domains/product/server/repo/proven-identity";
import { ingestRetailerCapture } from "~/domains/purchase-import/server/operations/ingest-retailer-capture";
import { isAmbiguousReceiptTitle } from "~/domains/purchase-import/server/policy/receipt-product";
import { requestOrderLineEnrichment } from "~/domains/purchase-import/server/repo/order-line-enrichment";
import {
  canonicalOrderId,
  normalizeOrderKey,
} from "~/domains/purchase-money/server/policy/order-identity";
import { isUndoHold } from "~/domains/purchase-money/server/repo/purchase-itemization";
import { normalizeExtractedDate } from "~/lib/printed-date";
import type { BrowserExtractedOrder } from "~/server/ai/policy/prompts/browser-clip";
import type { Database } from "~/server/db";
import { expensePackCount } from "~/server/db/computed/expense-aggregate-sql";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { expense, product, sourceOrderObservation } from "~/server/db/schema";
import { preloadEntityRuntime } from "~/server/entity-kernel/plugins";
import { productHasDisplayableImageSql } from "~/server/entity-kernel/repo/image-media-sql";
import { AppError } from "~/server/errors/app-error";
import {
  ledgerParty,
  purchase,
} from "~/server/generated/entity-table-definitions.gen";

import {
  captureInputFromExtraction,
  conservationRefusal,
  jsonLdOrderIds,
  normalizeCountedLineAmounts,
  pageConflictCues,
  previewOnlyReasons,
} from "../policy/ai-receipt-extraction";
import { ClipRefusal } from "../policy/clip-refusal";
import { sameStoreOrigin } from "../policy/domain-scope";
import {
  addsNothingTo,
  canFirstVisitEnrich,
  printsSameLines,
  savedOrderDoubts,
} from "../policy/order-clip-route";
import {
  matchesProductTitles,
  titleEvidenceTokenSet,
} from "../policy/repair-title-proof";
import {
  fenceGrant,
  memberAccounts,
  recordGrantCapture,
  toBinding,
  withGrantFence,
  type CaptureMember,
} from "../repo/grants";
import { addToHeldReceipt } from "../repo/held-receipts";
import { repairWritesEnabled } from "../repo/itemization-switch";
import {
  linkBookedOrder,
  orderMemoryKey,
  readMemberPurchaseByShortcode,
  recordOrderMemory,
} from "../repo/order-memory";
import { listingHeldBy } from "../repo/product-evidence";
import { soleCharge } from "../repo/recorded-payments";
import type { RepairWrite } from "../repo/repair-writes";
import {
  attachSettledCharge,
  type SavedOrderCharge,
} from "../repo/saved-order-charge";
import { settleCapturedReceipt } from "../repo/settle-receipt";
import {
  orderWithSiblingMerchant,
  resolveStoreVendor,
} from "../repo/store-resolver";
import { findOpenHold } from "./answered-holds";
import type { ActiveGrant } from "./capture-endpoint";
import {
  captureKeys,
  orderPageKey,
  replayAliases,
  resolveEvidenceBindings,
  type BoundOrderLine,
  type ClipPurchase,
  type ClipStoreVendor,
} from "./clip-handler";
import { ledgerCorroborates } from "./clip-vendor";
import { findProductMatch } from "./context-lookup";
import { clipPurchaseOf, readOrderMemory } from "./known-order";
import { openLine, saveLink } from "./link-products";
import { openBooking, type BookingAuthority } from "./open-booking";
import {
  isPrintedAs,
  isRecordedInFull,
  itemLinesOf,
  matchesOrderVariant,
  pairLines,
} from "./order-enrichment";
import {
  enterToWrite,
  lockRepairTarget,
  refuse,
  RepairRefused,
  type EnterRepair,
  type RepairDispatch,
} from "./repair-target";
import {
  lockProduct,
  refuseSecondCover,
  UnusableCoverPhoto,
  writeCover,
} from "./save-product-cover";
import { savedOrderEvidence } from "./saved-order-page";
import { kernelCreate } from "./staged-media";

/** The browser that saved the page, and its member. */
export type SavingBrowser = Pick<ActiveGrant, "grantId" | "member">;

/** One order from a page the member's browser saved, once verified. */
export type SavedOrder = {
  /** Neither brings back what a member undid, as no Purchase is named here. */
  authority: Exclude<BookingAuthority, "scheduled">;
  /** The stored page, never one the caller describes. */
  page: BrowserCommandObservation;
  /** The saved-page Run's own. A later visit to the same receipt matches it. */
  fingerprint: string;
  /** What verification established. Citations name the ids of
   * `savedOrderEvidence(page)`, which bind each line's link and photo. */
  order: BrowserExtractedOrder;
  printedCards: string[];
  /** Why verification refused the order. It is then held without its amounts,
   * and never matched. */
  dispute?: CaptureRefusal;
  /** The member asked for links and photos alone. */
  enrichOnly?: boolean;
  /** Whose write an empty Purchase is, where the order has none yet. */
  runId: RunId;
};

/** The saved page an enrichment cites, and the Run it is a write of. */
type SavedPageSource = {
  enter: EnterRepair;
} & Pick<RepairWrite, "requestKey" | "pageRef" | "commandId" | "booking">;

type OrderMemory = Parameters<typeof recordOrderMemory>[2];

export type MatchedOrder = {
  /**
   * `unrecorded`: nothing was written, as the page is not one order of a known
   * store. `held`: the evidence waits for its member and moved no money.
   * `repeated`: Cubby had all of it. `enrich`: itemized before, so only its
   * links and photos remain for {@link enrichSavedOrder}. `matched`: it settles
   * on this Purchase, which its caller has yet to itemize.
   */
  kind: "unrecorded" | "held" | "matched" | "repeated" | "enrich";
  /** The evidence that is held. */
  observationId: string | null;
  purchaseId: string | null;
  purchaseShortcode: PurchaseShortcode | null;
  reviewReasons: string[];
  vendor: ClipStoreVendor | null;
  lines: BoundOrderLine[];
  /** Remembered only once the lines are enriched, so a failure tries again. A
   * `matched` order is remembered with its booking instead. */
  memory: OrderMemory | null;
  /** How a `matched` order's saved link changed, for its receipt to undo. */
  orderLink?: Awaited<ReturnType<typeof linkBookedOrder>>;
  /** A `matched` Purchase that was made just now for this order. */
  created?: true;
  /** The charge that joined a `matched` Purchase just now, for its caller to
   * keep with the receipt of the booking. */
  charge?: SavedOrderCharge;
};

const REFUSED = {
  grant_revoked: "This browser key was revoked.",
  binding_invalid:
    "The member this key was issued to no longer holds this login.",
  account_conflict:
    "This order belongs to another member or merchant. Review it in Cubby.",
};

const words = (value: string | undefined) => value?.split(" ") ?? [];

/** What the stored page says about which order it is, apart from any reading. */
async function pageIdentity(page: BrowserCommandObservation) {
  const { identifiers, finalUrl, jsonLdSummary } = page;
  const jsonLd = readOrderMarkup(jsonLdSummary);
  const orderIds = [
    identifiers.orderId,
    ...jsonLdOrderIds(jsonLd ?? []),
  ].flatMap((id) => canonicalOrderId(id ?? null) ?? []);
  const locator = page.links.find(({ kind }) => kind === "order")?.href;
  const detailUrl = locator ?? finalUrl;
  return {
    orderIds,
    // What cut markup says is unknown, so its order waits for the member.
    conflicts: [
      ...words(identifiers.conflicts),
      ...(jsonLd ? pageConflictCues({ jsonLd }) : ["page_conflict_cue"]),
    ],
    detailUrl,
    urls: [...new Set([detailUrl, finalUrl])],
    pageKey: identifiers.pageKey ?? (await orderPageKey({ pageUrl: finalUrl })),
    aliases: [
      ...words(identifiers.aliases),
      ...(await replayAliases([finalUrl, detailUrl], orderIds)),
    ],
  };
}

/** Open the member's account at a Vendor that proves itself by its domain. */
async function openVendorAccount(
  tx: Database,
  actor: ActorContext,
  member: CaptureMember,
  { vendorId, vendorShortcode }: ClipStoreVendor,
) {
  const [party] = await repositoryQueries(tx)
    .select({ shortcode: ledgerParty.shortcode })
    .from(ledgerParty)
    .where(eq(ledgerParty.id, member.ledgerPartyId));
  if (!party) return null;
  await kernelCreate(tx, actor, "vendorAccount", {
    vendorId: vendorShortcode,
    ledgerPartyId: party.shortcode,
  });
  const [account] = await memberAccounts(tx, member, { vendorIds: [vendorId] });
  return account ?? null;
}

/** What `work` would come to. Whatever it wrote is rolled back. */
async function tryOut<T>(
  db: Database,
  work: (tx: Database) => Promise<T>,
): Promise<T> {
  const done: T[] = [];
  const rollback = new Error("Only tried out.");
  try {
    await withTransactionDatabase(db, async (savepoint) => {
      done.push(await work(savepoint));
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }
  return done[0]!;
}

/**
 * Whether the page prints the lines of a receipt that is stored on the
 * Purchase. Only that receipt keeps the count of an item without a Product. The
 * Purchase's own lines answer when it was itemized without a receipt.
 */
async function printsRecordedLines(
  tx: Database,
  purchaseId: PurchaseId,
  order: BrowserExtractedOrder,
): Promise<boolean> {
  const q = repositoryQueries(tx);
  const stored = await q
    .select({ extraction: sourceOrderObservation.extraction })
    .from(sourceOrderObservation)
    .where(eq(sourceOrderObservation.purchaseId, purchaseId));
  const receipts = stored.flatMap(({ extraction }) =>
    extraction.status === "ready" &&
    extraction.candidate.lines.length &&
    (extraction.candidate.sourceEvent ?? "confirmation") === "confirmation"
      ? [extraction.candidate.lines]
      : [],
  );
  if (receipts.length)
    return receipts.some((lines) => printsSameLines(order, lines));
  const lines = await q
    .select({
      title: expense.name,
      cost: expense.cost,
      lineKind: expense.lineKind,
      quantity: expensePackCount(),
    })
    .from(expense)
    .where(
      and(
        eq(expense.purchaseId, purchaseId),
        eq(expense.lineBasis, "item_line"),
        isNull(expense.deletedAt),
      ),
    );
  return printsSameLines(
    order,
    lines.map(({ cost, ...line }) => ({
      ...line,
      amount: cost === null ? null : minorToMoney(cost),
    })),
  );
}

const hasBoundAssets = (lines: readonly BoundOrderLine[]) =>
  lines.some((line) => line.productUrl || line.stagedMediaKey || line.sku);

const isSiblingVendorPromotion = (
  existing: { vendorId: string } | null,
  vendorId: string,
  promotedSiblingDomain: string | null,
) =>
  existing !== null &&
  existing.vendorId === vendorId &&
  promotedSiblingDomain !== null;

/**
 * Find the Purchase that an order from a saved page settles on, or keep the
 * order as held evidence. It never books: only `itemizePurchase` does, on the
 * match, which an empty Purchase already has its one final charge for. Here the
 * page's identity, the arithmetic and the ledger decide, and no model is asked.
 *
 * It joins the caller's transaction and money lock, or opens its own. Refusals
 * that follow a write throw, so the caller has to roll back. Photos and links
 * need {@link enrichSavedOrder} after the commit.
 */
export async function matchSavedOrder(
  db: Database,
  actor: ActorContext,
  grant: SavingBrowser,
  saved: SavedOrder,
): Promise<MatchedOrder> {
  await preloadEntityRuntime("vendorAccount");
  return withMoneyLock(db, async (tx) => {
    await fenceGrant(tx, grant);
    const { member } = grant;
    const { page, authority, enrichOnly = false } = saved;
    const host = normalizeBrowserDomain(page.finalUrl) ?? "";
    const identity = await pageIdentity(page);
    const read = normalizeCountedLineAmounts(saved.order);
    const order = {
      ...read,
      orderId: canonicalOrderId(read.orderId) ?? identity.orderIds[0] ?? null,
      orderedAt: normalizeExtractedDate(read.orderedAt),
    };
    const answer = {
      observationId: null,
      purchaseId: null,
      purchaseShortcode: null,
      vendor: null,
      lines: [],
      memory: null,
    } satisfies Partial<MatchedOrder>;
    const unrecorded = (...reviewReasons: string[]): MatchedOrder => ({
      ...answer,
      kind: "unrecorded",
      reviewReasons,
    });

    const found = await resolveStoreVendor(tx, member, host);
    if (found.kind !== "resolved") return unrecorded(`vendor_${found.kind}`);
    const vendor = found.vendor;
    const { vendorId, vendorIds } = vendor;
    const { order: orderForCapture, promotedSiblingDomain } =
      await orderWithSiblingMerchant(tx, {
        order,
        vendor: {
          id: found.vendor.vendorId,
          website: found.vendor.website,
          browserDomains: found.vendor.browserDomains,
        },
        pages: [page],
      });
    const known = await readOrderMemory(tx, member, {
      vendorIds,
      orderId: order.orderId,
      pageKey: identity.pageKey,
      urls: identity.urls,
    });
    const key = normalizeOrderKey(order.orderId ?? "");
    if (
      [...identity.orderIds, known.locatedOrderId ?? order.orderId].some(
        (id) => id !== null && normalizeOrderKey(id) !== key,
      )
    )
      return unrecorded("identity_mismatch");
    // The intake needs both, so such a page is only a preview.
    const missing = previewOnlyReasons(order);
    if (missing.includes("no_lines") || missing.includes("missing_currency"))
      return unrecorded(...missing);
    const existing = known.ambiguous ? null : known.purchase;
    if (enrichOnly && !existing?.state.itemized)
      return unrecorded("not_itemized");

    const { lineLinks, boundLines: lines } = resolveEvidenceBindings(
      order,
      savedOrderEvidence(page),
      host,
    );
    const open = [
      ...identity.conflicts,
      ...(saved.dispute ? [saved.dispute] : []),
    ];
    const conservation = conservationRefusal(order);
    const doubts = savedOrderDoubts(order, {
      conservation,
      corroborated:
        !conservation &&
        order.total !== null &&
        (await ledgerCorroborates(tx, member, {
          vendorId,
          orderId: order.orderId,
          orderedAt: order.orderedAt,
          total: order.total,
          printedCards: saved.printedCards,
        })),
      open,
    });
    const aliases = [
      ...new Set([
        ...identity.aliases,
        ...(await replayAliases([], [order.orderId])),
      ]),
    ].toSorted();
    const keys = await captureKeys(
      { pageUrl: page.finalUrl },
      host,
      vendorId,
      order.orderId,
    );
    const accounts = await memberAccounts(tx, member, {
      vendorIds: [vendorId],
    });
    const opened = await openBooking(tx, actor, {
      authority,
      store: { vendorId, ledgerPartyId: member.ledgerPartyId },
      vendorIds,
      account: accounts.length === 1 ? toBinding(member, accounts[0]!) : null,
      grantId: grant.grantId,
      order,
      orderLocator: keys.externalKey.slice(-128),
      ...keys,
      aliases,
    });
    if ("refused" in opened)
      throw new ClipRefusal(opened.refused, REFUSED[opened.refused]);

    // A receipt already held for review stays held, whatever the gates say now:
    // only the member's explicit release books it.
    const stayHeld = async (
      hold: (typeof opened.holds)[number],
    ): Promise<MatchedOrder> => {
      const found = enrichOnly
        ? doubts.filter((doubt) => doubt === "refund_present")
        : // With other reasons its member could not lift an undo's hold.
          isUndoHold(hold.extraction)
          ? []
          : doubts;
      await addToHeldReceipt(tx, member, hold.id, found, aliases);
      return {
        ...answer,
        kind: "held",
        observationId: hold.id,
        reviewReasons: ["existing_browser_hold"],
        vendor,
      };
    };
    const waiting = await findOpenHold(tx, member, vendorIds, opened.holds);
    if (waiting) return stayHeld(waiting);

    const memory = (purchaseId: string | null): OrderMemory => ({
      vendorId,
      orderKey: orderMemoryKey(order.orderId ?? "") ?? identity.pageKey,
      orderId: order.orderId,
      purchaseId,
      detailUrl: order.orderId ? identity.detailUrl : null,
      // Money was not compared, so a later visit still has to.
      fingerprint: enrichOnly ? null : `v3:${saved.fingerprint}`,
    });
    const ofExisting = {
      ...answer,
      purchaseId: existing?.id ?? null,
      purchaseShortcode: existing?.shortcode ?? null,
      reviewReasons: [],
      vendor,
      lines,
    };
    const enrich = (): MatchedOrder => ({
      ...ofExisting,
      kind: "enrich",
      memory: memory(ofExisting.purchaseId),
    });
    if (enrichOnly) return enrich();
    const isFirstVisit = canFirstVisitEnrich({
      authority,
      recordedFingerprint: known.fingerprint,
      existing,
      extracted: order,
      doubts: open,
      conservation,
      hasEnrichmentData: hasBoundAssets(lines),
    });
    const promotesExistingVendor = isSiblingVendorPromotion(
      existing,
      vendorId,
      promotedSiblingDomain,
    );
    if (
      existing &&
      !promotesExistingVendor &&
      (isFirstVisit ||
        (addsNothingTo(
          existing,
          order,
          doubts,
          opened.holds.length > 0 || !!known.fingerprint,
        ) &&
          (await isRecordedInFull(tx, existing, order))))
    ) {
      // One total can hide other lines or charges, whichever route asks.
      const purchaseId = parseEntityId("purchase", existing.id);
      if (await printsRecordedLines(tx, purchaseId, order)) {
        if (isFirstVisit) return enrich();
        await recordOrderMemory(tx, member, memory(purchaseId));
        return { ...ofExisting, kind: "repeated" };
      }
      // The recorded charge answers the other doubts, but not other lines. On a
      // page without any, the trial settlement below finds the conflict.
      if (doubts.length || opened.holds.length)
        doubts.push("settlement_conflict");
    }
    if (opened.holds[0]) return stayHeld(opened.holds[0]);

    if (accounts.length > 1) return unrecorded("vendor_ambiguous");
    const account =
      accounts[0] ?? (await openVendorAccount(tx, actor, member, vendor));
    if (!account) return unrecorded("vendor_unknown");
    const binding = toBinding(member, account);
    const capture = async (tx: Database, reviewReasons: string[]) => {
      const { items } = await ingestRetailerCapture(
        tx,
        actor,
        member.ledgerPartyId,
        captureInputFromExtraction(orderForCapture, {
          vendorShortcode: binding.vendorShortcode,
          vendorName: binding.vendorName,
          vendorAccountShortcode: binding.vendorAccountShortcode,
          externalKey: keys.externalKey,
          lineLinks,
        }),
        {
          // Every capture names its browser installation. Safari's arrives over
          // the app's bearer token, and is still the extension's.
          route: "browser_capture",
          // With every alias, a later clip from any of its addresses finds it.
          ...(reviewReasons.length && {
            reviewHold: {
              detail: browserHoldDetail(reviewReasons),
              aliases,
              unverified: saved.dispute !== undefined,
            },
          }),
        },
      );
      return items[0]!;
    };
    const hold = async (reviewReasons: string[]): Promise<MatchedOrder> => {
      const { status, observationId } = await capture(tx, reviewReasons);
      if (status === "ingested") await recordGrantCapture(tx, grant.grantId);
      await recordOrderMemory(tx, member, memory(null));
      return { ...answer, kind: "held", observationId, reviewReasons, vendor };
    };
    if (doubts.length) return hold(doubts);

    // Settlement matches only by writing, so what it would do is tried out.
    const tried = await tryOut<
      | { refused: string }
      | {
          purchaseId: PurchaseId;
          charge: Awaited<ReturnType<typeof soleCharge>>;
        }
    >(tx, async (savepoint) => {
      const item = await capture(savepoint, []);
      if (item.extractionStatus !== "ok")
        return { refused: item.extractionReason ?? "needs_review" };
      const { status, purchaseId } = await settleCapturedReceipt(
        savepoint,
        actor,
        {
          vendorId: binding.vendorId,
          vendorAccountId: binding.vendorAccountId,
          ledgerPartyId: member.ledgerPartyId,
          orderId: order.orderId ?? "",
          externalKey: item.externalKey,
          checksum: item.checksum,
        },
      );
      if (status === "settled" && purchaseId)
        return {
          purchaseId,
          charge: await soleCharge(savepoint, purchaseId, member.ledgerPartyId),
        };
      return {
        refused: status === "items_removed" ? status : `settlement_${status}`,
      };
    });
    if ("refused" in tried) return hold([tried.refused]);
    // One that settlement made for the trial is gone again.
    const [settledOn] = await repositoryQueries(tx)
      .select({ id: purchase.id, shortcode: purchase.shortcode })
      .from(purchase)
      .where(eq(purchase.id, tried.purchaseId));
    const [target] = settledOn
      ? [settledOn]
      : await createPurchaseEventRecords(
          tx,
          "purchase",
          [
            {
              vendorId,
              vendorAccountId: binding.vendorAccountId,
              orderId: order.orderId,
              date: order.orderedAt,
              displayLabel:
                order.lines.length === 1
                  ? order.lines[0]!.title.slice(0, 200)
                  : vendor.vendorName,
              runId: saved.runId,
            },
          ],
          actor,
        );
    // Undoing an itemization cannot take back a payment that it brought. So the
    // charge the trial chose joins first, with an undo of its own.
    const charge =
      tried.charge && order.total !== null
        ? await attachSettledCharge(
            tx,
            actor,
            target.id,
            tried.charge,
            moneyToMinor(order.total),
          )
        : null;
    await recordGrantCapture(tx, grant.grantId);
    return {
      ...ofExisting,
      kind: "matched",
      purchaseId: target.id,
      purchaseShortcode: parseShortcodeFor("purchase", target.shortcode),
      orderLink: await linkBookedOrder(tx, member, memory(target.id)),
      ...(!settledOn && { created: true }),
      ...(charge && { charge }),
    };
  });
}

/**
 * Give a booked order's lines the links and photos its page had, once the
 * booking committed: a photo is copied outside any transaction. Each has a
 * receipt of its own on the Run that saved the page. It never writes money.
 * Only a member who asked for it (`linkUnlinkedProducts`) has unlinked lines
 * matched to Products or new ones made.
 */
export async function enrichSavedOrder(
  db: Database,
  actor: ActorContext,
  grant: SavingBrowser,
  { kind, purchaseShortcode, vendor, lines, memory }: MatchedOrder,
  source: SavedPageSource,
  {
    pageUrl,
    linkUnlinkedProducts = false,
  }: { pageUrl: string; linkUnlinkedProducts?: boolean },
): Promise<
  (BrowserEnrichmentOutcome & { attachedMedia: ImageShortcode[] }) | null
> {
  if (!purchaseShortcode || !vendor || kind === "repeated") return null;
  const booked = clipPurchaseOf(
    await readMemberPurchaseByShortcode(db, grant.member, purchaseShortcode),
  );
  if (!booked?.state.itemized) return null;
  const enriched =
    kind === "enrich" || hasBoundAssets(lines)
      ? await enrichLines(db, actor, grant, source, {
          purchase: booked,
          vendor,
          lines,
          pageUrl,
          linkUnlinkedProducts,
        })
      : null;
  if (memory)
    await withGrantFence(db, grant, (tx) =>
      recordOrderMemory(tx, grant.member, memory),
    );
  return enriched;
}

/** A line's Product, and whether the row's listing is on it. It is `own` when
 * there was nothing to save, and `withheld` when another listing or a member's
 * undo stands against it. */
type EnrichedProduct = {
  id: ProductId;
  shortcode: ProductShortcode;
  hasCover: boolean;
  listing: "saved" | "own" | "withheld";
};
type LineOutcome = EnrichedProduct | "ambiguous" | "skipped";

/** What becomes of a listing, by who has it. */
const LISTING_OUTCOME = {
  free: "saved",
  own: "own",
  other_listing: "withheld",
  other_product: "ambiguous",
} as const;

function unitPriceFor(
  costMinor: bigint | null,
  expenseQty: number | null,
  rowQty: number | undefined,
): number | null {
  if (costMinor === null || costMinor <= 0n) return null;
  const qty =
    expenseQty !== null && expenseQty > 0
      ? expenseQty
      : rowQty !== undefined && rowQty > 0
        ? rowQty
        : 1;
  const unitCents = Math.round(Number(costMinor) / qty);
  return unitCents > 0 ? unitCents / 100 : null;
}

/**
 * Enrich an itemized Purchase from browser-observed rows: each row paired to
 * exactly one existing line gives that line's Product a literal listing URL
 * on the store's own origin and, when the Product has no cover, the row's
 * staged thumbnail. Catalog and cover lookups are queued for those Products.
 *
 * Each is one write of the Run that saved the page, behind the guards of
 * `link_products` and `save_product_cover`, with a receipt of its own. It
 * enters that Run again, and is refused as its own repair tool would be.
 *
 * Only with `linkUnlinkedProducts` does a paired unlinked item line resolve an
 * existing Product (by URL, SKU, or exact name) or create one, never a
 * duplicate when multiple Products match. Otherwise such a line is left alone.
 *
 * Money is out of reach by construction: nothing here writes a Purchase, an
 * Expense amount/lineKind/allocation, or a settlement.
 */
async function enrichLines(
  db: Database,
  actor: ActorContext,
  grant: SavingBrowser,
  { enter, ...cited }: SavedPageSource,
  input: {
    purchase: ClipPurchase;
    vendor: ClipStoreVendor;
    lines: readonly BoundOrderLine[];
    pageUrl: string;
    linkUnlinkedProducts: boolean;
  },
): Promise<BrowserEnrichmentOutcome & { attachedMedia: ImageShortcode[] }> {
  const { member } = grant;
  const { vendorId, vendorIds } = input.vendor;
  const purchaseId = parseEntityId("purchase", input.purchase.id);
  const page = new URL(input.pageUrl);
  await preloadEntityRuntime(["expense", "product"]);

  const open = async (
    tx: Database,
    dispatch: RepairDispatch,
    asked: unknown,
  ) => {
    await fenceGrant(tx, grant);
    const scope = await lockRepairTarget(
      tx,
      actor,
      dispatch,
      input.purchase.shortcode,
      {
        capability: "itemize_purchase",
        verb: "changed",
        matched: purchaseId,
      },
    );
    if (!(await repairWritesEnabled(tx)))
      refuse("stopped", "A member has stopped changes from repair Runs.");
    const identity = {
      ...cited,
      runId: dispatch.runId,
      generation: scope.generation,
      model: scope.loaded.run.coordinatorModel,
      purchaseId,
      requestDigest: digestValue({ asked }),
    };
    return { scope, identity };
  };
  /** Whether this Product may have the listing, as the page's store has it. */
  const listingFor = async (tx: Database, productId: string, url: string) => {
    const store = await resolveStoreVendor(tx, member, input.pageUrl);
    if (store.kind !== "resolved")
      return refuse("wrong_store", "The page is not on one store Cubby knows.");
    return LISTING_OUTCOME[
      await listingHeldBy(tx, member, store.vendor, productId, url)
    ];
  };

  const lines = await repositoryQueries(db)
    .select({
      id: expense.id,
      shortcode: expense.shortcode,
      name: expense.name,
      cost: expense.cost,
      lineKind: expense.lineKind,
      packCount: expensePackCount(),
      measured: sql<boolean>`"Expense"."productQuantityUnit" IS NOT NULL`,
      productId: product.id,
      productShortcode: product.shortcode,
      productName: product.name,
      hasCover: productHasDisplayableImageSql(sql.raw('"Expense"."productId"')),
    })
    .from(expense)
    .leftJoin(
      product,
      and(eq(product.id, expense.productId), isNull(product.deletedAt)),
    )
    .where(itemLinesOf(input.purchase));
  const paired = pairLines(input.lines, lines);
  let { ambiguous, unmatched } = paired;
  let matched = 0;
  const enriched = new Set<ProductId>();
  const linkedProducts = new Set<ProductId>();
  const covered = new Set<ProductId>();
  const attachedMedia: ImageShortcode[] = [];
  const productIds = new Set<ProductId>();
  // A staged upload is promoted once: two lines sharing one thumbnail key
  // cover only the first Product, never fail the second on a spent key.
  const promoted = new Set<string>();

  for (const [rowIndex, lineIndex] of paired.pairs) {
    const row = input.lines[rowIndex]!;
    const line = lines[lineIndex]!;
    if (
      line.productName !== null &&
      !matchesProductTitles(titleEvidenceTokenSet(row.title), [
        line.name,
        line.productName,
      ])
    ) {
      ambiguous++;
      continue;
    }
    const productUrl = row.productUrl ? verifiedPageUrl(row.productUrl) : null;
    const url =
      productUrl && sameStoreOrigin(new URL(productUrl).hostname, page.hostname)
        ? productUrl
        : null;
    const sku = row.sku ?? null;
    const expenseShortcode = parseShortcodeFor("expense", line.shortcode);
    const observed = {
      expenseShortcode,
      name: line.name,
      rowTitle: row.title,
      rowAmount: row.amount,
      url,
      sku,
    };
    const isVariant = (tx: Database, productId: ProductId) =>
      matchesOrderVariant(tx, member, productId, { ...observed, vendorId });
    /** Whether the line is still the one that was paired, with this Product. */
    const stillMatches = async (tx: Database, productId: ProductId) => {
      const [current] = await repositoryQueries(tx)
        .select({ cost: expense.cost })
        .from(expense)
        .where(
          and(
            eq(expense.id, line.id),
            eq(expense.purchaseId, purchaseId),
            eq(expense.productId, productId),
            eq(expense.name, line.name),
            eq(expense.lineKind, line.lineKind),
            eq(expense.lineBasis, "item_line"),
            isNull(expense.deletedAt),
          ),
        )
        .for("share");
      return (
        !!current && current.cost === line.cost && isVariant(tx, productId)
      );
    };

    const linked =
      line.productId && line.productShortcode
        ? {
            id: line.productId,
            shortcode: parseShortcodeFor("product", line.productShortcode),
            hasCover: !!line.hasCover,
          }
        : null;
    const price =
      line.measured || row.measured
        ? null
        : unitPriceFor(line.cost, line.packCount, row.quantity);
    let outcome: LineOutcome = "skipped";
    if (linked && !url) outcome = { ...linked, listing: "own" };
    else if (
      linked ||
      (input.linkUnlinkedProducts && line.lineKind === "principal")
    )
      outcome = await unlessRefused<LineOutcome>(
        linked ? { ...linked, listing: "withheld" } : "skipped",
        enterToWrite(db, enter, async (tx, dispatch) => {
          const { scope, identity } = await open(
            tx,
            dispatch,
            linked
              ? { ...observed, productShortcode: linked.shortcode }
              : { ...observed, price },
          );
          const item = await openLine(tx, purchaseId, {
            expenseShortcode,
            choices: linked ? [{ existing: linked.shortcode }] : [],
          });
          const name = item.name.trim().slice(0, 250);
          let known = linked;
          if (linked) {
            if (!(await stillMatches(tx, linked.id))) return "ambiguous";
          } else {
            // Another line of this title, or a link that was undone before, is
            // the member's to settle.
            if (item.doubt) return "ambiguous";
            if (
              !name ||
              item.name !== line.name ||
              !isPrintedAs(row, item) ||
              item.cost !== line.cost ||
              Boolean(item.productQuantityUnit) !== line.measured ||
              (!line.measured && item.productQuantity !== line.packCount)
            )
              return "skipped";
            const ambiguousTitle = isAmbiguousReceiptTitle(name);
            if (ambiguousTitle && !url && !sku) return "ambiguous";
            const found = await findProductMatch(
              tx,
              member,
              {
                ...(url ? { url } : {}),
                identifiers: sku ? [{ kind: "sku", value: sku }] : [],
                ...(ambiguousTitle ? {} : { title: name }),
              },
              { vendorIds, exactVendorIds: [vendorId] },
            );
            if (found.kind === "ambiguous") return "ambiguous";
            if (found.kind === "matched") {
              // A store reuses one listing, SKU and title for every variant.
              if (
                !(await isVariant(tx, found.id)) ||
                (await findUnstatedVariants(tx, { name }, [found.id])).size
              )
                return "ambiguous";
              known = found;
            } else if (ambiguousTitle) {
              return "ambiguous";
            } else if (sku && !url) {
              // A SKU is kept only beside a listing, so a Product made without
              // one would lose it.
              return "skipped";
            }
          }
          const listing = url
            ? await listingFor(tx, known?.id ?? "", url)
            : "own";
          if (listing === "ambiguous") return "ambiguous";
          if (linked && listing !== "saved") return { ...linked, listing };
          const { undo } = await saveLink(
            tx,
            actor,
            scope,
            identity,
            item,
            known?.shortcode ??
              (() =>
                kernelCreate(tx, actor, "product", {
                  name,
                  notes: `Linked from ${page.origin}${page.pathname}`,
                })),
            url && listing === "saved" ? { vendorId, url, sku } : null,
          );
          return {
            id: parseEntityId("product", undo.after!.productId!),
            shortcode: parseShortcodeFor("product", undo.productShortcode!),
            hasCover: known?.hasCover ?? false,
            listing,
          };
        }),
      );
    if (outcome === "ambiguous") {
      ambiguous++;
      continue;
    }
    if (outcome === "skipped") {
      unmatched++;
      continue;
    }
    matched++;
    const { id, shortcode: productShortcode, hasCover, listing } = outcome;
    productIds.add(id);
    if (!linked) linkedProducts.add(id);
    if (!linked || listing === "saved") enriched.add(id);

    // A staged thumbnail is promoted only beside a verified non-denied image
    // URL (already filtered by `resolveEvidenceBindings`).
    const coverKey =
      row.imageUrl && verifiedPageUrl(row.imageUrl) ? row.stagedMediaKey : null;
    if (
      !coverKey ||
      listing === "withheld" ||
      hasCover ||
      covered.has(id) ||
      promoted.has(coverKey)
    )
      continue;
    promoted.add(coverKey);
    const cover = await unlessRefused<ImageShortcode | null>(
      null,
      writeCover(
        db,
        actor,
        enter,
        { member, commandId: cited.commandId, coverKey, productShortcode },
        async (tx, dispatch, attach) => {
          const asked = { productShortcode, coverKey };
          const { scope, identity } = await open(tx, dispatch, asked);
          const matches = await stillMatches(tx, id);
          const item = await lockProduct(tx, productShortcode);
          if (!matches || !item)
            throw new ClipRefusal(
              "conflict",
              "The order line changed before the cover could be attached.",
            );
          await refuseSecondCover(tx, item, productShortcode);
          const { undo } = await attach(scope.target, identity);
          return parseShortcodeFor("image", undo.attachedImageShortcode ?? "");
        },
      ),
    );
    if (!cover) continue;
    attachedMedia.push(cover);
    covered.add(id);
    enriched.add(id);
  }
  const queued = productIds.size
    ? await withGrantFence(db, grant, (tx) =>
        requestOrderLineEnrichment(tx, { productIds: [...productIds] }),
      )
    : { requestedCovers: [] };
  return {
    matchedLineCount: matched,
    ambiguousLineCount: ambiguous,
    unmatchedLineCount: unmatched,
    enrichedProductsCount: enriched.size,
    linkedProductsCount: linkedProducts.size,
    attachedCoversCount: covered.size,
    queuedEnrichmentCount: queued.requestedCovers.length,
    attachedMedia,
  };
}

/** What a guard refuses is rolled back and left alone, so that the page's
 * other lines go on. A photo that could not be read is no such answer, and
 * the page is to be tried again. */
const unlessRefused = <T>(otherwise: T, write: Promise<T>): Promise<T> =>
  write.catch((error: unknown) => {
    if (error instanceof UnusableCoverPhoto)
      throw new ClipRefusal("not_found", error.detail);
    if (
      error instanceof RepairRefused ||
      (error instanceof AppError && error.reason === "CONSTRAINT_VIOLATION")
    )
      return otherwise;
    throw error;
  });
