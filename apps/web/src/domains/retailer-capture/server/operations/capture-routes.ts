import {
  BROWSER_COMPANION_CONFIG_VERSION,
  browserHostMatchesDomain,
  normalizeBrowserDomain,
} from "@cubby/schemas/browser-companion";
import { buildActorContext, type ActorContext } from "@cubby/schemas/context";
import {
  parseEntityId,
  parseShortcodeFor,
  userId as userIdSchema,
  type ImageShortcode,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { normalizeOrderKey } from "@cubby/schemas/purchase-order-identity";
import {
  HOUSEHOLD_TIMEZONE,
  QUIET_HOURS_END,
  QUIET_HOURS_START,
} from "@cubby/schemas/values/client-constants";
import { wholeCentToMinor } from "@cubby/schemas/values/money";
import {
  and,
  asc,
  desc,
  eq,
  ilike,
  inArray,
  isNull,
  or,
  sql,
} from "drizzle-orm";

import {
  presignStagedUpload,
  releaseUnusedBrowserUploads,
  stageBrowserUploads,
} from "~/domains/image/server/repo/image-storage";
import { upsertOutingSet } from "~/domains/outing/server/repo/outing";
import { attachProjectResources } from "~/domains/project/server/repo/tools";
import { normalizedOrderIdSql } from "~/domains/purchase-money/server/repo/order-identity-sql";
import {
  extractFromTextWorkflow,
  insertImportWorkflow,
  parseHtmlWorkflow,
} from "~/domains/recipe/server/operations/recipe-import.server";
import { recipeMetaFromColumns } from "~/domains/recipe/server/repo/meta";
import {
  findLiveRecipeByShortcode,
  findLiveRecipesBySourceUrls,
} from "~/domains/recipe/server/repo/source-url";
import { listTrackingSiteConfig } from "~/domains/shipment/server/repo/browser-carrier-target";
import { findOrCreateStoreVendor } from "~/domains/vendor/server/repo/store-vendor";
import { fetchAndAttachVendorLogo } from "~/domains/vendor/server/service/vendor-logo.service";
import { householdLocalDate } from "~/lib/household-date";
import { recordScopeKey } from "~/server/ai/fields/repo/provenance-keys";
import { aiCallOwner } from "~/server/ai/policy/call-owner";
import {
  PARCEL_REVIEW_FEATURE,
  BROWSER_PRODUCT_EXTRACTION_FEATURE,
} from "~/server/ai/policy/features";
import { valueKey } from "~/server/ai/policy/field-rules";
import { runStructuredFeature } from "~/server/ai/run-feature";
import { afterResponse, getExecutionCtx } from "~/server/cf-env";
import { db as productionDb, type Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  artist,
  outing,
  outingSet,
  outingSetArtist,
  place,
  price,
  vendor,
} from "~/server/db/schema";
import { decisionCurrentState } from "~/server/db/tables/field-provenance";
import { entityBrowserMutationCommandSchema } from "~/server/entity-kernel/contracts";
import { executeEntity } from "~/server/entity-kernel/execute";
import { singularAttachmentImageIds } from "~/server/entity-kernel/repo/singular-attachment";
import { AppError } from "~/server/errors/app-error";
import { isLockContention } from "~/server/errors/db-errors";
import {
  ledgerParty,
  project,
  purchase,
  task,
} from "~/server/generated/entity-table-definitions.gen";
import { product } from "~/server/generated/identity-storage-tables.gen";
import { recordChange } from "~/server/generic/changes/repo/change";
import { findSearchHits } from "~/server/generic/search/service/search.service";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { getAuth } from "~/server/http/auth";
import { authenticateHttpSession } from "~/server/http/http-session-cache";
import {
  createRequestContext,
  requireActor,
} from "~/server/http/request-context";
import { createLogger } from "~/server/observability/log";

import { positiveDollarPrice } from "../policy/ai-receipt-extraction";
import { handleBrowserEvidence } from "../repo/browser-evidence";
import { stageCapturedLabel } from "../repo/captured-label";
import {
  fenceGrant,
  GrantFenceError,
  isGrantLastSeenFresh,
  recordHeartbeat,
  resolveBrowserInstance,
  revokeBrowserInstance,
  touchGrant,
  withGrantFence,
  type CaptureMember,
} from "../repo/grants";
import { addToHeldReceipt, findUnreleasedHolds } from "../repo/held-receipts";
import { buildKnownIndex, knownIndexVersion } from "../repo/known-index";
import { reserveBrowserMedia } from "../repo/media-reservations";
import { readMemberPurchaseByShortcode } from "../repo/order-memory";
import { recordProductEvidence } from "../repo/product-evidence";
import {
  latestAndFilledByClip,
  productPriceState,
  sellerlessPriceFrom,
  sellerScope,
} from "../repo/product-price";
import { memberOwnsPurchase } from "../repo/purchase-scope";
import { reusedNumberHolds } from "../repo/receipt-hold";
import { resolveStoreVendor } from "../repo/store-resolver";
import { admitPurchaseGap } from "./admit-purchase-gap";
import { findOpenHold } from "./answered-holds";
import {
  claimNextBrowserCommand,
  readBrowserRunStatusForGrant,
  reportBrowserCommandResult,
  respondBrowserInterventionForGrant,
  startBrowserInvestigateFromGrant,
  startSavedPageRun,
} from "./browser-repair";
import {
  createCaptureHandlers,
  isNativeBearerCaptureRequest,
  type ActiveGrant,
} from "./capture-endpoint";
import {
  classifyBrowserClipPage,
  extractProductWithClairic,
  pickBestStagedHeroImage,
} from "./clip-ai";
import {
  ClipRefusal,
  collectSubmittedStagedMediaKeys,
  handleClip,
  type ClipPorts,
  type ClipStoreVendor,
} from "./clip-handler";
import { findProductMatch, lookupContext } from "./context-lookup";
import { fillCharges } from "./fill-charges";
import { clipPurchaseOf, readOrderMemory } from "./known-order";
import { phaseLog } from "./phase-log";
import {
  admitProductCaptureResearch,
  admitProductCaptureResume,
  readProductCaptureStatus,
  respondProductCaptureIntervention,
} from "./product-capture-research";
import {
  claimProductResearchHandoff,
  resumeProductResearchHandoff,
} from "./product-capture-research-actions";
import { addRecipeCover, queueRecipeCover } from "./recipe-cover";
import { savedOrderPage } from "./saved-order-page";
import {
  attachStagedMedia,
  attachStagedMediaBatch,
  kernelContext,
  kernelCreate,
} from "./staged-media";

const gapLog = createLogger("purchase-gap");

const actorFor = (member: CaptureMember) =>
  buildActorContext(member.userId, "api", {
    writeSource: "capture",
  });

async function saveWishlistItem(
  db: Database,
  grant: ActiveGrant,
  actor: ActorContext,
  input: {
    productShortcode: string;
    partyShortcode: string;
    note?: string;
    tags?: readonly string[];
  },
) {
  const shortcode = await withGrantFence(db, grant, (tx) =>
    kernelCreate(tx, actor, "wishlistItem", {
      productId: input.productShortcode,
      ledgerPartyId: input.partyShortcode,
      ...(input.note ? { note: input.note } : {}),
      ...(input.tags?.length ? { tags: [...input.tags] } : {}),
    }),
  );
  const [party] = await repositoryQueries(db)
    .select({ name: ledgerParty.name })
    .from(ledgerParty)
    .where(
      and(
        eq(ledgerParty.shortcode, input.partyShortcode),
        isNull(ledgerParty.deletedAt),
      ),
    )
    .limit(1);
  return { shortcode, partyName: party?.name ?? input.partyShortcode };
}

async function appendProjectNoteLink(
  tx: Database,
  actor: ActorContext,
  projectShortcode: string,
  existingNotes: string | null,
  input: {
    title: string;
    url: string;
    noteText: string | null;
    taskShortcode?: string;
  },
) {
  const currentNotes = existingNotes?.trim() ?? "";
  const taskSuffix = input.taskShortcode ? ` (${input.taskShortcode})` : "";
  const exactLinkMarker = `](${input.url})${taskSuffix}`;
  const hasExactLink = currentNotes.includes(exactLinkMarker);
  const refLine = `- [${input.title || input.url}](${input.url})${taskSuffix}${input.noteText ? ` — ${input.noteText}` : ""}`;
  if (!hasExactLink || input.noteText) {
    await executeEntity(
      kernelContext(tx, actor),
      entityBrowserMutationCommandSchema.parse({
        action: "update",
        entity: "project",
        id: projectShortcode,
        data: {
          notes: currentNotes ? `${currentNotes}\n${refLine}` : refLine,
        },
      }),
    );
  }
}

async function releaseStagedMediaBestEffort(
  db: Database,
  grant: ActiveGrant,
  keys: readonly ImageShortcode[],
  source: string,
) {
  if (!keys.length) return;
  try {
    await releaseUnusedBrowserUploads(
      db,
      {
        userId: grant.member.userId,
        ledgerPartyId: grant.member.ledgerPartyId,
        grantId: grant.grantId,
      },
      [...keys],
    );
  } catch (error) {
    gapLog.warn("Failed to release unused browser uploads", {
      source,
      grantId: grant.grantId,
      count: keys.length,
      error,
    });
  }
}

const MAX_FILLED_SELLERS = 20;

type SellerFill = Parameters<NonNullable<ClipPorts["fillSellers"]>>[0];

/** The hosts whose Prices belong to the store this clip resolved, if any. */
async function fillScope(
  db: Database,
  member: CaptureMember,
  input: SellerFill,
) {
  const scope = await sellerScope(
    db,
    member,
    input.pageUrl ?? input.sourceUrl,
    input.sourceUrl,
  );
  return scope?.vendor?.vendorId === input.vendorId
    ? { seller: scope.vendor.vendorShortcode, hosts: scope.hosts }
    : null;
}

/** The clipped Product's own Price, already saying what the page says. */
const alreadySays = (input: SellerFill) => {
  const asked = positiveDollarPrice(input.price);
  return sql<boolean>`(${eq(product.shortcode, input.productShortcode)} AND ${
    asked === null ? sql`false` : observedAt(asked)
  })`;
};

/**
 * Fill one Price's seller in its own transaction, so a clip never holds two
 * Price rows. Everything is decided under the locks: money first, which every
 * Vendor edit takes, then the key, then the row. `alreadyPriced` is what the
 * locked row says even when the fill then fails; it is undefined when the row
 * was never read. A dead grant refuses the clip.
 */
export async function fillPriceSeller(
  db: Database,
  grant: ActiveGrant,
  actor: ActorContext,
  priceShortcode: string,
  input: SellerFill,
): Promise<{ alreadyPriced?: boolean; error?: unknown }> {
  const locked: { alreadyPriced?: boolean } = {};
  try {
    await withMoneyLock(db, async (tx) => {
      await fenceGrant(tx, grant);
      const scope = await fillScope(tx, grant.member, input);
      const q = repositoryQueries(tx);
      const row = eq(price.shortcode, priceShortcode);
      // Lock first: the next read then sees any edit this waited for, such as
      // a member clearing the seller.
      await q
        .select({ id: price.id })
        .from(price)
        .where(row)
        .for("no key update");
      const [current] = await q
        .select({
          alreadyPriced: sql<boolean>`(${alreadySays(input)} AND ${or(
            isNull(price.vendorId),
            eq(price.vendorId, input.vendorId),
          )})`,
          fillable: sql<boolean>`(${sellerlessPriceFrom(scope?.hosts ?? [])})`,
        })
        .from(price)
        .innerJoin(product, eq(product.id, price.productId))
        .where(and(row, notDeleted(price)));
      locked.alreadyPriced = current?.alreadyPriced ?? false;
      if (!scope || !current?.fillable) return;
      await executeEntity(
        kernelContext(tx, actor),
        entityBrowserMutationCommandSchema.parse({
          action: "update",
          entity: "price",
          id: priceShortcode,
          data: { vendorId: scope.seller },
        }),
      );
    });
    return locked;
  } catch (error) {
    if (error instanceof GrantFenceError) throw error;
    gapLog.warn("Failed to fill a Price's seller", {
      priceShortcode,
      vendorId: input.vendorId,
      error,
    });
    return { ...locked, error };
  }
}

/** See `ClipPorts.fillSellers`. */
async function fillSellers(
  db: Database,
  grant: ActiveGrant,
  actor: ActorContext,
  input: SellerFill,
): Promise<boolean> {
  // Unlocked, so this only picks which Prices to try, and in what order.
  const scope = await fillScope(db, grant.member, input);
  if (!scope) return false;
  const own = sql<boolean>`${eq(product.shortcode, input.productShortcode)}`;
  const matches = alreadySays(input);
  const rows = await repositoryQueries(db)
    .select({ shortcode: price.shortcode, matches })
    .from(price)
    .innerJoin(product, eq(product.id, price.productId))
    .where(sellerlessPriceFrom(scope.hosts))
    .orderBy(desc(matches), desc(own), desc(price.seenOn), asc(price.id))
    .limit(MAX_FILLED_SELLERS);
  let alreadyPriced = false;
  for (const row of rows) {
    const fill = await fillPriceSeller(db, grant, actor, row.shortcode, input);
    // Unread, a Price that seemed to match might still: adding could duplicate.
    if (row.matches && fill.alreadyPriced === undefined) throw fill.error;
    alreadyPriced ||= fill.alreadyPriced ?? false;
    // The rest would wait as long; a later clip fills them.
    if (fill.error && isLockContention(fill.error)) break;
  }
  return alreadyPriced;
}

/** A real price seen for one item, never an estimate that happens to agree. */
const observedAt = (dollars: number) =>
  and(
    eq(price.estimated, false),
    eq(price.amountValue, 1),
    eq(price.amountUnit, "each"),
    eq(price.price, wholeCentToMinor(dollars)),
  );

function clipPorts(
  db: Database,
  grant: ActiveGrant,
  actor: ActorContext,
  /** Gains the photos a started Run owns, which this request must not release. */
  handedOver: Set<string>,
  fetchVendorLogo: typeof fetchAndAttachVendorLogo = fetchAndAttachVendorLogo,
): ClipPorts {
  const { member } = grant;
  const ai = (operation: string) => ({
    db,
    ...aiCallOwner(actor),
    operation,
    interactive: true,
  });
  const savePrice = async (
    tx: Database,
    productShortcode: string,
    page: { price: number; vendorId: VendorId | null; sourceUrl: string },
  ) => {
    const [seller] = page.vendorId
      ? await repositoryQueries(tx)
          .select({ shortcode: vendor.shortcode })
          .from(vendor)
          .where(and(eq(vendor.id, page.vendorId), isNull(vendor.deletedAt)))
      : [];
    await kernelCreate(tx, actor, "price", {
      productId: productShortcode,
      vendorId: seller?.shortcode ?? null,
      seenOn: householdLocalDate(),
      price: page.price,
      amount: { value: 1, unit: "each" },
      sourceUrl: page.sourceUrl,
    });
  };
  return {
    classifyPage: (clipInput) => classifyBrowserClipPage(db, clipInput),
    pickHeroMedia: ({ stagedMediaKeys, expectedTitle, kind }) =>
      pickBestStagedHeroImage({
        db,
        member,
        grantId: grant.grantId,
        stagedMediaKeys,
        expectedTitle,
        kind,
      }),
    extractProduct: async (bundle) => {
      const fromClairic = await extractProductWithClairic(db, bundle);
      if (fromClairic) return fromClairic;
      return runStructuredFeature(
        BROWSER_PRODUCT_EXTRACTION_FEATURE,
        BROWSER_PRODUCT_EXTRACTION_FEATURE.request(bundle),
        ai("browserCompanion.clipProduct"),
      );
    },
    resolveStore: async (host) => {
      const found = await resolveStoreVendor(db, member, host);
      return found.kind === "resolved"
        ? { kind: "resolved", vendor: found.vendor }
        : found;
    },
    createStore: async (store) => {
      const outcome = await withMoneyLock(db, async (tx) => {
        await fenceGrant(tx, grant);
        const result = await findOrCreateStoreVendor(tx, actor, store);
        if (!result) return null;
        const [vendorRow] = await repositoryQueries(tx)
          .select({
            shortcode: vendor.shortcode,
            name: vendor.name,
            website: vendor.website,
          })
          .from(vendor)
          .where(and(eq(vendor.id, result.id), notDeleted(vendor)))
          .limit(1);
        if (!vendorRow) return null;
        const vendorShortcode = parseShortcodeFor(
          "vendor",
          vendorRow.shortcode,
        );
        const logos = await singularAttachmentImageIds(tx, [result.id], "logo");
        const websiteHost = vendorRow.website
          ? normalizeBrowserDomain(vendorRow.website)
          : null;
        const storeHost = normalizeBrowserDomain(store.domain);
        const websiteFilled =
          websiteHost !== null &&
          storeHost !== null &&
          browserHostMatchesDomain(storeHost, websiteHost);
        const shouldFetchLogo =
          !logos.has(result.id) &&
          vendorRow.website !== null &&
          (result.created || websiteFilled);
        const resolved = await resolveStoreVendor(tx, member, store.domain);
        const clipVendor: ClipStoreVendor =
          resolved.kind === "resolved"
            ? resolved.vendor
            : {
                vendorId: result.id,
                vendorShortcode,
                vendorName: vendorRow.name,
                domains: [store.domain],
                vendorIds: [result.id],
              };
        return {
          vendor: { ...clipVendor, created: result.created },
          vendorShortcode,
          shouldFetchLogo,
        };
      });
      if (!outcome) return null;
      if (outcome.shouldFetchLogo) {
        await afterResponse(async () => {
          try {
            await fetchVendorLogo(db, outcome.vendorShortcode, actor, {
              beforeWrite: (tx) => fenceGrant(tx, grant),
              skipIfPresent: true,
            });
          } catch (error) {
            if (error instanceof GrantFenceError) return;
            gapLog.warn("Failed to fetch logo for clipped store vendor", {
              vendorShortcode: outcome.vendorShortcode,
              error,
            });
          }
        });
      }
      return outcome.vendor;
    },
    orderMemory: (input) => readOrderMemory(db, member, input),
    startOrderRun: async ({ clip, ...saved }) => {
      const { runShortcode, photos } = await startSavedPageRun(db, grant, {
        page: "order",
        ...saved,
        ...(clip.intent === "enrich" && { enrichOnly: true as const }),
        observation: await savedOrderPage(clip),
      });
      for (const photo of photos) handedOver.add(photo);
      return runShortcode;
    },
    findHold: async ({ vendorIds, orderId, orderedAt, aliases, reasons }) => {
      const holds = await findUnreleasedHolds(db, member, {
        vendorIds,
        externalKey: null,
        orderId,
        aliases,
        exceptIds: await reusedNumberHolds(
          db,
          member.ledgerPartyId,
          vendorIds,
          { orderId, orderedAt },
        ),
      });
      const held = await findOpenHold(db, member, vendorIds, holds);
      if (held)
        await withMoneyLock(db, async (tx) => {
          await fenceGrant(tx, grant);
          await addToHeldReceipt(tx, member, held.id, reasons, aliases);
        });
      return held !== null;
    },
    readPurchase: async (shortcode) =>
      clipPurchaseOf(
        await readMemberPurchaseByShortcode(db, member, shortcode),
      ),
    findProduct: async ({
      url,
      canonicalUrl,
      identifiers,
      title,
      vendorIds,
      exactVendorIds,
    }) => {
      const found = await findProductMatch(
        db,
        member,
        {
          url,
          ...(canonicalUrl ? { canonicalUrl } : {}),
          identifiers: identifiers.slice(0, 10),
          ...(title ? { title } : {}),
        },
        { vendorIds, exactVendorIds },
      );
      return found.kind === "none"
        ? null
        : found.kind === "ambiguous"
          ? { kind: "ambiguous" as const }
          : { shortcode: found.shortcode, name: found.name };
    },
    createProduct: async (input) => {
      const createOnce = (withBrand: boolean) =>
        withGrantFence(db, grant, async (tx) => {
          const created = await kernelCreate(tx, actor, "product", {
            name: input.name,
            ...(withBrand && input.brandId ? { brandId: input.brandId } : {}),
            ...(input.asin
              ? {
                  externalIds: [
                    { source: "amazon", kind: "asin", externalId: input.asin },
                  ],
                }
              : {}),
            notes: `Clipped from ${input.sourceUrl}`,
          });
          const rounded = positiveDollarPrice(input.price);
          if (rounded !== null)
            await savePrice(tx, created, { ...input, price: rounded });
          return created;
        });
      let shortcode: string;
      try {
        shortcode = await createOnce(true);
      } catch (error) {
        if (
          input.brandId &&
          error instanceof AppError &&
          error.reason === "PRODUCT_ALREADY_EXISTS"
        ) {
          shortcode = await createOnce(false);
        } else {
          throw error;
        }
      }
      return { shortcode, name: input.name };
    },
    // A Product update takes the money lock, which every path takes before the grant.
    setProductBrand: ({ productShortcode, brandId }) =>
      withMoneyLock(db, async (tx) => {
        await fenceGrant(tx, grant);
        const [row] = await repositoryQueries(tx)
          .select({ id: product.id, brandId: product.brandId })
          .from(product)
          .where(
            and(eq(product.shortcode, productShortcode), notDeleted(product)),
          )
          .limit(1);
        if (!row || row.brandId !== null) return false;
        const brandVendorId = await resolveLiveShortcode(tx, brandId, "vendor");
        if (!brandVendorId) return false;
        const decisions = await repositoryQueries(tx)
          .select({
            channel: decisionCurrentState.channel,
            kind: decisionCurrentState.kind,
            value: decisionCurrentState.value,
          })
          .from(decisionCurrentState)
          .where(
            and(
              eq(
                decisionCurrentState.subject,
                recordScopeKey("product", row.id),
              ),
              eq(decisionCurrentState.field, "brandId"),
              inArray(decisionCurrentState.channel, ["assignment", "veto"]),
            ),
          );
        const refused = decisions.some(
          (entry) =>
            (entry.channel === "assignment" && entry.kind !== "release") ||
            (entry.channel === "veto" &&
              entry.kind === "veto" &&
              valueKey(entry.value) === brandVendorId),
        );
        if (refused) return false;
        await executeEntity(
          kernelContext(tx, actor),
          entityBrowserMutationCommandSchema.parse({
            action: "update",
            entity: "product",
            id: productShortcode,
            data: { brandId },
          }),
        );
        return true;
      }),
    fillSellers: (input) => fillSellers(db, grant, actor, input),
    recordProductPrice: ({ productShortcode, price: asked, ...page }) =>
      withGrantFence(db, grant, async (tx) => {
        const id = await resolveLiveShortcode(tx, productShortcode, "product");
        if (!id) return "unchanged";
        const productId = parseEntityId("product", id);
        const state = await productPriceState(tx, productId);
        if (state === "service") return "unchanged";
        const rounded = positiveDollarPrice(asked);
        if (rounded === null)
          return state === "missing" ? "missing" : "unchanged";
        const [seen] = await repositoryQueries(tx)
          .select({ id: price.id })
          .from(price)
          .where(
            and(
              eq(price.productId, productId),
              page.vendorId
                ? and(
                    eq(price.vendorId, page.vendorId),
                    or(
                      eq(price.seenOn, householdLocalDate()),
                      latestAndFilledByClip(page.vendorId),
                    ),
                  )
                : and(
                    isNull(price.vendorId),
                    inArray(price.sourceUrl, [
                      page.sourceUrl,
                      page.pageUrl ?? page.sourceUrl,
                    ]),
                  ),
              observedAt(rounded),
              notDeleted(price),
            ),
          )
          .limit(1);
        if (seen) return "unchanged";
        await savePrice(tx, productShortcode, { ...page, price: rounded });
        return "added";
      }),
    saveToWishlist: (input) => saveWishlistItem(db, grant, actor, input),
    reviewProductLabel: (shortcode, jsonLd) =>
      stageCapturedLabel(db, shortcode, jsonLd, (tx) => fenceGrant(tx, grant)),
    recordProductEvidence: async ({ vendorId, productShortcode, url, sku }) =>
      withGrantFence(db, grant, async (tx) => {
        const [row] = await repositoryQueries(tx)
          .select({ id: product.id })
          .from(product)
          .where(
            and(
              eq(product.shortcode, productShortcode),
              isNull(product.deletedAt),
            ),
          )
          .limit(1);
        if (!row) return false;
        return recordProductEvidence(tx, member, {
          vendorId,
          productId: parseEntityId("product", row.id),
          url,
          sku,
        });
      }),
    findRecipeByUrl: (urls) => findLiveRecipesBySourceUrls(db, urls),
    findRecipeByShortcode: (shortcode) =>
      findLiveRecipeByShortcode(db, shortcode),
    recordRecipeSourceUrl: ({ recipeShortcode, url }) =>
      withGrantFence(db, grant, async (tx) => {
        const existing = await findLiveRecipeByShortcode(tx, recipeShortcode);
        if (!existing) return false;
        await executeEntity(
          kernelContext(tx, actor),
          entityBrowserMutationCommandSchema.parse({
            action: "update",
            entity: "recipe",
            id: recipeShortcode,
            data: {
              meta: recipeMetaFromColumns(existing.metaColumns, url),
            },
          }),
        );
        return true;
      }),
    importRecipe: async ({ html, text, url, hasStagedImages }) => {
      const operation = requireActor(
        await createRequestContext({
          headers: new Headers(),
          actor: {
            userId: member.userId,
            sessionId: null,
            channel: "api",
            writeSource: actor.writeSource,
          },
        }),
      );
      const parsed = html
        ? await parseHtmlWorkflow(operation, { html, url })
        : await extractFromTextWorkflow(operation, { text: text ?? "", url });
      // When Chrome already staged the recipe's photos from the member's
      // browser, skip the redundant server-side URL fetch (which sites with
      // bot protection block) so `clipRecipe` attaches the staged uploads.
      const toImport = hasStagedImages
        ? { ...parsed, image: undefined }
        : parsed;
      const saved = await insertImportWorkflow(operation, toImport, undefined, {
        beforeWrite: (tx) => fenceGrant(tx, grant),
      });
      return { shortcode: saved.id, title: parsed.meta.title };
    },
    queueRecipeCover: (input) => queueRecipeCover(grant, input),
    addRecipeCover: (input) => addRecipeCover(db, grant, input, "popup"),
    saveOuting: ({ extracted }) =>
      withGrantFence(db, grant, async (tx) => {
        const q = repositoryQueries(tx);
        const [existing] = await q
          .select({
            id: outing.id,
            shortcode: outing.shortcode,
            name: outing.name,
          })
          .from(outing)
          .where(
            and(
              notDeleted(outing),
              eq(outing.startDate, extracted.startDate),
              sql`lower(${outing.name}) = lower(${extracted.name})`,
            ),
          )
          .limit(1);

        let outingShortcode: string;
        let outingUuid: typeof outing.$inferSelect.id;
        let outingTitle: string;
        let stage: "created" | "updated";

        if (existing) {
          outingShortcode = existing.shortcode;
          outingUuid = existing.id;
          outingTitle = existing.name;
          stage = "updated";
        } else {
          let placeShortcode: string | undefined;
          if (extracted.placeName) {
            const [matchedPlace] = await q
              .select({ shortcode: place.shortcode })
              .from(place)
              .where(
                and(
                  notDeleted(place),
                  sql`lower(${place.name}) = lower(${extracted.placeName})`,
                ),
              )
              .limit(1);
            if (matchedPlace) {
              placeShortcode = matchedPlace.shortcode;
            } else {
              placeShortcode = await kernelCreate(tx, actor, "place", {
                name: extracted.placeName,
                kind: "venue",
                ...(extracted.city ? { city: extracted.city } : {}),
                ...(extracted.region ? { region: extracted.region } : {}),
                ...(extracted.country ? { country: extracted.country } : {}),
              });
            }
          }
          outingShortcode = await kernelCreate(tx, actor, "outing", {
            name: extracted.name,
            kind: extracted.kind,
            startDate: extracted.startDate,
            ...(extracted.endDate ? { endDate: extracted.endDate } : {}),
            ...(placeShortcode ? { placeId: placeShortcode } : {}),
          });
          const [createdRow] = await q
            .select({ id: outing.id, name: outing.name })
            .from(outing)
            .where(eq(outing.shortcode, outingShortcode))
            .limit(1);
          if (!createdRow) {
            throw new ClipRefusal("conflict", "Created outing not found.");
          }
          outingUuid = createdRow.id;
          outingTitle = createdRow.name;
          stage = "created";
        }

        let addedSets = 0;
        if (extracted.performers.length > 0) {
          const existingSets = await q
            .select({
              setId: outingSet.id,
              sortOrder: outingSet.sortOrder,
              artistId: outingSetArtist.artistId,
            })
            .from(outingSet)
            .leftJoin(
              outingSetArtist,
              eq(outingSetArtist.outingSetId, outingSet.id),
            )
            .where(
              and(eq(outingSet.outingId, outingUuid), notDeleted(outingSet)),
            );
          const existingArtistIds = new Set(
            existingSets
              .map((row) => row.artistId)
              .filter((id): id is NonNullable<typeof id> => id !== null),
          );
          let nextOrder =
            existingSets.reduce(
              (max, row) => Math.max(max, row.sortOrder),
              -1,
            ) + 1;
          const lowerPerformers = extracted.performers.map((name) =>
            name.toLowerCase(),
          );
          const matchedArtists = await q
            .select({
              id: artist.id,
              shortcode: artist.shortcode,
              name: artist.name,
            })
            .from(artist)
            .where(
              and(
                notDeleted(artist),
                inArray(sql`lower(${artist.name})`, lowerPerformers),
              ),
            );
          const artistByLower = new Map(
            matchedArtists.map((row) => [row.name.toLowerCase(), row]),
          );
          for (const performerName of extracted.performers) {
            let entry = artistByLower.get(performerName.toLowerCase());
            if (!entry) {
              const shortcode = await kernelCreate(tx, actor, "artist", {
                name: performerName,
              });
              const [created] = await q
                .select({
                  id: artist.id,
                  shortcode: artist.shortcode,
                  name: artist.name,
                })
                .from(artist)
                .where(eq(artist.shortcode, shortcode))
                .limit(1);
              if (!created)
                throw new ClipRefusal("conflict", "Created artist not found.");
              entry = created;
              artistByLower.set(performerName.toLowerCase(), entry);
            }
            if (existingArtistIds.has(entry.id)) continue;
            existingArtistIds.add(entry.id);
            await upsertOutingSet(
              tx,
              {
                outingId: parseShortcodeFor("outing", outingShortcode),
                set: {
                  date: extracted.startDate,
                  sortOrder: nextOrder++,
                  setType: extracted.kind === "comedy" ? "comedy" : "live",
                  artists: [
                    {
                      artistId: parseShortcodeFor("artist", entry.shortcode),
                      position: 0,
                    },
                  ],
                },
              },
              actor,
            );
            addedSets++;
          }
        }

        return {
          stage,
          shortcode: outingShortcode,
          title: outingTitle,
          deduped: stage === "updated" && addedSets === 0,
        };
      }),
    attachStaged: (input) => attachStagedMedia(db, grant, actor, input),
  };
}

type CaptureDeps = Parameters<typeof createCaptureHandlers>[0];

/**
 * The model reads a clip makes, replaceable so tests drive the server path
 * without a model call; production always passes none.
 */
type ClipReaders = Partial<
  Pick<ClipPorts, "classifyPage" | "pickHeroMedia" | "extractProduct">
>;

const sessionDataCookieName =
  /^(?:__Secure-)?better-auth\.session_data(?:\.\d+)?$/u;

export function captureDepsForDatabase(
  db: Database,
  readers: ClipReaders = {},
  options: {
    authenticateSession?: CaptureDeps["authenticateSession"];
    fetchVendorLogo?: typeof fetchAndAttachVendorLogo;
  } = {},
): CaptureDeps {
  const resolvedLastSeen = new Map<string, Date | null>();
  const rememberLastSeen = (grantId: string, lastSeenAt: Date | null) => {
    resolvedLastSeen.delete(grantId);
    resolvedLastSeen.set(grantId, lastSeenAt);
    if (resolvedLastSeen.size > 500) {
      const oldest = resolvedLastSeen.keys().next().value;
      if (oldest !== undefined) resolvedLastSeen.delete(oldest);
    }
  };

  return {
    authenticateSession:
      options.authenticateSession ??
      (async (request, { fresh }) => {
        const headers = new Headers(request.headers);
        if (isNativeBearerCaptureRequest(request)) {
          // Native Safari extension proxy authenticates solely via Cubby.app's
          // Better Auth bearer token; never inherit ambient cookies alongside it.
          headers.delete("cookie");
        } else {
          // Browser capture routes authenticate exclusively via Better Auth's
          // session cookie — strip any foreign Authorization header so bearer
          // tokens cannot bypass cookie-session semantics here.
          headers.delete("authorization");
        }
        const auth = getAuth();
        const result = await authenticateHttpSession({
          headers,
          getSession: (opts) => auth.api.getSession(opts),
          fresh,
        });
        const session = result.response;
        if (!session) return null;
        const setCookies = result.headers.getSetCookie().filter((cookie) => {
          const sep = cookie.indexOf("=");
          return (
            sep > 0 && sessionDataCookieName.test(cookie.slice(0, sep).trim())
          );
        });
        return {
          userId: userIdSchema.parse(session.user.id),
          ...(setCookies.length > 0 ? { setCookies } : {}),
        };
      }),
    resolveInstance: async (uid, installationId, opts) => {
      const lookup = await resolveBrowserInstance(
        db,
        uid,
        installationId,
        opts,
      );
      if (lookup.kind === "active") {
        rememberLastSeen(lookup.grant.id, lookup.grant.lastSeenAt);
      }
      return lookup;
    },
    revokeInstance: (uid, installationId) =>
      revokeBrowserInstance(db, uid, installationId),

    config: async (grant) => {
      const knownLastSeen = resolvedLastSeen.get(grant.grantId);
      const needsTouch =
        knownLastSeen === undefined || !isGrantLastSeenFresh(knownLastSeen);
      const [version, trackingSiteConfig] = await Promise.all([
        knownIndexVersion(db, grant.member),
        listTrackingSiteConfig(db),
      ]);
      if (needsTouch) {
        await afterResponse(async () => {
          try {
            const updated = await withGrantFence(db, grant, (tx) =>
              touchGrant(tx, grant.grantId),
            );
            if (updated) rememberLastSeen(grant.grantId, new Date());
          } catch (error) {
            if (error instanceof GrantFenceError) return;
            gapLog.warn("grant touch failed", { error });
          }
        });
      }
      return {
        version: BROWSER_COMPANION_CONFIG_VERSION,
        labelReview: true as const,
        member: { name: grant.memberName },
        grant: { id: grant.grantId, deviceLabel: grant.deviceLabel },
        knownIndex: {
          version,
          build: () => buildKnownIndex(db, grant.member),
        },
        quietHours: {
          timeZone: HOUSEHOLD_TIMEZONE,
          startHour: QUIET_HOURS_START,
          endHour: QUIET_HOURS_END,
        },
        trackingSites: trackingSiteConfig.trackingSites,
        automaticSetup: {
          trackingOrigins: trackingSiteConfig.automaticTrackingOrigins,
        },
      };
    },
    heartbeat: (grant, input) =>
      withGrantFence(db, grant, (tx) =>
        recordHeartbeat(tx, grant.grantId, input),
      ),
    mediaUpload: async (grant, input) => {
      // Every staged row is created and reserved under the live key's fence,
      // so a revoked key leaves no pending upload behind; the staged row is
      // this key's alone (a clip attaches it only through the same member
      // and browser, once). URLs are presigned only after that commits.
      const staged = await withGrantFence(db, grant, async (tx) => {
        const rows = await stageBrowserUploads(tx, input.files);
        await reserveBrowserMedia(tx, grant, rows);
        return rows;
      });
      return {
        uploads: await Promise.all(
          staged.map(async (row) => ({
            stagedMediaKey: row.imageId,
            uploadUrl: await presignStagedUpload(row),
            contentType: row.contentType,
          })),
        ),
      };
    },
    clip: async (grant, input) => {
      const timing = phaseLog("clip");
      const actor = actorFor(grant.member);
      const handedOver = new Set<string>();
      try {
        return await handleClip(
          timing.timed({
            ...clipPorts(db, grant, actor, handedOver, options.fetchVendorLogo),
            ...readers,
          }),
          input,
        );
      } finally {
        const submitted = collectSubmittedStagedMediaKeys(input).filter(
          (key) => !handedOver.has(key),
        );
        await releaseStagedMediaBestEffort(db, grant, submitted, "clip");
        timing.done({ destination: input.destination });
      }
    },
    context: (grant, input) => lookupContext(db, grant.member, input),
    investigate: (grant, input) =>
      startBrowserInvestigateFromGrant(db, grant, input),
    runStatus: async (grant, shortcode) =>
      (await readProductCaptureStatus(db, grant, shortcode)) ??
      readBrowserRunStatusForGrant(db, grant, shortcode),
    runIntervention: async (grant, shortcode, input, chrome) =>
      (await respondProductCaptureIntervention(
        db,
        grant,
        shortcode,
        input,
        chrome,
      )) ?? respondBrowserInterventionForGrant(db, grant, shortcode, input),
    claimResearchHandoff: (grant) => claimProductResearchHandoff(db, grant),
    resumeResearchHandoff: (grant, id, url) =>
      resumeProductResearchHandoff(db, grant, id, url),
    search: async (grant, input) => {
      const pattern = `%${input.query.replace(/[%_\\]/gu, "\\$&")}%`;
      const trimmedQuery = input.query.trim();
      const queryOrderKey = normalizeOrderKey(input.query);
      const exactOrder = queryOrderKey
        ? sql`${normalizedOrderIdSql(purchase.orderId)} = ${queryOrderKey}`
        : sql`false`;
      const requestedKinds = input.kinds ?? [
        "product",
        "recipe",
        "project",
        "task",
        "location",
        "purchase",
      ];
      const searchEntityKinds = requestedKinds.filter(
        (k): k is "product" | "recipe" | "project" | "task" | "location" =>
          k !== "purchase",
      );
      const includePurchases = requestedKinds.includes("purchase");
      const [householdHits, ownedPurchases] = await Promise.all([
        searchEntityKinds.length > 0
          ? findSearchHits(db, {
              query: input.query,
              limit: input.limit,
              entityKinds: searchEntityKinds,
            })
          : Promise.resolve([]),
        includePurchases
          ? repositoryQueries(db)
              .select({
                shortcode: purchase.shortcode,
                displayLabel: purchase.displayLabel,
                orderId: purchase.orderId,
                date: purchase.date,
              })
              .from(purchase)
              .where(
                and(
                  isNull(purchase.deletedAt),
                  memberOwnsPurchase(grant.member),
                  or(
                    ilike(purchase.displayLabel, pattern),
                    ilike(purchase.shortcode, pattern),
                    ilike(purchase.orderId, pattern),
                    exactOrder,
                  ),
                ),
              )
              .orderBy(
                desc(sql`CASE WHEN upper(${purchase.shortcode}) = upper(${trimmedQuery})
                  OR ${exactOrder} THEN 1 ELSE 0 END`),
                desc(purchase.date),
                purchase.id,
              )
              .limit(input.limit)
          : Promise.resolve([]),
      ]);
      const qUpper = trimmedQuery.toUpperCase();
      const purchaseHits = ownedPurchases.map((row) => ({
        exact:
          row.shortcode.toUpperCase() === qUpper ||
          (queryOrderKey !== "" &&
            row.orderId !== null &&
            normalizeOrderKey(row.orderId) === queryOrderKey),
        hit: {
          kind: "purchase",
          shortcode: row.shortcode,
          title: row.displayLabel || row.shortcode,
          subtitle:
            [row.orderId ? `Order ${row.orderId}` : null, row.date]
              .filter(Boolean)
              .join(" · ") || null,
          url: `/${row.shortcode}`,
        },
      }));
      const otherHits = householdHits.map((hit) => ({
        kind: hit.entityKind,
        shortcode: hit.id,
        title: hit.title,
        subtitle: hit.subtitle ?? null,
        url: `/${hit.id}`,
      }));
      // Put exact shortcode/order matches from the member's own Purchases first,
      // followed by household catalog/recipe/project hits up to `input.limit`.
      const exactPurchases = purchaseHits
        .filter(({ exact }) => exact)
        .map(({ hit }) => hit);
      const otherPurchases = purchaseHits
        .filter(({ exact }) => !exact)
        .map(({ hit }) => hit);
      return {
        results: [...exactPurchases, ...otherHits, ...otherPurchases].slice(
          0,
          input.limit,
        ),
      };
    },
    quickAction: async (grant, input) => {
      const actor = actorFor(grant.member);
      if (input.action === "fill_charges") {
        const timing = phaseLog("fill charges");
        const work = fillCharges(db, grant, input, timing).finally(() =>
          timing.done({
            page: String(input.after?.page ?? 1),
            ...(input.stopped && { stopped: input.stopped }),
          }),
        );
        // iOS can close the popup, and with it this request, at any time.
        getExecutionCtx()?.waitUntil(Promise.allSettled([work]));
        return work;
      }
      if (input.action === "save_product_to_wishlist") {
        const { shortcode: wishlistShortcode, partyName } =
          await saveWishlistItem(db, grant, actor, {
            productShortcode: input.productShortcode,
            partyShortcode: input.ledgerPartyId,
            ...(input.note ? { note: input.note } : {}),
          });
        return {
          ok: true,
          summary: `Saved to ${partyName} wishlist`,
          entityUrl: `/wishlist/${wishlistShortcode}`,
        };
      }
      const host = normalizeBrowserDomain(input.url);
      if (!host) {
        throw new ClipRefusal(
          "domain_denied",
          "Cubby cannot read this page's address.",
        );
      }
      const safeTitle = input.title
        .replace(/[\r\n[\]]+/gu, " ")
        .trim()
        .slice(0, 200);
      const noteText = input.note?.replace(/[\r\n]+/gu, " ").trim() || null;
      const stagedKeys = input.stagedMediaKeys ?? [];
      const writeWithAttachments = <T>(work: (tx: Database) => Promise<T>) =>
        attachStagedMediaBatch(
          db,
          grant,
          actor,
          stagedKeys.map((uploadId) => ({
            entityKind: input.target.kind,
            entityId: input.target.shortcode,
            uploadId,
            sourcePageUrl: input.url,
          })),
          work,
        );
      try {
        if (input.target.kind === "project") {
          const projectShortcode = input.target.shortcode;
          let linkedTool = false;
          const { outcome: summaryLabel, attachedMedia } =
            await writeWithAttachments(async (tx) => {
              const [proj] = await repositoryQueries(tx)
                .select({
                  id: project.id,
                  name: project.name,
                  notes: project.notes,
                })
                .from(project)
                .where(
                  and(
                    eq(project.shortcode, projectShortcode),
                    isNull(project.deletedAt),
                  ),
                )
                .for("no key update")
                .limit(1);
              if (!proj) {
                throw new ClipRefusal(
                  "not_found",
                  `Project ${projectShortcode} was not found.`,
                );
              }
              await appendProjectNoteLink(
                tx,
                actor,
                projectShortcode,
                proj.notes,
                {
                  title: safeTitle,
                  url: input.url,
                  noteText,
                },
              );
              if (input.productShortcode) {
                const prodId = await resolveLiveShortcode(
                  tx,
                  input.productShortcode,
                  "product",
                );
                if (prodId) {
                  try {
                    await attachProjectResources(
                      tx,
                      proj.id,
                      [parseEntityId("product", prodId)],
                      actor,
                    );
                    linkedTool = true;
                  } catch (error) {
                    if (
                      !(error instanceof AppError) ||
                      error.reason !== "PRODUCT_CATEGORY_INELIGIBLE"
                    )
                      throw error;
                  }
                }
              }
              await recordChange(tx, {
                kind: "source",
                categories: ["project"],
              });
              return proj.name;
            });
          const extras = [
            attachedMedia.length > 0
              ? `${attachedMedia.length} file${attachedMedia.length === 1 ? "" : "s"} attached`
              : null,
            linkedTool ? "tool linked" : null,
          ].filter(Boolean);
          return {
            ok: true as const,
            summary:
              extras.length > 0
                ? `Saved to ${summaryLabel} (${extras.join(" · ")})`
                : `Saved link to ${summaryLabel}`,
            entityUrl: `/${projectShortcode}`,
          };
        }

        // Task target: attach staged media, link subjectProductId when empty,
        // and append the page link to the owning Project's notes when present.
        const taskShortcode = input.target.shortcode;
        const { outcome, attachedMedia } = await writeWithAttachments(
          async (tx) => {
            const [tRow] = await repositoryQueries(tx)
              .select({
                name: task.name,
                projectId: task.projectId,
                subjectProductId: task.subjectProductId,
              })
              .from(task)
              .where(
                and(eq(task.shortcode, taskShortcode), isNull(task.deletedAt)),
              )
              .for("no key update")
              .limit(1);
            if (!tRow) {
              throw new ClipRefusal(
                "not_found",
                `Task ${taskShortcode} was not found.`,
              );
            }
            let linkedProduct = false;
            if (input.productShortcode && !tRow.subjectProductId) {
              const prodId = await resolveLiveShortcode(
                tx,
                input.productShortcode,
                "product",
              );
              if (prodId) {
                await executeEntity(
                  kernelContext(tx, actor),
                  entityBrowserMutationCommandSchema.parse({
                    action: "update",
                    entity: "task",
                    id: taskShortcode,
                    data: { subjectProductId: input.productShortcode },
                  }),
                );
                linkedProduct = true;
              }
            }
            let notedOnProject = false;
            if (tRow.projectId) {
              const [proj] = await repositoryQueries(tx)
                .select({
                  shortcode: project.shortcode,
                  notes: project.notes,
                })
                .from(project)
                .where(
                  and(
                    eq(project.id, tRow.projectId),
                    isNull(project.deletedAt),
                  ),
                )
                .for("no key update")
                .limit(1);
              if (proj) {
                await appendProjectNoteLink(
                  tx,
                  actor,
                  proj.shortcode,
                  proj.notes,
                  {
                    title: safeTitle,
                    url: input.url,
                    noteText,
                    taskShortcode,
                  },
                );
                notedOnProject = true;
              }
            }
            if (!notedOnProject && noteText) {
              throw new ClipRefusal(
                "invalid_payload",
                "This standalone Task has no Project notes to save your note — pick a Project instead.",
              );
            }
            if (stagedKeys.length === 0 && !linkedProduct && !notedOnProject) {
              throw new ClipRefusal(
                "invalid_payload",
                "This standalone Task has no Project notes — pick a Project, attach a file, or link a Product.",
              );
            }
            await recordChange(tx, { kind: "source", categories: ["task"] });
            return {
              name: tRow.name,
              linkedProduct,
              notedOnProject,
            };
          },
        );
        const parts = [
          attachedMedia.length > 0
            ? `${attachedMedia.length} file${attachedMedia.length === 1 ? "" : "s"}`
            : null,
          outcome.linkedProduct ? "Product linked" : null,
          outcome.notedOnProject
            ? "link noted on Project"
            : "page URL not saved (Task has no Project)",
        ].filter(Boolean);
        return {
          ok: true as const,
          summary: `Saved to ${outcome.name}${parts.length ? ` (${parts.join(" · ")})` : ""}`,
          entityUrl: `/${taskShortcode}`,
        };
      } finally {
        await releaseStagedMediaBestEffort(
          db,
          grant,
          stagedKeys,
          "quick_action",
        );
      }
    },
    browserEvidence: (grant, request) =>
      handleBrowserEvidence(
        db,
        grant,
        request,
        undefined,
        async (id, number, excerpt) =>
          runStructuredFeature(
            PARCEL_REVIEW_FEATURE,
            PARCEL_REVIEW_FEATURE.request(number, excerpt),
            {
              db,
              runId: parseEntityId("run", id),
              operation: "parcel-review",
              funding: "subscription",
              ownAsk: true,
              applicationCache: false,
            },
          ),
      ),
    claimAgentCommand: (grant, skipImages, productResearch) =>
      claimNextBrowserCommand(
        db,
        grant,
        undefined,
        skipImages,
        productResearch,
      ),
    admitResearchResume: (grant) =>
      admitProductCaptureResume(db, grant).then(Boolean),
    admitPurchaseGap: async (grant, productResearch, cursor) => {
      const scan: Parameters<typeof admitProductCaptureResearch>[3] = {
        after: cursor ? parseEntityId("run", cursor) : null,
      };
      try {
        let purchaseGap: ReturnType<typeof admitPurchaseGap> | undefined;
        const admitGap = () => (purchaseGap ??= admitPurchaseGap(db, grant));
        const admitted =
          productResearch &&
          (await admitProductCaptureResearch(
            db,
            grant,
            undefined,
            scan,
            admitGap,
          ));
        if (!admitted) await admitGap();
      } catch (error) {
        gapLog.warn("admission failed", { error });
      }
      return scan.next;
    },
    reportAgentCommand: (grant, commandId, input) =>
      reportBrowserCommandResult(db, grant, commandId, input),
  };
}

export function captureForDatabase(
  db: Database,
  options?: { authenticateSession?: CaptureDeps["authenticateSession"] },
) {
  return createCaptureHandlers(captureDepsForDatabase(db, {}, options));
}

export const captureHandlers = captureForDatabase(productionDb);
