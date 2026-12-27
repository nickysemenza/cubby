import {
  normalizeBrowserDomain,
  type BrowserEnrichmentOutcome,
  type BrowserLineEvidence,
} from "@cubby/schemas/browser-companion";
import type { BrowserCommandObservation } from "@cubby/schemas/browser-repair";
import type { ActorContext } from "@cubby/schemas/context";
import {
  parseEntityId,
  parseShortcodeFor,
  type ImageShortcode,
  type PurchaseId,
  type PurchaseShortcode,
  type RunId,
} from "@cubby/schemas/identifiers";
import { browserHoldDetail } from "@cubby/schemas/purchase-import";
import type { ItemizationRefusal } from "@cubby/schemas/purchase-itemization";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, eq, isNull, sql } from "drizzle-orm";

import { createPurchaseEventRecords } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { ingestRetailerCapture } from "~/domains/purchase-import/server/operations/ingest-retailer-capture";
import {
  canonicalOrderId,
  normalizeOrderKey,
} from "~/domains/purchase-money/server/policy/order-identity";
import { isUndoHold } from "~/domains/purchase-money/server/repo/purchase-itemization";
import { normalizeExtractedDate } from "~/lib/printed-date";
import type { BrowserExtractedOrder } from "~/server/ai/policy/prompts/browser-clip";
import type { Database } from "~/server/db";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { expense } from "~/server/db/schema";
import { productHasDisplayableImageSql } from "~/server/entity-kernel/repo/image-media-sql";
import {
  ledgerParty,
  purchase,
} from "~/server/generated/entity-table-definitions.gen";
import { product } from "~/server/generated/identity-storage-tables.gen";
import {
  computeChanges,
  logAuditEntry,
} from "~/server/generic/audit-log/repo/audit-log";
import { setEntityCoverPreference } from "~/server/generic/entity-links/repo/entity-media";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";

import {
  captureInputFromExtraction,
  conservationRefusal,
  jsonLdOrderIds,
  normalizeCountedLineAmounts,
  pageConflictCues,
  previewOnlyReasons,
} from "../policy/ai-receipt-extraction";
import { ClipRefusal } from "../policy/clip-refusal";
import {
  addsNothingTo,
  canFirstVisitEnrich,
  savedOrderDoubts,
} from "../policy/order-clip-route";
import {
  fenceGrant,
  memberAccounts,
  recordGrantCapture,
  toBinding,
  withGrantFence,
  type CaptureMember,
} from "../repo/grants";
import { addToHeldReceipt } from "../repo/held-receipts";
import {
  linkBookedOrder,
  orderMemoryKey,
  readMemberPurchaseByShortcode,
  recordOrderMemory,
} from "../repo/order-memory";
import { recordProductEvidence } from "../repo/product-evidence";
import { captureProductExpectedSql } from "../repo/product-link-policy";
import { memberOwnsPurchase } from "../repo/purchase-scope";
import { soleCharge } from "../repo/recorded-payments";
import {
  attachSettledCharge,
  type SavedOrderCharge,
} from "../repo/saved-order-charge";
import { settleCapturedReceipt } from "../repo/settle-receipt";
import { resolveStoreVendor } from "../repo/store-resolver";
import { findOpenHold } from "./answered-holds";
import type { ActiveGrant } from "./capture-endpoint";
import {
  captureKeys,
  orderPageKey,
  replayAliases,
  resolveEvidenceBindings,
  titlesMatch,
  type ClipStoreVendor,
} from "./clip-handler";
import { ledgerCorroborates } from "./clip-vendor";
import { findProductMatch } from "./context-lookup";
import { clipPurchaseOf, clipVendorOf, readOrderMemory } from "./known-order";
import { openBooking, type BookingAuthority } from "./open-booking";
import {
  enrichOrderLines,
  isRecordedInFull,
  matchesOrderVariant,
} from "./order-enrichment";
import { savedOrderEvidence } from "./saved-order-page";
import { attachStagedMedia, kernelCreate } from "./staged-media";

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
  dispute?: ItemizationRefusal;
  /** The member asked for links and photos alone. */
  enrichOnly?: boolean;
  /** Whose write an empty Purchase is, where the order has none yet. */
  runId: RunId;
};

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
  lines: BrowserLineEvidence[];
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
  let markup: unknown = null;
  try {
    markup = JSON.parse(jsonLdSummary || "[]");
  } catch {
    // SILENT: The capture limit can cut JSON mid-token, a conflict below.
  }
  const isCut =
    typeof markup !== "object" ||
    !markup ||
    "orderEvidenceIncomplete" in markup;
  const jsonLd = isCut ? [] : [markup].flat();
  const orderIds = [identifiers.orderId, ...jsonLdOrderIds(jsonLd)].flatMap(
    (id) => canonicalOrderId(id ?? null) ?? [],
  );
  const locator = page.links.find(({ kind }) => kind === "order")?.href;
  const detailUrl = locator ?? finalUrl;
  return {
    orderIds,
    // What cut markup says is unknown, so its order waits for the member.
    conflicts: [
      ...words(identifiers.conflicts),
      ...pageConflictCues({ jsonLd }),
      ...(isCut ? ["page_conflict_cue"] : []),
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

const hasBoundAssets = (lines: readonly BrowserLineEvidence[]) =>
  lines.some((line) => line.productUrl || line.stagedMediaKey || line.sku);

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
    const vendor = clipVendorOf(found.vendor);
    const { vendorId, vendorIds } = vendor;
    const known = await readOrderMemory(tx, member, {
      vendorIds,
      orderId: order.orderId,
      orderedAt: order.orderedAt,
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
    if (
      enrichOnly ||
      canFirstVisitEnrich({
        authority,
        recordedFingerprint: known.fingerprint,
        existing,
        extracted: order,
        doubts: open,
        conservation,
        hasEnrichmentData: hasBoundAssets(lines),
      })
    )
      return {
        ...ofExisting,
        kind: "enrich",
        memory: memory(ofExisting.purchaseId),
      };
    if (
      addsNothingTo(
        existing,
        order,
        doubts,
        opened.holds.length > 0 || !!known.fingerprint,
      ) &&
      (await isRecordedInFull(tx, existing, order))
    ) {
      await recordOrderMemory(tx, member, memory(existing.id));
      return { ...ofExisting, kind: "repeated" };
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
        captureInputFromExtraction(order, {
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
 * booking committed: a photo is copied outside any transaction. It never
 * writes money. Only a member who asked for it (`linkUnlinkedProducts`) has
 * unlinked lines matched to Products or new ones made.
 */
export async function enrichSavedOrder(
  db: Database,
  actor: ActorContext,
  grant: SavingBrowser,
  { kind, purchaseShortcode, vendor, lines, memory }: MatchedOrder,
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
      ? await enrichLines(db, actor, grant, {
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

/** {@link enrichOrderLines} with this browser's writes behind its grant. */
function enrichLines(
  db: Database,
  actor: ActorContext,
  grant: SavingBrowser,
  input: Parameters<typeof enrichOrderLines>[1],
) {
  const { member } = grant;
  return enrichOrderLines(
    {
      db,
      member,
      attachCover: (productShortcode, uploadId, sourcePageUrl, stillMatches) =>
        attachStagedMedia(
          db,
          grant,
          actor,
          {
            entityKind: "product",
            entityId: productShortcode,
            uploadId,
            sourcePageUrl,
          },
          async (tx, imageId) => {
            if (!(await stillMatches(tx)))
              throw new ClipRefusal(
                "conflict",
                "The order line changed before the cover could be attached.",
              );
            await setEntityCoverPreference(tx, {
              entity: { entityKind: "product", entityId: productShortcode },
              mode: "pinned",
              imageId,
            });
          },
        ),
      linkLineProduct: async (lineInput) => {
        const trimmedName = lineInput.name.trim().slice(0, 250);
        if (!trimmedName) return { kind: "skipped" };
        return withGrantFence(db, grant, async (tx) => {
          const q = repositoryQueries(tx);
          const expenseId = parseEntityId("expense", lineInput.expenseId);
          const purchaseId = parseEntityId("purchase", lineInput.purchaseId);
          const [owned] = await q
            .select({ id: purchase.id })
            .from(purchase)
            .where(
              and(
                eq(purchase.id, purchaseId),
                isNull(purchase.deletedAt),
                memberOwnsPurchase(member),
              ),
            )
            .for("share");
          if (!owned) return { kind: "skipped" };
          const [locked] = await q
            .select({
              id: expense.id,
              name: expense.name,
              cost: expense.cost,
              productId: expense.productId,
            })
            .from(expense)
            .where(
              and(
                eq(expense.id, expenseId),
                eq(expense.purchaseId, purchaseId),
                isNull(expense.deletedAt),
                captureProductExpectedSql(),
              ),
            )
            .for("update");
          if (!locked) return { kind: "skipped" };
          // Revalidate paired identity under the Expense row lock so a
          // concurrent line edit never receives a stale Product link.
          if (
            locked.name !== lineInput.name ||
            !titlesMatch(lineInput.rowTitle, locked.name) ||
            (lineInput.rowAmount !== undefined &&
              locked.cost !== null &&
              BigInt(Math.round(lineInput.rowAmount * 100)) !== locked.cost)
          )
            return { kind: "skipped" };
          if (locked.productId) {
            const [existing] = await q
              .select({
                id: product.id,
                shortcode: product.shortcode,
                hasCover: productHasDisplayableImageSql(
                  sql.raw('"Product"."id"'),
                ),
              })
              .from(product)
              .where(
                and(
                  eq(product.id, locked.productId),
                  isNull(product.deletedAt),
                ),
              );
            if (existing)
              return {
                kind: "already_linked",
                productId: parseEntityId("product", existing.id),
                productShortcode: parseShortcodeFor(
                  "product",
                  existing.shortcode,
                ),
                hasCover: !!existing.hasCover,
              };
          }
          // Serialize Product lookup + creation + URL/SKU evidence in
          // deterministic key order so concurrent enrich grants targeting
          // the same Product (by name, listing URL or vendor SKU) never
          // insert duplicates.
          const identityLocks = [
            ...new Set([
              `browser-enrich-product:name:${trimmedName.toLowerCase()}`,
              ...(lineInput.url
                ? [`browser-enrich-product:url:${lineInput.url}`]
                : []),
              ...(lineInput.sku
                ? [
                    `browser-enrich-product:sku:${lineInput.vendorId}:${lineInput.sku}`,
                  ]
                : []),
            ]),
          ].toSorted();
          await q.execute(
            sql`SELECT pg_advisory_xact_lock(hashtextextended(k, 0)) FROM unnest(ARRAY[${sql.join(
              identityLocks.map((key) => sql`${key}::text`),
              sql`,`,
            )}]) AS k ORDER BY k`,
          );
          const matched = await findProductMatch(
            tx,
            member,
            {
              ...(lineInput.url ? { url: lineInput.url } : {}),
              identifiers: lineInput.sku
                ? [{ kind: "sku", value: lineInput.sku }]
                : [],
              title: trimmedName,
            },
            {
              vendorIds: lineInput.vendorIds,
              exactVendorIds: lineInput.exactVendorIds,
            },
          );
          if (matched.kind === "ambiguous") return { kind: "ambiguous" };
          if (
            matched.kind === "matched" &&
            !(await matchesOrderVariant(tx, member, matched.id, lineInput))
          )
            return { kind: "ambiguous" };
          let nextProductId = matched.kind === "matched" ? matched.id : null;
          let nextShortcode =
            matched.kind === "matched" ? matched.shortcode : null;
          let hasCover = matched.kind === "matched" ? matched.hasCover : false;
          if (!nextProductId || !nextShortcode) {
            // If a row carries a vendor SKU without a listing URL, that SKU
            // cannot be persisted to `BrowserProductEvidence` (`url` is
            // required), so defer to a `lineLinkProposal` rather than
            // creating a Product whose SKU identity would be lost on races.
            if (lineInput.sku && !lineInput.url)
              return { kind: "defer_proposal" };
            const parsedSource = URL.parse(lineInput.sourcePageUrl);
            const bareSource = parsedSource
              ? `${parsedSource.origin}${parsedSource.pathname}`
              : null;
            const createdShortcode = await kernelCreate(tx, actor, "product", {
              name: trimmedName,
              ...(lineInput.price !== null && lineInput.price > 0
                ? { price: lineInput.price }
                : {}),
              ...(bareSource ? { notes: `Linked from ${bareSource}` } : {}),
            });
            const createdId = await resolveLiveShortcode(
              tx,
              createdShortcode,
              "product",
            );
            if (!createdId) return { kind: "skipped" };
            nextProductId = parseEntityId("product", createdId);
            nextShortcode = parseShortcodeFor("product", createdShortcode);
            hasCover = false;
          }
          if (lineInput.url) {
            await recordProductEvidence(tx, member, {
              vendorId: lineInput.vendorId,
              productId: nextProductId,
              url: lineInput.url,
              sku: lineInput.sku,
            });
          }
          await q
            .update(expense)
            .set({
              productId: nextProductId,
              updatedAt: new Date(),
            })
            .where(eq(expense.id, locked.id));
          await logAuditEntry(tx, actor, {
            entityKind: "expense",
            entityId: locked.id,
            action: "update",
            changes: computeChanges(
              { productId: locked.productId },
              { productId: nextProductId },
              ["productId"],
            ),
          });
          return {
            kind: "linked",
            productId: nextProductId,
            productShortcode: nextShortcode,
            hasCover,
          };
        });
      },
      fenced: (write) => withGrantFence(db, grant, write),
    },
    input,
  );
}
