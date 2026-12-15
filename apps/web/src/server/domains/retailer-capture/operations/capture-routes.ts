import {
  BROWSER_COMPANION_CONFIG_VERSION,
  BROWSER_MEDIA_CONTENT_TYPES,
  BROWSER_MEDIA_MAX_BYTES,
  normalizeBrowserDomain,
  type BrowserClipInput,
  type BrowserTask,
  type BrowserTaskClaimOut,
} from "@cubby/schemas/browser-companion";
import { buildActorContext, type ActorContext } from "@cubby/schemas/context";
import { expenseLineBasisSchema } from "@cubby/schemas/expense-line-kind";
import {
  parseEntityId,
  parseEntityRef,
  parseShortcodeFor,
  type ImageShortcode,
} from "@cubby/schemas/identifiers";
import {
  HOUSEHOLD_TIMEZONE,
  QUIET_HOURS_END,
  QUIET_HOURS_START,
} from "@cubby/shared/client-constants";
import { and, eq, isNull, sql } from "drizzle-orm";

import { aiCallOwner } from "~/server/ai/policy/call-owner";
import {
  BROWSER_ORDER_EXTRACTION_FEATURE,
  BROWSER_PRODUCT_EXTRACTION_FEATURE,
} from "~/server/ai/policy/features";
import { runStructuredFeature } from "~/server/ai/run-feature";
import { deleteStoredObjects } from "~/server/clients/s3";
import { db as productionDb, type Database } from "~/server/db";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { expense } from "~/server/db/schema";
import {
  bindStagedImageUpload,
  linkBoundImageUpload,
  presignStagedUpload,
  releaseBoundImageUpload,
  releaseUnusedBrowserUploads,
  stageBrowserUpload,
} from "~/server/domains/image/repo/image-storage";
import { ingestRetailerCapture } from "~/server/domains/purchase-import/operations/ingest-retailer-capture";
import { normalizeOrderKey } from "~/server/domains/purchase-money/repo/order-identity";
import { loadSiblingVendorIds } from "~/server/domains/purchase-money/repo/sibling-vendors";
import { sourceOrderKey } from "~/server/domains/purchase-money/repo/source-order-key";
import {
  extractFromTextWorkflow,
  insertImportWorkflow,
  parseHtmlWorkflow,
} from "~/server/domains/recipe/operations/recipe-import.server";
import { findLiveRecipesBySourceUrls } from "~/server/domains/recipe/repo/source-url";
import { entityBrowserMutationCommandSchema } from "~/server/entity-kernel/contracts";
import { executeEntity } from "~/server/entity-kernel/execute";
import { productHasDisplayableImageSql } from "~/server/entity-kernel/repo/image-media-sql";
import {
  ledgerParty,
  purchase,
  vendorAccount,
} from "~/server/generated/entity-table-definitions.gen";
import { product } from "~/server/generated/identity-storage-tables.gen";
import {
  computeChanges,
  logAuditEntry,
} from "~/server/generic/audit-log/repo/audit-log";
import { setEntityCoverPreference } from "~/server/generic/entity-links/repo/entity-media";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import {
  buildCrudServices,
  createRequestContext,
  requireActor,
} from "~/server/http/request-context";

import { captureInputFromExtraction } from "../policy/ai-receipt-extraction";
import {
  effectiveDeniedDomains,
  isApprovedHost,
} from "../policy/browser-policy";
import { requestedApprovalScope } from "../policy/domain-scope";
import {
  claimNextTask,
  markClaimHeld,
  readHeldClaim,
  settleClaim,
} from "../repo/coordination";
import {
  fenceGrant,
  lockCapture,
  lookupGrant,
  memberAccounts,
  orderAccountConflict,
  recordGrantCapture,
  recordHeartbeat,
  revokeGrantByToken,
  touchGrant,
  toBinding,
  withGrantFence,
  type CaptureMember,
} from "../repo/grants";
import {
  findUnreleasedHold,
  mergeHeldReceiptAliases,
} from "../repo/held-receipts";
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
import { recordProductEvidence } from "../repo/product-evidence";
import { memberOwnsPurchase } from "../repo/purchase-scope";
import { readPurchaseStates } from "../repo/purchase-state";
import {
  approveBrowserDomain,
  lockMemberSettings,
  readMemberSettings,
} from "../repo/settings";
import { settleCapturedReceipt } from "../repo/settle-receipt";
import {
  resolveStoreVendor,
  storeApprovalScope,
  type StoreVendor,
} from "../repo/store-resolver";
import {
  deriveTaskCandidates,
  targetHeldForReview,
  targetStillEligible,
} from "./background-tasks";
import {
  claimNextBrowserCommand,
  reportBrowserCommandResult,
} from "./browser-repair";
import { createCaptureHandlers, type ActiveGrant } from "./capture-endpoint";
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
import { findMissingOrders } from "./missing-orders";
import { enrichOrderLines } from "./order-enrichment";

const actorFor = (member: CaptureMember) =>
  buildActorContext(member.userId, "api");

const kernelContext = (db: Database, actor: ActorContext) => ({
  ...buildCrudServices(db),
  db,
  actorContext: actor,
});

/** Create through the kernel (defaults, lifecycle, after-commit effects); the new shortcode. */
async function kernelCreate(
  db: Database,
  actor: ActorContext,
  entity: "vendorAccount" | "product",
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
) {
  const { member } = grant;
  await withGrantFence(db, grant, async (tx) => {
    const [party] = await repositoryQueries(tx)
      .select({ shortcode: ledgerParty.shortcode })
      .from(ledgerParty)
      .where(eq(ledgerParty.id, member.ledgerPartyId));
    if (!party) return;
    await kernelCreate(tx, actorFor(member), "vendorAccount", {
      vendorId: vendorShortcode,
      ledgerPartyId: party.shortcode,
    });
  });
}

async function purchaseOutcome(
  db: Database,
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
  const state = (await readPurchaseStates(db, [purchaseId])).get(purchaseId)!;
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
  entityKind: "product" | "purchase" | "project" | "recipe",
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
    entityKind: "product" | "purchase" | "project" | "recipe";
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
  onRetainStagedMedia?: (key: ImageShortcode) => void,
): ClipPorts {
  const { member } = grant;
  const ai = (operation: string) => ({
    db,
    ...aiCallOwner(actor),
    operation,
    interactive: true,
  });
  return {
    extractOrder: (bundle) =>
      runStructuredFeature(
        BROWSER_ORDER_EXTRACTION_FEATURE,
        BROWSER_ORDER_EXTRACTION_FEATURE.request(bundle),
        ai("browserCompanion.clipOrder"),
      ),
    extractProduct: (bundle) =>
      runStructuredFeature(
        BROWSER_PRODUCT_EXTRACTION_FEATURE,
        BROWSER_PRODUCT_EXTRACTION_FEATURE.request(bundle),
        ai("browserCompanion.clipProduct"),
      ),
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
        await openVendorAccount(db, grant, vendor.vendorShortcode);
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
      let found: KnownPurchase[] = [];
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
      withGrantFence(db, grant, (tx) => recordOrderMemory(tx, member, input)),
    readPurchase: async (shortcode) =>
      clipPurchaseOf(
        await readMemberPurchaseByShortcode(db, member, shortcode),
      ),
    readTask: async (taskId) => {
      const row = await withGrantFence(db, grant, (tx) =>
        readHeldClaim(tx, member, grant.grantId, taskId),
      );
      if (!row) return null;
      // Everything the claim recorded when it was issued: the clip is checked
      // against these, never against what the page says about itself.
      const claim = {
        expectedHost: row.expectedHost,
        expectedUrl: row.expectedUrl,
        expectedOrderId: row.expectedOrderId,
      };
      if (row.targetKind === "order_detail") {
        const target = await readMemberPurchase(db, member, row.targetEntityId);
        return target
          ? {
              kind: "order_detail",
              targetEntityId: row.targetEntityId,
              targetShortcode: target.shortcode,
              ...claim,
            }
          : null;
      }
      const [target] = await repositoryQueries(db)
        .select({ shortcode: product.shortcode })
        .from(product)
        .where(
          and(
            eq(product.id, parseEntityId("product", row.targetEntityId)),
            isNull(product.deletedAt),
          ),
        );
      return target
        ? {
            kind: "product_enrichment",
            targetEntityId: row.targetEntityId,
            targetShortcode: target.shortcode,
            ...claim,
            expectedOrderId: null,
          }
        : null;
    },
    markTaskHeld: async (taskId) => {
      await withGrantFence(db, grant, (tx) =>
        markClaimHeld(tx, member, grant.grantId, taskId),
      );
    },
    automaticModes: async (host) => {
      const settings = await readMemberSettings(db, member);
      const approved = isApprovedHost(host, settings);
      return {
        passiveCapture: approved && settings.passiveOrderCapture,
        quietBackfill: approved && settings.quietOrderListBackfill,
        backgroundFetch: approved && settings.backgroundOrderFetch,
        backgroundProductEnrichment:
          approved && settings.backgroundProductEnrichment,
      };
    },
    enrichOrder: (input) =>
      enrichOrderLines(
        {
          db,
          member,
          onRetainStagedMedia,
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
                  entityId: productShortcode as never,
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
                    eq(
                      expense.lineBasis,
                      expenseLineBasisSchema.enum.item_line,
                    ),
                    // Expense_lineKind_productId_check permits productId only on principal lines.
                    eq(expense.lineKind, "principal"),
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
        // Auto-settle is read again under the settings row lock: a member who
        // just turned it off is never settled by a clip already in flight.
        const current = await lockMemberSettings(tx, member, "share");
        const reasons = [
          ...gateReasons,
          ...(!current.aiReceiptAutoSettle &&
          !gateReasons.includes("auto_settle_disabled")
            ? ["auto_settle_disabled"]
            : []),
        ];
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
    importRecipe: async ({ html, text, url, hasStagedImages }) => {
      const operation = requireActor(
        await createRequestContext({
          headers: request.headers,
          actor: { userId: member.userId, sessionId: null, channel: "api" },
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
    attachStaged: (input) => attachStagedMedia(db, grant, actor, input),
    approveDomain: async (pageUrl, requestedScope) => {
      const host = normalizeBrowserDomain(pageUrl);
      if (!host) return false;
      const settings = await readMemberSettings(db, member);
      const computed = storeApprovalScope(
        host,
        await resolveStoreVendor(db, member, host),
        settings,
      );
      // Exactly the domain the member saw, and never a broader one: a clip
      // that does not name it approves nothing.
      if (requestedScope === undefined)
        throw new ClipRefusal(
          "invalid_payload",
          "Name the exact store domain to remember.",
        );
      const requested = requestedApprovalScope(host, requestedScope, {
        computedScope: computed,
        deniedDomains: effectiveDeniedDomains(settings),
      });
      if (requested.kind === "denied")
        throw new ClipRefusal(
          "domain_denied",
          "Cubby never remembers a denied store.",
        );
      if (requested.kind === "invalid")
        throw new ClipRefusal(
          "invalid_payload",
          "That domain does not match this page's store.",
        );
      const scope = requested.scope;
      return scope
        ? withGrantFence(db, grant, (tx) =>
            approveBrowserDomain(tx, member, scope),
          )
        : false;
    },
  };
}

type CaptureDeps = Parameters<typeof createCaptureHandlers>[0];

/** The capture endpoint's database-bound handlers, before HTTP wiring. */
/**
 * The model reads a clip makes, replaceable so tests drive the server path
 * without a model call; production always passes none.
 */
type ClipReaders = Partial<Pick<ClipPorts, "extractOrder" | "extractProduct">>;

export function captureDepsForDatabase(
  db: Database,
  readers: ClipReaders = {},
): CaptureDeps {
  return {
    lookupGrant: (tokenHash) => lookupGrant(db, tokenHash),
    revokeGrantByToken: (tokenHash) => revokeGrantByToken(db, tokenHash),

    config: async (grant) => {
      await withGrantFence(db, grant, (tx) => touchGrant(tx, grant.grantId));
      const settings = await readMemberSettings(db, grant.member);
      return {
        version: BROWSER_COMPANION_CONFIG_VERSION,
        member: { name: grant.memberName },
        grant: { id: grant.grantId, deviceLabel: grant.deviceLabel },
        settings,
        approvedDomains: settings.approvedDomains,
        effectiveDeniedDomains: effectiveDeniedDomains(settings),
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
    clip: async (grant, input) => {
      const settings = await readMemberSettings(db, grant.member);
      const actor = actorFor(grant.member);
      const retainedStagedKeys = new Set<ImageShortcode>();
      try {
        return await handleClip(
          {
            settings,
            deniedDomains: effectiveDeniedDomains(settings),
            ports: {
              ...clipPorts(
                db,
                grant,
                actor,
                new Request("https://cubby.invalid/"),
                (key) => retainedStagedKeys.add(key),
              ),
              ...readers,
            },
          },
          input,
        );
      } finally {
        const unused = collectSubmittedStagedMediaKeys(input).filter(
          (key) => !retainedStagedKeys.has(key),
        );
        if (unused.length > 0) {
          await releaseUnusedBrowserUploads(
            db,
            {
              userId: grant.member.userId,
              ledgerPartyId: grant.member.ledgerPartyId,
              grantId: grant.grantId,
            },
            unused,
          ).catch(() => undefined);
        }
      }
    },
    context: async (grant, input) => {
      const settings = await readMemberSettings(db, grant.member);
      return lookupContext(db, grant.member, settings, input);
    },
    missingOrders: (grant, input) => findMissingOrders(db, grant.member, input),
    claimTask: async (grant, input): Promise<BrowserTaskClaimOut> => {
      const settings = await readMemberSettings(db, grant.member);
      const kinds = input.kinds ?? ["order_detail", "product_enrichment"];
      const enabled = kinds.filter((kind) =>
        kind === "order_detail"
          ? settings.backgroundOrderFetch
          : settings.backgroundProductEnrichment,
      );
      if (!enabled.length)
        return { task: null, remainingToday: 0, idleReason: "disabled" };
      const candidates = await deriveTaskCandidates(
        db,
        grant.member,
        settings,
        enabled,
        input.vendorAccountId
          ? { vendorAccountShortcode: input.vendorAccountId }
          : {},
      );
      const claimed = await withGrantFence(db, grant, (tx) =>
        claimNextTask(
          tx,
          grant.member,
          grant.grantId,
          candidates,
          settings.backgroundDailyCap,
        ),
      );
      const remaining = Math.max(
        0,
        settings.backgroundDailyCap -
          claimed.claimsToday -
          (claimed.kind === "claimed" ? 1 : 0),
      );
      if (claimed.kind !== "claimed")
        return {
          task: null,
          remainingToday: remaining,
          idleReason: claimed.kind,
        };
      const task: BrowserTask = {
        id: claimed.row.id,
        kind: claimed.candidate.kind,
        url: claimed.candidate.url,
        expectedHost: claimed.candidate.expectedHost,
        expectedOrderId: claimed.candidate.expectedOrderId,
        targetShortcode: claimed.candidate.targetShortcode,
        vendorAccountId: claimed.candidate.vendorAccountId
          ? await vendorAccountShortcode(db, claimed.candidate.vendorAccountId)
          : null,
        claimExpiresAt: claimed.row.claimExpiresAt!.toISOString(),
      };
      return { task, remainingToday: remaining, idleReason: null };
    },
    reportTask: async (grant, taskId, input) => {
      const settings = await readMemberSettings(db, grant.member);
      return withGrantFence(db, grant, async (tx) => {
        const row = await readHeldClaim(
          tx,
          grant.member,
          grant.grantId,
          taskId,
        );
        if (!row) return null;
        // A page that read back as a receipt held for review (or whose clip
        // did not settle, or was not the claimed page) parks the task with
        // that outcome recorded; it never counts as completed.
        // The browser reports a held page as `failed` with reason
        // `held_for_review`; a `completed` report is checked too.
        const heldForReview =
          (input.outcome === "completed" || input.outcome === "failed") &&
          (input.reason === "held_for_review" ||
            row.reason === "held_for_review" ||
            (await targetHeldForReview(tx, grant.member, row)));
        const stillEligible = heldForReview
          ? false
          : await targetStillEligible(tx, grant.member, settings, row);
        return settleClaim(tx, row, input, stillEligible, new Date(), {
          heldForReview,
        });
      });
    },
    claimAgentCommand: (grant) => claimNextBrowserCommand(db, grant),
    reportAgentCommand: (grant, commandId, input) =>
      reportBrowserCommandResult(db, grant, commandId, input),
  };
}

export function captureForDatabase(db: Database) {
  return createCaptureHandlers(captureDepsForDatabase(db));
}

async function vendorAccountShortcode(db: Database, id: string) {
  const [row] = await repositoryQueries(db)
    .select({ shortcode: vendorAccount.shortcode })
    .from(vendorAccount)
    .where(eq(vendorAccount.id, id as never));
  return row ? parseShortcodeFor("vendorAccount", row.shortcode) : null;
}

export const captureHandlers = captureForDatabase(productionDb);
