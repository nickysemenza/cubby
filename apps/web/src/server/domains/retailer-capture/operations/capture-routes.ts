import {
  BROWSER_COMPANION_BUILT_IN_DENIED_DOMAINS,
  BROWSER_COMPANION_CONFIG_VERSION,
  BROWSER_MEDIA_CONTENT_TYPES,
  BROWSER_MEDIA_MAX_BYTES,
  type BrowserCompanionSettings,
  type BrowserTaskClaimOut,
} from "@cubby/schemas/browser-companion";
import { buildActorContext, type ActorContext } from "@cubby/schemas/context";
import {
  parseEntityId,
  parseEntityRef,
  parseShortcodeFor,
  type ImageShortcode,
} from "@cubby/schemas/identifiers";
import {
  retailerIntakeExternalKey,
  type RetailerIntakeOrder,
  type RetailerIntakeResult,
} from "@cubby/schemas/retailer-intake";
import { and, eq, isNull } from "drizzle-orm";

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
import {
  bindStagedImageUpload,
  linkBoundImageUpload,
  presignStagedUpload,
  releaseBoundImageUpload,
  stageBrowserUpload,
} from "~/server/domains/image/repo/image-storage";
import { ingestRetailerCapture } from "~/server/domains/purchase-import/operations/ingest-retailer-capture";
import { loadSiblingVendorIds } from "~/server/domains/purchase-money/repo/sibling-vendors";
import { sourceOrderKey } from "~/server/domains/purchase-money/repo/source-order-key";
import {
  insertImportWorkflow,
  parseHtmlWorkflow,
} from "~/server/domains/recipe/operations/recipe-import.server";
import { readRetailerPreview } from "~/server/domains/work/operations/retailer-preview";
import { entityBrowserMutationCommandSchema } from "~/server/entity-kernel/contracts";
import { executeEntity } from "~/server/entity-kernel/execute";
import {
  ledgerParty,
  purchase,
  vendorAccount,
} from "~/server/generated/entity-table-definitions.gen";
import { setEntityCoverPreference } from "~/server/generic/entity-links/repo/entity-media";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import {
  authenticate,
  BROWSER_AUTH,
  isChallenge,
} from "~/server/http/authenticate";
import {
  buildCrudServices,
  createRequestContext,
  requireActor,
} from "~/server/http/request-context";

import { captureInputFromExtraction } from "../policy/ai-receipt-extraction";
import { effectiveDeniedDomains } from "../policy/browser-policy";
import {
  captureInputFromIntake,
  previewInputFromIntake,
} from "../policy/intake-to-capture";
import {
  claimNextTask,
  listHandoffs,
  readHeldClaim,
  resumeHandoff,
  settleClaim,
} from "../repo/coordination";
import {
  fenceGrant,
  grantSummary,
  insertMemberGrant,
  listMemberGrants,
  lockCapture,
  lookupGrant,
  memberAccounts,
  orderAccountConflict,
  receiptBinding,
  recordGrantCapture,
  recordHeartbeat,
  resolveRetailerBinding,
  retailerVendors,
  revokeGrantByToken,
  revokeMemberGrant,
  touchGrant,
  toBinding,
  withGrantFence,
  type CaptureBinding,
  type CaptureMember,
} from "../repo/grants";
import { findUnreleasedHold, releaseHeldReceipt } from "../repo/held-receipts";
import {
  consumeMediaReservation,
  readMediaReservation,
  reserveBrowserMedia,
} from "../repo/media-reservations";
import { memberOwnsPurchase } from "../repo/purchase-scope";
import { readPurchaseStates } from "../repo/purchase-state";
import {
  approveBrowserDomain,
  liveOrigins,
  lockMemberSettings,
  readMemberSettings,
  readVendorPolicies,
  updateMemberSettings,
} from "../repo/settings";
import { settleCapturedReceipt } from "../repo/settle-receipt";
import {
  deriveTaskCandidates,
  orderFetchEnabled,
  targetStillEligible,
} from "./background-tasks";
import {
  createCaptureHandlers,
  type ActiveGrant,
  type AuthenticatedMember,
  type RetailerIngestOutcome,
} from "./capture-endpoint";
import { ClipRefusal, handleClip, type ClipPorts } from "./clip-handler";
import { ledgerCorroborates, resolveClipVendor } from "./clip-vendor";
import { lookupContext, matchProduct } from "./context-lookup";
import { findMissingOrders } from "./missing-orders";

async function memberFrom(
  request: Request,
): Promise<AuthenticatedMember | null> {
  const principal = await authenticate(request, BROWSER_AUTH);
  if (isChallenge(principal)) return null;
  const party = await principal.context.currentParty();
  if (!party) return null;
  return {
    member: {
      userId: principal.context.actorContext.userId,
      ledgerPartyId: party.id,
    },
    actor: principal.context.actorContext,
  };
}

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

/** The member's Amazon account, opening one when exactly one Vendor is Amazon. */
async function amazonBinding(
  db: Database,
  grant: ActiveGrant,
): Promise<CaptureBinding | null> {
  const { member } = grant;
  const found = await resolveRetailerBinding(db, member, "amazon");
  if (found === "ambiguous") return null;
  if (found) return found;
  const vendors = await retailerVendors(db, "amazon");
  if (vendors.length !== 1) return null;
  await openVendorAccount(db, grant, vendors[0]!.shortcode);
  const opened = await resolveRetailerBinding(db, member, "amazon");
  return opened === "ambiguous" ? null : opened;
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

async function ingestRetailerOrder(
  db: Database,
  grant: ActiveGrant,
  order: RetailerIntakeOrder,
): Promise<RetailerIngestOutcome> {
  const { member } = grant;
  const source = await amazonBinding(db, grant);
  if (!source) return "account_conflict";
  const pre = await receiptBinding(db, source, order.pageUrl);
  if (
    !pre ||
    (await orderAccountConflict(
      db,
      pre,
      sourceOrderKey({ vendorId: pre.vendorId, orderId: order.orderId }),
      order.orderId,
    ))
  )
    return "account_conflict";
  const actor = actorFor(member);
  const captured = await withMoneyLock(db, async (tx) => {
    const binding = await receiptBinding(tx, source, order.pageUrl);
    if (!binding) return "account_conflict" as const;
    const key = sourceOrderKey({
      vendorId: binding.vendorId,
      orderId: order.orderId,
    });
    // A sibling retailer's capture of the same order (Amazon mail, a Whole
    // Foods `/fopo/` receipt) converges on one Purchase, so both take every
    // sibling's order lock in one sorted order.
    const siblingKeys = (await loadSiblingVendorIds(tx, binding.vendorId)).map(
      (vendorId) => sourceOrderKey({ vendorId, orderId: order.orderId }),
    );
    const denied = await lockCapture(
      tx,
      source,
      binding,
      [
        key,
        ...siblingKeys,
        retailerIntakeExternalKey(order.retailer, order.orderId),
      ].toSorted(),
      grant.grantId,
    );
    if (denied) return denied;
    const current = await receiptBinding(tx, source, order.pageUrl);
    if (
      current?.vendorAccountId !== binding.vendorAccountId ||
      current.vendorId !== binding.vendorId
    )
      return "account_conflict" as const;
    if (await orderAccountConflict(tx, binding, key, order.orderId))
      return "account_conflict" as const;

    const preview = await readRetailerPreview(
      tx,
      previewInputFromIntake(order, binding),
    );
    const out = await ingestRetailerCapture(
      tx,
      actor,
      binding.ledgerPartyId,
      captureInputFromIntake(order, binding),
    );
    const item = out.items[0]!;
    const settled = await settleCapturedReceipt(tx, actor, {
      vendorId: binding.vendorId,
      vendorAccountId: binding.vendorAccountId,
      ledgerPartyId: binding.ledgerPartyId,
      orderId: order.orderId,
      externalKey: item.externalKey,
      checksum: item.checksum,
      giftCardApplied: order.giftCardApplied,
      giftCardRefunds: order.giftCardRefunds,
    });
    if (item.status === "ingested") await recordGrantCapture(tx, grant.grantId);
    return {
      item,
      purchaseId: settled.purchaseId as string | null,
      match: preview.orders[0]?.status ?? "unknown",
    };
  });
  if (typeof captured === "string") return captured;
  const result: RetailerIntakeResult = {
    status: captured.item.status,
    externalKey: captured.item.externalKey,
    extractionStatus: captured.item.extractionStatus,
    extractionReason: captured.item.extractionReason,
    match: captured.match,
    ...(await purchaseOutcome(
      db,
      captured.purchaseId,
      captured.item.extractionStatus === "needs_review",
    )),
  };
  return result;
}

async function memberPolicies(
  db: Database,
  member: CaptureMember,
  settings: BrowserCompanionSettings,
) {
  const grants = await listMemberGrants(db, member.userId);
  return {
    grants,
    policies: await readVendorPolicies(
      db,
      member,
      settings,
      liveOrigins(grants),
    ),
  };
}

/** A staged media target the member may attach to, or null. */
async function attachTarget(
  db: Database,
  member: CaptureMember,
  entityKind: "product" | "purchase" | "project",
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
    entityKind: "product" | "purchase" | "project";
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
    resolveVendor: async (host) => {
      const found = await resolveClipVendor(db, member, host);
      if (found.kind !== "create") return found;
      await openVendorAccount(db, grant, found.vendorShortcode);
      const [account] = await memberAccounts(db, member, {
        vendorIds: [found.vendorId],
      });
      return account ? { kind: "resolved", account } : { kind: "unknown" };
    },
    ledgerCorroborates: (input) => ledgerCorroborates(db, member, input),
    ingestOrder: ({
      vendor,
      order,
      externalKey,
      alternateExternalKeys,
      gateReasons,
    }) =>
      withMoneyLock(db, async (tx) => {
        const account = vendor.account;
        // The retailer key only names a default capture key; clips pass theirs.
        const binding = toBinding(member, "amazon", account);
        const key = sourceOrderKey({
          vendorId: account.vendorId,
          orderId: order.orderId,
          orderLocator: externalKey.slice(-128),
        });
        const siblingKeys = order.orderId
          ? (await loadSiblingVendorIds(tx, binding.vendorId)).map((vendorId) =>
              sourceOrderKey({ vendorId, orderId: order.orderId }),
            )
          : [];
        const denied = await lockCapture(
          tx,
          binding,
          binding,
          [
            key,
            ...siblingKeys,
            externalKey,
            ...(alternateExternalKeys ?? []),
          ].toSorted(),
          grant.grantId,
          { anyVendor: true },
        );
        if (denied === "grant_revoked" || denied === "binding_invalid")
          return { kind: "refused" as const, reason: denied };
        if (denied)
          return {
            kind: "refused" as const,
            reason: "account_conflict" as const,
          };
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
        // member's explicit release books it.
        if (
          await findUnreleasedHold(tx, member, {
            vendorId: binding.vendorId,
            externalKey,
            alternateExternalKeys,
            orderKey: key,
          })
        )
          return {
            kind: "ingested" as const,
            purchaseId: null,
            purchaseShortcode: null,
            stage: "needs_review" as const,
            reviewReasons: ["existing_browser_hold"],
          };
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
          }),
          reviewHold ? { reviewHold } : undefined,
        );
        const item = out.items[0]!;
        let purchaseId: string | null = null;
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
        }
        if (item.status === "ingested")
          await recordGrantCapture(tx, grant.grantId);
        const reviewReasons = reviewHold
          ? reasons
          : item.extractionStatus === "ok"
            ? []
            : [item.extractionReason ?? "needs_review"];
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
    ownsPurchase: async (purchaseShortcode) =>
      (await attachTarget(db, member, "purchase", purchaseShortcode)) !== null,
    findProduct: async ({ url, identifiers, title }) => {
      const found = await matchProduct(db, member, {
        url,
        identifiers: identifiers.slice(0, 10),
        ...(title ? { title } : {}),
      });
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
    importRecipe: async ({ html, url }) => {
      const operation = requireActor(
        await createRequestContext({
          headers: request.headers,
          actor: { userId: member.userId, sessionId: null, channel: "api" },
        }),
      );
      const parsed = await parseHtmlWorkflow(operation, { html, url });
      const saved = await insertImportWorkflow(operation, parsed, undefined, {
        beforeWrite: (tx) => fenceGrant(tx, grant),
      });
      return { shortcode: saved.id, title: parsed.meta.title };
    },
    attachStaged: (input) => attachStagedMedia(db, grant, actor, input),
    setCover: async (productShortcode, imageId: ImageShortcode) => {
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
    },
    approveDomain: (pageUrl) =>
      withGrantFence(db, grant, (tx) =>
        approveBrowserDomain(tx, member, pageUrl),
      ),
  };
}

type CaptureDeps = Parameters<typeof createCaptureHandlers>[0];

/** The capture endpoint's database-bound handlers, before HTTP wiring. */
export function captureDepsForDatabase(db: Database): CaptureDeps {
  return {
    lookupGrant: (tokenHash) => lookupGrant(db, tokenHash),
    revokeGrantByToken: (tokenHash) => revokeGrantByToken(db, tokenHash),
    sessionMember: memberFrom,

    ingestRetailerOrder: (grant, order) =>
      ingestRetailerOrder(db, grant, order),

    overview: async (member) => {
      const settings = await readMemberSettings(db, member);
      const [{ grants, policies }, handoffs] = await Promise.all([
        memberPolicies(db, member, settings),
        listHandoffs(db, member),
      ]);
      return {
        settings,
        builtInDeniedDomains: [...BROWSER_COMPANION_BUILT_IN_DENIED_DOMAINS],
        grants: grants.map(grantSummary),
        vendorAccounts: policies,
        handoffs,
      };
    },
    insertGrant: (member, deviceLabel, tokenHash) =>
      insertMemberGrant(db, member, deviceLabel, tokenHash),
    revokeMemberGrant: (userId, grantId) =>
      revokeMemberGrant(db, userId, grantId),
    readSettings: (member) => readMemberSettings(db, member),
    updateSettings: (member, patch) => updateMemberSettings(db, member, patch),

    config: async (grant) => {
      await withGrantFence(db, grant, (tx) => touchGrant(tx, grant.grantId));
      const settings = await readMemberSettings(db, grant.member);
      const [{ policies }, handoffs] = await Promise.all([
        memberPolicies(db, grant.member, settings),
        listHandoffs(db, grant.member),
      ]);
      return {
        version: BROWSER_COMPANION_CONFIG_VERSION,
        member: { name: grant.memberName },
        grant: { id: grant.grantId, deviceLabel: grant.deviceLabel },
        settings,
        vendorAccounts: policies,
        approvedDomains: settings.approvedDomains,
        effectiveDeniedDomains: effectiveDeniedDomains(settings),
        activeHandoffs: handoffs,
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
      return handleClip(
        {
          settings,
          deniedDomains: effectiveDeniedDomains(settings),
          ports: clipPorts(
            db,
            grant,
            actor,
            new Request("https://cubby.invalid/"),
          ),
        },
        input,
      );
    },
    context: async (grant, input) => {
      const settings = await readMemberSettings(db, grant.member);
      const { policies } = await memberPolicies(db, grant.member, settings);
      return lookupContext(db, grant.member, settings, input, policies);
    },
    missingOrders: (grant, input) => findMissingOrders(db, grant.member, input),
    claimTask: async (grant, input): Promise<BrowserTaskClaimOut> => {
      const settings = await readMemberSettings(db, grant.member);
      const kinds = input.kinds ?? ["order_detail", "product_enrichment"];
      // Order fetch is gated per account: an explicit account override turns
      // it on even when the member default is off.
      const orderFetch =
        kinds.includes("order_detail") &&
        (await orderFetchEnabled(db, grant.member, settings));
      const enabled = kinds.filter((kind) =>
        kind === "order_detail"
          ? orderFetch
          : settings.backgroundProductEnrichment,
      );
      if (!enabled.length)
        return { task: null, remainingToday: 0, idleReason: "disabled" };
      const candidates = await deriveTaskCandidates(
        db,
        grant.member,
        settings,
        enabled,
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
      return {
        task: {
          id: claimed.row.id,
          kind: claimed.candidate.kind,
          url: claimed.candidate.url,
          targetShortcode: claimed.candidate.targetShortcode,
          vendorAccountId: claimed.candidate.vendorAccountId
            ? await vendorAccountShortcode(
                db,
                claimed.candidate.vendorAccountId,
              )
            : null,
          claimExpiresAt: claimed.row.claimExpiresAt!.toISOString(),
        },
        remainingToday: remaining,
        idleReason: null,
      };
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
        const stillEligible = await targetStillEligible(
          tx,
          grant.member,
          settings,
          row,
        );
        return settleClaim(tx, grant.member, row, input, stillEligible);
      });
    },
    handoffs: async (member) => ({ handoffs: await listHandoffs(db, member) }),
    resumeHandoff: ({ member, grantId }, coordinationId) =>
      grantId
        ? withGrantFence(db, { member, grantId }, (tx) =>
            resumeHandoff(tx, member, coordinationId),
          )
        : resumeHandoff(db, member, coordinationId),
    releaseHeldReceipt: async ({ member, actor }, observationId) => {
      const out = await releaseHeldReceipt(db, actor, member, observationId);
      if (!out.released) return null;
      const [row] = out.purchaseId
        ? await repositoryQueries(db)
            .select({ shortcode: purchase.shortcode })
            .from(purchase)
            .where(eq(purchase.id, out.purchaseId as never))
        : [];
      return {
        released: true,
        purchaseShortcode: row
          ? parseShortcodeFor("purchase", row.shortcode)
          : null,
      };
    },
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
