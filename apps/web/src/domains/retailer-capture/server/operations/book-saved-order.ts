import {
  normalizeBrowserDomain,
  type BrowserClipOut,
  type BrowserEnrichmentOutcome,
  type BrowserLineEvidence,
} from "@cubby/schemas/browser-companion";
import type { BrowserCommandObservation } from "@cubby/schemas/browser-repair";
import type { ActorContext } from "@cubby/schemas/context";
import {
  parseEntityId,
  parseShortcodeFor,
  type ImageShortcode,
  type PurchaseShortcode,
  type RunId,
} from "@cubby/schemas/identifiers";
import { browserHoldDetail } from "@cubby/schemas/purchase-import";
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
import { readPurchaseStates } from "../repo/purchase-state";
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
  /** What verification left open. Any of it holds the order for its member. */
  doubts: readonly string[];
  /** The member asked for links and photos alone. */
  enrichOnly?: boolean;
  /** Only find the Purchase it settles on, for a caller that books it itself.
   * An order without one gets an empty Purchase in the caller's transaction. */
  match?: { runId: RunId };
};

type OrderMemory = Parameters<typeof recordOrderMemory>[2];

export type BookedOrder = {
  /**
   * `unrecorded`: nothing was written, as the page is not one order of a known
   * store. `held`: the evidence waits for its member and moved no money.
   * `repeated`: Cubby had all of it. `enrich`: itemized before, so only its
   * links and photos remain for {@link enrichSavedOrder}. `matched`: it would
   * settle on this Purchase and is not booked yet.
   */
  kind: "unrecorded" | "held" | "booked" | "matched" | "repeated" | "enrich";
  /** The evidence this call recorded, which an undo has to answer for. */
  observationId: string | null;
  purchaseId: string | null;
  purchaseShortcode: PurchaseShortcode | null;
  stage: BrowserClipOut["stage"];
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

async function purchaseOutcome(
  db: Database,
  member: CaptureMember,
  purchaseId: string | null,
  needsReview: boolean,
): Promise<Pick<BookedOrder, "stage" | "purchaseShortcode">> {
  if (!purchaseId)
    return {
      stage: needsReview ? "needs_review" : "captured",
      purchaseShortcode: null,
    };
  const [row] = await repositoryQueries(db)
    .select({ shortcode: purchase.shortcode })
    .from(purchase)
    .where(eq(purchase.id, parseEntityId("purchase", purchaseId)));
  const state = (await readPurchaseStates(db, [purchaseId], member)).get(
    purchaseId,
  )!;
  return {
    stage: needsReview ? "needs_review" : state.stage,
    purchaseShortcode: row
      ? parseShortcodeFor("purchase", row.shortcode)
      : null,
  };
}

/**
 * Book one verified order from a saved page that names no Purchase: settle it,
 * or keep it as held evidence. The caller verified the claim against this very
 * page first, with a reader that never saw it. Here only the page's identity,
 * the arithmetic and the ledger decide, and no model is asked.
 *
 * It joins the caller's transaction and money lock, or opens its own. Refusals
 * that follow a write throw, so the caller has to roll back. Photos and links
 * need {@link enrichSavedOrder} after the commit.
 */
export async function bookSavedOrder(
  db: Database,
  actor: ActorContext,
  grant: SavingBrowser,
  saved: SavedOrder,
): Promise<BookedOrder> {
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
      stage: "needs_review",
      vendor: null,
      lines: [],
      memory: null,
    } satisfies Partial<BookedOrder>;
    const unrecorded = (...reviewReasons: string[]): BookedOrder => ({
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
        })),
      open: [...identity.conflicts, ...saved.doubts],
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
    ): Promise<BookedOrder> => {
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
        doubts: [...identity.conflicts, ...saved.doubts],
        conservation,
        hasEnrichmentData: hasBoundAssets(lines),
      })
    )
      return {
        ...ofExisting,
        kind: "enrich",
        stage: "updated",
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
      return { ...ofExisting, kind: "repeated", stage: existing.state.stage };
    }
    if (opened.holds[0]) return stayHeld(opened.holds[0]);

    if (accounts.length > 1) return unrecorded("vendor_ambiguous");
    const account =
      accounts[0] ?? (await openVendorAccount(tx, actor, member, vendor));
    if (!account) return unrecorded("vendor_unknown");
    const binding = toBinding(member, account);
    const settle = async (
      tx: Database,
      doubts: string[],
    ): Promise<BookedOrder> => {
      const out = await ingestRetailerCapture(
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
          ...(doubts.length && {
            reviewHold: {
              detail: browserHoldDetail(doubts),
              aliases,
              unverified: saved.doubts.length > 0,
            },
          }),
        },
      );
      const item = out.items[0]!;
      let purchaseId: string | null = null;
      let reviewReasons = doubts;
      if (!doubts.length && item.extractionStatus !== "ok")
        reviewReasons = [item.extractionReason ?? "needs_review"];
      else if (!doubts.length) {
        const settled = await settleCapturedReceipt(tx, actor, {
          vendorId: binding.vendorId,
          vendorAccountId: binding.vendorAccountId,
          ledgerPartyId: member.ledgerPartyId,
          orderId: order.orderId ?? "",
          externalKey: item.externalKey,
          checksum: item.checksum,
        });
        purchaseId = settled.purchaseId;
        // Settlement that did not settle is a review outcome, never `captured`.
        if (settled.status !== "settled")
          reviewReasons = [
            settled.status === "items_removed"
              ? settled.status
              : `settlement_${settled.status}`,
          ];
      }
      if (item.status === "ingested")
        await recordGrantCapture(tx, grant.grantId);
      await recordOrderMemory(tx, member, memory(purchaseId));
      return {
        ...answer,
        ...(await purchaseOutcome(
          tx,
          member,
          purchaseId,
          reviewReasons.length > 0,
        )),
        kind: reviewReasons.length ? "held" : "booked",
        observationId: item.observationId,
        purchaseId,
        reviewReasons,
        vendor,
        lines,
      };
    };
    if (!saved.match || doubts.length) return settle(tx, doubts);

    const tried = await tryOut(tx, (savepoint) => settle(savepoint, []));
    if (tried.kind !== "booked") return settle(tx, tried.reviewReasons);
    // One that settlement made for the trial is gone again.
    const [settledOn] = await repositoryQueries(tx)
      .select({ id: purchase.id, shortcode: purchase.shortcode })
      .from(purchase)
      .where(eq(purchase.id, parseEntityId("purchase", tried.purchaseId!)));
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
              runId: saved.match.runId,
            },
          ],
          actor,
        );
    return {
      ...ofExisting,
      kind: "matched",
      purchaseId: target.id,
      purchaseShortcode: parseShortcodeFor("purchase", target.shortcode),
      stage: "captured",
      orderLink: await linkBookedOrder(tx, member, memory(target.id)),
      ...(!settledOn && { created: true }),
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
  { kind, purchaseShortcode, vendor, lines, memory }: BookedOrder,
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
