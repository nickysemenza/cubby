import type {
  BrowserInvestigateInput,
  BrowserInvestigateOut,
  BrowserRunInterventionInput,
  BrowserRunInterventionOut,
  BrowserRunStatusOut,
  BrowserRunUndoOut,
} from "@cubby/schemas/browser-companion";
import {
  browserInterventionKind,
  savedOrderProgress,
  BROWSER_COMMAND_TTL_MS,
  browserInterventionDecisionInput,
  browserUndoDecisionInput,
  productRepairKind,
  purchaseRepairRunInput,
  startPurchaseRepairInput,
  type PurchaseInvestigation,
  type StartPurchaseInvestigationInput,
  type AccountReconciliationRequest,
  type BrowserCommandObservation,
  type BrowserInterventionDecisionInput,
  type BrowserRepairActionOutcome,
  type BrowserRepairApplySummary,
  type BrowserRepairProposalStatus,
  type BrowserRepairUndoRecord,
  type BrowserUndoDecisionInput,
  type PurchaseRepairRunInput,
  type SavedPageRunInput,
  type OrderSearch,
  type RepairAdmission,
  type StartPurchaseRepairInput,
  type StartPurchaseRepairOut,
} from "@cubby/schemas/browser-repair";
import { buildActorContext, type ActorContext } from "@cubby/schemas/context";
import {
  parseEntityId,
  parseEntityRef,
  parseShortcodeFor,
  runEntityId,
  type ImageId,
  type ImageShortcode,
  type LedgerPartyId,
  type ProductId,
  type PurchaseId,
  type PurchaseShortcode,
  type RunId,
  type UserId,
  type VendorAccountId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import {
  coordinatorModelFor,
  importRunAgentIdentity,
} from "@cubby/schemas/import-run-agent";
import { MAIL_ATTACHMENT_MAX_BYTES } from "@cubby/schemas/mailbox-research";
import {
  saveBrowserRepairProposalInput,
  searchRepairProductCandidatesInput,
  type PurchaseRepairContextResult,
  type repairContextSelection,
  type searchRepairProductCandidatesResult,
  type verifyStagedImageResult,
} from "@cubby/schemas/purchase-agent-services";
import { runPurpose, runTrigger } from "@cubby/schemas/run-fields";
import {
  expectsPurchaseItems,
  type ShipmentPurpose,
} from "@cubby/schemas/shipment-fields";
import { normalizeBrowserDomain } from "@cubby/schemas/values/browser-domains";
import { browserOrderKey } from "@cubby/schemas/values/browser-order";
import { ACTIVE_RUN_STATUSES } from "@cubby/schemas/values/client-constants";
import { minorToMoney } from "@cubby/schemas/values/money";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { vendorOrderEvidence } from "@cubby/schemas/vendor-import-fields";
import {
  and,
  asc,
  desc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  type SQL,
  sql,
} from "drizzle-orm";
import type { SelectedFields } from "drizzle-orm/pg-core";
import { z } from "zod";

import { orderNumberTouchesMail } from "~/domains/email/server/repo/email-purchase-links";
import { calculateFinancialReconciliation } from "~/domains/financial-transaction/server/repo/financial-reconciliation";
import { inspectImageFile } from "~/domains/image/server/repo/image-integrity";
import {
  bindStagedImageUpload,
  linkBoundImageUpload,
} from "~/domains/image/server/repo/image-storage";
import {
  lookupBulkProductCandidates,
  productCandidateDedupKey,
} from "~/domains/product/server/repo/bulk-candidates";
import { lookupProductIdentifierSources } from "~/domains/product/server/repo/product-identifier-source";
import { hasRepairProductDependencies } from "~/domains/product/server/repo/repair-dependencies";
import { canCreateReceiptProduct } from "~/domains/purchase-import/server/policy/receipt-product";
import { readAcceptedReceiptProductWork } from "~/domains/purchase-import/server/repo/accepted-receipt-product";
import { closeReceiptRepairRuns } from "~/domains/purchase-import/server/repo/receipt-repair-run";
import { assertCoordinatorSend } from "~/domains/purchase-import/server/service/execution-transport";
import { sameLineTitle } from "~/domains/purchase-money/server/policy/import-lines";
import {
  normalizeOrderKey,
  vendorOrderIdsSql,
} from "~/domains/purchase-money/server/repo/order-identity";
import { readRunItemizations } from "~/domains/purchase-money/server/repo/purchase-itemization";
import {
  emptyPurchaseFinancialAggregate,
  loadPurchaseFinancialAggregates,
  type PurchaseFinancialAggregate,
} from "~/domains/purchase/server/repo/purchase-financial-aggregates";
import {
  joinActiveManualRun,
  lockManualStarts,
} from "~/domains/run/server/repo/active-manual-run";
import type { RunPurposeLifecycle } from "~/domains/run/server/repo/purpose-lifecycle";
import {
  controlRun,
  findRunScopeByShortcode,
  scheduleCoordinatorExecution,
} from "~/domains/run/server/repo/run-control";
import { insertOperation } from "~/domains/run/server/repo/run-operation";
import { reconcileWorkPrioritiesAfterRepairRun } from "~/domains/work/server/repo/work-priority";
import { encodeBase64 } from "~/lib/base64";
import { runDecisionChoice } from "~/server/ai/decision-model";
import { EMBEDDED_IMAGE_MAX_BYTES } from "~/server/ai/policy/decision-choice";
import {
  INCLUDED_COVER_FEATURE,
  BROWSER_STAGED_IMAGE_VERIFY_FEATURE,
} from "~/server/ai/policy/features";
import { runStructuredFeature } from "~/server/ai/run-feature";
import {
  getPurchaseImportRunAgentNamespace,
  runCoordinator,
} from "~/server/cf-env";
import { getS3Object, getS3ObjectRange } from "~/server/clients/s3";
import type { Database } from "~/server/db";
import { advisoryXactLock } from "~/server/db/advisory-lock";
import {
  browserAgentCommand,
  browserCompanionGrant,
  browserMediaReservation,
  browserOrderLocator,
  browserProductEvidence,
  browserRepairProposal,
} from "~/server/db/browser-companion-schema";
import {
  databaseForTransaction,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { outer } from "~/server/db/helpers/related";
import { acquireMoneyLock } from "~/server/db/money-lock";
import {
  repositoryAcquireExclusiveMoneyLock,
  repositoryQueries,
} from "~/server/db/repository-access.boundary";
import {
  entityAttachment,
  expense,
  image as imageTable,
  ledgerParty,
  product,
  purchase,
  run as runTable,
  runOperation,
  vendor,
  vendorAccount,
} from "~/server/db/schema";
import { entityBrowserMutationCommandSchema } from "~/server/entity-kernel/contracts";
import { executeEntity } from "~/server/entity-kernel/execute";
import { preloadEntityRuntime } from "~/server/entity-kernel/plugins";
import { productHasDisplayableImageSql } from "~/server/entity-kernel/repo/image-media-sql";
import {
  AppError,
  constraintViolation,
  createAppError,
} from "~/server/errors/app-error";
import { validateExternalHttpUrl } from "~/server/external-fetch";
import {
  resolveLiveShortcode,
  resolveLiveShortcodes,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { traceRedirects } from "~/server/generic/web-fetch/service/gateway";
import {
  buildCrudServices,
  type CurrentParty,
} from "~/server/http/request-context";
import { canonicalJson, jsonSnapshot } from "~/server/lib/canonical-json";
import { memoryCheckpoint } from "~/server/observability/isolate-activity";

import { isForbiddenBrowserHost, SEED_COMMAND } from "../policy/browser-policy";
import { repairLabel } from "../policy/captured-label";
import { runSite } from "../policy/domain-scope";
import {
  observedParcelOrders,
  supportsOrderFinding,
} from "../policy/order-finding";
import { accountIndex } from "../policy/repair-account-index";
import {
  titleEvidenceTokenSet,
  tokenSetCorroboratesTitle,
} from "../policy/repair-title-proof";
import { keptSavedPage } from "../policy/saved-page";
import { stagedImageEvidence } from "../policy/staged-image-evidence";
import {
  readRunReport,
  reviewedProposal,
  RUN_REPORT,
  type RunReport,
  runReportId,
} from "../repo/browser-repair-state";
import { stageListingReview } from "../repo/captured-label";
import { coverRevision } from "../repo/cover-receipt";
import { verifyCoverOnce } from "../repo/cover-verification";
import { type CaptureMember, fenceGrant, withGrantFence } from "../repo/grants";
import { provenLeads, searchInput } from "../repo/history-walk";
import { readInvestigationTarget } from "../repo/investigation-target";
import {
  BILLING_READING,
  billingFillNeverUndone,
  coveredBillingTargets,
} from "../repo/open-charges";
import { offeredMails } from "../repo/order-mail";
import { orderMemoryKey } from "../repo/order-memory";
import { refuseUnderLaterReceipt } from "../repo/order-number-guard";
import { addTrackingFindings } from "../repo/order-tracking";
import { ORDER_READING } from "../repo/printed-counts";
import { repairProductSources } from "../repo/product-evidence";
import {
  PURCHASE_REPAIR_PICK,
  type PurchaseRepairPick,
} from "../repo/purchase-repair-priority";
import {
  currentRepairTarget,
  isOrderRepair,
  memberOwnsPurchase,
  ownedByReceipt,
  purchaseWindow,
} from "../repo/purchase-scope";
import { mayContinue } from "../repo/repair-admission";
import {
  repairPurchaseEvidence,
  verifiedRepairSettlements,
} from "../repo/repair-purchase-evidence";
import {
  completedObservations,
  completedRunPages,
  observedReceiptSources,
  receiptStart,
} from "../repo/repair-receipt";
import { repairLeftWork, repairSummary } from "../repo/repair-writes";
import { readSignInWait } from "../repo/sign-in-wait";
import { resolveStoreVendor } from "../repo/store-resolver";
import {
  unassignedOrders,
  unassignedBookings,
  checkImportOffers,
} from "../repo/unassigned-orders";
import {
  scopeObservationLinks,
  accountStartPage,
  accountSiteColumns,
  orderStartPage,
  startPages,
  parseVerifiedBrowserUrl,
  commandStillAllowed,
  deliverableObservation,
  isOriginAllowedForRun,
  browserWaiters,
  carrySavedPage,
  deliverPurchaseRepairSignal,
  hasConnectedBrowserGrant,
  loadActivePurchaseRepairRun,
  loadRepairRun,
  orderBinding,
} from "./browser-command-lifecycle";
import type { ActiveGrant } from "./capture-endpoint";
import { coverChoice, coverChoices } from "./cover-choice";

export {
  enqueueBrowserCommand,
  loadActivePurchaseRepairRun,
  readBrowserCommand,
  readInitialBrowserPage,
  claimNextBrowserCommand,
  reportBrowserCommandResult,
} from "./browser-command-lifecycle";

type ActiveRepairRun = NonNullable<
  Awaited<ReturnType<typeof loadActivePurchaseRepairRun>>
>;

const refused = (message: string) =>
  createAppError("RUN_CONTROL_REFUSED", message);
const unsupported = (message: string) =>
  createAppError("OPERATION_KIND_UNSUPPORTED", message);

async function requireRepairRun(db: Database, runId: RunId) {
  const loaded = await loadRepairRun(db, runId);
  if (loaded) return loaded;
  throw createAppError(
    "RUN_NOT_FOUND",
    "Purchase repair Run is not available.",
  );
}

/** What a Run was opened on, in the columns its report is filed under. Null for
 * a saved page that names neither one Purchase nor an account: that report is
 * filed under the Run itself. */
function reportTarget(
  input: PurchaseRepairRunInput,
): Pick<
  typeof browserRepairProposal.$inferInsert,
  "purchaseId" | "vendorAccountId" | "productId"
> | null {
  const none = { purchaseId: null, vendorAccountId: null, productId: null };
  if (input.targetKind === "vendor_account")
    return {
      ...none,
      vendorAccountId: parseEntityId("vendorAccount", input.vendorAccountId),
    };
  if (input.targetKind === "product")
    return { ...none, productId: parseEntityId("product", input.productId) };
  if (input.targetKind === "investigation") return null;
  if (input.targetKind === "saved_page") {
    const named = input.page === "order" ? input.targets[0] : undefined;
    if (!named && !input.vendorAccountId) return null;
    return {
      ...none,
      purchaseId: named ? parseEntityId("purchase", named.purchaseId) : null,
      vendorAccountId: input.vendorAccountId
        ? parseEntityId("vendorAccount", input.vendorAccountId)
        : null,
    };
  }
  return { ...none, purchaseId: parseEntityId("purchase", input.purchaseId) };
}

/** Every photo a page of this Run left staged. */
async function runStagedMedia(db: Database, runId: RunId) {
  const rows = await repositoryQueries(db)
    .select({ observation: browserAgentCommand.observation })
    .from(browserAgentCommand)
    .where(
      and(
        eq(browserAgentCommand.runId, runId),
        eq(browserAgentCommand.status, "completed"),
      ),
    );
  const images = rows.flatMap((row) => row.observation?.images ?? []);
  return new Set(images.flatMap((image) => image.stagedMediaKey ?? []));
}

async function releaseUnusedRunStagedMedia(
  db: Database,
  runId: RunId,
  member: CaptureMember,
  now = new Date(),
): Promise<void> {
  const shortcodes = await runStagedMedia(db, runId);
  if (shortcodes.size === 0) return;
  const imageIds = [
    ...(await resolveLiveShortcodes(db, [...shortcodes], "image")).values(),
  ];
  if (imageIds.length === 0) return;
  await repositoryQueries(db)
    .update(browserMediaReservation)
    .set({ consumedAt: now })
    .where(
      and(
        inArray(browserMediaReservation.imageId, imageIds),
        eq(browserMediaReservation.userId, member.userId),
        eq(browserMediaReservation.ledgerPartyId, member.ledgerPartyId),
        isNull(browserMediaReservation.consumedAt),
      ),
    );
}

const browserProgress = z.object({
  pendingIntervention: z
    .object({
      interventionId: z.string(),
      taskId: z.string(),
      kind: browserInterventionKind,
      prompt: z.string().optional(),
      openUrl: z.string().nullish(),
    })
    .nullish(),
  savedOrders: savedOrderProgress.optional().catch(undefined),
});
async function readBrowserProgressFromAgent(runId: RunId) {
  const agents = getPurchaseImportRunAgentNamespace();
  if (!agents) return null;
  const stub = runCoordinator(
    agents,
    importRunAgentIdentity(runId, "purchase_repair"),
  );
  const response = await stub.fetch(
    new Request("https://purchase-agent.internal/pending-intervention", {
      method: "GET",
    }),
  );
  if (!response.ok) return null;
  return browserProgress.safeParse(await response.json().catch(() => null))
    .data;
}

// ---- Start a purchase_repair Run -----------------------------------------

export async function maybeInsertSeedObservationInTx(args: {
  commandId?: string;
  tx: Parameters<Parameters<typeof withTransaction>[1]>[0];
  seeded: BrowserCommandObservation | undefined;
  runId: RunId;
  ledgerPartyId: LedgerPartyId;
  userId: UserId;
  generation: string;
  targetGrantId?: string;
  input: PurchaseRepairRunInput;
}) {
  const { seeded, input } = args;
  if (!seeded || seeded.challenge.detected || seeded.incomplete) return false;
  const seedUrl = parseVerifiedBrowserUrl(seeded.finalUrl);
  if (
    !seedUrl ||
    !isOriginAllowedForRun(seedUrl.hostname, input.allowedOrigins)
  ) {
    return false;
  }
  const now = new Date();
  await args.tx.insert(browserAgentCommand).values({
    id: args.commandId ?? crypto.randomUUID(),
    runId: args.runId,
    ledgerPartyId: args.ledgerPartyId,
    userId: args.userId,
    generation: args.generation,
    piTaskId: SEED_COMMAND,
    kind: "read",
    url: seedUrl.toString(),
    expectedHost: seedUrl.hostname.toLowerCase(),
    status: "completed",
    targetGrantId: args.targetGrantId ?? null,
    claimedByGrantId: args.targetGrantId ?? null,
    observation: {
      ...scopeObservationLinks(seeded, input.allowedOrigins),
      url: seedUrl.toString(),
      finalUrl: seedUrl.toString(),
      origin: seedUrl.origin,
    },
    expiresAt: new Date(now.getTime() + BROWSER_COMMAND_TTL_MS),
    createdAt: now,
    updatedAt: now,
    completedAt: now,
  });
  return true;
}

/** Create a repair Run with its first page and queue it, all or nothing. */
async function insertRepairRun(
  tx: Parameters<Parameters<typeof withTransaction>[1]>[0],
  {
    actor,
    party,
    seeded,
    ...row
  }: {
    actor: { userId: UserId; name: string | null; email: string | null };
    party: CurrentParty;
    vendorId: VendorId | null;
    vendorAccountId: VendorAccountId | null;
    trigger: "scheduled" | "manual";
    cause: "scheduled" | "member_request" | "source_discovered";
    clientKey: string | null;
    predecessorRunId?: RunId;
    notes: string;
    input: PurchaseRepairRunInput;
    seeded: BrowserCommandObservation | undefined;
  },
) {
  const id = runEntityId.parse(crypto.randomUUID());
  const eventId = crypto.randomUUID();
  const run = await insertWithShortcode(tx, "run", {
    id,
    ledgerPartyId: party.id,
    actorUserId: actor.userId,
    actorName: actor.name ?? party.name,
    actorEmail: actor.email ?? "",
    actorLedgerPartyShortcode: party.shortcode,
    actorLedgerPartyName: party.name,
    actorLedgerPartyKind: "person",
    purpose: runPurpose.enum.purchase_repair,
    coordinatorModel: coordinatorModelFor("purchase_repair"),
    status: "running",
    dispatchEventId: eventId,
    agentSessionId: importRunAgentIdentity(id, "purchase_repair"),
    ...row,
  });
  await scheduleCoordinatorExecution(databaseForTransaction(tx), {
    runId: run.id,
    purpose: runPurpose.enum.purchase_repair,
    trigger: row.trigger,
    memberRequested: row.cause === "member_request",
    isNewRun: true,
  });
  // Persist a validated fresh tab observation as completed seed command
  // evidence so Pi's first read_page returns instantly without reopening
  // the active tab, while preserving follow_link provenance and limits.
  const hasPage = await maybeInsertSeedObservationInTx({
    tx,
    seeded,
    runId: run.id,
    ledgerPartyId: party.id,
    userId: actor.userId,
    generation: eventId,
    targetGrantId: row.input.targetGrantId,
    input: row.input,
  });
  return {
    runId: run.id,
    runShortcode: parseShortcodeFor("run", run.shortcode),
    hasPage,
  };
}

type RepairStartOptions = {
  beforeWrite?: (tx: Database) => Promise<void>;
  investigation?: PurchaseInvestigation;
  targetGrantId?: string;
  initialObservation?: BrowserCommandObservation;
  /** Nobody asked for this Run. The key admits it once. */
  scheduled?: {
    clientKey: string;
    admission?: RepairAdmission;
    search?: OrderSearch;
    researchGrantId?: string;
    pick?: PurchaseRepairPick;
  };
};

function admitRepairRun(
  db: Database,
  plan: Omit<
    Parameters<typeof insertRepairRun>[1],
    "trigger" | "cause" | "clientKey" | "seeded"
  >,
  options?: RepairStartOptions,
): Promise<StartPurchaseRepairOut> {
  const { actor, party, vendorAccountId } = plan;
  const member = { userId: actor.userId, ledgerPartyId: party.id };
  const scheduled = options?.scheduled;
  return withTransaction(db, async (tx) => {
    const txDb = databaseForTransaction(tx);
    await options?.beforeWrite?.(txDb);
    const input: PurchaseRepairRunInput =
      plan.input.targetKind === "investigation"
        ? plan.input
        : {
            ...plan.input,
            ...(options?.targetGrantId && {
              targetGrantId: options.targetGrantId,
            }),
            ...(scheduled?.admission && { admission: scheduled.admission }),
            ...(scheduled?.search && { search: scheduled.search }),
          };
    if (input.kind === "purchase_repair" && !scheduled) {
      // A repeat click joins the same grant and selection. Only the creator
      // seeds the Run. New evidence belongs to an explicit browser_reread.
      const active = await joinActiveManualRun(tx, member, {
        ...input,
        kind: input.kind,
      });
      if (active) return active;
    }
    if (vendorAccountId) {
      await advisoryXactLock(tx, "run-vendor-account", vendorAccountId);
      const active = await tx
        .select({
          runPublicId: runTable.shortcode,
          search: sql<boolean>`${runTable.input}->'search' IS NOT NULL`,
        })
        .from(runTable)
        .where(
          and(
            eq(runTable.vendorAccountId, vendorAccountId),
            inArray(runTable.status, [...ACTIVE_RUN_STATUSES]),
          ),
        );
      // A search nobody asked for gives way to its member.
      if (!scheduled && active.every(({ search }) => search))
        for (const { runPublicId } of active)
          await controlRun(txDb, buildActorContext(actor.userId), {
            runPublicId,
            action: "cancel",
          });
      else if (active.length)
        throw refused(
          "Another Run is active on this account. Finish or stop it before changing the scope.",
        );
    }
    const { runId, runShortcode } = await insertRepairRun(tx, {
      ...plan,
      input,
      trigger: scheduled ? runTrigger.enum.scheduled : runTrigger.enum.manual,
      cause: scheduled ? "scheduled" : "member_request",
      clientKey: scheduled?.clientKey ?? null,
      seeded: options?.initialObservation,
    });
    if (scheduled?.pick)
      await insertOperation(tx, {
        runId,
        operationId: PURCHASE_REPAIR_PICK,
        kind: PURCHASE_REPAIR_PICK,
        inputFingerprint: scheduled.clientKey,
        state: "completed",
        result: scheduled.pick,
      });
    return { runId, runShortcode, created: true };
  });
}

async function resolveVendorAccountFocusTargets(
  db: Database,
  member: CaptureMember,
  vendorAccountId: VendorAccountId,
  vendorId: VendorId,
  focusOrderIds?: readonly string[],
  focusPurchaseShortcodes?: readonly PurchaseShortcode[],
): Promise<{
  focusOrderIds: string[];
  focusPurchaseShortcodes: PurchaseShortcode[];
}> {
  let validatedFocusPurchases: PurchaseShortcode[] = [];
  if (focusPurchaseShortcodes?.length) {
    const owned = await repositoryQueries(db)
      .select({ shortcode: purchase.shortcode })
      .from(purchase)
      .where(
        and(
          inArray(purchase.shortcode, focusPurchaseShortcodes),
          eq(purchase.vendorAccountId, vendorAccountId),
          eq(purchase.vendorId, vendorId),
          memberOwnsPurchase(member),
          notDeleted(purchase),
        ),
      );
    // Repeated requests join by stored input, independent of the query plan.
    validatedFocusPurchases = owned
      .map((r) => parseShortcodeFor("purchase", r.shortcode))
      .sort()
      .slice(0, 20);
  }
  const dedupedFocusOrderIds: string[] = [];
  const seenFocusKeys = new Set<string>();
  for (const rawId of focusOrderIds ?? []) {
    const k = normalizeOrderKey(rawId);
    if (k && !seenFocusKeys.has(k)) {
      seenFocusKeys.add(k);
      dedupedFocusOrderIds.push(rawId.trim());
    }
  }
  return {
    focusOrderIds: dedupedFocusOrderIds.slice(0, 30),
    focusPurchaseShortcodes: validatedFocusPurchases,
  };
}

function productResearchKind(includedOnly?: boolean) {
  return includedOnly
    ? productRepairKind.enum.included_product_research
    : productRepairKind.enum.public_product_research;
}

function validateResearch(
  input: { publicResearch?: boolean; mode: string; url?: string | null },
  targetGrantId?: string,
) {
  const publicResearch = input.publicResearch === true;
  if (
    publicResearch &&
    (input.mode !== "investigate" || targetGrantId || input.url)
  )
    throw refused(
      "Public product research requires a preview-only Run without a browser target.",
    );
  return publicResearch;
}

async function planAccountRepair(
  db: Database,
  member: CaptureMember,
  input: Extract<StartPurchaseRepairInput, { vendorAccountShortcode: string }>,
  collectOrigins: (candidates: Array<string | null | undefined>) => string[],
  seeded: boolean,
) {
  const q = repositoryQueries(db);
  const request = input.reconciliation;
  if (
    (request?.from || request?.to) &&
    (input.url ||
      input.focusOrderNumbers?.length ||
      input.focusPurchaseShortcodes?.length ||
      seeded)
  )
    throw refused(
      "Start a dated reconciliation from the account without a page or order selection.",
    );
  const [accountRow] = await q
    .select({
      id: vendorAccount.id,
      shortcode: vendorAccount.shortcode,
      vendorId: vendorAccount.vendorId,
    })
    .from(vendorAccount)
    .where(
      and(
        eq(vendorAccount.shortcode, input.vendorAccountShortcode),
        eq(vendorAccount.ledgerPartyId, member.ledgerPartyId),
        notDeleted(vendorAccount),
      ),
    )
    .limit(1);
  if (!accountRow) {
    throw createAppError(
      "VENDOR_ACCOUNT_NOT_FOUND",
      "Vendor account was not found for this member.",
    );
  }
  const [vendorRow] = await q
    .select({ name: vendor.name, website: vendor.website })
    .from(vendor)
    .where(and(eq(vendor.id, accountRow.vendorId), notDeleted(vendor)))
    .limit(1);
  // Stored detail URLs are canonical HTTPS. Rank one page per host so
  // repeated receipts cannot crowd another storefront out of the Run.
  const host = sql<string>`split_part(${browserOrderLocator.detailUrl}, '/', 3)`;
  const latestPerHost = q
    .selectDistinctOn([host], {
      detailUrl: browserOrderLocator.detailUrl,
      updatedAt: browserOrderLocator.updatedAt,
    })
    .from(browserOrderLocator)
    .innerJoin(purchase, eq(purchase.id, browserOrderLocator.purchaseId))
    .where(
      and(
        eq(browserOrderLocator.ledgerPartyId, member.ledgerPartyId),
        eq(browserOrderLocator.vendorId, accountRow.vendorId),
        isNotNull(browserOrderLocator.detailUrl),
        eq(purchase.vendorAccountId, accountRow.id),
        purchaseWindow(request),
        eq(purchase.vendorId, accountRow.vendorId),
        memberOwnsPurchase(member),
        notDeleted(purchase),
      ),
    )
    .orderBy(
      host,
      desc(browserOrderLocator.updatedAt),
      asc(browserOrderLocator.detailUrl),
    )
    .as("latest_per_host");
  const locators = await q
    .select({ detailUrl: latestPerHost.detailUrl })
    .from(latestPerHost)
    .orderBy(desc(latestPerHost.updatedAt), asc(latestPerHost.detailUrl))
    .limit(10);
  const pages = locators.flatMap((row) => {
    const page = parseVerifiedBrowserUrl(row.detailUrl);
    return page ? [page] : [];
  });
  const website = parseVerifiedBrowserUrl(vendorRow?.website);
  const initialParsed =
    parseVerifiedBrowserUrl(input.url) ?? website ?? pages[0] ?? null;
  const allowedOrigins = collectOrigins([
    initialParsed?.hostname,
    website?.hostname,
    ...pages.map((page) => page.hostname),
  ]);
  // Revalidate focused Purchase shortcodes against member-owned live rows on this account.
  const focus = await resolveVendorAccountFocusTargets(
    db,
    member,
    accountRow.id,
    accountRow.vendorId,
    input.focusOrderNumbers,
    input.focusPurchaseShortcodes,
  );
  const runNotes = `${input.mode === "repair" ? "Investigate & repair" : "Investigate"} ${accountRow.shortcode}${vendorRow?.name ? ` (${vendorRow.name})` : ""}`;
  const runInput: PurchaseRepairRunInput = {
    kind: "purchase_repair",
    targetKind: "vendor_account",
    mode: input.mode,
    ...(input.reconciliation && { reconciliation: input.reconciliation }),
    ...(input.includedOnly && { includedOnly: true as const }),
    vendorAccountId: accountRow.id,
    vendorAccountShortcode: parseShortcodeFor(
      "vendorAccount",
      accountRow.shortcode,
    ),
    vendorId: accountRow.vendorId,
    vendorName: vendorRow?.name ?? accountRow.shortcode,
    initialUrl: initialParsed?.toString() ?? null,
    allowedOrigins,
    ...(focus.focusOrderIds.length > 0
      ? { focusOrderIds: focus.focusOrderIds }
      : {}),
    ...(focus.focusPurchaseShortcodes.length > 0
      ? { focusPurchaseShortcodes: focus.focusPurchaseShortcodes }
      : {}),
  };
  return {
    runInput,
    runNotes,
    accountId: accountRow.id,
    vendorId: accountRow.vendorId,
  };
}

// An order can have several page keys, including receipt fingerprints with
// no URL. A single purchase needs only the newest usable page.
async function repairOrderPages(
  db: Database,
  member: CaptureMember,
  ids: PurchaseId[],
) {
  const byPurchase = new Map<PurchaseId, string>();
  if (ids.length) {
    const rows = await repositoryQueries(db)
      .select({
        purchaseId: purchase.id,
        detailUrl: browserOrderLocator.detailUrl,
      })
      .from(browserOrderLocator)
      .innerJoin(purchase, eq(purchase.id, browserOrderLocator.purchaseId))
      .where(
        and(
          inArray(purchase.id, ids),
          eq(browserOrderLocator.ledgerPartyId, member.ledgerPartyId),
          isNotNull(browserOrderLocator.detailUrl),
          eq(browserOrderLocator.vendorId, purchase.vendorId),
          memberOwnsPurchase(member),
          notDeleted(purchase),
        ),
      )
      .groupBy(purchase.id, browserOrderLocator.detailUrl)
      .orderBy(
        desc(sql`max(${browserOrderLocator.updatedAt})`),
        asc(purchase.id),
        asc(browserOrderLocator.detailUrl),
      );
    for (const row of rows) {
      const url = parseVerifiedBrowserUrl(row.detailUrl)?.toString();
      if (!url) continue;
      if (!byPurchase.has(row.purchaseId)) byPurchase.set(row.purchaseId, url);
    }
  }
  return byPurchase;
}

// A Vendor resolves to the same account Run as an explicit account start.
// VendorAccount_vendor_member_key permits just one live row per pair.
async function resolveRepairTarget(
  db: Database,
  party: CurrentParty,
  input: StartPurchaseRepairInput,
): Promise<Exclude<StartPurchaseRepairInput, { vendorShortcode: string }>> {
  if (!("vendorShortcode" in input)) return input;
  const [row] = await repositoryQueries(db)
    .select({ shortcode: vendorAccount.shortcode })
    .from(vendorAccount)
    .innerJoin(vendor, eq(vendor.id, vendorAccount.vendorId))
    .where(
      and(
        eq(vendor.shortcode, input.vendorShortcode),
        notDeleted(vendor),
        eq(vendorAccount.ledgerPartyId, party.id),
        notDeleted(vendorAccount),
      ),
    )
    .limit(1);
  if (!row)
    throw createAppError(
      "VENDOR_ACCOUNT_NOT_FOUND",
      "No active account for this vendor belongs to this member.",
    );
  return {
    vendorAccountShortcode: parseShortcodeFor("vendorAccount", row.shortcode),
    mode: input.mode,
    reconciliation: input.reconciliation,
    ...(input.includedOnly && { includedOnly: true as const }),
  };
}

export async function startPurchaseRepairRun(
  db: Database,
  actor: {
    userId: UserId;
    name: string | null;
    email: string | null;
  },
  party: CurrentParty,
  rawInput: StartPurchaseRepairInput,
  options?: RepairStartOptions,
): Promise<StartPurchaseRepairOut> {
  const input = await resolveRepairTarget(
    db,
    party,
    startPurchaseRepairInput.parse(rawInput),
  );
  const member: CaptureMember = {
    userId: actor.userId,
    ledgerPartyId: party.id,
  };
  const q = repositoryQueries(db);

  const collectOrigins = (candidates: Array<string | null | undefined>) => {
    const set = new Set<string>();
    for (const candidate of candidates) {
      if (!candidate) continue;
      const site = runSite(candidate);
      if (site && !isForbiddenBrowserHost(site)) set.add(site);
    }
    return [...set].slice(0, 12);
  };

  let runInput: PurchaseRepairRunInput;
  let runVendorId: VendorId | null;
  let runVendorAccountId: VendorAccountId | null = null;
  let runNotes: string;

  if ("vendorAccountShortcode" in input) {
    const account = await planAccountRepair(
      db,
      member,
      input,
      collectOrigins,
      Boolean(options?.initialObservation),
    );
    runInput = account.runInput;
    runNotes = account.runNotes;
    runVendorId = account.vendorId;
    runVendorAccountId = account.accountId;
  } else if ("productShortcode" in input) {
    const [productRow] = await q
      .select({
        id: product.id,
        shortcode: product.shortcode,
        name: product.name,
        brandId: product.brandId,
      })
      .from(product)
      .where(
        and(eq(product.shortcode, input.productShortcode), notDeleted(product)),
      )
      .limit(1);
    if (!productRow) {
      throw createAppError("PRODUCT_NOT_FOUND", "Product was not found.");
    }
    const publicResearch = validateResearch(input, options?.targetGrantId);
    const [extRows, evRows] = publicResearch
      ? [[], []]
      : await repairProductSources(db, party.id, productRow.id);
    const initialParsed =
      parseVerifiedBrowserUrl(input.url) ??
      [...extRows, ...evRows]
        .map((r) => parseVerifiedBrowserUrl(r.url))
        .find((u): u is URL => Boolean(u)) ??
      null;
    const allowedOrigins = collectOrigins([
      initialParsed?.hostname,
      // Reserve the first visit, then prefer recent sightings from this
      // member before filling remaining slots with catalog origins.
      ...evRows.map((r) => parseVerifiedBrowserUrl(r.url)?.hostname),
      ...extRows.map((r) => parseVerifiedBrowserUrl(r.url)?.hostname),
    ]);
    runVendorId = evRows[0]?.vendorId ?? productRow.brandId ?? null;
    runNotes = publicResearch
      ? "Research public product evidence"
      : `${input.mode === "repair" ? "Investigate & enrich" : "Investigate"} ${productRow.shortcode} (${productRow.name.slice(0, 80)})`;
    runInput = {
      ...(publicResearch
        ? {
            kind: productResearchKind(input.includedOnly),
            publicResearch: true as const,
            researchGrantId: options?.scheduled?.researchGrantId,
          }
        : { kind: "purchase_repair" as const }),
      targetKind: "product",
      mode: input.mode,
      productId: productRow.id,
      productShortcode: parseShortcodeFor("product", productRow.shortcode),
      productName: productRow.name,
      vendorId: runVendorId,
      initialUrl: initialParsed?.toString() ?? null,
      allowedOrigins,
    };
  } else {
    const [target] = await q
      .select({
        id: purchase.id,
        shortcode: purchase.shortcode,
        orderId: purchase.orderId,
        vendorId: purchase.vendorId,
      })
      .from(purchase)
      .where(
        and(
          eq(purchase.shortcode, input.purchaseShortcode),
          ownedByReceipt(member),
          notDeleted(purchase),
        ),
      )
      .limit(1);

    if (!target) {
      throw createAppError(
        "PURCHASE_NOT_FOUND",
        "No purchase of this member has that code. If its purchaser is missing, set who bought it, then start again.",
      );
    }

    const [vendorRow] = target.vendorId
      ? await q
          .select({ ...accountSiteColumns, name: vendor.name })
          .from(vendor)
          .where(and(eq(vendor.id, target.vendorId), notDeleted(vendor)))
          .limit(1)
      : [];

    // A Run nobody asked for opens only the page it was given, if any.
    const known = options?.scheduled ? [] : [target.id];
    const pages = await repairOrderPages(db, member, known);
    const saved = orderStartPage(pages, vendorRow, target, options);
    const initialParsed = parseVerifiedBrowserUrl(input.url) ?? saved;

    const allowedOrigins = collectOrigins([
      ...[initialParsed, saved].map((page) => page?.hostname),
      ...startPages(vendorRow),
    ]);

    const hint =
      !initialParsed &&
      !options?.scheduled &&
      !options?.investigation &&
      target.orderId
        ? await receiptStart(db, member, target.id, async (link) => {
            if (!isOriginAllowedForRun(link.hostname, allowedOrigins))
              return null;
            const trace = await traceRedirects(
              {
                url: validateExternalHttpUrl(link),
                caller: "link_unwrap",
                maxHops: 1,
                timeoutMs: 2500,
                step: () => ({ kind: "stop" }),
              },
              { egress: null },
            );
            return trace.target;
          })
        : null;
    runVendorId = target.vendorId ?? null;
    runNotes = `${input.mode === "repair" ? "Investigate & repair" : "Investigate"} ${target.shortcode}${vendorRow?.name ? ` (${vendorRow.name})` : ""}`;
    runInput = {
      kind: "purchase_repair",
      targetKind: "purchase",
      mode: input.mode,
      ...(options?.investigation && { investigation: options.investigation }),
      ...(input.reconciliation && { reconciliation: input.reconciliation }),
      ...(input.includedOnly && { includedOnly: true as const }),
      ...(hint &&
        isOriginAllowedForRun(new URL(hint.url).hostname, allowedOrigins) && {
          receiptStart: hint,
        }),
      purchaseId: target.id,
      purchaseShortcode: parseShortcodeFor("purchase", target.shortcode),
      initialUrl: initialParsed?.toString() ?? null,
      allowedOrigins,
    };
  }

  return admitRepairRun(
    db,
    {
      actor,
      party,
      vendorId: runVendorId,
      vendorAccountId: runVendorAccountId,
      notes: runNotes,
      input: runInput,
    },
    options,
  );
}

export async function startPurchaseInvestigation(
  db: Database,
  actor: Parameters<typeof startPurchaseRepairRun>[1],
  party: CurrentParty,
  { mode, ...investigation }: StartPurchaseInvestigationInput,
): Promise<StartPurchaseRepairOut> {
  const member = { userId: actor.userId, ledgerPartyId: party.id };
  const scope = await readInvestigationTarget(db, member, investigation.target);
  // An itemization can retire the expense that opened the investigation.
  const expensePurchase =
    mode === "repair" && investigation.target.entity === "expense"
      ? scope.householdReceipt?.purchase
      : null;
  const lockedScope = async (tx: Database) => {
    if (expensePurchase)
      await repositoryQueries(tx)
        .select({ id: expense.id })
        .from(expense)
        .where(eq(expense.shortcode, investigation.target.id))
        .for("share");
    const current = await readInvestigationTarget(
      tx,
      member,
      investigation.target,
      scope.purchase ?? null,
    );
    if (
      expensePurchase &&
      (current.householdReceipt?.purchase !== expensePurchase ||
        current.householdReceipt.purchaserPartyId !==
          scope.householdReceipt?.purchaserPartyId)
    )
      throw refused(
        "The Expense's household Purchase changed. Start a fresh investigation.",
      );
  };
  if (scope.purchase)
    return startPurchaseRepairRun(
      db,
      actor,
      party,
      {
        purchaseShortcode: scope.purchase,
        mode,
      },
      { investigation, beforeWrite: lockedScope },
    );

  return admitRepairRun(
    db,
    {
      actor,
      party,
      input: {
        kind: "purchase_repair",
        targetKind: "investigation",
        mode,
        investigation: expensePurchase
          ? {
              ...investigation,
              target: { entity: "purchase", id: expensePurchase },
            }
          : investigation,
        initialUrl: null,
        allowedOrigins: [],
      },
      vendorId: scope.vendorId,
      vendorAccountId: null,
      notes:
        mode === "repair"
          ? "Investigate and repair order evidence"
          : "Investigate order evidence",
    },
    { beforeWrite: lockedScope },
  );
}

/** The page with only those photos this browser still holds for its member. */
async function withHeldPhotos(
  db: Database,
  { member, grantId }: ActiveGrant,
  page: BrowserCommandObservation,
): Promise<BrowserCommandObservation> {
  const keys = page.images.flatMap(
    ({ stagedMediaKey }) => stagedMediaKey ?? [],
  );
  if (!keys.length) return page;
  const images = await resolveLiveShortcodes(db, keys, "image");
  const held = await repositoryQueries(db)
    .select({ id: browserMediaReservation.imageId })
    .from(browserMediaReservation)
    .where(
      and(
        inArray(browserMediaReservation.imageId, [...images.values()]),
        eq(browserMediaReservation.userId, member.userId),
        eq(browserMediaReservation.ledgerPartyId, member.ledgerPartyId),
        eq(browserMediaReservation.grantId, grantId),
        isNull(browserMediaReservation.consumedAt),
      ),
    );
  const ids = new Set<string>(held.map(({ id }) => id));
  return {
    ...page,
    images: page.images.map((image) => ({
      ...image,
      stagedMediaKey:
        image.stagedMediaKey && ids.has(images.get(image.stagedMediaKey) ?? "")
          ? image.stagedMediaKey
          : null,
    })),
  };
}

/**
 * Start a Run on one page the member's browser saved, or join the Run that got
 * this very page before. It opens nothing and asks nobody. The caller names the
 * Purchases the Run may change: the server found them, never a model.
 *
 * Throws before there is a Run when the page cannot serve. The Run then owns the
 * `photos` it returns and lets go of them when it ends, so the caller releases
 * only its other uploads.
 */
export async function startSavedPageRun(
  db: Database,
  grant: ActiveGrant,
  saved: Pick<
    SavedPageRunInput,
    "page" | "authority" | "fingerprint" | "enrichOnly"
  > & {
    observation: BrowserCommandObservation;
    purchaseShortcodes: readonly PurchaseShortcode[];
  },
): Promise<StartPurchaseRepairOut & { photos: ImageShortcode[] }> {
  const { member, grantId } = grant;
  const { page, authority, fingerprint } = saved;
  const url = parseVerifiedBrowserUrl(saved.observation.finalUrl);
  if (!url) throw refused("Cubby can't use this page's address.");
  const kept = keptSavedPage(saved.observation, url.href, saved);
  if (!kept.page) throw refused(kept.errorMessage);
  const observation = kept.page;

  return withTransaction(db, async (tx) => {
    const inTx = databaseForTransaction(tx);
    // Holds the browser's row, so two deliveries of one page take turns.
    await fenceGrant(inTx, grant);
    const party = await resolveGrantParty(inTx, grant);
    const store = await resolveStoreVendor(inTx, member, url.hostname);
    if (store.kind !== "resolved")
      throw refused("Cubby doesn't know which store this page belongs to.");
    const asked = new Set(saved.purchaseShortcodes);
    const purchases = asked.size
      ? await tx
          .select({ id: purchase.id, shortcode: purchase.shortcode })
          .from(purchase)
          .where(
            and(
              inArray(purchase.shortcode, [...asked]),
              inArray(purchase.vendorId, store.vendor.vendorIds),
              memberOwnsPurchase(member),
              notDeleted(purchase),
              page === "billing" ? billingFillNeverUndone : undefined,
            ),
          )
      : [];
    const input = purchaseRepairRunInput.safeParse({
      kind: "purchase_repair",
      targetKind: "saved_page",
      mode: "repair",
      page,
      authority,
      fingerprint,
      vendorId: store.vendor.vendorId,
      vendorName: store.vendor.vendorName,
      vendorAccountId: store.account?.vendorAccountId ?? null,
      targets: purchases.map(({ id, shortcode }) => ({
        purchaseId: id,
        purchaseShortcode: parseShortcodeFor("purchase", shortcode),
      })),
      initialUrl: url.href,
      allowedOrigins: [runSite(url.hostname) ?? url.hostname],
      ...(saved.enrichOnly && { enrichOnly: true as const }),
      targetGrantId: grantId,
    } satisfies SavedPageRunInput);
    if (
      purchases.length !== asked.size ||
      !input.success ||
      input.data.targetKind !== "saved_page"
    )
      throw refused("These purchases can't be changed from this page.");

    // One page joins the Run of the same authority and the same Purchases while
    // that Run works and once it finished. A Run that did not finish holds back
    // nobody: Capture offers its page again.
    const isMember = authority === "member";
    const { targets } = input.data;
    const sameTargets = sql`${JSON.stringify(targets)}::jsonb`;
    const [prior] = await tx
      .select({
        id: runTable.id,
        shortcode: runTable.shortcode,
        status: runTable.status,
      })
      .from(runTable)
      .where(
        and(
          eq(runTable.purpose, runPurpose.enum.purchase_repair),
          eq(runTable.actorUserId, member.userId),
          eq(runTable.ledgerPartyId, member.ledgerPartyId),
          runIsLive,
          sql`${runTable.input} @> ${JSON.stringify({
            targetKind: "saved_page",
            page,
            authority,
            fingerprint,
            vendorId: input.data.vendorId,
            vendorAccountId: input.data.vendorAccountId,
            targetGrantId: grantId,
          })}::jsonb`,
          sql`(${runTable.input} ? 'enrichOnly') = ${!!saved.enrichOnly}`,
          // Containment one way would let no targets match any.
          sql`${runTable.input}->'targets' @> ${sameTargets}`,
          page === "billing"
            ? coveredBillingTargets(sameTargets)
            : sql`${runTable.input}->'targets' <@ ${sameTargets}`,
          notInArray(runTable.status, [
            "failed",
            "cancelled",
            "dispatch_failed",
          ]),
          // `stoppedEarly`, which Capture reads as failed.
          sql`NOT (${runTable.status} = ${"completed"} AND coalesce(${runTable.dispatchError}, '') <> '')`,
        ),
      )
      .orderBy(desc(runTable.startedAt))
      .limit(1);
    // A member who took the items back since and asks again means it. Capture
    // never does, and an undone billing fill was refused above.
    const takenBack =
      isMember &&
      page === "order" &&
      prior?.status === "completed" &&
      (await readRunItemizations(inTx, prior.id)).some((write) => write.undone);
    // Pi can finish with a report after the independent reader failed.
    // A member can retry that failure, never a completed disagreement.
    const retryReading =
      isMember &&
      prior?.status === "completed" &&
      (await tx.$count(
        runOperation,
        and(
          eq(runOperation.runId, prior.id),
          eq(
            runOperation.kind,
            page === "billing" ? BILLING_READING : ORDER_READING,
          ),
          eq(runOperation.state, "failed"),
        ),
      )) > 0;
    if (prior && !takenBack && !retryReading)
      return {
        runId: prior.id,
        runShortcode: parseShortcodeFor("run", prior.shortcode),
        created: false,
        photos: [...(await runStagedMedia(inTx, prior.id))],
      };

    const { runId, runShortcode, hasPage } = await insertRepairRun(tx, {
      actor: { userId: member.userId, name: grant.memberName, email: null },
      party,
      vendorId: store.vendor.vendorId,
      // No claim on the account: other Runs may work on it meanwhile.
      vendorAccountId: null,
      trigger: "manual",
      cause: isMember ? "member_request" : "source_discovered",
      clientKey: null,
      notes: `Read the ${page === "order" ? "order" : "billing history"} saved from ${store.vendor.vendorName}`,
      input: input.data,
      seeded: await withHeldPhotos(inTx, grant, observation),
    });
    if (!hasPage) throw refused("Cubby can't use this page.");
    return {
      runId,
      runShortcode,
      created: true,
      photos: [...(await runStagedMedia(inTx, runId))],
    };
  });
}

// ---- Context loader for Pi `inspect_target_purchase` ---------------------

function purchaseRepairAssessment(snapshot: {
  orderEvidence: typeof vendor.$inferSelect.orderEvidence;
  shipments: Array<{
    purpose: ShipmentPurpose;
    items: readonly unknown[];
    itemConflict?: boolean;
  }>;
  orderId: string | null;
  orderUrl: string | null;
  expenses: Array<{
    kind: string;
    amountMinor: bigint | number | null;
    future: boolean;
    productShortcode: string | null;
    productExpected: boolean;
    productHasImage: boolean;
    packageConflict: boolean;
  }>;
  itemsMissing: boolean;
  verifiedSettlement: boolean;
  financialAggregate: PurchaseFinancialAggregate;
}) {
  const gaps: string[] = [];
  if (
    snapshot.itemsMissing &&
    snapshot.orderEvidence !== vendorOrderEvidence.enum.not_expected
  )
    gaps.push("missing_items");
  if (
    snapshot.shipments.some(
      (s) => expectsPurchaseItems(s.purpose) && !s.items.length,
    )
  )
    gaps.push("shipment_contents");
  if (snapshot.shipments.some((s) => s.itemConflict))
    gaps.push("shipment_item_integrity");
  if (snapshot.shipments.some((s) => s.purpose === "unknown"))
    gaps.push("shipment_purpose");
  // A receipt can carry an identifier without an online detail page.
  // Keep recorded locators visible even when the vendor expects no new ones.
  if (
    !snapshot.orderId &&
    snapshot.orderEvidence !== vendorOrderEvidence.enum.not_expected
  )
    gaps.push("missing_order_id");
  if (
    !snapshot.orderUrl &&
    snapshot.orderEvidence === vendorOrderEvidence.enum.online_account
  )
    gaps.push("missing_order_url");
  if (
    snapshot.expenses.some(
      (e) => e.productExpected && e.productShortcode === null,
    )
  ) {
    gaps.push("unlinked_expense");
  }
  if (
    snapshot.expenses.some(
      (e) => e.productShortcode !== null && !e.productHasImage,
    )
  ) {
    gaps.push("missing_product_image");
  }
  if (snapshot.expenses.some((e) => e.packageConflict))
    gaps.push("product_package_conflict");
  let settleableExpenseTotal = 0;
  let settleableUnpricedExpenseCount = 0;
  for (const exp of snapshot.expenses) {
    if (exp.future) continue;
    if (exp.amountMinor === null) {
      settleableUnpricedExpenseCount += 1;
    } else {
      settleableExpenseTotal += Number(exp.amountMinor) / 100;
    }
  }
  const reconciliation = calculateFinancialReconciliation({
    ...snapshot.financialAggregate,
    settleableExpenseTotal,
    settleableUnpricedExpenseCount,
  });
  if (reconciliation.status === "mismatch") {
    gaps.push("settlement_mismatch");
  }
  // The scoped aggregate omits mixed ownership as well as absent payments.
  // Neither establishes that a charge is pending.
  const settlementStatus =
    reconciliation.transactionCount > 0
      ? reconciliation.status
      : snapshot.verifiedSettlement
        ? "match"
        : "unknown";
  return { gaps, settlementStatus };
}

function vendorSourceSlug(name: string | null | undefined): string | null {
  const cleaned = name
    ?.trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return cleaned && cleaned.length > 0 ? cleaned : null;
}

type FlattenedBulkCandidate = {
  shortcode: string;
  name: string;
  brandName: string | null;
  matchReason: "external_id" | "exact_name" | "lexical";
};

function flattenBulkEntryCandidates(
  entry:
    | Awaited<ReturnType<typeof lookupBulkProductCandidates>>["entries"][number]
    | undefined,
): FlattenedBulkCandidate[] {
  if (!entry) return [];
  const seen = new Set<string>();
  const out: FlattenedBulkCandidate[] = [];
  const add = (
    item: { id: string; name: string; brandName?: string | null },
    matchReason: FlattenedBulkCandidate["matchReason"],
  ) => {
    if (seen.has(item.id)) return;
    seen.add(item.id);
    out.push({
      shortcode: item.id,
      name: item.name,
      brandName: item.brandName ?? null,
      matchReason,
    });
  };
  for (const h of entry.exactIdHits) add(h, "external_id");
  for (const h of entry.exactNameHits) add(h, "exact_name");
  for (const h of entry.lexicalCandidates) add(h, "lexical");
  return out;
}

/** Whether each Product has a photo that can be shown. */
async function displayableImages(db: Database, shortcodes: string[]) {
  if (!shortcodes.length) return new Map<string, boolean>();
  const rows = await repositoryQueries(db)
    .select({
      shortcode: product.shortcode,
      hasImage: productHasDisplayableImageSql(sql.raw('"Product"."id"')),
    })
    .from(product)
    .where(and(inArray(product.shortcode, shortcodes), notDeleted(product)));
  return new Map(rows.map((row) => [row.shortcode, Boolean(row.hasImage)]));
}

async function loadRelevantCatalogCandidates(
  db: Database,
  queries: Awaited<ReturnType<typeof repairPurchaseEvidence>>["unlinkedItems"],
  includeOptional = false,
) {
  const seen = new Set<string>();
  const items: typeof queries = [];
  // Reserve space for gaps first. Refresh all can also compare optional items.
  for (const query of queries.toSorted(
    (a, b) =>
      Number(a.optional) - Number(b.optional) ||
      Number(!!b.externalIds) - Number(!!a.externalIds),
  )) {
    if (query.optional && !includeOptional) continue;
    const name = query.name.trim().slice(0, 200);
    if (name.length < 2 && !query.externalIds) continue;
    const item = { ...query, name };
    const key = productCandidateDedupKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(item);
    if (items.length >= 15) break;
  }
  if (items.length === 0) return [];
  const bulk = await lookupBulkProductCandidates(db, {
    items,
    maxCandidatesPerItem: 8,
  });
  const candidateCodes = new Set<string>();
  const ordered: Array<{
    shortcode: string;
    name: string;
    brand: string | null;
  }> = [];
  const rank = { external_id: 0, exact_name: 1, lexical: 2 };
  const candidates = bulk.entries
    .flatMap((entry) => {
      const hits = flattenBulkEntryCandidates(entry);
      if (!items[entry.requestIndices[0]!]!.optional) return hits;
      // Package terms alone retrieve unrelated items. A shorter catalog
      // title can still help compare a line, never authorize its link.
      const tokens = titleEvidenceTokenSet(entry.name);
      return hits.filter(
        (hit) =>
          hit.matchReason !== "lexical" ||
          tokenSetCorroboratesTitle(tokens, hit.name),
      );
    })
    .sort((a, b) => rank[a.matchReason] - rank[b.matchReason]);
  for (const c of candidates) {
    if (candidateCodes.has(c.shortcode)) continue;
    candidateCodes.add(c.shortcode);
    ordered.push({ shortcode: c.shortcode, name: c.name, brand: c.brandName });
    if (ordered.length >= 25) break;
  }
  if (ordered.length === 0) return [];
  const hasImageMap = await displayableImages(db, [...candidateCodes]);
  return ordered.map((c) => ({
    shortcode: c.shortcode,
    name: c.name,
    brand: c.brand,
    hasImage: hasImageMap.get(c.shortcode) ?? false,
  }));
}

// A printed seller code can use any of these listing identifiers. A barcode or
// manufacturer part with the same characters is not a seller code.
const sellerCodeKinds = [
  "retailer_sku",
  "item_number",
  "internet_number",
  "catalog_number",
  "asin",
] as const;

// Legacy name slugs can still flag SKU collisions but cannot establish an issuer.
async function candidateIdentifierKeys(
  db: Database,
  vendorId: VendorId | null | undefined,
  fallbackSlug: string | null,
) {
  const keys: { source: string; kind: (typeof sellerCodeKinds)[number] }[] = [];
  if (vendorId) {
    const [lookup] = await lookupProductIdentifierSources(db, [{ vendorId }]);
    if (lookup?.source) {
      for (const kind of sellerCodeKinds)
        keys.push({ source: lookup.source, kind });
    }
  }
  if (fallbackSlug && !keys.some((key) => key.source === fallbackSlug))
    keys.push({ source: fallbackSlug, kind: "retailer_sku" });
  return keys;
}

export async function searchRepairProductCandidates(
  db: Database,
  runId: RunId,
  rawInput: z.input<typeof searchRepairProductCandidatesInput>,
): Promise<z.infer<typeof searchRepairProductCandidatesResult>> {
  const input = searchRepairProductCandidatesInput.parse(rawInput);
  const loaded = await requireRepairRun(db, runId);
  if (loaded.input.targetKind === "saved_page")
    throw refused("A Run on a saved page links no Products.");
  let vendorId: VendorId | null = null;
  let vendorSlug: string | null = null;
  let searchItems = input.items;
  if (loaded.input.targetKind === "investigation") {
    if (loaded.input.mode !== "repair")
      throw refused("Looking up accepted receipt items requires repair mode.");
    const target = await readInvestigationTarget(
      db,
      loaded.member,
      loaded.input.investigation.target,
    );
    const receipt = await readInvestigationReceiptProductWork(
      db,
      loaded.member,
      target,
    );
    if (!receipt?.vendorId)
      throw refused(
        "No open receipt item is available to this Run. An earlier verified booking remains valid.",
      );
    vendorId = receipt.vendorId;
    // Shared receipt access permits searches using the verified item facts.
    searchItems = input.items.map(({ name }) => {
      const [match, rival] = receipt.items.filter(({ line }) =>
        sameLineTitle(line.title.slice(0, 300), name),
      );
      if (rival)
        throw refused(
          `Multiple receipt items match "${name}". Retry the other titles separately.`,
        );
      if (!match)
        throw refused(
          "Use the title of one eligible item from repair_context.",
        );
      const { brand, sku } = match.line;
      return { name, brand, sku };
    });
  } else if (
    loaded.input.targetKind === "vendor_account" ||
    loaded.input.targetKind === "product"
  ) {
    if (loaded.input.vendorId)
      vendorId = parseEntityId("vendor", loaded.input.vendorId);
  } else {
    const [pRow] = await repositoryQueries(db)
      .select({ vendorId: purchase.vendorId })
      .from(purchase)
      .where(
        eq(purchase.id, parseEntityId("purchase", loaded.input.purchaseId)),
      )
      .limit(1);
    vendorId = pRow?.vendorId ?? null;
  }
  if (loaded.input.targetKind === "vendor_account")
    vendorSlug = vendorSourceSlug(loaded.input.vendorName);
  else if (vendorId) {
    const [v] = await repositoryQueries(db)
      .select({ name: vendor.name })
      .from(vendor)
      .where(eq(vendor.id, vendorId))
      .limit(1);
    vendorSlug = vendorSourceSlug(v?.name);
  }

  const keys = searchItems.some((item) => item.sku)
    ? await candidateIdentifierKeys(db, vendorId, vendorSlug)
    : [];
  const bulkItems = searchItems.map(({ name, brand, sku }) => ({
    name,
    ...(brand ? { brandName: brand } : {}),
    ...(sku && keys.length
      ? { externalIds: keys.map((key) => ({ ...key, externalId: sku })) }
      : {}),
  }));
  const bulk = await lookupBulkProductCandidates(db, {
    items: bulkItems,
    maxCandidatesPerItem: 8,
  });

  const flatByIndex = new Map<number, FlattenedBulkCandidate[]>();
  const allShortcodeSet = new Set<string>();
  for (const entry of bulk.entries) {
    const flat = flattenBulkEntryCandidates(entry);
    for (const c of flat) allShortcodeSet.add(c.shortcode);
    for (const idx of entry.requestIndices) {
      flatByIndex.set(idx, flat);
    }
  }
  const hasImageMap = await displayableImages(db, [...allShortcodeSet]);

  return {
    entries: searchItems.map((item, idx) => {
      const flat = flatByIndex.get(idx) ?? [];
      // A code with competing owners has no single collision to recommend.
      const owners = flat.filter((c) => c.matchReason === "external_id");
      const owner = owners.length === 1 ? owners[0] : undefined;
      return {
        query: item.name,
        candidates: flat.slice(0, 8).map((c) => ({
          shortcode: c.shortcode,
          name: c.name,
          brand: c.brandName,
          matchReason: c.matchReason,
          hasImage: hasImageMap.get(c.shortcode) ?? false,
        })),
        skuCollision:
          owner && item.sku
            ? {
                productShortcode: owner.shortcode,
                productName: owner.name,
                externalId: item.sku,
              }
            : null,
      };
    }),
  };
}

async function loadProductRepairContextBranch(
  db: Database,
  input: Extract<PurchaseRepairRunInput, { targetKind: "product" }>,
  member: ActiveRepairRun["member"],
  verifiedInitialUrl: string | null,
  hasConnectedBrowser: boolean,
): Promise<PurchaseRepairContextResult> {
  const q = repositoryQueries(db);
  const productId = parseEntityId("product", input.productId);
  const brandName = q
    .select({ name: vendor.name })
    .from(vendor)
    .where(and(eq(vendor.id, product.brandId), notDeleted(vendor)));
  const [prodRow] = await q
    .select({
      id: product.id,
      shortcode: product.shortcode,
      name: product.name,
      brand: sql<string | null>`(${brandName})`,
      notes: product.notes,
      hasImage: productHasDisplayableImageSql(sql.raw('"Product"."id"')),
    })
    .from(product)
    .where(and(eq(product.id, productId), notDeleted(product)));
  if (!prodRow) {
    throw createAppError("PRODUCT_NOT_FOUND", "Target Product was not found.");
  }
  const [extRows, evRows] = await repairProductSources(
    db,
    member.ledgerPartyId,
    productId,
  );
  const listingUrls = [
    ...new Set(
      [
        verifiedInitialUrl,
        ...extRows.map((r) => parseVerifiedBrowserUrl(r.url)?.toString()),
        ...evRows.map((r) => parseVerifiedBrowserUrl(r.url)?.toString()),
      ].filter((u): u is string => Boolean(u)),
    ),
  ];
  return {
    targetKind: "product",
    mode: input.mode,
    purchase: null,
    vendorAccount: null,
    product: {
      id: prodRow.id,
      shortcode: prodRow.shortcode,
      name: prodRow.name,
      brand: prodRow.brand,
      notes: prodRow.notes ?? null,
      hasImage: Boolean(prodRow.hasImage),
      listingUrls,
      externalIds: extRows.map((r) => ({
        provider: r.provider,
        externalId: r.externalId,
        url: parseVerifiedBrowserUrl(r.url)?.toString() ?? null,
      })),
    },
    allowedOrigins: input.allowedOrigins,
    initialUrl: verifiedInitialUrl,
    hasConnectedBrowser,
  };
}

const purchaseHeader = {
  id: purchase.id,
  shortcode: purchase.shortcode,
  orderId: purchase.orderId,
  date: purchase.date,
  statedTotal: purchase.statedTotal,
  sourceCurrency: purchase.sourceCurrency,
  notes: purchase.notes,
};
const ACCOUNT_CONTEXT_PAGE_SIZE = 25;
type AccountSelection = z.infer<typeof repairContextSelection>;

async function loadVendorAccountContextPurchases(
  db: Database,
  member: CaptureMember,
  vendorAccountId: VendorAccountId,
  vendorId: VendorId,
  selection: AccountSelection,
  focusPurchaseShortcodes?: readonly string[],
  reconciliation?: AccountReconciliationRequest,
) {
  const { afterPurchase, orderNumbers } = selection;
  const q = repositoryQueries(db);
  const scope = and(
    orderNumbers && vendorOrderIdsSql(purchase.orderId, orderNumbers),
    purchaseWindow(reconciliation),
    eq(purchase.vendorAccountId, vendorAccountId),
    eq(purchase.vendorId, vendorId),
    memberOwnsPurchase(member),
    notDeleted(purchase),
  );
  const focused = focusPurchaseShortcodes?.length
    ? inArray(purchase.shortcode, focusPurchaseShortcodes)
    : sql`false::boolean`;
  // Rank and fingerprint only the authorized headers, in the same statement
  // as the page. Nested evidence keeps its own per-page revision.
  const ranked = q.$with("ranked_orders").as(
    q
      .select({
        id: purchase.id,
        shortcode: purchase.shortcode,
        header: sql<string>`encode(sha256(convert_to(json_build_array(
          ${purchase.shortcode}, ${purchase.orderId}, ${purchase.date},
          ${purchase.statedTotal}, ${purchase.sourceCurrency}, ${purchase.notes}
        )::text,'UTF8')),'hex')`.as("header_hash"),
        position:
          sql<number>`(row_number() over (order by ${focused} desc, ${purchase.createdAt} desc, ${purchase.shortcode} desc))::int`.as(
            "position",
          ),
      })
      .from(purchase)
      .where(scope),
  );
  // Rank only this member's destinations on the selected orders. A new
  // verification timestamp matters only if it changes the displayed order.
  const links = q.$with("order_links").as(
    q
      .select({
        purchaseId: browserOrderLocator.purchaseId,
        url: browserOrderLocator.detailUrl,
        priority:
          sql<number>`(row_number() over (order by max(${browserOrderLocator.updatedAt}) desc,
        ${browserOrderLocator.purchaseId}, ${browserOrderLocator.detailUrl}))::int`.as(
            "priority",
          ),
      })
      .from(browserOrderLocator)
      .innerJoin(ranked, eq(ranked.id, browserOrderLocator.purchaseId))
      .where(
        and(
          eq(browserOrderLocator.ledgerPartyId, member.ledgerPartyId),
          eq(browserOrderLocator.vendorId, vendorId),
          isNotNull(browserOrderLocator.detailUrl),
        ),
      )
      .groupBy(browserOrderLocator.purchaseId, browserOrderLocator.detailUrl),
  );
  const destinations = q.$with("order_destinations").as(
    q
      .select({
        purchaseId: links.purchaseId,
        urls: sql<
          [string, number][]
        >`json_agg(json_build_array(${links.url},${links.priority}) order by ${links.priority})`.as(
          "urls",
        ),
      })
      .from(links)
      .groupBy(links.purchaseId),
  );
  const summary = q.$with("order_scope").as(
    q
      .select({
        total: sql<number>`count(*)::int`.as("total"),
        anchor:
          sql<number>`coalesce(max(${ranked.position}) filter (where ${ranked.shortcode} = ${afterPurchase ?? null}),0)`.as(
            "anchor",
          ),
        digest: sql<string>`encode(sha256(convert_to(string_agg(
        json_build_array(${ranked.header},${destinations.urls})::text, ',' order by ${ranked.position}
      ),'UTF8')),'hex')`.as("digest"),
      })
      .from(ranked)
      .leftJoin(destinations, eq(destinations.purchaseId, ranked.id)),
  );
  const rows = await q
    .with(ranked, links, destinations, summary)
    .select({
      ...purchaseHeader,
      urls: destinations.urls,
      total: summary.total,
      anchor: summary.anchor,
      digest: summary.digest,
    })
    .from(ranked)
    .crossJoin(summary)
    .leftJoin(destinations, eq(destinations.purchaseId, ranked.id))
    .innerJoin(purchase, eq(purchase.id, ranked.id))
    .where(sql`${ranked.position} > ${summary.anchor}`)
    .orderBy(asc(ranked.position))
    .limit(ACCOUNT_CONTEXT_PAGE_SIZE);
  const first = rows[0];
  return {
    rows,
    anchor: first?.anchor,
    digest: first?.digest,
    totalPurchases: first?.total ?? 0,
    purchaseOffset: first?.anchor ?? 0,
  };
}

async function loadAccountRepairContextBranch(
  db: Database,
  observedPages: Promise<BrowserCommandObservation[]>,
  run: { dispatchEventId: string | null; status: string },
  input: Extract<PurchaseRepairRunInput, { targetKind: "vendor_account" }>,
  member: ActiveRepairRun["member"],
  verifiedInitialUrl: string | null,
  hasConnectedBrowser: boolean,
  selection: AccountSelection,
): Promise<PurchaseRepairContextResult> {
  const q = repositoryQueries(db);
  const vendorId = parseEntityId("vendor", input.vendorId);
  const vendorAccountId = parseEntityId("vendorAccount", input.vendorAccountId);
  const generation = run.dispatchEventId;
  const { orderNumbers } = selection;
  const orders = observedPages.then((pages) => {
    // Check rival documents before limiting review hints to this selection.
    const observed = observedParcelOrders(pages, input.reconciliation);
    if (!orderNumbers) return observed;
    const selected = new Set(orderNumbers.map(browserOrderKey));
    return observed.filter(({ key }) => selected.has(key));
  });
  const focus = !input.reconciliation ? input.focusOrderIds : undefined;
  const window =
    !orderNumbers && !selection.afterPurchase
      ? input.reconciliation
      : undefined;
  const [
    [vendorRow],
    { rows: accountPage, anchor, digest, ...progress },
    bookings,
    receipts,
    matches,
  ] = await Promise.all([
    q
      .select({
        shortcode: vendor.shortcode,
        name: vendor.name,
        orderEvidence: vendor.orderEvidence,
        ...accountSiteColumns,
      })
      .from(vendor)
      .where(and(eq(vendor.id, vendorId), notDeleted(vendor)))
      .limit(1),
    loadVendorAccountContextPurchases(
      db,
      member,
      vendorAccountId,
      vendorId,
      selection,
      input.focusPurchaseShortcodes,
      input.reconciliation,
    ),
    window || focus?.length
      ? orders.then((obs) =>
          unassignedBookings(db, member, vendorId, window, obs, focus),
        )
      : [],
    window && generation
      ? observedPages.then((obs) =>
          observedReceiptSources(db, member, input, obs),
        )
      : [],
    orders.then((obs) => unassignedOrders(db, input, obs)),
  ]);
  const orderEvidence = vendorRow?.orderEvidence ?? null;
  const vendorWebsite =
    parseVerifiedBrowserUrl(vendorRow?.website)?.toString() ?? null;
  const accountRevision = await sha256Hex(
    JSON.stringify([
      vendorAccountId,
      input.reconciliation,
      orderNumbers,
      digest,
      vendorWebsite,
      vendorRow?.name,
      orderEvidence,
    ]),
  );
  if (
    (selection.afterPurchase && !anchor) ||
    (selection.accountRevision && selection.accountRevision !== accountRevision)
  )
    throw createAppError(
      "REPAIR_ACCOUNT_CHANGED",
      "The account page changed. Restart from the first page.",
    );
  const pages = accountPage.flatMap((row) =>
    (row.urls ?? []).flatMap(([raw, priority]) => {
      const url = parseVerifiedBrowserUrl(raw)?.toString();
      return url ? [{ purchaseId: row.id, url, priority }] : [];
    }),
  );
  const headers = accountPage.map((row) => {
    const locatorUrl =
      pages.find((page) => page.purchaseId === row.id)?.url ?? null;
    const statedTotal =
      row.statedTotal !== null ? Number(row.statedTotal) / 100 : null;
    return {
      id: row.id,
      shortcode: row.shortcode,
      vendorShortcode: vendorRow?.shortcode ?? null,
      vendorAccountShortcode: input.vendorAccountShortcode,
      vendorName: vendorRow?.name ?? input.vendorName,
      vendorWebsite,
      orderId: row.orderId ?? null,
      orderUrl: locatorUrl,
      purchaseDate: row.date ? String(row.date) : null,
      statedTotal,
      currency: row.sourceCurrency ?? "USD",
      notes: row.notes ?? null,
      locatorDetailUrl: locatorUrl,
    };
  });
  const index = accountIndex(
    headers,
    progress.totalPurchases - progress.purchaseOffset,
  );
  const purchaseIds = index.purchases.map((row) => row.id);
  const included = new Set(purchaseIds);
  const savedOrderUrls = [
    ...new Set(
      pages
        .filter((row) => included.has(row.purchaseId))
        .sort((a, b) => a.priority - b.priority)
        .map((row) => row.url),
    ),
  ];
  const preferSavedOrder =
    orderEvidence === "online_account" &&
    !selection.afterPurchase &&
    !orderNumbers &&
    !input.focusOrderIds?.length &&
    !input.focusPurchaseShortcodes?.length &&
    // Keep an attached page addressable by readInitialBrowserPage.
    !(await observedPages).some((page) => page.finalUrl === verifiedInitialUrl);
  const [settlements, items, financialAggregates, accountStart] =
    await Promise.all([
      run.status === "running"
        ? verifiedRepairSettlements(db, member, purchaseIds)
        : undefined,
      repairPurchaseEvidence(db, member, purchaseIds),
      loadPurchaseFinancialAggregates(db, purchaseIds, {
        tenderOwner: member.ledgerPartyId,
      }),
      verifiedInitialUrl === vendorWebsite && vendorWebsite
        ? accountStartPage(
            db,
            { input, member },
            vendorRow,
            preferSavedOrder ? savedOrderUrls : [],
          )
        : null,
    ]);
  const catalogCandidates = await loadRelevantCatalogCandidates(
    db,
    items.unlinkedItems,
    input.reconciliation?.mode === "refresh_all",
  );
  const purchases = index.purchases.map((row) => {
    const lines = items.forPurchase(row.id);
    return {
      ...row,
      ...purchaseRepairAssessment({
        orderEvidence,
        orderId: row.orderId ?? null,
        orderUrl: row.orderUrl,
        shipments: lines.evidence.shipments,
        expenses: lines.forGaps,
        itemsMissing: lines.itemsMissing,
        verifiedSettlement: settlements?.has(row.id) ?? false,
        financialAggregate:
          financialAggregates.get(row.id) ?? emptyPurchaseFinancialAggregate(),
      }),
      expenses: lines.expenses,
      products: lines.products,
      ...lines.evidence,
    };
  });

  return {
    targetKind: "vendor_account",
    orderEvidence,
    mode: input.mode,
    ...(input.reconciliation && { reconciliation: input.reconciliation }),
    purchase: null,
    vendorAccount: {
      id: input.vendorAccountId,
      shortcode: input.vendorAccountShortcode,
      vendorName: vendorRow?.name ?? input.vendorName,
      vendorWebsite,
      savedOrderUrls,
      ...progress,
      accountRevision,
      knownOrderIds: index.knownOrderIds,
      ...(matches.length && { unassignedOrders: matches }),
      ...(receipts.length && {
        unlinkedReceipts: receipts.map(({ orderId, emailShortcode }) => ({
          orderId,
          emailShortcode,
        })),
      }),
      ...(bookings.length > 0 && { unassignedBookings: bookings }),
      ...(orderNumbers && { filteredOrderNumbers: [...orderNumbers] }),
      nextAfterPurchase: index.nextAfterPurchase,
      remainingPurchases: index.remainingPurchases,
      ...(input.focusOrderIds?.length
        ? { focusOrderIds: input.focusOrderIds }
        : {}),
      ...(input.focusPurchaseShortcodes?.length
        ? { focusPurchaseShortcodes: input.focusPurchaseShortcodes }
        : {}),
      purchases,
      catalogCandidates,
    },
    product: null,
    allowedOrigins: input.allowedOrigins,
    initialUrl: accountStart ?? verifiedInitialUrl,
    hasConnectedBrowser,
  };
}

/** The Purchases a saved page may change that are still the member's. */
async function savedPagePurchases(
  db: Database,
  member: CaptureMember,
  { targets }: SavedPageRunInput,
) {
  if (!targets.length) return [];
  const rows = await repositoryQueries(db)
    .select({
      shortcode: purchase.shortcode,
      date: purchase.date,
      amount:
        sql`coalesce(${purchase.statedTotal}, (SELECT sum(line."costMinor")
        FROM "Expense" line WHERE line."purchaseId" = ${outer(purchase.id)}
          AND ${notDeleted("line")}))`.mapWith(purchase.statedTotal),
    })
    .from(purchase)
    .where(
      and(
        inArray(
          purchase.id,
          targets.map(({ purchaseId }) =>
            parseEntityId("purchase", purchaseId),
          ),
        ),
        memberOwnsPurchase(member),
        notDeleted(purchase),
      ),
    )
    .orderBy(desc(purchase.date), asc(purchase.id));
  return rows.map(({ shortcode, date, amount }) => ({
    purchaseShortcode: parseShortcodeFor("purchase", shortcode),
    date,
    amount: amount === null ? null : minorToMoney(amount),
  }));
}

function readInvestigationReceiptProductWork(
  db: Database,
  member: CaptureMember,
  {
    purchase: ownPurchase,
    householdReceipt,
  }: Awaited<ReturnType<typeof readInvestigationTarget>>,
) {
  if (ownPurchase) return readAcceptedReceiptProductWork(db, ownPurchase);
  if (householdReceipt?.purchase)
    return readAcceptedReceiptProductWork(db, householdReceipt.purchase, {
      userId: member.userId,
      purchaser: householdReceipt.purchaserPartyId,
    });
}

async function repairInvestigationContext(
  db: Database,
  input: PurchaseRepairRunInput,
  member: CaptureMember,
) {
  const investigation = "investigation" in input && input.investigation;
  if (!investigation) return undefined;
  const target = await readInvestigationTarget(
    db,
    member,
    investigation.target,
    "purchaseShortcode" in input ? input.purchaseShortcode : undefined,
  );
  const { anchors, purchases, clues, purchaseLeads, householdReceipt } = target;
  const receipt =
    input.mode === "repair"
      ? await readInvestigationReceiptProductWork(db, member, target)
      : undefined;
  const receiptProductRepair = receipt && {
    purchaseShortcode: receipt.purchaseShortcode,
    lines: receipt.items.map(({ shortcode, line }) => ({
      expenseShortcode: parseShortcodeFor("expense", shortcode),
      title: line.title,
      ...(!canCreateReceiptProduct(line) && { reuseOnly: true as const }),
    })),
  };
  return {
    ...investigation,
    anchors,
    purchases,
    clues,
    purchaseLeads,
    ...(receiptProductRepair && { receiptProductRepair }),
    ...(input.mode === "repair" &&
      householdReceipt && { householdReceiptRepair: true as const }),
  };
}

export async function loadPurchaseRepairContext(
  db: Database,
  runId: RunId,
  selection: AccountSelection = {},
  preloadGeneration?: string | null,
): Promise<PurchaseRepairContextResult> {
  const loaded = await requireRepairRun(db, runId);
  const { input, member } = loaded;
  const investigationContext = await repairInvestigationContext(
    db,
    input,
    member,
  );
  if (input.targetKind === "investigation")
    return {
      targetKind: "investigation",
      mode: input.mode,
      purchase: null,
      vendorAccount: null,
      product: null,
      investigation: investigationContext,
      allowedOrigins: [],
      initialUrl: null,
      hasConnectedBrowser: false,
    };
  if (
    (selection.afterPurchase ||
      selection.orderNumbers ||
      selection.accountRevision) &&
    input.targetKind !== "vendor_account"
  )
    throw refused("Only Vendor Account investigations have purchase pages.");
  const hasConnectedBrowser = await hasConnectedBrowserGrant(db, member);
  const verifiedInitialUrl =
    parseVerifiedBrowserUrl(input.initialUrl)?.toString() ?? null;

  if (input.targetKind === "product") {
    return loadProductRepairContextBranch(
      db,
      input,
      member,
      verifiedInitialUrl,
      hasConnectedBrowser,
    );
  }

  if (input.targetKind === "saved_page")
    return {
      targetKind: "saved_page",
      orderEvidence: null,
      mode: input.mode,
      purchase: null,
      vendorAccount: null,
      product: null,
      savedPage: {
        page: input.page,
        ...(input.enrichOnly && { enrichOnly: true as const }),
        vendorName: input.vendorName,
        purchases: await savedPagePurchases(db, member, input),
      },
      allowedOrigins: input.allowedOrigins,
      initialUrl: verifiedInitialUrl,
      hasConnectedBrowser,
    };

  const walk = searchInput(input);
  if (walk)
    return {
      targetKind: "vendor_account",
      orderEvidence: null,
      mode: walk.mode,
      purchase: null,
      vendorAccount: {
        id: walk.vendorAccountId,
        shortcode: walk.vendorAccountShortcode,
        vendorName: walk.vendorName,
        vendorWebsite: null,
        savedOrderUrls: [],
        knownOrderIds: [],
        purchases: [],
        catalogCandidates: [],
        history: walk.search?.history,
        wanted: walk.search?.wanted.map(
          ({ purchaseShortcode, date, total, cards }) => ({
            purchaseShortcode,
            date,
            total,
            cards,
          }),
        ),
      },
      product: null,
      allowedOrigins: walk.allowedOrigins,
      initialUrl: verifiedInitialUrl,
      hasConnectedBrowser,
    };
  if (input.targetKind === "vendor_account") {
    const generation = loaded.run.dispatchEventId;
    // A focused refresh needs the same duplicate checks as the full page.
    // Subsets and reconciliation filters still cannot stand in for a scan.
    const focus = input.focusOrderIds;
    const filter = selection.orderNumbers;
    const exactFocus =
      !input.reconciliation &&
      focus?.length &&
      filter &&
      focus.every((id) => filter.includes(id)) &&
      filter.every((id) => focus.includes(id));
    const observedPages =
      (!filter || exactFocus) && !selection.afterPurchase && generation
        ? completedObservations(db, runId, generation)
        : Promise.resolve([]);
    const read = (page: AccountSelection) =>
      loadAccountRepairContextBranch(
        db,
        observedPages,
        loaded.run,
        input,
        member,
        verifiedInitialUrl,
        hasConnectedBrowser,
        page,
      );
    // Use the same filtered read as inspect_target_purchase. A focus can
    // include unrelated shortcodes, so never hide one to save a model turn.
    // No saved match is a valid filtered result. Keep the full inspection
    // for attached pages and targets outside the order filter.
    if (
      preloadGeneration &&
      !input.reconciliation &&
      input.focusOrderIds?.length &&
      preloadGeneration === generation &&
      !(await observedPages).length
    ) {
      const focused = await read({ orderNumbers: input.focusOrderIds });
      const orders = focused.vendorAccount?.purchases ?? [];
      if (
        !input.focusPurchaseShortcodes?.some(
          (code) => !orders.some((order) => order.shortcode === code),
        )
      )
        return focused;
    }
    return read(selection);
  }

  const staleInitial =
    verifiedInitialUrl &&
    (await orderBinding(db, loaded, verifiedInitialUrl)) === false;
  const context = await loadOrderContext(
    db,
    member,
    {
      kind: "private_run",
      running: loaded.run.status === "running",
      id: parseEntityId("purchase", input.purchaseId),
    },
    {
      mode: input.mode,
      reconciliation: input.reconciliation,
      allowedOrigins: input.allowedOrigins,
      initialUrl: staleInitial ? null : verifiedInitialUrl,
      hasConnectedBrowser,
    },
  );
  if (context.purchase) {
    const { emails } = context.purchase;
    const known = new Set(emails.map(({ shortcode }) => shortcode));
    const offered = await offeredMails(db, loaded, input.purchaseId);
    for (const { shortcode, subject, unlinked } of offered)
      if (!known.has(shortcode))
        emails.push({
          shortcode,
          subject,
          receiptAvailable: true,
          ...(unlinked && { unlinked }),
        });
  }
  const receiptStartUrl =
    !context.initialUrl &&
    !context.purchase?.orderUrl &&
    input.receiptStart &&
    (await orderBinding(db, loaded, input.receiptStart.url)) === true
      ? input.receiptStart.url
      : undefined;
  return {
    ...context,
    ...(receiptStartUrl ? { initialUrl: receiptStartUrl } : {}),
    ...(investigationContext ? { investigation: investigationContext } : {}),
  };
}

export async function loadSavedOrderContext(
  db: Database,
  member: CaptureMember,
  target: { shortcode: PurchaseShortcode },
): Promise<PurchaseRepairContextResult> {
  return loadOrderContext(db, member, { kind: "saved", ...target });
}

async function loadOrderContext(
  db: Database,
  member: CaptureMember,
  target:
    | { kind: "private_run"; running: boolean; id: PurchaseId }
    | { kind: "saved"; shortcode: PurchaseShortcode },
  options: Pick<
    PurchaseRepairContextResult,
    | "mode"
    | "reconciliation"
    | "allowedOrigins"
    | "initialUrl"
    | "hasConnectedBrowser"
  > = {
    mode: "investigate",
    allowedOrigins: [],
    initialUrl: null,
    hasConnectedBrowser: false,
  },
): Promise<PurchaseRepairContextResult> {
  const q = repositoryQueries(db);
  const { initialUrl: verifiedInitialUrl, hasConnectedBrowser } = options;

  const [purchaseRow] = await q
    .select({
      ...purchaseHeader,
      vendorId: purchase.vendorId,
      vendorAccountShortcode: vendorAccount.shortcode,
    })
    .from(purchase)
    .leftJoin(
      vendorAccount,
      and(
        eq(vendorAccount.id, purchase.vendorAccountId),
        eq(vendorAccount.ledgerPartyId, member.ledgerPartyId),
        notDeleted(vendorAccount),
      ),
    )
    .where(
      and(
        "id" in target
          ? eq(purchase.id, target.id)
          : eq(purchase.shortcode, target.shortcode),
        "id" in target ? ownedByReceipt(member) : memberOwnsPurchase(member),
        notDeleted(purchase),
      ),
    )
    .limit(1);

  if (!purchaseRow) {
    throw createAppError(
      "PURCHASE_NOT_FOUND",
      "Target Purchase was not found.",
    );
  }

  const purchaseId = purchaseRow.id;
  const [vendorRow] = purchaseRow.vendorId
    ? await q
        .select({
          shortcode: vendor.shortcode,
          name: vendor.name,
          ...accountSiteColumns,
          orderEvidence: vendor.orderEvidence,
        })
        .from(vendor)
        .where(and(eq(vendor.id, purchaseRow.vendorId), notDeleted(vendor)))
        .limit(1)
    : [];

  const [settlements, pages, items, financialAggregates] = await Promise.all([
    target.kind === "private_run" && target.running
      ? verifiedRepairSettlements(db, member, [purchaseId])
      : undefined,
    repairOrderPages(db, member, [purchaseId]),
    repairPurchaseEvidence(db, member, [purchaseId]),
    loadPurchaseFinancialAggregates(db, [purchaseId], {
      tenderOwner: member.ledgerPartyId,
    }),
  ]);
  const lines = items.forPurchase(purchaseId);
  const catalogCandidates = await loadRelevantCatalogCandidates(
    db,
    items.unlinkedItems,
  );
  const locatorDetailUrl = pages.get(purchaseId) ?? null;
  const orderUrl = locatorDetailUrl ?? verifiedInitialUrl;
  const statedTotal =
    purchaseRow.statedTotal !== null
      ? Number(purchaseRow.statedTotal) / 100
      : null;
  return {
    targetKind: "purchase",
    mode: options.mode,
    orderEvidence: vendorRow?.orderEvidence ?? null,
    ...(options.reconciliation && { reconciliation: options.reconciliation }),
    purchase: {
      id: purchaseRow.id,
      shortcode: purchaseRow.shortcode,
      vendorName: vendorRow?.name ?? null,
      vendorShortcode: vendorRow?.shortcode ?? null,
      vendorAccountShortcode: purchaseRow.vendorAccountShortcode,
      vendorWebsite: startPages(vendorRow, target.kind)[0] ?? null,
      orderId: purchaseRow.orderId ?? null,
      orderUrl,
      purchaseDate: purchaseRow.date ? String(purchaseRow.date) : null,
      statedTotal,
      currency: purchaseRow.sourceCurrency ?? "USD",
      notes: purchaseRow.notes ?? null,
      locatorDetailUrl,
      ...purchaseRepairAssessment({
        orderEvidence: vendorRow?.orderEvidence ?? null,
        orderId: purchaseRow.orderId ?? null,
        // The page a Run starts from is not saved for the purchase yet.
        orderUrl: locatorDetailUrl,
        shipments: lines.evidence.shipments,
        expenses: lines.forGaps,
        itemsMissing: lines.itemsMissing,
        verifiedSettlement: settlements?.has(purchaseId) ?? false,
        financialAggregate:
          financialAggregates.get(purchaseId) ??
          emptyPurchaseFinancialAggregate(),
      }),
      expenses: lines.expenses,
      products: lines.products,
      ...lines.evidence,
      catalogCandidates,
    },
    vendorAccount: null,
    product: null,
    allowedOrigins: options.allowedOrigins,
    initialUrl: verifiedInitialUrl,
    hasConnectedBrowser,
  };
}

// ---- Visual verification for staged cover images --------------------

type CoverCheck = NonNullable<Awaited<ReturnType<typeof readCover>>> & {
  expectedProduct: string;
};

async function classifyStagedImage(
  options: CoverCheck,
): Promise<z.infer<typeof verifyStagedImageResult>> {
  const { mimeType, dataBase64: base64 } = options.photo;
  const usage = {
    db: options.db,
    runId: options.runId,
    feature: "purchase_import_agent" as const,
    operation: "browser_repair.verify_staged_image",
    beforeRequest: () =>
      assertCoordinatorSend(options.db, options.runId, "paid"),
  };
  if (options.includedOnly) {
    const admit = async () => {
      await options.recheck();
      await assertCoordinatorSend(options.db, options.runId, "included_cover");
    };
    let model: string = INCLUDED_COVER_FEATURE.model;
    const result = await runStructuredFeature(
      INCLUDED_COVER_FEATURE,
      INCLUDED_COVER_FEATURE.request(options.expectedProduct, mimeType, base64),
      {
        ...usage,
        funding: "included",
        softFundingFailure: true,
        beforeRequest: admit,
        interactive: true,
        minTier: "standard",
        // verifyCoverOnce owns the durable verdict for these exact bytes.
        ownAsk: true,
        onAnswered: (answered) => {
          model = answered;
        },
      },
    ).catch(async () => {
      await admit();
      throw unsupported(
        "Cover verification unavailable. Leave this cover unresolved and continue with other evidence.",
      );
    });
    return {
      stagedMediaKey: options.stagedMediaKey,
      verdict: result.verdict,
      model,
      confidence: null,
    };
  }
  const prompt = {
    subject: `Expected product: ${options.expectedProduct}`,
    rules:
      "Classify the attached image for use as a catalog cover photo for the expected product. Choose `product_photo` ONLY when the image clearly depicts the expected product itself. Choose `wrong_product` if it shows a different product. Choose `logo_or_banner` if it is a store logo, icon, promo graphic, shipping badge, or UI banner. Choose `unusable` if it is blurry, blank, placeholder, error graphic, or text-only.",
    choices: coverChoices,
  };
  const images = [{ content_type: mimeType, base64 }];
  const choice = await coverChoice((model) =>
    runDecisionChoice({
      feature: BROWSER_STAGED_IMAGE_VERIFY_FEATURE,
      ...prompt,
      images,
      decisionModel: model,
      usage,
    }),
  );
  return { stagedMediaKey: options.stagedMediaKey, ...choice };
}

async function classifyStagedImageCached(args: CoverCheck) {
  return verifyCoverOnce(
    args.db,
    {
      runId: args.runId,
      stagedMediaKey: args.stagedMediaKey,
      expectedProduct: args.expectedProduct,
      digest: args.photo.checksum,
      contentType: args.photo.mimeType,
      verifier: args.includedOnly
        ? INCLUDED_COVER_FEATURE.promptVersion
        : undefined,
    },
    () => classifyStagedImage(args),
  );
}

export async function repairImageSources(
  db: Database,
  runId: RunId,
  dispatch: string | null,
  keys: readonly ImageShortcode[],
) {
  const loaded = await loadActivePurchaseRepairRun(db, runId);
  if (
    !loaded ||
    loaded.input.kind !== "purchase_repair" ||
    loaded.run.status !== "running" ||
    !loaded.run.dispatchEventId
  ) {
    throw refused("Run is no longer active.");
  }
  const generation = loaded.run.dispatchEventId;
  if (generation !== dispatch) throw refused("Run generation is stale.");
  const pages = await completedRunPages(db, runId, generation);
  const stagedEvidence = await stagedImageEvidence(pages);
  for (const key of keys) {
    if (!stagedEvidence.has(key))
      throw unsupported(`Staged media ${key} was not observed in this Run.`);
  }
  const ids = await resolveLiveShortcodes(db, keys, "image");
  if (ids.size !== keys.length)
    throw unsupported("Some staged media is no longer available.");
  const reservations = await liveMemberReservations(db, {
    ...reservationMediaFields,
    imageId: browserMediaReservation.imageId,
    key: imageTable.key,
  })
    .innerJoin(imageTable, eq(imageTable.id, browserMediaReservation.imageId))
    .where(
      and(
        liveReservationFor(loaded.member),
        inArray(browserMediaReservation.imageId, [...ids.values()]),
        notDeleted(imageTable),
      ),
    );
  const includedOnly =
    "includedOnly" in loaded.input && loaded.input.includedOnly === true;
  const checked = new Set<string>();
  const sources = [];
  for (const key of keys) {
    const row = reservations.find((r) => r.imageId === ids.get(key));
    if (!row)
      throw unsupported(`Staged media ${key} has no live member reservation.`);
    const page = pages.find((p) =>
      p.observation?.images.some((image) => image.stagedMediaKey === key),
    );
    if (
      page?.targetGrantId !== row.grantId ||
      (loaded.input.targetGrantId &&
        loaded.input.targetGrantId !== row.grantId) ||
      page.observation?.challenge.detected ||
      (!checked.has(page.id) &&
        !(await deliverableObservation(db, page, loaded)))
    )
      throw refused("The photo is outside the current browser scope.");
    checked.add(page.id);
    sources.push({
      ...row,
      attachmentId: key,
      generation,
      pageId: page.id,
      includedOnly,
    });
  }
  return sources;
}

async function fetchRepairPhoto(
  row: Awaited<ReturnType<typeof repairImageSources>>[number],
) {
  const mimeType = row.contentType;
  if (
    mimeType !== "image/png" &&
    mimeType !== "image/jpeg" &&
    mimeType !== "image/webp"
  )
    throw unsupported("This staged file is not a supported photo.");
  const response = await getS3ObjectRange(row.key, row.byteLength);
  if (response.status !== 200)
    throw unsupported("The staged photo is unavailable.");
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length !== row.byteLength)
    throw refused("The staged photo changed during the read.");
  return {
    attachmentId: row.attachmentId,
    filename: row.attachmentId + "." + mimeType.slice(6),
    mimeType,
    checksum: (await inspectImageFile(bytes, mimeType)).sha256,
    dataBase64: encodeBase64(bytes),
  } as const;
}

// Validate the entire selection before storage I/O and again after the slowest
// object returns. A changed reservation invalidates the comparison as a whole.
export async function readRepairImages(
  source: () => ReturnType<typeof repairImageSources>,
) {
  const rows = await source();
  if (
    rows.some((row) => row.byteLength <= 0) ||
    rows.reduce((sum, row) => sum + row.byteLength, 0) >
      MAIL_ATTACHMENT_MAX_BYTES
  )
    throw unsupported("Select fewer photos to fit the combined size limit.");
  const stagedPhotos = await Promise.all(rows.map(fetchRepairPhoto));
  if (canonicalJson(await source()) !== canonicalJson(rows))
    throw refused("The staged photos changed during the read.");
  return { stagedPhotos };
}

// Check the live grant, page, funding and reservation again after storage I/O.
async function readCover(
  db: Database,
  runId: RunId,
  stagedMediaKey: ImageShortcode,
  generation: string,
) {
  const source = () =>
    repairImageSources(db, runId, generation, [stagedMediaKey]);
  const [row] = await source();
  if (!row) throw refused("Missing cover.");
  if (row.byteLength <= 0 || row.byteLength > EMBEDDED_IMAGE_MAX_BYTES)
    return null;
  const photo = await fetchRepairPhoto(row);
  const recheck = async () => {
    const [current] = await source();
    if (!current || canonicalJson(current) !== canonicalJson(row))
      throw refused("The staged photo changed during the read.");
  };
  await recheck();
  return {
    db,
    runId,
    stagedMediaKey,
    photo,
    includedOnly: row.includedOnly,
    recheck,
  };
}

// ---- Findings ------------------------------------------------------------

export async function saveBrowserRepairProposal(
  db: Database,
  runId: RunId,
  rawInput: z.input<typeof saveBrowserRepairProposalInput>,
  authorize?: (tx: Database) => Promise<void>,
) {
  memoryCheckpoint("proposal.writer", {}, runId);
  const input = saveBrowserRepairProposalInput.parse(rawInput);
  const loaded = await loadActivePurchaseRepairRun(db, runId);
  if (!loaded || loaded.run.status !== "running") {
    throw refused("Run is no longer active.");
  }
  if (loaded.run.dispatchEventId !== input.generation) {
    throw refused("Run generation is stale.");
  }

  const target = reportTarget(loaded.input);
  // A replay returns the saved report without checking its pages again.
  const proposalStatus = async (q: Database) => {
    if (!target)
      return (await readRunReport(q, runId, { proposalId: input.proposalId }))
        ? [{ status: "findings_only" as const }]
        : [];
    return repositoryQueries(q)
      .select({ status: browserRepairProposal.status })
      .from(browserRepairProposal)
      .where(
        and(
          eq(browserRepairProposal.id, input.proposalId),
          eq(browserRepairProposal.runId, runId),
        ),
      )
      .limit(1);
  };
  const [saved] = await proposalStatus(db);
  if (saved) return { proposalId: input.proposalId, status: saved.status };

  const observations = await completedObservations(db, runId, input.generation);

  const allowedSource = (url: string) => {
    const parsed = parseVerifiedBrowserUrl(url);
    return (
      !!parsed &&
      isOriginAllowedForRun(parsed.hostname, loaded.input.allowedOrigins)
    );
  };
  const listing = repairLabel(loaded.input, observations, allowedSource);
  for (const finding of input.proposal.findings) {
    if (finding.sourceUrl && !allowedSource(finding.sourceUrl)) {
      throw unsupported(
        `Finding ${finding.id} references a sourceUrl outside this Purchase's approved origins.`,
      );
    }
    // A summary can combine distant rows. Keep the finding, but only
    // present a contiguous excerpt from its own page as a quotation.
    const quote = finding.evidenceQuote;
    if (quote !== undefined) {
      const source =
        finding.sourceUrl &&
        parseVerifiedBrowserUrl(finding.sourceUrl)?.toString();
      if (
        !quote ||
        !source ||
        !observations.some(
          (page) =>
            !page.challenge.detected &&
            page.finalUrl === source &&
            (page.text.includes(quote) ||
              page.title.includes(quote) ||
              page.tables.some((table) =>
                table.rows.some((row) =>
                  row.some((cell) => cell.includes(quote)),
                ),
              )),
        )
      )
        delete finding.evidenceQuote;
    }
  }

  const { leads: reported, ...report } = input.proposal;
  const leads = await provenLeads(db, loaded, observations, reported);
  // A search leaves leads, never an offer to import.
  if (leads) for (const finding of report.findings) delete finding.missingOrder;
  await validateMissingOrderFindings(
    db,
    observations,
    loaded,
    input.proposal.findings,
  );

  const proposal = await addTrackingFindings(
    db,
    loaded.member,
    loaded.input,
    await checkImportOffers(
      db,
      loaded.member,
      loaded.input,
      { ...report, ...(leads && { leads }), actions: [] },
      observations,
    ),
    observations,
    allowedSource,
  );
  const proposalHash = await sha256Hex(
    canonicalJson(jsonSnapshot.parse(proposal)),
  );

  memoryCheckpoint(
    "proposal.checked",
    { pages: observations.length, findings: proposal.findings.length },
    runId,
  );
  return withTransaction(db, async (tx) => {
    const txDb = databaseForTransaction(tx);
    // Money comes before the Run and the key, as in every other writer.
    if (listing) await acquireMoneyLock(tx);
    const [lockedRun] = await tx
      .select({
        status: runTable.status,
        dispatchEventId: runTable.dispatchEventId,
        actorUserId: runTable.actorUserId,
        ledgerPartyId: runTable.ledgerPartyId,
      })
      .from(runTable)
      .where(
        and(
          eq(runTable.id, runId),
          eq(runTable.purpose, runPurpose.enum.purchase_repair),
          runIsLive,
        ),
      )
      .for("no key update")
      .limit(1);
    // A concurrent replay waits for this lock, then finds the saved report.
    const [existing] = await proposalStatus(txDb);
    if (existing)
      return { proposalId: input.proposalId, status: existing.status };
    if (
      !lockedRun ||
      lockedRun.status !== "running" ||
      lockedRun.dispatchEventId !== input.generation ||
      lockedRun.actorUserId !== loaded.member.userId ||
      lockedRun.ledgerPartyId !== loaded.member.ledgerPartyId ||
      !(await mayContinue(txDb, loaded))
    ) {
      throw refused("Run is no longer active for this generation.");
    }
    await authorize?.(txDb);
    await repairInvestigationContext(txDb, loaded.input, loaded.member);

    if (listing)
      await stageListingReview(txDb, listing.shortcode, listing.label);
    const now = new Date();
    if (target)
      await tx.insert(browserRepairProposal).values({
        id: input.proposalId,
        runId,
        ...target,
        ledgerPartyId: loaded.member.ledgerPartyId,
        userId: loaded.member.userId,
        generation: input.generation,
        piTaskId: input.piTaskId,
        status: "findings_only",
        proposal,
        proposalHash,
        createdAt: now,
        updatedAt: now,
      });
    else
      await insertOperation(tx, {
        runId,
        operationId: runReportId(input.proposalId),
        kind: RUN_REPORT,
        inputFingerprint: proposalHash,
        state: "completed",
        result: {
          generation: input.generation,
          piTaskId: input.piTaskId,
          proposal,
        } satisfies RunReport,
      });
    await releaseUnusedRunStagedMedia(txDb, runId, loaded.member, now);
    return { proposalId: input.proposalId, status: "findings_only" as const };
  });
}

const runIsLive = and(isNull(runTable.deletedAt), isNull(runTable.retiredAt));

/** The repair Run, when this member started it. */
async function ownRepairRun(
  db: Database,
  actor: { userId: UserId },
  party: CurrentParty,
  runShortcode: string,
) {
  const scope = await findRunScopeByShortcode(db, runShortcode);
  return scope?.public.purpose === "purchase_repair" &&
    scope.actorUserId === actor.userId &&
    scope.ledgerPartyId === party.id
    ? scope
    : null;
}

/** Do once more what an ended Run could not, now that its member is past the
 * page that stopped it. That proves no login, so the new Run still has to. */
const startAfterSignIn = (
  db: Database,
  { userId }: { userId: UserId },
  party: CurrentParty,
  runId: RunId,
  wait: NonNullable<Awaited<ReturnType<typeof readSignInWait>>>,
  options: Pick<RepairStartOptions, "beforeWrite" | "targetGrantId"> = {},
) =>
  admitRepairRun(
    db,
    {
      actor: { userId, name: party.name, email: null },
      party,
      vendorId: wait.vendorId,
      vendorAccountId: wait.vendorAccountId,
      notes: wait.notes ?? "",
      input: wait.input,
      predecessorRunId: runId,
    },
    {
      ...(options.targetGrantId && { targetGrantId: options.targetGrantId }),
      beforeWrite: async (tx) => {
        await options.beforeWrite?.(tx);
        const member = { userId, ledgerPartyId: party.id };
        await lockManualStarts(
          repositoryQueries(tx),
          member,
          "purchase_repair",
        );
        if (!(await readSignInWait(tx, runId)))
          throw refused("Cubby already went on with this.");
      },
    },
  );

export async function respondBrowserIntervention(
  db: Database,
  actor: { userId: UserId },
  party: CurrentParty,
  runShortcodeValue: string,
  taskId: string,
  rawInput: BrowserInterventionDecisionInput,
  options?: {
    beforeWrite?: (tx: Database) => Promise<void>;
    beforeDeliver?: () => Promise<void>;
    targetGrantId?: string;
  },
) {
  const input = browserInterventionDecisionInput.parse(rawInput);
  const scope = await ownRepairRun(db, actor, party, runShortcodeValue);
  if (!scope) {
    throw createAppError(
      "FOREIGN_ORIGIN",
      "Only the initiating member can continue this browser investigation.",
    );
  }
  if (scope.public.status !== "running") {
    const wait = await readSignInWait(db, scope.public.runId);
    if (wait?.id !== input.interventionId || input.action !== "continue")
      throw refused(`Run is ${scope.public.status} and cannot continue.`);
    await startAfterSignIn(db, actor, party, scope.public.runId, wait, options);
    return { delivered: true };
  }
  const numericTaskId = Number(taskId);
  if (!Number.isSafeInteger(numericTaskId) || numericTaskId <= 0) {
    throw unsupported("Invalid taskId.");
  }

  // Verify the matching pending intervention BEFORE mutating Run scope or waking Pi.
  const pending = (await readBrowserProgressFromAgent(scope.public.runId))
    ?.pendingIntervention;
  if (
    !pending ||
    pending.interventionId !== input.interventionId ||
    pending.taskId !== taskId
  ) {
    throw refused("No matching pending intervention is waiting on this Run.");
  }

  let validatedUrl: URL | null = null;
  if (input.url) {
    if (pending.kind !== "missing_url" || input.action !== "continue") {
      throw unsupported(
        "A new URL may only be supplied when continuing a missing_url intervention.",
      );
    }
    validatedUrl = parseVerifiedBrowserUrl(input.url);
    if (!validatedUrl) {
      throw unsupported("URL failed Cubby's verifiedPageUrl safety policy.");
    }
    const host = normalizeBrowserDomain(validatedUrl.hostname);
    if (!host || isForbiddenBrowserHost(host)) {
      throw createAppError(
        "FOREIGN_ORIGIN",
        `Host ${validatedUrl.hostname} is not a site Capture can read.`,
      );
    }

    // Persist expanded scope under the active Run generation fence BEFORE waking Pi.
    const nextUrlString = validatedUrl.toString();
    await withTransaction(db, async (tx) => {
      if (options?.beforeWrite) {
        await options.beforeWrite(databaseForTransaction(tx));
      }
      const [locked] = await tx
        .select({
          input: runTable.input,
          status: runTable.status,
          generation: runTable.dispatchEventId,
        })
        .from(runTable)
        .where(
          and(
            eq(runTable.id, scope.public.runId),
            eq(runTable.actorUserId, actor.userId),
            eq(runTable.ledgerPartyId, party.id),
            runIsLive,
            currentRepairTarget(),
          ),
        )
        .for("no key update")
        .limit(1);
      if (
        !locked ||
        locked.status !== "running" ||
        locked.generation !== scope.public.dispatchEventId
      ) {
        throw refused("Run is no longer active for this generation.");
      }
      const parsed = purchaseRepairRunInput.safeParse(locked.input);
      if (
        !parsed.success ||
        !locked.generation ||
        parsed.data.kind !== "purchase_repair" ||
        parsed.data.targetKind === "saved_page"
      )
        throw refused("This Run no longer has an active browser scope.");
      // An existing parent domain already covers its subdomains. Never
      // silently truncate a member-provided host or evict a prior approval.
      const origins = parsed.data.allowedOrigins;
      const next = purchaseRepairRunInput.safeParse({
        ...parsed.data,
        receiptStart: undefined,
        initialUrl: nextUrlString,
        allowedOrigins: isOriginAllowedForRun(host, origins)
          ? origins
          : [...origins, host],
      });
      if (!next.success)
        throw refused(
          "This URL exceeds the Run’s URL or origin limit. Use a shorter URL on an approved site or start a separate Run.",
        );
      // Dated account Runs and saved order bindings can exclude a page
      // even on an allowed host. Check the same read Pi will enqueue.
      if (
        !(await commandStillAllowed(
          databaseForTransaction(tx),
          {
            input: next.data,
            member: { userId: actor.userId, ledgerPartyId: party.id },
            run: scope.public,
          },
          {
            runId: scope.public.runId,
            generation: locked.generation,
            kind: "read",
            url: nextUrlString,
          },
        ))
      )
        throw refused(
          "Cubby can’t verify this page for the current order selection. Use a saved link or skip this wait.",
        );
      await tx
        .update(runTable)
        .set({
          input: next.data,
          updatedAt: new Date(),
        })
        .where(eq(runTable.id, scope.public.runId));
    });
  }

  if (options?.beforeDeliver) {
    await options.beforeDeliver();
  }
  const delivered = await deliverPurchaseRepairSignal({
    runId: scope.public.runId,
    signalKind: "member_intervention",
    taskId,
    key: input.interventionId,
    value: {
      interventionId: input.interventionId,
      action: input.action,
      ...(validatedUrl ? { url: validatedUrl.toString() } : {}),
      ...(input.note ? { note: input.note } : {}),
    },
  });
  if (!delivered.ok) {
    throw refused(
      delivered.error ??
        "Could not wake the browser investigation agent; please retry.",
    );
  }
  // Who skips a sign-in is not asked for it again when the Run ends.
  if (
    input.action === "cancel" &&
    (pending.kind === "sign_in" || pending.kind === "captcha")
  )
    await repositoryQueries(db)
      .update(runTable)
      .set({
        input: sql`${runTable.input} || ${JSON.stringify({ signInSkipped: true })}::jsonb`,
      })
      .where(eq(runTable.id, scope.public.runId));

  return { delivered: true };
}

/**
 * Streams the exact staged R2 image bytes for an approval preview, strictly
 * scoped to the initiating member and completed observations of this Run.
 */
export async function loadAuthorizedStagedImageBytes(
  db: Database,
  actor: { userId: UserId },
  party: CurrentParty,
  runShortcodeValue: string,
  uploadId: ImageShortcode,
): Promise<{
  body: ReadableStream<Uint8Array> | null;
  contentType: string;
} | null> {
  const scope = await ownRepairRun(db, actor, party, runShortcodeValue);
  if (!scope) {
    return null;
  }
  const staged = await runStagedMedia(db, scope.public.runId);
  if (!staged.has(uploadId)) return null;

  const resolvedUuid = await resolveLiveShortcode(db, uploadId, "image");
  if (!resolvedUuid) return null;
  const imageId = parseEntityId("image", resolvedUuid);

  const [imgRow] = await repositoryQueries(db)
    .select({
      key: imageTable.key,
      contentType: imageTable.contentType,
      status: imageTable.status,
    })
    .from(imageTable)
    .where(and(eq(imageTable.id, imageId), notDeleted(imageTable)))
    .limit(1);
  if (!imgRow) return null;

  // For pending staged images, require an owned reservation with a live grant.
  if (imgRow.status !== "UPLOADED") {
    const member = { userId: actor.userId, ledgerPartyId: party.id };
    const [reservation] = await liveReservation(db, member, imageId);
    if (!reservation) return null;
  }

  const response = await getS3Object(imgRow.key);
  if (!response.ok) return null;
  const rawBytes = new Uint8Array(await response.arrayBuffer());
  // If any proposal on this Run bound an expected SHA-256 digest for this staged
  // media key, verify the served preview bytes match that exact digest.
  const proposals = await repositoryQueries(db)
    .select({ proposal: browserRepairProposal.proposal })
    .from(browserRepairProposal)
    .where(eq(browserRepairProposal.runId, scope.public.runId));
  for (const row of proposals) {
    const expected = row.proposal.stagedMediaDigests?.[uploadId];
    if (expected) {
      const actual = await sha256Hex(rawBytes);
      if (actual !== expected) return null;
      break;
    }
  }
  return {
    body: new Response(rawBytes).body,
    contentType: imgRow.contentType || "application/octet-stream",
  };
}

function requireOrderInWindow(
  request: AccountReconciliationRequest | undefined,
  date?: string,
) {
  if (!request?.from && !request?.to) return;
  if (
    !date ||
    !z.iso.date().safeParse(date).success ||
    (request.from && date < request.from) ||
    (request.to && date > request.to)
  )
    throw unsupported(
      "A missing order must have an ISO date within the selected account period.",
    );
}

/**
 * Ensures every `missingOrder` finding carries an observed order-detail URL
 * from this Run, a valid order identifier, and does not duplicate an existing
 * live Purchase in Cubby across complete account history.
 */
async function validateMissingOrderFindings(
  db: Database,
  observations: readonly BrowserCommandObservation[],
  loaded: ActiveRepairRun,
  findings: readonly z.output<
    typeof saveBrowserRepairProposalInput
  >["proposal"]["findings"][number][],
): Promise<void> {
  const missingFindings = findings.filter((f) => Boolean(f.missingOrder));
  if (missingFindings.length === 0) return;

  const runInput = loaded.input;
  if (!isOrderRepair(runInput)) {
    throw unsupported(
      "missingOrder findings need a Purchase or Vendor Account target.",
    );
  }

  const existingOrderKeys = await (async () => {
    const q = repositoryQueries(db);
    const keysOf = async (...scope: SQL[]) => {
      const rows = await q
        .select({ orderId: purchase.orderId })
        .from(purchase)
        .where(
          and(
            ...scope,
            memberOwnsPurchase(loaded.member),
            notDeleted(purchase),
          ),
        );
      return rows.flatMap((row) => orderMemoryKey(row.orderId ?? "") || []);
    };
    if (runInput.targetKind === "vendor_account")
      return new Set(
        await keysOf(
          eq(
            purchase.vendorAccountId,
            parseEntityId("vendorAccount", runInput.vendorAccountId),
          ),
          eq(purchase.vendorId, parseEntityId("vendor", runInput.vendorId)),
        ),
      );
    const purchaseId = parseEntityId("purchase", runInput.purchaseId);
    const [target] = await q
      .select({
        vendorId: purchase.vendorId,
        vendorAccountId: purchase.vendorAccountId,
      })
      .from(purchase)
      .where(
        and(
          eq(purchase.id, purchaseId),
          memberOwnsPurchase(loaded.member),
          notDeleted(purchase),
        ),
      )
      .limit(1);
    // The target's own order is one of its vendor's, unless it has no vendor.
    if (!target?.vendorId)
      return new Set(await keysOf(eq(purchase.id, purchaseId)));
    return new Set(
      await keysOf(
        eq(purchase.vendorId, target.vendorId),
        ...(target.vendorAccountId
          ? [eq(purchase.vendorAccountId, target.vendorAccountId)]
          : []),
      ),
    );
  })();

  for (const finding of missingFindings) {
    if (runInput.targetKind === "vendor_account")
      requireOrderInWindow(
        runInput.reconciliation,
        finding.missingOrder!.orderDate,
      );
    const orderId = finding.missingOrder!.orderId;
    const normalizedKey = orderMemoryKey(orderId);
    if (!normalizedKey) {
      throw unsupported(
        `Finding ${finding.id} has an invalid missingOrder.orderId.`,
      );
    }
    if (existingOrderKeys.has(normalizedKey)) {
      throw unsupported(
        `Finding ${finding.id} reports order ${orderId} as missing, but it is already recorded in Cubby.`,
      );
    }
    const verifiedSource = parseVerifiedBrowserUrl(
      finding.sourceUrl,
    )?.toString();
    if (
      !verifiedSource ||
      !supportsOrderFinding(observations, verifiedSource, finding.missingOrder!)
    ) {
      throw unsupported(
        `Finding ${finding.id} must match the observed order ID and detail URL. If you include a date, match the labeled order date on that detail page (ISO or English month) or its Order JSON-LD.`,
      );
    }
  }
}

/**
 * The SHA-256 of one staged photo of this Run, once a model recognized
 * `expectedProduct` in those exact bytes. `readCover` checks that the Run saw
 * it and that its member still holds it.
 */
export async function verifiedCoverDigest(
  db: Database,
  runId: RunId,
  generation: string,
  coverKey: ImageShortcode,
  expectedProduct: string,
): Promise<string> {
  try {
    const cover = await readCover(db, runId, coverKey, generation);
    if (!cover) throw unsupported("Cover exceeds the image size limit.");
    const { verdict } = await classifyStagedImageCached({
      ...cover,
      expectedProduct,
    });
    if (verdict !== "product_photo")
      throw unsupported(
        `Failed visual product verification for "${expectedProduct}" (verdict: ${verdict}).`,
      );
    return cover.photo.checksum;
  } catch (error) {
    // Name the photo without turning a revoked grant or stale dispatch into
    // a recoverable image error.
    if (
      error instanceof AppError &&
      (error.reason === "OPERATION_KIND_UNSUPPORTED" ||
        error.reason === "IMAGE_ATTACH_FAILED")
    )
      throw createAppError(
        error.reason,
        `Staged media ${coverKey}: ${error.message}`,
        error,
      );
    throw error;
  }
}

/**
 * Enumerate settled `BrowserAgentCommand` signals for an active
 * `purchase_repair` Run so `agent-host` can durably replay any signal whose
 * initial `/signal` ingress failed transiently.
 */
export async function listSettledPurchaseRepairSignals(
  db: Database,
  runId: RunId,
) {
  const loaded = await loadActivePurchaseRepairRun(db, runId, () =>
    memoryCheckpoint("executor.settledRepairSignals.first_read", {}, runId),
  );
  if (
    !loaded ||
    loaded.run.status !== "running" ||
    !loaded.run.dispatchEventId
  ) {
    return [];
  }
  const [commands, recipients] = await Promise.all([
    repositoryQueries(db)
      .select({
        id: browserAgentCommand.id,
        piTaskId: browserAgentCommand.piTaskId,
        status: browserAgentCommand.status,
        errorCode: browserAgentCommand.errorCode,
      })
      .from(browserAgentCommand)
      .where(
        and(
          eq(browserAgentCommand.runId, runId),
          eq(browserAgentCommand.generation, loaded.run.dispatchEventId),
          inArray(browserAgentCommand.status, ["completed", "failed"]),
        ),
      )
      .orderBy(asc(browserAgentCommand.createdAt)),
    browserWaiters(db, runId),
  ]);
  return commands.flatMap((cmd) =>
    recipients(cmd.id, cmd.piTaskId).map((taskId) => ({
      signalKind: "browser_command" as const,
      taskId,
      key: cmd.id,
      value: {
        commandId: cmd.id,
        status: cmd.status,
        ...(cmd.status === "failed" && cmd.errorCode
          ? { errorCode: cmd.errorCode }
          : {}),
      },
    })),
  );
}

type BoundCover = {
  evidenceRef: string;
  reservationId: string;
  grantId: string;
  bound: Awaited<ReturnType<typeof bindStagedImageUpload>>;
  linked: boolean;
};

const reservationMediaFields = {
  grantId: browserMediaReservation.grantId,
  contentType: browserMediaReservation.contentType,
  byteLength: browserMediaReservation.byteLength,
};

function liveMemberReservations<T extends SelectedFields>(
  db: Database,
  fields: T,
) {
  return repositoryQueries(db)
    .select(fields)
    .from(browserMediaReservation)
    .innerJoin(
      browserCompanionGrant,
      eq(browserCompanionGrant.id, browserMediaReservation.grantId),
    );
}

function liveReservationFor(member: CaptureMember) {
  return and(
    eq(browserMediaReservation.userId, member.userId),
    eq(browserMediaReservation.ledgerPartyId, member.ledgerPartyId),
    isNull(browserMediaReservation.consumedAt),
    eq(browserCompanionGrant.userId, member.userId),
    eq(browserCompanionGrant.ledgerPartyId, member.ledgerPartyId),
    isNull(browserCompanionGrant.revokedAt),
  );
}

/** The unused upload of a photo by this member, while its browser may write. */
function liveReservation(
  db: Database,
  member: CaptureMember,
  imageId: ImageId,
) {
  return liveMemberReservations(db, {
    id: browserMediaReservation.id,
    ...reservationMediaFields,
  })
    .where(
      and(
        liveReservationFor(member),
        eq(browserMediaReservation.imageId, imageId),
      ),
    )
    .limit(1);
}

/** Null when the staged photo is gone or cannot be bound any more. */
export async function bindCoverPhoto(
  db: Database,
  member: CaptureMember,
  coverKey: ImageShortcode,
  evidenceRef: string,
  /** Of the photo a model looked at, where one did. */
  expectedSha256?: string,
): Promise<BoundCover | null> {
  const stagedId = await resolveLiveShortcode(db, coverKey, "image");
  if (!stagedId) return null;
  const imageId = parseEntityId("image", stagedId);
  const [reservation] = await liveReservation(db, member, imageId);
  if (!reservation) return null;
  const { id: reservationId, grantId } = reservation;
  try {
    const bound = await bindStagedImageUpload(db, coverKey, {
      entityKind: "product",
      folder: "browser-companion",
      contentType: reservation.contentType,
      expectedBytes: reservation.byteLength,
      ...(expectedSha256 !== undefined && { expectedSha256 }),
      browserKey: {
        userId: member.userId,
        ledgerPartyId: member.ledgerPartyId,
        grantId,
      },
    });
    return { evidenceRef, reservationId, grantId, bound, linked: false };
  } catch (error) {
    if (
      error instanceof AppError &&
      (error.reason === "IMAGE_ATTACH_FAILED" ||
        error.reason === "IMAGE_UPLOAD_RESERVED")
    )
      return null;
    throw error;
  }
}

export async function attachCoverInTx(
  db: Database,
  member: CaptureMember,
  entry: BoundCover,
  actor: ActorContext,
  productShortcode: string,
): Promise<ImageShortcode | null> {
  // Revalidate and lock the originating browser grant inside this write transaction.
  await fenceGrant(db, { member, grantId: entry.grantId });
  const productUuid = await resolveLiveShortcode(
    db,
    productShortcode,
    "product",
  );
  if (!productUuid) return null;
  const consumed = await repositoryQueries(db)
    .update(browserMediaReservation)
    .set({ consumedAt: new Date() })
    .where(
      and(
        eq(browserMediaReservation.id, entry.reservationId),
        isNull(browserMediaReservation.consumedAt),
      ),
    )
    .returning({ id: browserMediaReservation.id });
  if (!consumed.length) return null;
  const linked = await linkBoundImageUpload(
    db,
    entry.bound,
    parseEntityRef("product", productUuid),
    { actor, sourcePageUrl: null, evidenceRef: entry.evidenceRef },
  );
  entry.linked = true;
  return linked.imageId;
}

// Purchase edits can reconcile Mail inside the writer. Check again after it
// runs so a dependency that appeared mid-write rolls back with the savepoint.
async function checkRepairMailEffects(
  db: Database,
  partyId: LedgerPartyId,
  vendorId: VendorId | null,
  numbers: readonly string[],
) {
  if (
    !vendorId ||
    (await orderNumberTouchesMail(db, partyId, vendorId, numbers))
  )
    constraintViolation(
      "Review the linked mail before changing this order number.",
    );
}

/**
 * Reverses reversible applied actions on a `purchase_repair` proposal.
 * Verifies intervening edits have not modified each target record before
 * reversing; never deletes shared images; archives a newly created Product
 * only when no other live expenses reference it.
 */
type UndoKernelCtx = {
  db: Database;
  actorContext: ActorContext;
} & ReturnType<typeof buildCrudServices>;

const restoreEntity = (
  kernelCtx: UndoKernelCtx,
  entity: "purchase" | "expense" | "product",
  id: string,
  data: Record<string, unknown>,
) =>
  executeEntity(
    kernelCtx,
    entityBrowserMutationCommandSchema.parse({
      action: "update",
      entity,
      id,
      data,
    }),
  );

export async function undoPurchaseMetadataInTx(
  tx: Parameters<Parameters<typeof withTransaction>[1]>[0],
  txDb: Database,
  kernelCtx: UndoKernelCtx,
  partyId: LedgerPartyId,
  undo: BrowserRepairUndoRecord,
) {
  if (!undo.purchaseShortcode) return;
  const purUuid = await resolveLiveShortcode(
    txDb,
    undo.purchaseShortcode,
    "purchase",
  );
  if (!purUuid)
    constraintViolation(`${undo.purchaseShortcode} no longer exists.`);
  const [cur] = await repositoryQueries(txDb)
    .select({
      vendorId: purchase.vendorId,
      orderId: purchase.orderId,
      notes: purchase.notes,
    })
    .from(purchase)
    .where(eq(purchase.id, parseEntityId("purchase", purUuid)))
    .for("no key update")
    .limit(1);
  if (!cur) constraintViolation(`${undo.purchaseShortcode} no longer exists.`);
  const patch: Record<string, unknown> = {};
  let numbers: string[] = [];
  // Receipts snapshot both fields. Only restore what the action changed.
  if (
    undo.before?.orderId !== undefined &&
    undo.before.orderId !== undo.after?.orderId
  ) {
    if ((cur.orderId ?? null) !== (undo.after?.orderId ?? null)) {
      constraintViolation(
        `${undo.purchaseShortcode} orderId was modified after Pi updated it; undo skipped.`,
      );
    }
    numbers = [cur.orderId, undo.before.orderId].filter(
      (value): value is string => !!value,
    );
    await checkRepairMailEffects(txDb, partyId, cur.vendorId, numbers);
    patch.orderId = undo.before.orderId;
  }
  if (
    undo.before?.notes !== undefined &&
    undo.before.notes !== undo.after?.notes
  ) {
    if ((cur.notes ?? null) !== (undo.after?.notes ?? null)) {
      constraintViolation(
        `${undo.purchaseShortcode} notes were modified after Pi updated them; undo skipped.`,
      );
    }
    patch.notes = undo.before.notes;
  }
  if (Object.keys(patch).length > 0) {
    await restoreEntity(kernelCtx, "purchase", undo.purchaseShortcode, patch);
    if (numbers.length)
      await checkRepairMailEffects(txDb, partyId, cur.vendorId, numbers);
  }
  if (undo.vendorId && undo.orderKey) {
    await restoreOrderLocatorInTx(tx, partyId, undo);
  }
}

function assertExpenseLinkUndoSnapshot(
  undo: BrowserRepairUndoRecord,
  row:
    | Pick<
        typeof expense.$inferSelect,
        | "productId"
        | "productQuantity"
        | "productQuantityUnit"
        | "name"
        | "lineBasis"
      >
    | undefined,
) {
  if (undo.after?.productId && row?.productId !== undo.after.productId) {
    throw new Error(
      `${undo.expenseShortcode} was modified after Pi linked it; undo skipped.`,
    );
  }
  if (
    (undo.after?.productQuantity !== undefined &&
      (row?.productQuantity ?? null) !== undo.after.productQuantity) ||
    (row?.productQuantityUnit ?? null) !==
      (undo.after?.productQuantityUnit ?? null)
  ) {
    constraintViolation(
      `${undo.expenseShortcode} product quantity or unit was modified after the link. Undo is refused.`,
    );
  }
  // Only a fill from a billing history changes the line's name and basis.
  const { name, lineBasis } = undo.after ?? {};
  if (name !== undefined && (row?.name !== name || row.lineBasis !== lineBasis))
    constraintViolation(
      `${undo.expenseShortcode} was changed after Pi named it. Undo is refused.`,
    );
}

export async function undoLinkExpenseProductInTx(
  txDb: Database,
  kernelCtx: UndoKernelCtx,
  undo: BrowserRepairUndoRecord,
  /** Rows written with the Product, which are no use of it. The caller then
   * vouches that nobody edited the Product. */
  createdRows?: readonly string[],
) {
  if (!undo.expenseShortcode) return;
  const expUuid = await resolveLiveShortcode(
    txDb,
    undo.expenseShortcode,
    "expense",
  );
  if (!expUuid) throw new Error(`${undo.expenseShortcode} no longer exists.`);
  const [expRow] = await repositoryQueries(txDb)
    .select({
      productId: expense.productId,
      productQuantity: expense.productQuantity,
      productQuantityUnit: expense.productQuantityUnit,
      name: expense.name,
      lineBasis: expense.lineBasis,
    })
    .from(expense)
    .where(eq(expense.id, parseEntityId("expense", expUuid)))
    .for("no key update")
    .limit(1);
  assertExpenseLinkUndoSnapshot(undo, expRow);
  // Lock and inspect any newly created Product BEFORE unlinking the expense,
  // because unlinking touches Product.updatedAt inside expense/crud.ts.
  let createdProdId: ProductId | null = null;
  let createdProdUntouched = false;
  if (undo.createdProductShortcode) {
    const prodUuid = await resolveLiveShortcode(
      txDb,
      undo.createdProductShortcode,
      "product",
    );
    if (prodUuid && prodUuid === undo.after?.productId) {
      createdProdId = parseEntityId("product", prodUuid);
      const [prodRow] = await repositoryQueries(txDb)
        .select({ updatedAt: product.updatedAt })
        .from(product)
        .where(and(eq(product.id, createdProdId), notDeleted(product)))
        .for("update")
        .limit(1);
      const attachments = await repositoryQueries(txDb)
        .select({ imageShortcode: imageTable.shortcode })
        .from(entityAttachment)
        .innerJoin(imageTable, eq(imageTable.id, entityAttachment.imageId))
        .where(
          and(
            eq(entityAttachment.entityId, createdProdId),
            notDeleted(entityAttachment),
            notDeleted(imageTable),
          ),
        );
      const attachmentsUnchanged = undo.attachedImageShortcode
        ? attachments.length === 1 &&
          attachments[0]?.imageShortcode === undo.attachedImageShortcode &&
          !!undo.attachmentRevision &&
          (await coverRevision(
            txDb,
            undo.createdProductShortcode,
            undo.attachedImageShortcode,
          )) === undo.attachmentRevision
        : attachments.length === 0;
      createdProdUntouched = Boolean(
        prodRow &&
        (createdRows ??
          prodRow.updatedAt.getTime() ===
            Date.parse(undo.createdProductUpdatedAt ?? "")) &&
        attachmentsUnchanged,
      );
    }
  }
  let restoreProductShortcode: string | null = null;
  if (undo.before?.productShortcode) {
    const prevLive = await resolveLiveShortcode(
      txDb,
      undo.before.productShortcode,
      "product",
    );
    if (!prevLive) {
      throw new Error(
        `Previous Product ${undo.before.productShortcode} no longer exists; undo skipped.`,
      );
    }
    restoreProductShortcode = undo.before.productShortcode;
  } else if (undo.before?.productId) {
    const [prevProd] = await repositoryQueries(txDb)
      .select({ shortcode: product.shortcode })
      .from(product)
      .where(
        and(
          eq(product.id, parseEntityId("product", undo.before.productId)),
          notDeleted(product),
        ),
      )
      .limit(1);
    if (!prevProd) {
      throw new Error(
        "Previous linked Product no longer exists; undo skipped.",
      );
    }
    restoreProductShortcode = prevProd.shortcode;
  }
  await restoreEntity(kernelCtx, "expense", undo.expenseShortcode, {
    productId: restoreProductShortcode,
    ...(undo.after?.name !== undefined && {
      name: undo.before?.name,
      lineBasis: undo.before?.lineBasis,
    }),
    ...(restoreProductShortcode !== null && {
      productQuantity: undo.before?.productQuantity,
      productQuantityUnit: undo.before?.productQuantityUnit,
    }),
  });
  if (undo.createdProductShortcode && createdProdId && createdProdUntouched) {
    if (
      !(await hasRepairProductDependencies(txDb, createdProdId, createdRows))
    ) {
      await executeEntity(
        kernelCtx,
        entityBrowserMutationCommandSchema.parse({
          action: "delete",
          entity: "product",
          ids: [undo.createdProductShortcode],
        }),
      );
    }
  }
}

/** Take a cover off again, if nobody changed or moved it since. */
export async function undoProductCoverInTx(
  txDb: Database,
  kernelCtx: UndoKernelCtx,
  {
    productShortcode,
    attachedImageShortcode,
    attachmentRevision,
  }: BrowserRepairUndoRecord,
) {
  if (!productShortcode || !attachedImageShortcode) return;
  const revision = await coverRevision(
    txDb,
    productShortcode,
    attachedImageShortcode,
  );
  if (!attachmentRevision || revision !== attachmentRevision)
    constraintViolation(
      "The cover changed or its original attachment cannot be verified. Undo skipped.",
    );
  await restoreEntity(kernelCtx, "product", productShortcode, {
    removeImageIds: [attachedImageShortcode],
  });
}

async function undoSingleActionInTx(
  tx: Parameters<Parameters<typeof withTransaction>[1]>[0],
  txDb: Database,
  kernelCtx: UndoKernelCtx,
  partyId: LedgerPartyId,
  undo: BrowserRepairUndoRecord,
) {
  // A Run belongs to its initiator even when the underlying order has
  // changed hands. Check the current owner before reverting any order edit.
  const order = undo.purchaseShortcode;
  if (
    order ||
    (undo.kind === "link_expense_product" && undo.expenseShortcode)
  ) {
    const [target] = await repositoryQueries(txDb)
      .select({
        id: purchase.id,
        orderId: purchase.orderId,
        vendorId: purchase.vendorId,
      })
      .from(purchase)
      .where(
        and(
          order ? eq(purchase.shortcode, order) : undefined,
          undo.vendorId &&
            (undo.kind === "update_purchase_metadata" ||
              undo.kind === "record_browser_evidence")
            ? eq(purchase.vendorId, parseEntityId("vendor", undo.vendorId))
            : undefined,
          undo.kind === "link_expense_product" && undo.expenseShortcode
            ? exists(
                repositoryQueries(txDb)
                  .select({ id: expense.id })
                  .from(expense)
                  .where(
                    and(
                      eq(expense.purchaseId, purchase.id),
                      eq(expense.shortcode, undo.expenseShortcode),
                      notDeleted(expense),
                    ),
                  ),
              )
            : undefined,
          memberOwnsPurchase({
            userId: kernelCtx.actorContext.userId,
            ledgerPartyId: partyId,
          }),
          notDeleted(purchase),
        ),
      )
      .for("no key update")
      .limit(1);
    if (!target)
      throw refused("The purchase is no longer available to this member.");
    if (undo.orderKey && orderMemoryKey(target.orderId ?? "") !== undo.orderKey)
      throw new Error("The order changed after the receipt link was saved.");
    await refuseUnderLaterReceipt(txDb, target, undo);
  }
  if (undo.kind === "link_expense_product" && undo.expenseShortcode) {
    await undoLinkExpenseProductInTx(txDb, kernelCtx, undo);
    return;
  }

  if (undo.kind === "attach_product_cover") {
    await undoProductCoverInTx(txDb, kernelCtx, undo);
    return;
  }

  if (undo.kind === "update_purchase_metadata") {
    await undoPurchaseMetadataInTx(tx, txDb, kernelCtx, partyId, undo);
    return;
  }

  if (undo.kind === "record_browser_evidence" && undo.vendorId) {
    if (undo.orderKey) {
      await restoreOrderLocatorInTx(tx, partyId, undo);
    }
    if (undo.productEvidence?.length) {
      await restoreProductEvidenceInTx(tx, partyId, undo.productEvidence);
    }
  }
}

export async function undoBrowserRepairProposal(
  db: Database,
  actor: { userId: UserId },
  party: CurrentParty,
  runShortcodeValue: string,
  rawInput: BrowserUndoDecisionInput,
): Promise<BrowserRunUndoOut> {
  const input = browserUndoDecisionInput.parse(rawInput);
  const scope = await ownRepairRun(db, actor, party, runShortcodeValue);
  if (!scope) {
    throw createAppError(
      "FOREIGN_ORIGIN",
      "Only the initiating member can undo repairs from this Run.",
    );
  }

  await preloadEntityRuntime(["purchase", "expense", "product"]);
  return withTransaction(db, async (tx) => {
    const txDb = databaseForTransaction(tx);
    const [row] = await tx
      .select()
      .from(browserRepairProposal)
      .where(
        and(
          eq(browserRepairProposal.id, input.proposalId),
          eq(browserRepairProposal.runId, scope.public.runId),
        ),
      )
      .for("no key update")
      .limit(1);
    if (!row || !row.applyResult) {
      throw createAppError(
        "RUN_NOT_FOUND",
        "No applied repair results found to undo.",
      );
    }
    const targetIds = input.actionIds?.length ? new Set(input.actionIds) : null;
    const actorCtx = buildActorContext(actor.userId, "api", {
      writeSource: "repair_undo",
      runId: scope.public.runId,
    });

    const nextOutcomes: BrowserRepairActionOutcome[] = [
      ...row.applyResult.outcomes,
    ];
    const undoneActionIds: string[] = [];
    const messages: string[] = [];
    let undoneCount = 0;
    let failedCount = 0;
    const nowIso = new Date().toISOString();

    // Reverse in true execution LIFO order (sorted descending by appliedOrder
    // across auto and member passes) with per-action savepoints so chained
    // updates unwind cleanly and a failing action leaves zero partial edits.
    const undoIndices = nextOutcomes
      .map((outcome, idx) => ({ outcome, idx }))
      .filter(
        ({ outcome }) =>
          outcome.status === "applied" &&
          Boolean(outcome.undo?.reversible) &&
          !outcome.undo?.undoneAt &&
          (!targetIds || targetIds.has(outcome.actionId)),
      )
      .sort(
        (a, b) =>
          (b.outcome.appliedOrder ?? b.idx) - (a.outcome.appliedOrder ?? a.idx),
      )
      .map(({ idx }) => idx);

    if (
      undoIndices.some((i) => {
        const undo = nextOutcomes[i]?.undo;
        return (
          undo?.purchaseShortcode ||
          undo?.kind === "attach_product_cover" ||
          undo?.kind === "link_expense_product"
        );
      })
    )
      await repositoryAcquireExclusiveMoneyLock(txDb);

    for (const i of undoIndices) {
      const outcome = nextOutcomes[i]!;
      const undo = outcome.undo!;
      try {
        await withTransaction(txDb, async (sp) => {
          const spDb = databaseForTransaction(sp);
          const spKernelCtx: UndoKernelCtx = {
            ...buildCrudServices(spDb),
            db: spDb,
            actorContext: actorCtx,
          };
          await undoSingleActionInTx(sp, spDb, spKernelCtx, party.id, undo);
        });
        undoneCount += 1;
        undoneActionIds.push(outcome.actionId);
        messages.push(`Undid ${outcome.actionId}.`);
        nextOutcomes[i] = {
          ...outcome,
          status: "undone",
          detail: `Undone (${outcome.detail})`,
          undo: { ...undo, undoneAt: nowIso },
        };
      } catch (err) {
        failedCount += 1;
        messages.push(
          err instanceof Error
            ? err.message
            : `Could not undo ${outcome.actionId}.`,
        );
      }
    }

    const nextAppliedCount = nextOutcomes.filter(
      (o) => o.status === "applied",
    ).length;
    const nextUndoneCount = nextOutcomes.filter(
      (o) => o.status === "undone",
    ).length;
    const nextSummary: BrowserRepairApplySummary = {
      ...row.applyResult,
      appliedCount: nextAppliedCount,
      undoneCount: nextUndoneCount,
      outcomes: nextOutcomes,
    };
    const nextStatus: BrowserRepairProposalStatus =
      nextAppliedCount === 0 && nextUndoneCount > 0 ? "reverted" : row.status;

    await tx
      .update(browserRepairProposal)
      .set({
        status: nextStatus,
        applyResult: nextSummary,
        updatedAt: new Date(),
      })
      .where(eq(browserRepairProposal.id, row.id));

    return {
      proposalId: row.id,
      status: nextStatus,
      undoneCount,
      failedCount,
      undoneActionIds,
      messages,
    };
  });
}

export async function restoreOrderLocatorInTx(
  tx: Parameters<Parameters<typeof withTransaction>[1]>[0],
  ledgerPartyId: LedgerPartyId,
  undo: Pick<
    BrowserRepairUndoRecord,
    "vendorId" | "orderKey" | "before" | "after"
  >,
) {
  if (!undo.vendorId || !undo.orderKey) return;
  const where = and(
    eq(browserOrderLocator.ledgerPartyId, ledgerPartyId),
    eq(browserOrderLocator.vendorId, parseEntityId("vendor", undo.vendorId)),
    eq(browserOrderLocator.orderKey, undo.orderKey),
  );
  const [cur] = await tx
    .select({
      detailUrl: browserOrderLocator.detailUrl,
      verifiedAt: browserOrderLocator.verifiedAt,
      purchaseId: browserOrderLocator.purchaseId,
      orderId: browserOrderLocator.orderId,
      receiptFingerprint: browserOrderLocator.receiptFingerprint,
    })
    .from(browserOrderLocator)
    .where(where)
    .for("no key update")
    .limit(1);
  if (!cur)
    constraintViolation("Order locator no longer exists; undo skipped.");
  const { after } = undo;
  for (const [saved, now, changed] of [
    [after?.locatorDetailUrl, cur.detailUrl, "URL changed"],
    [after?.locatorPurchaseId, cur.purchaseId, "purchase association changed"],
    [after?.locatorOrderId, cur.orderId, "order ID changed"],
    [after?.locatorVerifiedAt, cur.verifiedAt?.toISOString(), "was reverified"],
  ])
    if (saved !== undefined && (now ?? null) !== (saved ?? null))
      constraintViolation(
        `Order locator ${changed} after Pi saved it; undo skipped.`,
      );
  if (undo.before?.locatorExisted || cur.receiptFingerprint) {
    // Always UPDATE pre-existing rows or rows that later gained passive
    // receiptFingerprint, restoring URL, verifiedAt, purchaseId, and orderId
    // from the exact locked pre-write snapshot.
    const priorUrl = undo.before?.locatorDetailUrl ?? null;
    const priorVerifiedAt = priorUrl
      ? undo.before?.locatorVerifiedAt
        ? new Date(undo.before.locatorVerifiedAt)
        : (cur.verifiedAt ?? new Date())
      : null;
    await tx
      .update(browserOrderLocator)
      .set({
        detailUrl: priorUrl,
        verifiedAt: priorVerifiedAt,
        ...(undo.before?.locatorPurchaseId !== undefined
          ? {
              purchaseId: undo.before.locatorPurchaseId
                ? parseEntityId("purchase", undo.before.locatorPurchaseId)
                : null,
            }
          : {}),
        ...(undo.before?.locatorOrderId !== undefined
          ? { orderId: undo.before.locatorOrderId }
          : {}),
        updatedAt: new Date(),
      })
      .where(where);
  } else {
    await tx.delete(browserOrderLocator).where(where);
  }
}

async function restoreProductEvidenceInTx(
  tx: Parameters<Parameters<typeof withTransaction>[1]>[0],
  ledgerPartyId: LedgerPartyId,
  entries: NonNullable<BrowserRepairUndoRecord["productEvidence"]>,
) {
  for (const entry of entries) {
    const where = and(
      eq(browserProductEvidence.ledgerPartyId, ledgerPartyId),
      eq(
        browserProductEvidence.productId,
        parseEntityId("product", entry.productId),
      ),
      eq(browserProductEvidence.url, entry.url),
    );
    const [cur] = await tx
      .select({ sku: browserProductEvidence.sku })
      .from(browserProductEvidence)
      .where(where)
      .for("no key update")
      .limit(1);
    if (!cur || (cur.sku ?? null) !== (entry.sku ?? null)) {
      throw new Error(
        "Product evidence changed after Pi saved it; undo skipped.",
      );
    }
    await tx.delete(browserProductEvidence).where(where);
  }
}

// ---- RunPurposeLifecycle & reconciliation helpers ------------------------

/** Whether this dispatch reported its findings or, when nothing stopped it,
 * ended without a summary but saved something or asked its member. */
export async function repairRunFinished(
  db: Database,
  runId: RunId,
  generation: string,
  { stopped }: { stopped: boolean },
): Promise<boolean> {
  const [row] = await repositoryQueries(db)
    .select({ id: browserRepairProposal.id })
    .from(browserRepairProposal)
    .where(
      and(
        eq(browserRepairProposal.runId, runId),
        eq(browserRepairProposal.generation, generation),
      ),
    )
    .limit(1);
  return (
    Boolean(row ?? (await readRunReport(db, runId, { generation }))) ||
    (!stopped && (await repairLeftWork(db, runId, generation)))
  );
}

export async function closeOpenRepairWork(
  tx: Parameters<NonNullable<RunPurposeLifecycle["cancelled"]>>[0],
  runId: RunId,
) {
  const now = new Date();
  await tx
    .update(browserAgentCommand)
    .set({
      status: "cancelled",
      claimToken: null,
      updatedAt: now,
      completedAt: now,
    })
    .where(
      and(
        eq(browserAgentCommand.runId, runId),
        inArray(browserAgentCommand.status, ["pending", "claimed"]),
      ),
    );
  const [runRow] = await tx
    .select({
      investigation: sql<boolean>`${runTable.input}->>'targetKind' = ${"investigation"}`,
      actorUserId: runTable.actorUserId,
      ledgerPartyId: runTable.ledgerPartyId,
    })
    .from(runTable)
    .where(eq(runTable.id, runId))
    .limit(1);
  if (runRow?.investigation) await closeReceiptRepairRuns(tx, runId);
  if (runRow?.actorUserId && runRow.ledgerPartyId) {
    await releaseUnusedRunStagedMedia(
      databaseForTransaction(tx),
      runId,
      { userId: runRow.actorUserId, ledgerPartyId: runRow.ledgerPartyId },
      now,
    );
  }
}

export async function startBrowserInvestigateFromGrant(
  db: Database,
  grant: ActiveGrant,
  rawInput: BrowserInvestigateInput,
): Promise<BrowserInvestigateOut> {
  const party = await resolveGrantParty(db, grant);
  const common = {
    mode: rawInput.mode,
    ...(rawInput.url ? { url: rawInput.url } : {}),
    ...(rawInput.targetKind !== "product" && {
      reconciliation: rawInput.reconciliation,
      ...(rawInput.includedOnly && { includedOnly: true as const }),
    }),
  };
  const startInput: StartPurchaseRepairInput =
    rawInput.targetKind === "purchase"
      ? { ...common, purchaseShortcode: rawInput.shortcode }
      : rawInput.targetKind === "vendor_account"
        ? {
            ...common,
            vendorAccountShortcode: rawInput.shortcode,
            ...(rawInput.focusOrderIds?.length
              ? { focusOrderNumbers: rawInput.focusOrderIds }
              : {}),
            ...(rawInput.focusPurchaseShortcodes?.length
              ? { focusPurchaseShortcodes: rawInput.focusPurchaseShortcodes }
              : {}),
          }
        : { ...common, productShortcode: rawInput.shortcode };
  const started = await startPurchaseRepairRun(
    db,
    {
      userId: grant.member.userId,
      name: grant.memberName || party.name,
      email: null,
    },
    party,
    startInput,
    {
      beforeWrite: (tx) => fenceGrant(tx, grant),
      targetGrantId: grant.grantId,
      ...(rawInput.initialObservation
        ? { initialObservation: rawInput.initialObservation }
        : {}),
    },
  );
  return {
    runId: started.runId,
    runShortcode: started.runShortcode,
    runUrl: `/runs/${started.runShortcode}`,
  };
}

export async function resolveGrantParty(
  db: Database,
  grant: Pick<ActiveGrant, "member">,
): Promise<CurrentParty> {
  const [partyRow] = await repositoryQueries(db)
    .select({
      id: ledgerParty.id,
      shortcode: ledgerParty.shortcode,
      name: ledgerParty.name,
    })
    .from(ledgerParty)
    .where(
      and(
        eq(ledgerParty.id, grant.member.ledgerPartyId),
        notDeleted(ledgerParty),
      ),
    )
    .limit(1);
  if (!partyRow) {
    throw createAppError("FOREIGN_ORIGIN", "Member party is not available.");
  }
  return {
    id: partyRow.id,
    shortcode: parseShortcodeFor("ledgerParty", partyRow.shortcode),
    name: partyRow.name,
  };
}

const stoppedEarly = (
  row: Pick<typeof runTable.$inferSelect, "status" | "dispatchError">,
) => row.status === "completed" && Boolean(row.dispatchError);

/** Capture says of a completed Run that Cubby finished the page. */
function captureRunStatus(
  row: Pick<typeof runTable.$inferSelect, "status" | "dispatchError">,
): BrowserRunStatusOut["status"] {
  if (stoppedEarly(row)) return "failed";
  return row.status === "completed" ||
    row.status === "failed" ||
    row.status === "cancelled"
    ? row.status
    : "running";
}

/** Lightweight bearer-authenticated Run status for the Chrome popup & Side Panel. */
export async function readBrowserRunStatusForGrant(
  db: Database,
  grant: ActiveGrant,
  runShortcodeValue: string,
): Promise<BrowserRunStatusOut | null> {
  const q = repositoryQueries(db);
  const [row] = await q
    .select({
      id: runTable.id,
      currentTarget: currentRepairTarget(),
      shortcode: runTable.shortcode,
      status: runTable.status,
      dispatchError: runTable.dispatchError,
      notes: runTable.notes,
      input: runTable.input,
    })
    .from(runTable)
    .where(
      and(
        eq(runTable.shortcode, runShortcodeValue),
        eq(runTable.purpose, runPurpose.enum.purchase_repair),
        eq(runTable.actorUserId, grant.member.userId),
        eq(runTable.ledgerPartyId, grant.member.ledgerPartyId),
        runIsLive,
      ),
    )
    .limit(1);
  if (!row) return null;

  const parsedInput = purchaseRepairRunInput.safeParse(row.input);
  const canReadSavedOrders =
    row.currentTarget &&
    parsedInput.success &&
    parsedInput.data.targetKind === "vendor_account";
  const shouldReadProgress =
    row.status === "running" ||
    (row.status === "completed" && canReadSavedOrders);

  const [latestProposal, commands, progress] = await Promise.all([
    q
      .select({
        generation: browserRepairProposal.generation,
        status: browserRepairProposal.status,
        proposal: browserRepairProposal.proposal,
      })
      .from(browserRepairProposal)
      .where(eq(browserRepairProposal.runId, row.id))
      .orderBy(
        desc(browserRepairProposal.createdAt),
        desc(browserRepairProposal.id),
      )
      .limit(1)
      .then(async ([saved]) => {
        if (saved)
          return {
            ...saved,
            proposal: await reviewedProposal(
              db,
              row.id,
              saved.generation,
              saved.proposal,
            ),
          };
        if (parsedInput.data?.targetKind !== "saved_page") return null;
        const report = await readRunReport(db, row.id);
        return report && { ...report, status: "findings_only" as const };
      }),
    q
      .select({
        id: browserAgentCommand.id,
        url: browserAgentCommand.url,
        status: browserAgentCommand.status,
        title: sql<string | null>`${browserAgentCommand.observation}->>'title'`,
      })
      .from(browserAgentCommand)
      .where(eq(browserAgentCommand.runId, row.id))
      .orderBy(asc(browserAgentCommand.createdAt), asc(browserAgentCommand.id)),
    shouldReadProgress
      ? readBrowserProgressFromAgent(row.id)
      : Promise.resolve(null),
  ]);
  // A Run that ended at a sign-in says so, and goes on in another after it.
  const wait =
    row.status !== "running" && commands.some((c) => c.status === "failed")
      ? await readSignInWait(db, row.id)
      : null;
  const pendingIntervention = wait
    ? {
        interventionId: wait.id,
        taskId: wait.id,
        kind: wait.kind,
        prompt: undefined,
        openUrl: wait.url,
      }
    : row.status === "running"
      ? progress?.pendingIntervention
      : null;
  const pendingCommand = commands.find(
    (c) => c.status === "pending" || c.status === "claimed",
  );
  const stage =
    row.status !== "running"
      ? row.status
      : pendingIntervention
        ? "awaiting_member"
        : latestProposal?.status === "findings_only"
          ? "completed"
          : pendingCommand
            ? "waiting_for_chrome"
            : "investigating";

  const sc = parseShortcodeFor("run", row.shortcode);
  return {
    runShortcode: sc,
    status: captureRunStatus(row),
    ...(canReadSavedOrders && { savedOrders: progress?.savedOrders }),
    stage,
    summary: stoppedEarly(row)
      ? "Pi stopped before it finished. What it saved is kept."
      : (latestProposal?.proposal.summary ?? (await repairSummary(db, row))),
    steps: commands,
    pendingIntervention: pendingIntervention
      ? {
          interventionId: pendingIntervention.interventionId,
          taskId: pendingIntervention.taskId,
          kind: pendingIntervention.kind,
          prompt:
            pendingIntervention.prompt ??
            "Sign in or complete the prompt, then continue this investigation.",
          openUrl: pendingIntervention.openUrl ?? null,
        }
      : null,
    runUrl: `/runs/${sc}`,
  };
}

/** Bearer-authenticated intervention response (sign-in / captcha handoff) from the Chrome Side Panel. */
export async function respondBrowserInterventionForGrant(
  db: Database,
  grant: ActiveGrant,
  runShortcodeValue: string,
  input: BrowserRunInterventionInput,
): Promise<BrowserRunInterventionOut> {
  const party = await resolveGrantParty(db, grant);
  const res = await respondBrowserIntervention(
    db,
    { userId: grant.member.userId },
    party,
    runShortcodeValue,
    input.taskId,
    {
      interventionId: input.interventionId,
      action: input.action,
      ...(input.url ? { url: input.url } : {}),
      ...(input.note ? { note: input.note } : {}),
    },
    {
      beforeWrite: (tx) => fenceGrant(tx, grant),
      beforeDeliver: () => withGrantFence(db, grant, async () => undefined),
      targetGrantId: grant.grantId,
    },
  );
  return {
    accepted: Boolean(res),
    action: input.action,
  };
}

export const purchaseRepairLifecycle: RunPurposeLifecycle = {
  targets: async () => [],
  handOff: async () => {},
  beforeCoordinatorAdmission: carrySavedPage,
  cancelled: settleStoppedRepair,
  failed: settleStoppedRepair,
};

async function settleStoppedRepair(
  tx: Parameters<typeof closeOpenRepairWork>[0],
  { runId }: { runId: RunId },
) {
  await closeOpenRepairWork(tx, runId);
  await reconcileWorkPrioritiesAfterRepairRun(tx, runId);
}
