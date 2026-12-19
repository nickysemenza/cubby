import {
  BROWSER_COMPANION_CONFIG_VERSION,
  BROWSER_MEDIA_CONTENT_TYPES,
  BROWSER_MEDIA_MAX_BYTES,
  isDeniedBrowserHost,
  normalizeBrowserDomain,
  type BrowserClipInput,
} from "@cubby/schemas/browser-companion";
import { buildActorContext, type ActorContext } from "@cubby/schemas/context";
import {
  parseEntityId,
  parseEntityRef,
  parseShortcodeFor,
  userId as userIdSchema,
  type ImageShortcode,
} from "@cubby/schemas/identifiers";
import {
  HOUSEHOLD_TIMEZONE,
  QUIET_HOURS_END,
  QUIET_HOURS_START,
} from "@cubby/schemas/values/client-constants";
import { and, desc, eq, ilike, inArray, isNull, or, sql } from "drizzle-orm";

import {
  bindStagedImageUpload,
  linkBoundImageUpload,
  presignStagedUpload,
  releaseBoundImageUpload,
  releaseUnusedBrowserUploads,
  stageBrowserUpload,
} from "~/domains/image/server/repo/image-storage";
import {
  addRecipeToMeal,
  createMealWithEntityId,
} from "~/domains/meal/server/repo/crud";
import { upsertOutingSet } from "~/domains/outing/server/repo/outing";
import { attachProjectResources } from "~/domains/project/server/repo/tools";
import { ingestRetailerCapture } from "~/domains/purchase-import/server/operations/ingest-retailer-capture";
import { normalizeOrderKey } from "~/domains/purchase-money/server/repo/order-identity";
import { loadSiblingVendorIds } from "~/domains/purchase-money/server/repo/sibling-vendors";
import { sourceOrderKey } from "~/domains/purchase-money/server/repo/source-order-key";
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
import { householdLocalDate } from "~/lib/household-date";
import { aiCallOwner } from "~/server/ai/policy/call-owner";
import {
  PARCEL_REVIEW_FEATURE,
  BROWSER_ORDER_EXTRACTION_FEATURE,
  BROWSER_PRODUCT_EXTRACTION_FEATURE,
} from "~/server/ai/policy/features";
import { runStructuredFeature } from "~/server/ai/run-feature";
import { deleteStoredObjects } from "~/server/clients/s3";
import { db as productionDb, type Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  artist,
  expense,
  outing,
  outingSet,
  outingSetArtist,
  place,
} from "~/server/db/schema";
import { entityBrowserMutationCommandSchema } from "~/server/entity-kernel/contracts";
import { executeEntity } from "~/server/entity-kernel/execute";
import { productHasDisplayableImageSql } from "~/server/entity-kernel/repo/image-media-sql";
import {
  ledgerParty,
  meal,
  project,
  purchase,
  recipe,
  task,
} from "~/server/generated/entity-table-definitions.gen";
import { product } from "~/server/generated/identity-storage-tables.gen";
import {
  computeChanges,
  logAuditEntry,
} from "~/server/generic/audit-log/repo/audit-log";
import { recordChange } from "~/server/generic/changes/repo/change";
import { setEntityCoverPreference } from "~/server/generic/entity-links/repo/entity-media";
import { findSearchHits } from "~/server/generic/search/service/search.service";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { getAuth } from "~/server/http/auth";
import { authenticateHttpSession } from "~/server/http/http-session-cache";
import {
  buildCrudServices,
  createRequestContext,
  requireActor,
} from "~/server/http/request-context";

import { captureInputFromExtraction } from "../policy/ai-receipt-extraction";
import { effectiveDeniedDomains } from "../policy/browser-policy";
import {
  matchesProductTitles,
  titleEvidenceTokenSet,
} from "../policy/repair-title-proof";
import { handleBrowserEvidence } from "../repo/browser-evidence";
import { stageCapturedLabel } from "../repo/captured-label";
import {
  fenceGrant,
  lockCapture,
  memberAccounts,
  orderAccountConflict,
  recordGrantCapture,
  recordHeartbeat,
  resolveBrowserInstance,
  revokeBrowserInstance,
  touchGrant,
  toBinding,
  withGrantFence,
  type CaptureMember,
} from "../repo/grants";
import {
  findUnreleasedHold,
  mergeHeldReceiptAliases,
} from "../repo/held-receipts";
import { buildKnownIndex } from "../repo/known-index";
import {
  consumeMediaReservation,
  readMediaReservation,
  reserveBrowserMedia,
} from "../repo/media-reservations";
import {
  findMemberPurchasesByOrder,
  heldOrderKeys,
  locatorsByKey,
  locatorsByUrl,
  orderMemoryKey,
  readMemberPurchase,
  readMemberPurchaseByShortcode,
  recordOrderMemory,
  type KnownPurchase,
} from "../repo/order-memory";
import {
  recordProductEvidence,
  listingSkuConflict,
} from "../repo/product-evidence";
import { captureProductExpectedSql } from "../repo/product-link-policy";
import { memberOwnsPurchase } from "../repo/purchase-scope";
import { readPurchaseStates } from "../repo/purchase-state";
import { readMemberSettings } from "../repo/settings";
import { settleCapturedReceipt } from "../repo/settle-receipt";
import { resolveStoreVendor, type StoreVendor } from "../repo/store-resolver";
import {
  attachBrowserRunScreenshotForGrant,
  claimNextBrowserCommand,
  decideBrowserRunProposalForGrant,
  readBrowserRunStatusForGrant,
  reportBrowserCommandResult,
  respondBrowserInterventionForGrant,
  startBrowserInvestigateFromGrant,
  undoBrowserRunProposalForGrant,
} from "./browser-repair";
import {
  createCaptureHandlers,
  isNativeBearerCaptureRequest,
  PINNED_CHROME_EXTENSION_ORIGIN,
  type ActiveGrant,
} from "./capture-endpoint";
import {
  classifyBrowserClipPage,
  classifyOrderRefundSignal,
  extractProductWithClairic,
  pickBestStagedHeroImage,
} from "./clip-ai";
import {
  ClipRefusal,
  handleClip,
  titlesMatch,
  type ClipPorts,
  type ClipPurchase,
  type ClipStoreVendor,
} from "./clip-handler";
import { ledgerCorroborates } from "./clip-vendor";
import {
  findProductMatch,
  lookupContext,
  matchProduct,
} from "./context-lookup";
import { enrichOrderLines } from "./order-enrichment";
import { compareStatementTransactionsForMember } from "./statement-diff";

// The browser supplies Origin. Native bearer transport alone cannot
// establish which native app initiated the capture.
const actorFor = (member: CaptureMember, request: Request) =>
  buildActorContext(member.userId, "api", {
    writeSource:
      request.headers.get("origin") === PINNED_CHROME_EXTENSION_ORIGIN
        ? "chrome_capture"
        : isNativeBearerCaptureRequest(request)
          ? "native_capture"
          : "capture",
  });

const kernelContext = (db: Database, actor: ActorContext) => ({
  ...buildCrudServices(db),
  db,
  actorContext: actor,
});

/** Create through the kernel (defaults, lifecycle, after-commit effects); the new shortcode. */
async function kernelCreate(
  db: Database,
  actor: ActorContext,
  entity: "vendorAccount" | "product" | "wishlistItem",
  data: Record<string, unknown>,
): Promise<string> {
  const result = await executeEntity(
    kernelContext(db, actor),
    entityBrowserMutationCommandSchema.parse({
      action: "create",
      entity,
      data,
    }),
  );
  const id = (result as { item?: { id?: unknown } }).item?.id;
  if (typeof id !== "string")
    throw new Error(`Creating a ${entity} returned no id.`);
  return id;
}

/**
 * Open the member's account at a Vendor that proves itself by its domain,
 * fenced by the browser key that asked for it.
 */
async function openVendorAccount(
  db: Database,
  grant: ActiveGrant,
  vendorShortcode: string,
  actor: ActorContext,
) {
  const { member } = grant;
  await withGrantFence(db, grant, async (tx) => {
    const [party] = await repositoryQueries(tx)
      .select({ shortcode: ledgerParty.shortcode })
      .from(ledgerParty)
      .where(eq(ledgerParty.id, member.ledgerPartyId));
    if (!party) return;
    await kernelCreate(tx, actor, "vendorAccount", {
      vendorId: vendorShortcode,
      ledgerPartyId: party.shortcode,
    });
  });
}

async function purchaseOutcome(
  db: Database,
  member: CaptureMember,
  purchaseId: string | null,
  extractionNeedsReview: boolean,
) {
  if (!purchaseId)
    return {
      stage: extractionNeedsReview
        ? ("needs_review" as const)
        : ("captured" as const),
      purchaseShortcode: null,
      completenessScore: null,
      openGapCount: null,
    };
  const [row] = await repositoryQueries(db)
    .select({ shortcode: purchase.shortcode })
    .from(purchase)
    .where(eq(purchase.id, purchaseId as never));
  const state = (await readPurchaseStates(db, [purchaseId], member)).get(
    purchaseId,
  )!;
  return {
    stage: extractionNeedsReview ? ("needs_review" as const) : state.stage,
    purchaseShortcode: row
      ? parseShortcodeFor("purchase", row.shortcode)
      : null,
    completenessScore: state.completenessScore,
    openGapCount: state.openGapCount,
  };
}

const clipVendorOf = (vendor: StoreVendor): ClipStoreVendor => ({
  vendorId: vendor.vendorId,
  vendorShortcode: vendor.vendorShortcode,
  vendorName: vendor.vendorName,
  domains: vendor.domains,
  vendorIds: vendor.vendorIds,
});

const clipPurchaseOf = (known: KnownPurchase | null): ClipPurchase | null =>
  known
    ? {
        id: known.id,
        shortcode: known.shortcode,
        orderId: known.orderId,
        vendorId: known.vendorId,
        totalMinor: known.total,
        state: known.state,
      }
    : null;

/** A staged media target the member may attach to, or null. */
async function attachTarget(
  db: Database,
  member: CaptureMember,
  entityKind: "product" | "purchase" | "project" | "recipe" | "task",
  shortcode: string,
) {
  if (entityKind === "purchase") {
    const [row] = await repositoryQueries(db)
      .select({ id: purchase.id })
      .from(purchase)
      .where(
        and(
          eq(purchase.shortcode, shortcode),
          isNull(purchase.deletedAt),
          memberOwnsPurchase(member),
        ),
      )
      .for("share");
    return row ? parseEntityRef("purchase", row.id) : null;
  }
  const id = await resolveLiveShortcode(db, shortcode, entityKind);
  return id ? parseEntityRef(entityKind, id) : null;
}

const isBrowserMediaType = (contentType: string) =>
  BROWSER_MEDIA_CONTENT_TYPES.some((type) => type === contentType);

/**
 * Attach one staged Browser Companion upload. The upload must be reserved by
 * this member through this browser key and still unconsumed, checked under
 * the live key's fence before any bytes are copied; its stored bytes must
 * match the declared size (at most `BROWSER_MEDIA_MAX_BYTES`) and an allowed
 * type before they are copied to a server-owned key. The reservation is
 * consumed, the target re-authorized and the attachment promoted in one
 * grant-fenced transaction, so a staged key is never attached twice, by
 * another member, or after its key was revoked; a refusal there rolls the
 * attachment back and releases the copy.
 */
async function attachStagedMedia(
  db: Database,
  grant: ActiveGrant,
  actor: ActorContext,
  input: {
    entityKind: "product" | "purchase" | "project" | "recipe" | "task";
    entityId: string;
    uploadId: ImageShortcode;
    sourcePageUrl: string;
  },
  afterLink?: (tx: Database, imageId: ImageShortcode) => Promise<void>,
): Promise<ImageShortcode> {
  const notYours = () =>
    new ClipRefusal(
      "not_found",
      "That upload is not a staged file from this browser.",
    );
  const stagedId = await resolveLiveShortcode(db, input.uploadId, "image");
  if (!stagedId) throw notYours();
  const stagedImageId = parseEntityId("image", stagedId);
  const reservation = await withGrantFence(db, grant, (tx) =>
    readMediaReservation(tx, grant, stagedImageId),
  );
  if (!reservation) throw notYours();
  const bound = await bindStagedImageUpload(db, input.uploadId, {
    entityKind: input.entityKind,
    folder: "browser-companion",
    contentType: reservation.contentType,
    expectedBytes: reservation.byteLength,
    browserKey: {
      userId: grant.member.userId,
      ledgerPartyId: grant.member.ledgerPartyId,
      grantId: grant.grantId,
    },
  });
  let linked: Awaited<ReturnType<typeof linkBoundImageUpload>>;
  try {
    if (
      bound.record.size > BROWSER_MEDIA_MAX_BYTES ||
      !isBrowserMediaType(bound.record.contentType)
    )
      throw new ClipRefusal(
        "invalid_payload",
        "A Browser Companion upload is a JPEG, PNG, WebP or PDF of at most 25 MiB.",
      );
    linked = await withGrantFence(db, grant, async (tx) => {
      if (!(await consumeMediaReservation(tx, grant, bound.stagedImageId)))
        throw new ClipRefusal("conflict", "That upload was already attached.");
      const target = await attachTarget(
        tx,
        grant.member,
        input.entityKind,
        input.entityId,
      );
      if (!target)
        throw new ClipRefusal(
          "not_found",
          `No ${input.entityKind} of yours has that id.`,
        );
      const result = await linkBoundImageUpload(tx, bound, target, {
        ...(input.entityKind === "purchase"
          ? { documentKind: "receipt" as const }
          : {}),
        actor,
        sourcePageUrl: input.sourcePageUrl,
      });
      await afterLink?.(tx, result.imageId);
      return result;
    });
  } catch (error) {
    await releaseBoundImageUpload(db, bound, "failed");
    throw error;
  }
  await releaseBoundImageUpload(
    db,
    bound,
    linked.reused ? "unused" : "attached",
  );
  // SILENT: a replaced cover's object is swept by the pending cull; the
  // attachment itself already committed.
  await deleteStoredObjects(linked.detachedImageKeys).catch(() => undefined);
  return linked.imageId;
}

function collectSubmittedStagedMediaKeys(
  input: BrowserClipInput,
): ImageShortcode[] {
  const keys = new Set<ImageShortcode>();
  for (const key of input.stagedMediaKeys ?? []) keys.add(key);
  for (const line of input.lineEvidence ?? []) {
    if (line.stagedMediaKey) keys.add(line.stagedMediaKey);
  }
  for (const img of input.evidenceDoc?.images ?? []) {
    if (img.stagedMediaKey) keys.add(img.stagedMediaKey);
  }
  return [...keys];
}

function clipPorts(
  db: Database,
  grant: ActiveGrant,
  actor: ActorContext,
  request: Request,
): ClipPorts {
  const { member } = grant;
  const ai = (operation: string) => ({
    db,
    ...aiCallOwner(actor),
    operation,
    interactive: true,
  });
  return {
    classifyPage: (clipInput) => classifyBrowserClipPage(db, clipInput),
    classifyOrderRefund: (clipInput) =>
      classifyOrderRefundSignal(db, clipInput),
    pickHeroMedia: ({ stagedMediaKeys, expectedTitle, kind }) =>
      pickBestStagedHeroImage({
        db,
        member,
        grantId: grant.grantId,
        stagedMediaKeys,
        expectedTitle,
        kind,
      }),
    extractOrder: (bundle) =>
      runStructuredFeature(
        BROWSER_ORDER_EXTRACTION_FEATURE,
        BROWSER_ORDER_EXTRACTION_FEATURE.request(bundle),
        ai("browserCompanion.clipOrder"),
      ),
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
        ? { kind: "resolved", vendor: clipVendorOf(found.vendor) }
        : found;
    },
    ensureAccount: async (vendor) => {
      const accountsAt = () =>
        memberAccounts(db, member, { vendorIds: [vendor.vendorId] });
      let accounts = await accountsAt();
      if (!accounts.length) {
        await openVendorAccount(db, grant, vendor.vendorShortcode, actor);
        accounts = await accountsAt();
      }
      if (accounts.length > 1) return { kind: "ambiguous" };
      return accounts[0]
        ? { kind: "resolved", account: accounts[0], vendor }
        : { kind: "unknown" };
    },
    ledgerCorroborates: (input) => ledgerCorroborates(db, member, input),
    orderMemory: async ({ vendorIds, orderId, pageKey, urls }) => {
      const located = await locatorsByUrl(db, member, vendorIds, urls);
      const locatedOrderIds = [
        ...new Set(
          located.flatMap((row) => (row.orderId ? [row.orderId] : [])),
        ),
      ];
      const locatedOrderId =
        locatedOrderIds.length === 1 ? locatedOrderIds[0]! : null;
      const effective = orderId ?? locatedOrderId;
      const key = (effective && orderMemoryKey(effective)) || pageKey;
      let found: KnownPurchase[];
      if (effective)
        found =
          (
            await findMemberPurchasesByOrder(db, member, vendorIds, [effective])
          ).get(normalizeOrderKey(effective)) ?? [];
      else {
        const ids = [
          ...new Set(
            located.flatMap((row) => (row.purchaseId ? [row.purchaseId] : [])),
          ),
        ];
        const only =
          ids.length === 1
            ? await readMemberPurchase(db, member, ids[0]!)
            : null;
        found = only ? [only] : [];
      }
      const [held, memory] = await Promise.all([
        effective
          ? heldOrderKeys(db, member, vendorIds).then((keys) =>
              keys.has(normalizeOrderKey(effective)),
            )
          : Promise.resolve(false),
        locatorsByKey(db, member, vendorIds, [key]),
      ]);
      return {
        locatedOrderId,
        purchase: found.length === 1 ? clipPurchaseOf(found[0]!) : null,
        ambiguous: found.length > 1,
        held,
        fingerprint:
          memory.find((row) => row.receiptFingerprint)?.receiptFingerprint ??
          null,
      };
    },
    findHold: async ({ vendorIds, orderId, aliases }) => {
      const heldId = await findUnreleasedHold(db, member, {
        vendorIds,
        externalKey: null,
        orderId,
        aliases,
      });
      if (heldId && aliases?.length) {
        await withMoneyLock(db, async (tx) => {
          await fenceGrant(tx, grant);
          await mergeHeldReceiptAliases(tx, member, heldId, aliases);
        });
      }
      return heldId !== null;
    },
    rememberOrder: (input) =>
      withGrantFence(db, grant, async (tx) => {
        await recordOrderMemory(tx, member, input);
      }),
    readPurchase: async (shortcode) =>
      clipPurchaseOf(
        await readMemberPurchaseByShortcode(db, member, shortcode),
      ),
    enrichOrder: (input) =>
      enrichOrderLines(
        {
          db,
          member,
          attachCover: async (productShortcode, uploadId, sourcePageUrl) => {
            const imageId = await attachStagedMedia(db, grant, actor, {
              entityKind: "product",
              entityId: productShortcode,
              uploadId,
              sourcePageUrl,
            });
            await withGrantFence(db, grant, (tx) =>
              setEntityCoverPreference(tx, {
                entity: {
                  entityKind: "product",
                  entityId: productShortcode,
                },
                mode: "pinned",
                imageId,
              }),
            );
            return imageId;
          },
          linkLineProduct: async (lineInput) => {
            const trimmedName = lineInput.name.trim().slice(0, 250);
            if (!trimmedName) return { kind: "skipped" };
            return withGrantFence(db, grant, async (tx) => {
              const q = repositoryQueries(tx);
              const expenseId = parseEntityId("expense", lineInput.expenseId);
              const purchaseId = parseEntityId(
                "purchase",
                lineInput.purchaseId,
              );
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
              // A store can reuse one listing across several package sizes.
              // Match the order row to the catalog variant before attaching it.
              if (matched.kind === "matched") {
                const [current] = await q
                  .select({ name: product.name })
                  .from(product)
                  .where(
                    and(eq(product.id, matched.id), isNull(product.deletedAt)),
                  )
                  .for("share");
                if (
                  !current ||
                  !matchesProductTitles(
                    titleEvidenceTokenSet(lineInput.rowTitle),
                    [lineInput.name, current.name],
                  ) ||
                  (lineInput.url &&
                    lineInput.sku &&
                    (await listingSkuConflict(tx, member, {
                      productId: matched.id,
                      vendorId: lineInput.vendorId,
                      url: lineInput.url,
                      sku: lineInput.sku,
                    })))
                )
                  return { kind: "ambiguous" };
              }
              let nextProductId =
                matched.kind === "matched" ? matched.id : null;
              let nextShortcode =
                matched.kind === "matched" ? matched.shortcode : null;
              let hasCover =
                matched.kind === "matched" ? matched.hasCover : false;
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
                const createdShortcode = await kernelCreate(
                  tx,
                  actor,
                  "product",
                  {
                    name: trimmedName,
                    ...(lineInput.price !== null && lineInput.price > 0
                      ? { price: lineInput.price }
                      : {}),
                    ...(bareSource
                      ? { notes: `Linked from ${bareSource}` }
                      : {}),
                  },
                );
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
      ),
    ingestOrder: ({
      vendor,
      order,
      externalKey,
      alternateExternalKeys,
      replayAliases,
      gateReasons,
      lineLinks,
    }) =>
      withMoneyLock(db, async (tx) => {
        const binding = toBinding(member, vendor.account);
        const key = sourceOrderKey({
          vendorId: binding.vendorId,
          orderId: order.orderId,
          orderLocator: externalKey.slice(-128),
        });
        // A sibling retailer's capture of the same order (one store's mail,
        // the other's receipt page) converges on one Purchase, so both take
        // every sibling's order lock in one sorted order.
        const siblingKeys = order.orderId
          ? (await loadSiblingVendorIds(tx, binding.vendorId)).map((vendorId) =>
              sourceOrderKey({ vendorId, orderId: order.orderId }),
            )
          : [];
        const denied = await lockCapture(
          tx,
          binding,
          [
            key,
            ...siblingKeys,
            externalKey,
            ...(alternateExternalKeys ?? []),
          ].toSorted(),
          grant.grantId,
        );
        if (denied === "grant_revoked" || denied === "binding_invalid")
          return { kind: "refused" as const, reason: denied };
        if (
          order.orderId &&
          (await orderAccountConflict(
            tx,
            binding,
            key,
            order.orderId,
            externalKey,
          ))
        )
          return {
            kind: "refused" as const,
            reason: "account_conflict" as const,
          };
        // A receipt already held for review stays held, whatever the gates
        // say now (auto-settle turned on, a bank charge since, or an order
        // number appearing on a page previously held by URL): only the
        // member's explicit release books it. The hold is found at this
        // Vendor and every sibling, under the normalized order number, so a
        // re-clip spelled differently, from another URL or the sibling's
        // store never bypasses it.
        const existingHoldId = await findUnreleasedHold(tx, member, {
          vendorIds: [
            binding.vendorId,
            ...(await loadSiblingVendorIds(tx, binding.vendorId)),
          ],
          externalKey,
          alternateExternalKeys,
          orderId: order.orderId,
          aliases: replayAliases,
        });
        if (existingHoldId) {
          if (replayAliases?.length) {
            await mergeHeldReceiptAliases(
              tx,
              member,
              existingHoldId,
              replayAliases,
            );
          }
          return {
            kind: "ingested" as const,
            purchaseId: null,
            purchaseShortcode: null,
            stage: "needs_review" as const,
            reviewReasons: ["existing_browser_hold"],
          };
        }
        const reasons = [...gateReasons];
        const reviewHold = reasons.length
          ? `Held by the Browser Companion: ${reasons.join(", ")}.`
          : null;
        const out = await ingestRetailerCapture(
          tx,
          actor,
          member.ledgerPartyId,
          captureInputFromExtraction(order, {
            vendorShortcode: binding.vendorShortcode,
            vendorName: binding.vendorName,
            vendorAccountShortcode: binding.vendorAccountShortcode,
            externalKey,
            ...(lineLinks ? { lineLinks } : {}),
          }),
          // The hold carries every durable replay alias of the receipt, so
          // a later clip from any of its URLs, numbered or not, finds it.
          reviewHold
            ? { reviewHold: { detail: reviewHold, aliases: replayAliases } }
            : undefined,
        );
        const item = out.items[0]!;
        let purchaseId: string | null = null;
        // Settlement that did not settle (waiting, conflict, failed, or no
        // observation to settle) is a review outcome, never `captured`.
        let settlementReason: string | null = null;
        if (!reviewHold && item.extractionStatus === "ok") {
          const settled = await settleCapturedReceipt(tx, actor, {
            vendorId: binding.vendorId,
            vendorAccountId: binding.vendorAccountId,
            ledgerPartyId: member.ledgerPartyId,
            orderId: order.orderId ?? "",
            externalKey: item.externalKey,
            checksum: item.checksum,
          });
          purchaseId = settled.purchaseId;
          if (settled.status !== "settled")
            settlementReason = `settlement_${settled.status}`;
        }
        if (item.status === "ingested")
          await recordGrantCapture(tx, grant.grantId);
        const reviewReasons = reviewHold
          ? reasons
          : item.extractionStatus !== "ok"
            ? [item.extractionReason ?? "needs_review"]
            : settlementReason
              ? [settlementReason]
              : [];
        const outcome = await purchaseOutcome(
          tx,
          member,
          purchaseId,
          reviewReasons.length > 0,
        );
        return {
          kind: "ingested" as const,
          purchaseId,
          purchaseShortcode: outcome.purchaseShortcode,
          stage: outcome.stage,
          reviewReasons,
        };
      }),
    findProduct: async ({
      url,
      canonicalUrl,
      identifiers,
      title,
      vendorIds,
      exactVendorIds,
    }) => {
      const found = await matchProduct(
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
      return found ? { shortcode: found.shortcode, name: found.name } : null;
    },
    createProduct: async (input) => {
      const shortcode = await withGrantFence(db, grant, (tx) =>
        kernelCreate(tx, actor, "product", {
          name: input.name,
          ...(input.price !== null ? { price: input.price } : {}),
          ...(input.asin
            ? {
                externalIds: [
                  { source: "amazon", kind: "asin", externalId: input.asin },
                ],
              }
            : {}),
          notes: `Clipped from ${input.sourceUrl}`,
        }),
      );
      return { shortcode, name: input.name };
    },
    saveToWishlist: async ({
      productShortcode,
      partyShortcode,
      note,
      tags,
    }) => {
      const shortcode = await withGrantFence(db, grant, (tx) =>
        kernelCreate(tx, actor, "wishlistItem", {
          productId: productShortcode,
          ledgerPartyId: partyShortcode,
          ...(note ? { note } : {}),
          ...(tags?.length ? { tags: [...tags] } : {}),
        }),
      );
      const [party] = await repositoryQueries(db)
        .select({ name: ledgerParty.name })
        .from(ledgerParty)
        .where(
          and(
            eq(ledgerParty.shortcode, partyShortcode),
            isNull(ledgerParty.deletedAt),
          ),
        )
        .limit(1);
      return { shortcode, partyName: party?.name ?? partyShortcode };
    },
    reviewProductLabel: (shortcode, jsonLd) =>
      withGrantFence(db, grant, (tx) =>
        stageCapturedLabel(tx, shortcode, jsonLd),
      ),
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
          headers: request.headers,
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
    saveOuting: ({ targetOutingId, extracted }) =>
      withGrantFence(db, grant, async (tx) => {
        const q = repositoryQueries(tx);
        const existing = targetOutingId
          ? ((
              await q
                .select({
                  id: outing.id,
                  shortcode: outing.shortcode,
                  name: outing.name,
                })
                .from(outing)
                .where(
                  and(eq(outing.shortcode, targetOutingId), notDeleted(outing)),
                )
                .limit(1)
            )[0] ?? null)
          : ((
              await q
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
                .limit(1)
            )[0] ?? null);

        if (targetOutingId && !existing) {
          throw new ClipRefusal(
            "conflict",
            `Outing ${targetOutingId} was not found.`,
          );
        }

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
              const createdPlace = await executeEntity(
                kernelContext(tx, actor),
                entityBrowserMutationCommandSchema.parse({
                  action: "create",
                  entity: "place",
                  data: {
                    name: extracted.placeName,
                    kind: "venue",
                    ...(extracted.city ? { city: extracted.city } : {}),
                    ...(extracted.region ? { region: extracted.region } : {}),
                    ...(extracted.country
                      ? { country: extracted.country }
                      : {}),
                  },
                }),
              );
              if (
                createdPlace &&
                typeof createdPlace === "object" &&
                "id" in createdPlace &&
                typeof createdPlace.id === "string"
              ) {
                placeShortcode = createdPlace.id;
              }
            }
          }
          const created = await executeEntity(
            kernelContext(tx, actor),
            entityBrowserMutationCommandSchema.parse({
              action: "create",
              entity: "outing",
              data: {
                name: extracted.name,
                kind: extracted.kind,
                startDate: extracted.startDate,
                ...(extracted.endDate ? { endDate: extracted.endDate } : {}),
                ...(placeShortcode ? { placeId: placeShortcode } : {}),
              },
            }),
          );
          if (
            !created ||
            typeof created !== "object" ||
            !("id" in created) ||
            typeof created.id !== "string"
          ) {
            throw new ClipRefusal("conflict", "Could not create outing.");
          }
          outingShortcode = created.id;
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
              const createdArtist = await executeEntity(
                kernelContext(tx, actor),
                entityBrowserMutationCommandSchema.parse({
                  action: "create",
                  entity: "artist",
                  data: { name: performerName },
                }),
              );
              if (
                createdArtist &&
                typeof createdArtist === "object" &&
                "id" in createdArtist &&
                typeof createdArtist.id === "string"
              ) {
                const [artistRow] = await q
                  .select({
                    id: artist.id,
                    shortcode: artist.shortcode,
                    name: artist.name,
                  })
                  .from(artist)
                  .where(eq(artist.shortcode, createdArtist.id))
                  .limit(1);
                if (artistRow) {
                  entry = artistRow;
                  artistByLower.set(performerName.toLowerCase(), artistRow);
                }
              }
            }
            if (!entry || existingArtistIds.has(entry.id)) continue;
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
  Pick<
    ClipPorts,
    | "classifyPage"
    | "classifyOrderRefund"
    | "pickHeroMedia"
    | "extractOrder"
    | "extractProduct"
  >
>;

const sessionDataCookieName =
  /^(?:__Secure-)?better-auth\.session_data(?:\.\d+)?$/u;

export function captureDepsForDatabase(
  db: Database,
  readers: ClipReaders = {},
  options: {
    authenticateSession?: CaptureDeps["authenticateSession"];
  } = {},
): CaptureDeps {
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
    resolveInstance: (uid, installationId, opts) =>
      resolveBrowserInstance(db, uid, installationId, opts),
    revokeInstance: (uid, installationId) =>
      revokeBrowserInstance(db, uid, installationId),

    config: async (grant) => {
      await withGrantFence(db, grant, (tx) => touchGrant(tx, grant.grantId));
      const [settings, knownIndex] = await Promise.all([
        readMemberSettings(db, grant.member),
        buildKnownIndex(db, grant.member),
      ]);
      return {
        version: BROWSER_COMPANION_CONFIG_VERSION,
        labelReview: true as const,
        member: { name: grant.memberName },
        grant: { id: grant.grantId, deviceLabel: grant.deviceLabel },
        settings,
        effectiveDeniedDomains: effectiveDeniedDomains(settings),
        knownIndex,
        quietHours: {
          timeZone: HOUSEHOLD_TIMEZONE,
          startHour: QUIET_HOURS_START,
          endHour: QUIET_HOURS_END,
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
        const rows = [];
        for (const [index, file] of input.files.entries()) {
          const filename =
            file.filename ??
            `browser-clip-${index + 1}.${file.contentType === "application/pdf" ? "pdf" : file.contentType.split("/")[1]}`;
          const row = await stageBrowserUpload(tx, {
            filename,
            size: file.byteLength,
            contentType: file.contentType,
          });
          await reserveBrowserMedia(tx, grant, {
            imageId: row.id,
            contentType: file.contentType,
            byteLength: file.byteLength,
          });
          rows.push({ ...row, contentType: file.contentType });
        }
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
    clip: async (grant, input, request) => {
      const settings = await readMemberSettings(db, grant.member);
      const actor = actorFor(grant.member, request);
      try {
        return await handleClip(
          {
            deniedDomains: effectiveDeniedDomains(settings),
            ports: {
              ...clipPorts(
                db,
                grant,
                actor,
                new Request("https://cubby.invalid/"),
              ),
              ...readers,
            },
          },
          input,
        );
      } finally {
        const submitted = collectSubmittedStagedMediaKeys(input);
        if (submitted.length > 0) {
          await releaseUnusedBrowserUploads(
            db,
            {
              userId: grant.member.userId,
              ledgerPartyId: grant.member.ledgerPartyId,
              grantId: grant.grantId,
            },
            submitted,
          ).catch(() => undefined);
        }
      }
    },
    context: async (grant, input) => {
      const crudServices = buildCrudServices(db);
      return lookupContext(db, grant.member, input, {
        getRecipePantry: async (shortcode) => {
          const [avail] =
            await crudServices.services.availability.getRecipesAvailability([
              shortcode,
            ]);
          if (!avail) return null;
          const ingredients = avail.ingredients.filter(
            (row) => row.status !== "subrecipe",
          );
          let availableCount = 0;
          let insufficientCount = 0;
          let unknownCount = 0;
          const missingNames: string[] = [];
          const shortfalls: Array<{ name: string; needed: string | null }> = [];
          for (const row of ingredients) {
            if (row.status === "ok" || row.covered) availableCount++;
            else if (row.status === "unconvertible") unknownCount++;
            else {
              insufficientCount++;
              if (missingNames.length < 6) missingNames.push(row.name);
              if (shortfalls.length < 8) {
                let needed: string | null = null;
                if (row.needValue !== null && row.basisUnit) {
                  const diff = Math.max(
                    0,
                    row.needValue - (row.haveValue ?? 0),
                  );
                  if (diff > 0) {
                    const rounded = Math.round(diff * 100) / 100;
                    needed = `${rounded} ${row.basisUnit}`;
                  }
                } else if (row.need) {
                  const rounded = Math.round(row.need.value * 100) / 100;
                  needed = `${rounded} ${row.need.unit}`;
                }
                shortfalls.push({ name: row.name, needed });
              }
            }
          }
          const totalCount = ingredients.length;
          const status =
            totalCount === 0
              ? "unknown"
              : insufficientCount === 0 && unknownCount === 0
                ? "ready"
                : availableCount > 0
                  ? "partial"
                  : insufficientCount > 0
                    ? "missing"
                    : "unknown";
          return {
            status,
            availableCount,
            insufficientCount,
            unknownCount,
            totalCount,
            missingNames,
            shortfalls,
          };
        },
      });
    },
    investigate: (grant, input) =>
      startBrowserInvestigateFromGrant(db, grant, input),
    runStatus: (grant, shortcode) =>
      readBrowserRunStatusForGrant(db, grant, shortcode),
    runDecision: (grant, shortcode, input) =>
      decideBrowserRunProposalForGrant(db, grant, shortcode, input),
    runIntervention: (grant, shortcode, input) =>
      respondBrowserInterventionForGrant(db, grant, shortcode, input),
    runUndo: (grant, shortcode, input) =>
      undoBrowserRunProposalForGrant(db, grant, shortcode, input),
    runScreenshot: (grant, shortcode, input) =>
      attachBrowserRunScreenshotForGrant(db, grant, shortcode, input),
    search: async (grant, input) => {
      const pattern = `%${input.query.replace(/[%_\\]/gu, "\\$&")}%`;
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
                  ),
                ),
              )
              .orderBy(desc(purchase.date))
              .limit(input.limit)
          : Promise.resolve([]),
      ]);
      const purchaseHits = ownedPurchases.map((row) => ({
        kind: "purchase",
        shortcode: row.shortcode,
        title: row.displayLabel || row.shortcode,
        subtitle:
          [row.orderId ? `Order ${row.orderId}` : null, row.date]
            .filter(Boolean)
            .join(" · ") || null,
        url: `/${row.shortcode}`,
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
      const qUpper = input.query.trim().toUpperCase();
      const exactPurchases = purchaseHits.filter(
        (p) =>
          p.shortcode.toUpperCase() === qUpper ||
          p.subtitle?.toUpperCase().includes(qUpper),
      );
      const otherPurchases = purchaseHits.filter(
        (p) => !exactPurchases.includes(p),
      );
      return {
        results: [...exactPurchases, ...otherHits, ...otherPurchases].slice(
          0,
          input.limit,
        ),
      };
    },
    quickAction: async (grant, input, request) => {
      const actor = actorFor(grant.member, request);
      if (input.action === "save_product_to_wishlist") {
        const wishlistShortcode = await withGrantFence(db, grant, (tx) =>
          kernelCreate(tx, actor, "wishlistItem", {
            productId: input.productShortcode,
            ledgerPartyId: input.ledgerPartyId,
            ...(input.note ? { note: input.note } : {}),
          }),
        );
        const [party] = await repositoryQueries(db)
          .select({ name: ledgerParty.name })
          .from(ledgerParty)
          .where(
            and(
              eq(ledgerParty.shortcode, input.ledgerPartyId),
              isNull(ledgerParty.deletedAt),
            ),
          )
          .limit(1);
        const partyLabel = party?.name ?? input.ledgerPartyId;
        return {
          ok: true,
          summary: `Saved to ${partyLabel} wishlist`,
          entityUrl: `/wishlist/${wishlistShortcode}`,
        };
      }
      if (input.action === "save_page_to_project") {
        const settings = await readMemberSettings(db, grant.member);
        const host = normalizeBrowserDomain(input.url);
        if (
          !host ||
          isDeniedBrowserHost(host, effectiveDeniedDomains(settings))
        ) {
          throw new ClipRefusal(
            "domain_denied",
            "Cubby does not save pages from this site.",
          );
        }
        const safeTitle = input.title
          .replace(/[\r\n[\]]+/gu, " ")
          .trim()
          .slice(0, 200);
        const noteText = input.note?.replace(/[\r\n]+/gu, " ").trim() || null;
        const stagedKeys = input.stagedMediaKeys ?? [];
        const attachedMedia: ImageShortcode[] = [];
        try {
          for (const key of stagedKeys) {
            const attached = await attachStagedMedia(db, grant, actor, {
              entityKind: input.target.kind,
              entityId: input.target.shortcode,
              uploadId: key,
              sourcePageUrl: input.url,
            });
            attachedMedia.push(attached);
          }

          if (input.target.kind === "project") {
            const projectShortcode = input.target.shortcode;
            let linkedTool = false;
            const summaryLabel = await withGrantFence(db, grant, async (tx) => {
              const [proj] = await repositoryQueries(tx)
                .select({
                  id: project.id,
                  shortcode: project.shortcode,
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
              const currentNotes = proj.notes?.trim() ?? "";
              const exactLinkMarker = `](${input.url})`;
              const hasExactLink = currentNotes.includes(exactLinkMarker);
              const refLine = `- [${safeTitle || input.url}](${input.url})${noteText ? ` — ${noteText}` : ""}`;
              if (!hasExactLink || noteText) {
                const nextNotes = currentNotes
                  ? `${currentNotes}\n${refLine}`
                  : refLine;
                await executeEntity(
                  kernelContext(tx, actor),
                  entityBrowserMutationCommandSchema.parse({
                    action: "update",
                    entity: "project",
                    id: projectShortcode,
                    data: { notes: nextNotes },
                  }),
                );
              }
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
                  } catch {
                    // SILENT: consumables or non-tool products stay noted on the project without failing the save.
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
          const outcome = await withGrantFence(db, grant, async (tx) => {
            const [tRow] = await repositoryQueries(tx)
              .select({
                id: task.id,
                shortcode: task.shortcode,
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
                const currentNotes = proj.notes?.trim() ?? "";
                const exactTaskLink = `](${input.url}) (${taskShortcode})`;
                const hasExactTaskLink = currentNotes.includes(exactTaskLink);
                const refLine = `- [${safeTitle || input.url}](${input.url}) (${taskShortcode})${noteText ? ` — ${noteText}` : ""}`;
                if (!hasExactTaskLink || noteText) {
                  await executeEntity(
                    kernelContext(tx, actor),
                    entityBrowserMutationCommandSchema.parse({
                      action: "update",
                      entity: "project",
                      id: proj.shortcode,
                      data: {
                        notes: currentNotes
                          ? `${currentNotes}\n${refLine}`
                          : refLine,
                      },
                    }),
                  );
                }
                notedOnProject = true;
              }
            }
            if (!notedOnProject && noteText) {
              throw new ClipRefusal(
                "invalid_payload",
                "This standalone Task has no Project notes to save your note — pick a Project instead.",
              );
            }
            if (
              attachedMedia.length === 0 &&
              !linkedProduct &&
              !notedOnProject
            ) {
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
          });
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
          if (stagedKeys.length > 0) {
            await releaseUnusedBrowserUploads(
              db,
              {
                userId: grant.member.userId,
                ledgerPartyId: grant.member.ledgerPartyId,
                grantId: grant.grantId,
              },
              stagedKeys,
            ).catch(() => undefined);
          }
        }
      }

      const date = input.date ?? householdLocalDate();
      const mealType = input.mealType;
      const { mealShortcode, appliedScale, recipeServings } =
        await withGrantFence(db, grant, async (tx) => {
          const [recipeRow] = await repositoryQueries(tx)
            .select({ id: recipe.id, servings: recipe.servings })
            .from(recipe)
            .where(
              and(
                eq(recipe.shortcode, input.recipeShortcode),
                isNull(recipe.deletedAt),
              ),
            )
            .limit(1);
          if (!recipeRow) {
            throw new ClipRefusal(
              "not_found",
              `Recipe ${input.recipeShortcode} was not found.`,
            );
          }
          if (
            input.servings !== undefined &&
            input.scale === undefined &&
            (!recipeRow.servings || recipeRow.servings <= 0)
          ) {
            throw new ClipRefusal(
              "invalid_payload",
              "This recipe has no recorded serving yield yet — leave servings blank to add at 1×.",
            );
          }
          const rawScale =
            input.scale ??
            (input.servings && recipeRow.servings && recipeRow.servings > 0
              ? input.servings / recipeRow.servings
              : 1);
          if (rawScale < 0.05 || rawScale > 20) {
            throw new ClipRefusal(
              "invalid_payload",
              "Requested servings are outside the supported scaling range (0.05× to 20×).",
            );
          }
          const scale = Math.round(rawScale * 1000) / 1000;
          const [existing] = await repositoryQueries(tx)
            .select({ id: meal.id, shortcode: meal.shortcode })
            .from(meal)
            .where(
              and(
                eq(meal.date, date),
                eq(meal.mealType, mealType),
                isNull(meal.deletedAt),
              ),
            )
            .limit(1);
          let code: string;
          if (existing) {
            const updated = await addRecipeToMeal(
              tx,
              existing.id,
              { recipeId: input.recipeShortcode, scale },
              actor,
            );
            code = updated.meal.id;
          } else {
            const created = await createMealWithEntityId(
              tx,
              {
                date,
                mealType,
                recipes: [{ recipeId: input.recipeShortcode, scale }],
              },
              actor,
            );
            code = created.output.id;
          }
          await recordChange(tx, { kind: "source", categories: ["meal"] });
          return {
            mealShortcode: code,
            appliedScale: scale,
            recipeServings: recipeRow.servings,
          };
        });
      const scaleNote =
        input.scale === undefined && input.servings !== undefined
          ? ` (${input.servings} servings)`
          : appliedScale !== 1
            ? ` (${appliedScale}×${recipeServings ? ` · ${Math.round(recipeServings * appliedScale * 10) / 10} servings` : ""})`
            : "";
      return {
        ok: true as const,
        summary: `Added to ${mealType} on ${date}${scaleNote}`,
        entityUrl: `/${mealShortcode}`,
      };
    },
    browserEvidence: (grant, request, parcelReview) =>
      handleBrowserEvidence(
        db,
        grant,
        request,
        undefined,
        parcelReview,
        async (id, number, excerpt) =>
          runStructuredFeature(
            PARCEL_REVIEW_FEATURE,
            PARCEL_REVIEW_FEATURE.request(number, excerpt),
            {
              db,
              runId: parseEntityId("run", id),
              operation: "parcel-review",
              subscriptionRequired: true,
              funding: "subscription",
              planAndPaidOnly: true,
              ownAsk: true,
              applicationCache: false,
            },
          ),
      ),
    claimAgentCommand: (grant) => claimNextBrowserCommand(db, grant),
    reportAgentCommand: (grant, commandId, input) =>
      reportBrowserCommandResult(db, grant, commandId, input),
    statementDiff: (grant, input) =>
      compareStatementTransactionsForMember(db, grant.member, input),
  };
}

export function captureForDatabase(
  db: Database,
  options?: { authenticateSession?: CaptureDeps["authenticateSession"] },
) {
  return createCaptureHandlers(captureDepsForDatabase(db, {}, options));
}

export const captureHandlers = captureForDatabase(productionDb);
