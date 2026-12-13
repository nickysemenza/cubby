import {
  BROWSER_COMPANION_BUILT_IN_DENIED_DOMAINS,
  BROWSER_COMPANION_CONFIG_VERSION,
  type BrowserCompanionSettings,
  type BrowserTaskClaimOut,
} from "@cubby/schemas/browser-companion";
import { buildActorContext, type ActorContext } from "@cubby/schemas/context";
import {
  parseShortcodeFor,
  type ImageShortcode,
} from "@cubby/schemas/identifiers";
import {
  retailerIntakeExternalKey,
  type RetailerIntakeOrder,
  type RetailerIntakeResult,
} from "@cubby/schemas/retailer-intake";
import { eq } from "drizzle-orm";

import { aiCallOwner } from "~/server/ai/policy/call-owner";
import {
  BROWSER_ORDER_EXTRACTION_FEATURE,
  BROWSER_PRODUCT_EXTRACTION_FEATURE,
} from "~/server/ai/policy/features";
import { runStructuredFeature } from "~/server/ai/run-feature";
import { db as productionDb, type Database } from "~/server/db";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  attachFileToEntity,
  initiateDocumentUpload,
  initiateImageUploadWithoutEntity,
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
  clearAccountHolds,
  listHandoffs,
  readHeldClaim,
  resumeHandoff,
  settleClaim,
} from "../repo/coordination";
import {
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
  type CaptureBinding,
  type CaptureMember,
} from "../repo/grants";
import { readPurchaseStates } from "../repo/purchase-state";
import {
  liveOrigins,
  readMemberSettings,
  readVendorPolicies,
  updateMemberSettings,
} from "../repo/settings";
import { settleCapturedReceipt } from "../repo/settle-receipt";
import { deriveTaskCandidates, targetStillEligible } from "./background-tasks";
import {
  createCaptureHandlers,
  type ActiveGrant,
  type AuthenticatedMember,
  type RetailerIngestOutcome,
} from "./capture-endpoint";
import { handleClip, type ClipPorts } from "./clip-handler";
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

/** Open the member's account at a Vendor that proves itself by its domain. */
async function openVendorAccount(
  db: Database,
  member: CaptureMember,
  vendorShortcode: string,
) {
  const [party] = await repositoryQueries(db)
    .select({ shortcode: ledgerParty.shortcode })
    .from(ledgerParty)
    .where(eq(ledgerParty.id, member.ledgerPartyId));
  if (!party) return;
  await kernelCreate(db, actorFor(member), "vendorAccount", {
    vendorId: vendorShortcode,
    ledgerPartyId: party.shortcode,
  });
}

/** The member's Amazon account, opening one when exactly one Vendor is Amazon. */
async function amazonBinding(
  db: Database,
  member: CaptureMember,
): Promise<CaptureBinding | null> {
  const found = await resolveRetailerBinding(db, member, "amazon");
  if (found === "ambiguous") return null;
  if (found) return found;
  const vendors = await retailerVendors(db, "amazon");
  if (vendors.length !== 1) return null;
  await openVendorAccount(db, member, vendors[0]!.shortcode);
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
  const source = await amazonBinding(db, member);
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
    await clearAccountHolds(tx, member, binding.vendorAccountId);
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
      await openVendorAccount(db, member, found.vendorShortcode);
      const [account] = await memberAccounts(db, member, {
        vendorIds: [found.vendorId],
      });
      return account ? { kind: "resolved", account } : { kind: "unknown" };
    },
    ledgerCorroborates: (input) => ledgerCorroborates(db, member, input),
    ingestOrder: ({ vendor, order, externalKey, reviewHold }) =>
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
          [key, ...siblingKeys, externalKey].toSorted(),
          grant.grantId,
          { anyVendor: true },
        );
        if (denied === "grant_revoked")
          return { kind: "refused" as const, reason: "grant_revoked" as const };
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
          await clearAccountHolds(tx, member, account.vendorAccountId);
        }
        if (item.status === "ingested")
          await recordGrantCapture(tx, grant.grantId);
        const outcome = await purchaseOutcome(
          tx,
          purchaseId,
          item.extractionStatus === "needs_review",
        );
        return {
          kind: "ingested" as const,
          purchaseId,
          purchaseShortcode: outcome.purchaseShortcode,
          stage: outcome.stage,
        };
      }),
    findProduct: async ({ url, identifiers, title }) => {
      const found = await matchProduct(db, {
        url,
        identifiers: identifiers.slice(0, 10),
        ...(title ? { title } : {}),
      });
      return found ? { shortcode: found.shortcode, name: found.name } : null;
    },
    createProduct: async (input) => {
      const shortcode = await kernelCreate(db, actor, "product", {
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
      });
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
      const saved = await insertImportWorkflow(operation, parsed);
      return { shortcode: saved.id, title: parsed.meta.title };
    },
    attachStaged: async ({ entityKind, entityId, uploadId, sourcePageUrl }) => {
      const attached = await attachFileToEntity(
        db,
        {
          entityKind,
          entityId: entityId as never,
          uploadId,
          sourcePageUrl,
          ...(entityKind === "purchase" ? { documentKind: "receipt" } : {}),
        },
        actor,
      );
      return attached.imageId;
    },
    setCover: async (productShortcode, imageId: ImageShortcode) => {
      await setEntityCoverPreference(db, {
        entity: { entityKind: "product", entityId: productShortcode as never },
        mode: "pinned",
        imageId,
      });
    },
    saveSettings: async (settings) => {
      await updateMemberSettings(db, member, settings);
    },
  };
}

export function captureForDatabase(db: Database) {
  return createCaptureHandlers({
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
      await touchGrant(db, grant.grantId);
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
    heartbeat: (grant, input) => recordHeartbeat(db, grant.grantId, input),
    mediaUpload: async (_grant, input) => ({
      uploads: await Promise.all(
        input.files.map(async (file, index) => {
          const filename =
            file.filename ??
            `browser-clip-${index + 1}.${file.contentType === "application/pdf" ? "pdf" : file.contentType.split("/")[1]}`;
          const staged =
            file.contentType === "application/pdf"
              ? await initiateDocumentUpload(db, {
                  filename,
                  size: file.byteLength,
                  contentType: "application/pdf",
                  folder: "browser-companion",
                })
              : await initiateImageUploadWithoutEntity(db, {
                  filename,
                  size: file.byteLength,
                  contentType: file.contentType,
                });
          return {
            stagedMediaKey: staged.imageId,
            uploadUrl: staged.uploadUrl,
            contentType: file.contentType,
          };
        }),
      ),
    }),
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
      );
      const claimed = await withTransactionDatabase(db, (tx) =>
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
      return withTransactionDatabase(db, async (tx) => {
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
    resumeHandoff: (member, coordinationId) =>
      resumeHandoff(db, member, coordinationId),
  });
}

async function vendorAccountShortcode(db: Database, id: string) {
  const [row] = await repositoryQueries(db)
    .select({ shortcode: vendorAccount.shortcode })
    .from(vendorAccount)
    .where(eq(vendorAccount.id, id as never));
  return row ? parseShortcodeFor("vendorAccount", row.shortcode) : null;
}

export const captureHandlers = captureForDatabase(productionDb);
