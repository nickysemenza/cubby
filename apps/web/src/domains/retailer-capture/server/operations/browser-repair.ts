import type {
  BrowserInvestigateInput,
  BrowserInvestigateOut,
  BrowserRunDecisionInput,
  BrowserRunDecisionOut,
  BrowserRunInterventionInput,
  BrowserRunInterventionOut,
  BrowserRunScreenshotInput,
  BrowserRunScreenshotOut,
  BrowserRunStatusOut,
  BrowserRunUndoInput,
  BrowserRunUndoOut,
} from "@cubby/schemas/browser-companion";
import {
  browserEvidenceRef,
  browserInterventionKind,
  savedOrderProgress,
  BROWSER_COMMAND_TTL_MS,
  browserApprovalDecisionInput,
  browserInterventionDecisionInput,
  browserUndoDecisionInput,
  isNonFinancialRepairAction,
  productRepairKind,
  purchaseRepairRunInput,
  startPurchaseRepairInput,
  type AccountReconciliationRequest,
  type BrowserCommandObservation,
  type BrowserApprovalDecisionInput,
  type BrowserInterventionDecisionInput,
  type BrowserRepairAction,
  type BrowserRepairActionOutcome,
  type BrowserRepairApplySummary,
  type BrowserRepairProposalStatus,
  type BrowserRepairUndoRecord,
  type BrowserUndoDecisionInput,
  type PurchaseRepairRunInput,
  type RepairAdmission,
  type StartPurchaseRepairInput,
  type StartPurchaseRepairOut,
} from "@cubby/schemas/browser-repair";
import { buildActorContext, type ActorContext } from "@cubby/schemas/context";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import {
  imageShortcode,
  parseEntityId,
  parseEntityRef,
  parseShortcodeFor,
  runEntityId,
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
  applyBrowserRepairProposalInput,
  readBrowserRepairProposalInput,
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
import {
  isDeniedBrowserHost,
  normalizeBrowserDomain,
} from "@cubby/schemas/values/browser-domains";
import { browserOrderKey } from "@cubby/schemas/values/browser-order";
import { ACTIVE_RUN_STATUSES } from "@cubby/schemas/values/client-constants";
import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { generateShortcode } from "@cubby/schemas/values/shortcode";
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
  sql,
} from "drizzle-orm";
import { z } from "zod";

import { orderNumberTouchesMail } from "~/domains/email/server/repo/email-purchase-links";
import { calculateFinancialReconciliation } from "~/domains/financial-transaction/server/repo/financial-reconciliation";
import { inspectImageFile } from "~/domains/image/server/repo/image-integrity";
import {
  bindStagedImageUpload,
  linkBoundImageUpload,
  releaseBoundImageUpload,
} from "~/domains/image/server/repo/image-storage";
import {
  lookupBulkProductCandidates,
  productCandidateDedupKey,
} from "~/domains/product/server/repo/bulk-candidates";
import { findProductExternalIdCollisions } from "~/domains/product/server/repo/external-id-collisions";
import {
  lookupProductIdentifierSources,
  resolveProductIdentifierSource,
} from "~/domains/product/server/repo/product-identifier-source";
import { hasRepairProductDependencies } from "~/domains/product/server/repo/repair-dependencies";
import { assertCoordinatorSend } from "~/domains/purchase-import/server/service/execution-transport";
import {
  normalizeOrderKey,
  vendorOrderIdsSql,
} from "~/domains/purchase-money/server/repo/order-identity";
import {
  emptyPurchaseFinancialAggregate,
  loadPurchaseFinancialAggregates,
  type PurchaseFinancialAggregate,
} from "~/domains/purchase/server/repo/purchase-financial-aggregates";
import { joinActiveManualRun } from "~/domains/run/server/repo/active-manual-run";
import type { RunPurposeLifecycle } from "~/domains/run/server/repo/purpose-lifecycle";
import {
  findRunScopeByShortcode,
  loadRunScopeByShortcode,
  scheduleCoordinatorExecution,
} from "~/domains/run/server/repo/run-control";
import { quotesParcelNumber } from "~/domains/shipment/server/policy/parcel-quote";
import {
  applyReviewedParcelLine,
  validateParcelLines,
} from "~/domains/shipment/server/repo/evidence";
import {
  needsProductBrandReview,
  resolveProductBrandName,
} from "~/domains/vendor/server/repo/product-brand";
import { env } from "~/env";
import { runDecisionChoice } from "~/server/ai/decision-model";
import {
  INCLUDED_COVER_FEATURE,
  BROWSER_STAGED_IMAGE_VERIFY_FEATURE,
} from "~/server/ai/policy/features";
import { runStructuredFeature } from "~/server/ai/run-feature";
import { getPurchaseImportRunAgentNamespace } from "~/server/cf-env";
import {
  deleteS3Object,
  getS3Object,
  getS3ObjectRange,
  uploadToS3,
} from "~/server/clients/s3";
import type { Database } from "~/server/db";
import { advisoryXactLock } from "~/server/db/advisory-lock";
import {
  browserAgentCommand,
  browserCompanionGrant,
  browserMediaReservation,
  browserOrderLocator,
  browserProductEvidence,
  browserRepairProposal,
  browserRunScreenshot,
} from "~/server/db/browser-companion-schema";
import {
  databaseForTransaction,
  runAfterCommit,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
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
  vendor,
  vendorAccount,
} from "~/server/db/schema";
import { entityBrowserMutationCommandSchema } from "~/server/entity-kernel/contracts";
import { executeEntity } from "~/server/entity-kernel/execute";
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
import { memoryCheckpoint } from "~/server/observability/isolate-activity";

import {
  effectiveDeniedDomains,
  isAllowedBrowserHost,
  isForbiddenBrowserHost,
} from "../policy/browser-policy";
import { repairLabel } from "../policy/captured-label";
import {
  observedParcelOrders,
  supportsOrderFinding,
} from "../policy/order-finding";
import { accountIndex } from "../policy/repair-account-index";
import {
  titleEvidenceTokenSet,
  tokenSetCorroboratesTitle,
  matchesProductTitles,
} from "../policy/repair-title-proof";
import { stagedImageEvidence } from "../policy/staged-image-evidence";
import { isUnattended } from "../policy/unattended-repair";
import { reviewedProposal } from "../repo/browser-repair-state";
import { stageListingReview } from "../repo/captured-label";
import { coverReceipt, coverRevision } from "../repo/cover-receipt";
import { verifyCoverOnce } from "../repo/cover-verification";
import { type CaptureMember, fenceGrant, withGrantFence } from "../repo/grants";
import {
  automaticOrderSource,
  orderMemoryKey,
  upsertOrderLocatorForRepair,
  type OrderLocatorUpsertResult,
} from "../repo/order-memory";
import {
  isOrderTakenBack,
  refuseUnderLaterReceipt,
} from "../repo/order-number-guard";
import { addTrackingFindings } from "../repo/order-tracking";
import {
  recordProductEvidence,
  repairProductSources,
} from "../repo/product-evidence";
import {
  captureProductExpectedSql,
  conflictingPackageSizes,
} from "../repo/product-link-policy";
import {
  currentRepairTarget,
  memberOwnsPurchase,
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
import { repairLeftWork } from "../repo/repair-writes";
import { readMemberSettings } from "../repo/settings";
import {
  unassignedOrders,
  unassignedBookings,
  checkImportOffers,
} from "../repo/unassigned-orders";
import {
  scopeObservationLinks,
  accountStartPage,
  accountSiteColumns,
  parseVerifiedBrowserUrl,
  commandStillAllowed,
  deliverableObservation,
  isOriginAllowedForRun,
  browserWaiters,
  deliverPurchaseRepairSignal,
  hasConnectedBrowserGrant,
  loadActivePurchaseRepairRun,
  loadRepairRun,
  orderBinding,
} from "./browser-command-lifecycle";
import type { ActiveGrant } from "./capture-endpoint";
import { findProductMatch } from "./context-lookup";
import { coverChoice, coverChoices } from "./cover-choice";

export {
  enqueueBrowserCommand,
  loadActivePurchaseRepairRun,
  readBrowserCommand,
  readInitialBrowserPage,
  claimNextBrowserCommand,
  reportBrowserCommandResult,
} from "./browser-command-lifecycle";

/**
 * Deterministic recursive canonical JSON serializer so PostgreSQL `jsonb`
 * object-key reordering never invalidates proposal or approval hashes.
 */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

async function computeProposalHash(
  proposal: z.output<typeof saveBrowserRepairProposalInput>["proposal"],
): Promise<string> {
  return sha256Hex(canonicalJson(proposal));
}

type RepairTargetScope = {
  targetKind: "purchase" | "vendor_account" | "product";
  purchaseId: PurchaseId | null;
  vendorAccountId: VendorAccountId | null;
  productId: ProductId | null;
  scopeId: string;
};

function scopeTargetOf(input: PurchaseRepairRunInput): RepairTargetScope {
  if (input.targetKind === "vendor_account") {
    return {
      targetKind: "vendor_account",
      purchaseId: null,
      vendorAccountId: parseEntityId("vendorAccount", input.vendorAccountId),
      productId: null,
      scopeId: input.vendorAccountId,
    };
  }
  if (input.targetKind === "product") {
    return {
      targetKind: "product",
      purchaseId: null,
      vendorAccountId: null,
      productId: parseEntityId("product", input.productId),
      scopeId: input.productId,
    };
  }
  return {
    targetKind: "purchase",
    purchaseId: parseEntityId("purchase", input.purchaseId),
    vendorAccountId: null,
    productId: null,
    scopeId: input.purchaseId,
  };
}

function proposalMatchesTargetScope(
  row: {
    purchaseId: PurchaseId | null;
    vendorAccountId: VendorAccountId | null;
    productId: ProductId | null;
  },
  scope: RepairTargetScope,
): boolean {
  return (
    row.purchaseId === scope.purchaseId &&
    row.vendorAccountId === scope.vendorAccountId &&
    row.productId === scope.productId
  );
}

async function computeApprovalHash(input: {
  proposalId: string;
  proposalHash: string;
  generation: string;
  purchaseId: string | null;
  vendorAccountId?: string | null;
  productId?: string | null;
  approvedActionIds: readonly string[];
}): Promise<string> {
  // Preserve exact pre-0.14.1 hash layout for single-Purchase proposals.
  if (input.purchaseId && !input.vendorAccountId && !input.productId) {
    return sha256Hex(
      canonicalJson({
        proposalId: input.proposalId,
        proposalHash: input.proposalHash,
        generation: input.generation,
        purchaseId: input.purchaseId,
        approvedActionIds: [...input.approvedActionIds].sort(),
      }),
    );
  }
  return sha256Hex(
    canonicalJson({
      proposalId: input.proposalId,
      proposalHash: input.proposalHash,
      generation: input.generation,
      purchaseId: input.purchaseId,
      vendorAccountId: input.vendorAccountId ?? null,
      productId: input.productId ?? null,
      approvedActionIds: [...input.approvedActionIds].sort(),
    }),
  );
}

async function releaseUnusedRunStagedMedia(
  db: Database,
  runId: RunId,
  member: CaptureMember,
  now = new Date(),
): Promise<void> {
  const rows = await repositoryQueries(db)
    .select({ observation: browserAgentCommand.observation })
    .from(browserAgentCommand)
    .where(
      and(
        eq(browserAgentCommand.runId, runId),
        eq(browserAgentCommand.status, "completed"),
      ),
    );
  const shortcodes = new Set<string>();
  for (const row of rows) {
    for (const img of row.observation?.images ?? []) {
      if (img.stagedMediaKey) shortcodes.add(img.stagedMediaKey);
    }
  }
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
  const stub = agents.getByName(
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

async function maybeInsertSeedObservationInTx(args: {
  tx: Parameters<Parameters<typeof withTransaction>[1]>[0];
  seeded: BrowserCommandObservation | undefined;
  runId: RunId;
  ledgerPartyId: LedgerPartyId;
  userId: UserId;
  generation: string;
  targetGrantId?: string;
  allowedOrigins: readonly string[];
  settings: Awaited<ReturnType<typeof readMemberSettings>>;
}) {
  const { seeded } = args;
  if (!seeded || seeded.challenge.detected || seeded.incomplete) return;
  const seedUrl = parseVerifiedBrowserUrl(seeded.finalUrl);
  if (
    !seedUrl ||
    !isOriginAllowedForRun(seedUrl.hostname, args.allowedOrigins, args.settings)
  ) {
    return;
  }
  const now = new Date();
  await args.tx.insert(browserAgentCommand).values({
    id: crypto.randomUUID(),
    runId: args.runId,
    ledgerPartyId: args.ledgerPartyId,
    userId: args.userId,
    generation: args.generation,
    piTaskId: "seed",
    kind: "read",
    url: seedUrl.toString(),
    expectedHost: seedUrl.hostname.toLowerCase(),
    sectionHint: null,
    status: "completed",
    targetGrantId: args.targetGrantId ?? null,
    claimedByGrantId: args.targetGrantId ?? null,
    observation: {
      ...scopeObservationLinks(seeded, args.allowedOrigins, args.settings),
      url: seedUrl.toString(),
      finalUrl: seedUrl.toString(),
      origin: seedUrl.origin,
    },
    expiresAt: new Date(now.getTime() + BROWSER_COMMAND_TTL_MS),
    createdAt: now,
    updatedAt: now,
    completedAt: now,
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
    throw createAppError(
      "RUN_CONTROL_REFUSED",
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
    throw createAppError(
      "RUN_CONTROL_REFUSED",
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
  options?: {
    beforeWrite?: (tx: Database) => Promise<void>;
    targetGrantId?: string;
    initialObservation?: BrowserCommandObservation;
    /** Nobody asked for this Run. The key admits it once. */
    scheduled?: { clientKey: string; admission: RepairAdmission };
  },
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
  const settings = await readMemberSettings(db, member);
  const q = repositoryQueries(db);

  const collectOrigins = (candidates: Array<string | null | undefined>) => {
    const set = new Set<string>();
    for (const candidate of candidates) {
      if (!candidate) continue;
      const normalized = normalizeBrowserDomain(candidate);
      if (
        normalized &&
        !isForbiddenBrowserHost(normalized) &&
        !isDeniedBrowserHost(normalized, effectiveDeniedDomains(settings))
      ) {
        set.add(normalized);
      }
    }
    return [...set].slice(0, 12);
  };

  let runInput: PurchaseRepairRunInput;
  let runVendorId: typeof vendor.$inferSelect.id | null = null;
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
      extRows
        .map((r) => parseVerifiedBrowserUrl(r.url))
        .find((u): u is URL => Boolean(u)) ??
      evRows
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
          memberOwnsPurchase(member),
          notDeleted(purchase),
        ),
      )
      .limit(1);

    if (!target) {
      throw createAppError(
        "PURCHASE_NOT_FOUND",
        "Purchase was not found for this member.",
      );
    }

    const [vendorRow] = target.vendorId
      ? await q
          .select({ website: vendor.website, name: vendor.name })
          .from(vendor)
          .where(and(eq(vendor.id, target.vendorId), notDeleted(vendor)))
          .limit(1)
      : [];

    const pages = await repairOrderPages(db, member, [target.id]);
    const saved = parseVerifiedBrowserUrl(pages.get(target.id));
    const initialParsed = parseVerifiedBrowserUrl(input.url) ?? saved;

    const allowedOrigins = collectOrigins([
      initialParsed?.hostname,
      saved?.hostname,
      parseVerifiedBrowserUrl(vendorRow?.website)?.hostname,
    ]);

    const hint =
      !initialParsed && target.orderId && allowedOrigins.length
        ? await receiptStart(db, member, target.id, async (link) => {
            if (!isOriginAllowedForRun(link.hostname, allowedOrigins, settings))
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
      ...(input.reconciliation && { reconciliation: input.reconciliation }),
      ...(input.includedOnly && { includedOnly: true as const }),
      ...(hint &&
        isOriginAllowedForRun(
          new URL(hint.url).hostname,
          allowedOrigins,
          settings,
        ) && { receiptStart: hint }),
      purchaseId: target.id,
      purchaseShortcode: parseShortcodeFor("purchase", target.shortcode),
      initialUrl: initialParsed?.toString() ?? null,
      allowedOrigins,
    };
  }

  const scheduled = options?.scheduled;
  const trigger = scheduled
    ? runTrigger.enum.scheduled
    : runTrigger.enum.manual;

  const created = await withTransaction(db, async (tx) => {
    if (options?.beforeWrite) {
      await options.beforeWrite(databaseForTransaction(tx));
    }
    const id = runEntityId.parse(crypto.randomUUID());
    const eventId = crypto.randomUUID();
    const persistedRunInput: PurchaseRepairRunInput = {
      ...runInput,
      ...(options?.targetGrantId && { targetGrantId: options.targetGrantId }),
      ...(scheduled && { admission: scheduled.admission }),
    };
    if (persistedRunInput.kind === "purchase_repair" && !scheduled) {
      // A repeat click joins the same grant and selection. Only the creator
      // seeds the Run. New evidence belongs to an explicit browser_reread.
      const active = await joinActiveManualRun(tx, member, {
        ...persistedRunInput,
        kind: persistedRunInput.kind,
      });
      if (active) return active;
    }
    if (runVendorAccountId) {
      await advisoryXactLock(tx, "run-vendor-account", runVendorAccountId);
      const [active] = await tx
        .select({ id: runTable.id })
        .from(runTable)
        .where(
          and(
            eq(runTable.vendorAccountId, runVendorAccountId),
            inArray(runTable.status, [...ACTIVE_RUN_STATUSES]),
          ),
        )
        .limit(1);
      if (active)
        throw createAppError(
          "RUN_CONTROL_REFUSED",
          "Another Run is active on this account. Finish or stop it before changing the scope.",
        );
    }
    const row = await insertWithShortcode(tx, "run", {
      id,
      ledgerPartyId: party.id,
      actorUserId: actor.userId,
      actorName: actor.name ?? party.name,
      actorEmail: actor.email ?? "",
      actorLedgerPartyShortcode: party.shortcode,
      actorLedgerPartyName: party.name,
      actorLedgerPartyKind: "person",
      vendorId: runVendorId,
      vendorAccountId: runVendorAccountId,
      purpose: runPurpose.enum.purchase_repair,
      coordinatorModel: coordinatorModelFor("purchase_repair"),
      trigger,
      cause: scheduled ? "scheduled" : "member_request",
      clientKey: scheduled?.clientKey ?? null,
      status: "running",
      dispatchEventId: eventId,
      agentSessionId: importRunAgentIdentity(id, "purchase_repair"),
      notes: runNotes,
      input: persistedRunInput,
    });
    await scheduleCoordinatorExecution(databaseForTransaction(tx), {
      runId: row.id,
      purpose: runPurpose.enum.purchase_repair,
      eventId,
      trigger,
      memberRequested: !scheduled,
      isNewRun: true,
    });
    // Persist a validated fresh tab observation as completed seed command
    // evidence so Pi's first read_page returns instantly without reopening
    // the active tab, while preserving follow_link provenance and limits.
    await maybeInsertSeedObservationInTx({
      tx,
      seeded: options?.initialObservation,
      runId: row.id,
      ledgerPartyId: party.id,
      userId: actor.userId,
      generation: eventId,
      targetGrantId: options?.targetGrantId,
      allowedOrigins: persistedRunInput.allowedOrigins,
      settings,
    });
    return {
      runId: row.id,
      runShortcode: parseShortcodeFor("run", row.shortcode),
      created: true,
    };
  });

  return created;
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
  const imgRows = await repositoryQueries(db)
    .select({
      shortcode: product.shortcode,
      hasImage: productHasDisplayableImageSql(sql.raw('"Product"."id"')),
    })
    .from(product)
    .where(
      and(inArray(product.shortcode, [...candidateCodes]), notDeleted(product)),
    );
  const hasImageMap = new Map(
    imgRows.map((r) => [r.shortcode, Boolean(r.hasImage)]),
  );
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
  const loaded = await loadRepairRun(db, runId);
  if (!loaded) {
    throw createAppError(
      "RUN_NOT_FOUND",
      "Purchase repair Run is not available.",
    );
  }
  let vendorId: VendorId | null = null;
  let vendorSlug: string | null = null;
  if (loaded.input.targetKind === "vendor_account") {
    vendorId = parseEntityId("vendor", loaded.input.vendorId);
    vendorSlug = vendorSourceSlug(loaded.input.vendorName);
  } else if (loaded.input.targetKind === "product" && loaded.input.vendorId) {
    vendorId = parseEntityId("vendor", loaded.input.vendorId);
    const [v] = await repositoryQueries(db)
      .select({ name: vendor.name })
      .from(vendor)
      .where(eq(vendor.id, vendorId))
      .limit(1);
    vendorSlug = vendorSourceSlug(v?.name);
  } else if (loaded.input.targetKind !== "product") {
    const [pRow] = await repositoryQueries(db)
      .select({ vendorId: purchase.vendorId })
      .from(purchase)
      .where(
        eq(purchase.id, parseEntityId("purchase", loaded.input.purchaseId)),
      )
      .limit(1);
    if (pRow?.vendorId) {
      vendorId = pRow.vendorId;
      const [v] = await repositoryQueries(db)
        .select({ name: vendor.name })
        .from(vendor)
        .where(eq(vendor.id, pRow.vendorId))
        .limit(1);
      vendorSlug = vendorSourceSlug(v?.name);
    }
  }

  const keys = input.items.some((item) => item.sku)
    ? await candidateIdentifierKeys(db, vendorId, vendorSlug)
    : [];
  const bulkItems = input.items.map(({ name, brand, sku }) => ({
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
  const allShortcodes = [...allShortcodeSet];
  const imgRows =
    allShortcodes.length > 0
      ? await repositoryQueries(db)
          .select({
            shortcode: product.shortcode,
            hasImage: productHasDisplayableImageSql(sql.raw('"Product"."id"')),
          })
          .from(product)
          .where(
            and(inArray(product.shortcode, allShortcodes), notDeleted(product)),
          )
      : [];
  const hasImageMap = new Map(
    imgRows.map((r) => [r.shortcode, Boolean(r.hasImage)]),
  );

  return {
    entries: input.items.map((item, idx) => {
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
  member: NonNullable<
    Awaited<ReturnType<typeof loadActivePurchaseRepairRun>>
  >["member"],
  verifiedInitialUrl: string | null,
  hasConnectedBrowser: boolean,
): Promise<PurchaseRepairContextResult> {
  const q = repositoryQueries(db);
  const productId = parseEntityId("product", input.productId);
  const [prodRow] = await q
    .select({
      id: product.id,
      shortcode: product.shortcode,
      name: product.name,
      brandId: product.brandId,
      notes: product.notes,
      hasImage: productHasDisplayableImageSql(sql.raw('"Product"."id"')),
    })
    .from(product)
    .where(and(eq(product.id, productId), notDeleted(product)))
    .limit(1);
  if (!prodRow) {
    throw createAppError("PRODUCT_NOT_FOUND", "Target Product was not found.");
  }
  const [[brandRow], [extRows, evRows]] = await Promise.all([
    prodRow.brandId
      ? q
          .select({ name: vendor.name })
          .from(vendor)
          .where(and(eq(vendor.id, prodRow.brandId), notDeleted(vendor)))
          .limit(1)
      : Promise.resolve([]),
    repairProductSources(db, member.ledgerPartyId, productId),
  ]);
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
      brand: brandRow?.name ?? null,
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
  const cols = {
    id: purchase.id,
    shortcode: purchase.shortcode,
    orderId: purchase.orderId,
    date: purchase.date,
    statedTotal: purchase.statedTotal,
    sourceCurrency: purchase.sourceCurrency,
    notes: purchase.notes,
  };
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
      ...cols,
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
  member: NonNullable<
    Awaited<ReturnType<typeof loadActivePurchaseRepairRun>>
  >["member"],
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

export async function loadPurchaseRepairContext(
  db: Database,
  runId: RunId,
  selection: AccountSelection = {},
  preloadGeneration?: string | null,
): Promise<PurchaseRepairContextResult> {
  const loaded = await loadRepairRun(db, runId);
  if (!loaded) {
    throw createAppError(
      "RUN_NOT_FOUND",
      "Purchase repair Run is not available.",
    );
  }
  const { input, member } = loaded;
  if (
    (selection.afterPurchase ||
      selection.orderNumbers ||
      selection.accountRevision) &&
    input.targetKind !== "vendor_account"
  )
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      "Only Vendor Account investigations have purchase pages.",
    );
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
  if (
    !context.initialUrl &&
    !context.purchase?.orderUrl &&
    input.receiptStart &&
    (await orderBinding(db, loaded, input.receiptStart.url)) === true
  )
    return { ...context, initialUrl: input.receiptStart.url };
  return context;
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
      id: purchase.id,
      shortcode: purchase.shortcode,
      vendorId: purchase.vendorId,
      vendorAccountShortcode: vendorAccount.shortcode,
      orderId: purchase.orderId,
      date: purchase.date,
      statedTotal: purchase.statedTotal,
      sourceCurrency: purchase.sourceCurrency,
      notes: purchase.notes,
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
        memberOwnsPurchase(member),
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
          website: vendor.website,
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
      vendorWebsite:
        parseVerifiedBrowserUrl(vendorRow?.website)?.toString() ?? null,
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

const COVER_MAX_BYTES = 4 * 1024 * 1024;

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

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
    beforePaidRequest: () =>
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
        beforeIncludedRequest: admit,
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
      throw createAppError(
        "OPERATION_KIND_UNSUPPORTED",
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
    throw createAppError("RUN_CONTROL_REFUSED", "Run is no longer active.");
  }
  const generation = loaded.run.dispatchEventId;
  if (generation !== dispatch)
    throw createAppError("RUN_CONTROL_REFUSED", "Run generation is stale.");
  const pages = await completedRunPages(db, runId, generation);
  const stagedEvidence = await stagedImageEvidence(pages);
  for (const key of keys) {
    if (!stagedEvidence.has(key))
      throw createAppError(
        "OPERATION_KIND_UNSUPPORTED",
        `Staged media ${key} was not observed in this Run.`,
      );
  }
  const ids = await resolveLiveShortcodes(db, keys, "image");
  if (ids.size !== keys.length)
    throw createAppError(
      "OPERATION_KIND_UNSUPPORTED",
      "Some staged media is no longer available.",
    );
  const reservations = await repositoryQueries(db)
    .select({
      imageId: browserMediaReservation.imageId,
      grantId: browserMediaReservation.grantId,
      key: imageTable.key,
      contentType: browserMediaReservation.contentType,
      byteLength: browserMediaReservation.byteLength,
    })
    .from(browserMediaReservation)
    .innerJoin(imageTable, eq(imageTable.id, browserMediaReservation.imageId))
    .innerJoin(
      browserCompanionGrant,
      eq(browserCompanionGrant.id, browserMediaReservation.grantId),
    )
    .where(
      and(
        inArray(browserMediaReservation.imageId, [...ids.values()]),
        eq(browserCompanionGrant.userId, loaded.member.userId),
        eq(browserCompanionGrant.ledgerPartyId, loaded.member.ledgerPartyId),
        eq(browserMediaReservation.userId, loaded.member.userId),
        eq(browserMediaReservation.ledgerPartyId, loaded.member.ledgerPartyId),
        isNull(browserMediaReservation.consumedAt),
        isNull(browserCompanionGrant.revokedAt),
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
      throw createAppError(
        "OPERATION_KIND_UNSUPPORTED",
        `Staged media ${key} has no live member reservation.`,
      );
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
      throw createAppError(
        "RUN_CONTROL_REFUSED",
        "The photo is outside the current browser scope.",
      );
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
    throw createAppError(
      "OPERATION_KIND_UNSUPPORTED",
      "This staged file is not a supported photo.",
    );
  const response = await getS3ObjectRange(row.key, row.byteLength);
  if (response.status !== 200)
    throw createAppError(
      "OPERATION_KIND_UNSUPPORTED",
      "The staged photo is unavailable.",
    );
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length !== row.byteLength)
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      "The staged photo changed during the read.",
    );
  return {
    attachmentId: row.attachmentId,
    filename: row.attachmentId + "." + mimeType.slice(6),
    mimeType,
    checksum: (await inspectImageFile(bytes, mimeType)).sha256,
    dataBase64: bytesToBase64(bytes),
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
    throw createAppError(
      "OPERATION_KIND_UNSUPPORTED",
      "Select fewer photos to fit the combined size limit.",
    );
  const stagedPhotos = await Promise.all(rows.map(fetchRepairPhoto));
  if (canonicalJson(await source()) !== canonicalJson(rows))
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      "The staged photos changed during the read.",
    );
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
  if (!row) throw createAppError("RUN_CONTROL_REFUSED", "Missing cover.");
  if (row.byteLength <= 0 || row.byteLength > COVER_MAX_BYTES) return null;
  const photo = await fetchRepairPhoto(row);
  const recheck = async () => {
    const [current] = await source();
    if (!current || canonicalJson(current) !== canonicalJson(row))
      throw createAppError(
        "RUN_CONTROL_REFUSED",
        "The staged photo changed during the read.",
      );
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

// ---- Proposal save, member decision, and validated apply -----------------

async function validateProposalScopeAndExpenses(
  db: Database,
  loaded: NonNullable<Awaited<ReturnType<typeof loadActivePurchaseRepairRun>>>,
  actions: readonly BrowserRepairAction[],
): Promise<Map<string, Set<string>>> {
  const q = repositoryQueries(db);
  const expensesByPurchase = new Map<string, Set<string>>();
  if (loaded.input.targetKind === "vendor_account") {
    const neededCodes = new Set<string>();
    for (const action of actions) {
      if (!action.purchaseShortcode) {
        throw createAppError(
          "OPERATION_KIND_UNSUPPORTED",
          `Action ${action.id} must specify purchaseShortcode on a vendor account investigation.`,
        );
      }
      neededCodes.add(action.purchaseShortcode);
    }
    if (neededCodes.size === 0) return expensesByPurchase;
    const vendorId = parseEntityId("vendor", loaded.input.vendorId);
    const vendorAccountId = parseEntityId(
      "vendorAccount",
      loaded.input.vendorAccountId,
    );
    const matchedPurchases = await q
      .select({ id: purchase.id, shortcode: purchase.shortcode })
      .from(purchase)
      .where(
        and(
          inArray(purchase.shortcode, [...neededCodes]),
          purchaseWindow(loaded.input.reconciliation),
          eq(purchase.vendorAccountId, vendorAccountId),
          eq(purchase.vendorId, vendorId),
          memberOwnsPurchase(loaded.member),
          notDeleted(purchase),
        ),
      );
    const idByCode = new Map(
      matchedPurchases.map((row) => [row.shortcode, row.id]),
    );
    for (const code of neededCodes) {
      if (!idByCode.has(code)) {
        throw createAppError(
          "OPERATION_KIND_UNSUPPORTED",
          `Purchase ${code} does not belong to this member's vendor account.`,
        );
      }
      expensesByPurchase.set(code, new Set());
    }
    const matchedIds = matchedPurchases.map((row) => row.id);
    const codeById = new Map(
      matchedPurchases.map((row) => [row.id, row.shortcode]),
    );
    const expRows = await q
      .select({
        purchaseId: expense.purchaseId,
        shortcode: expense.shortcode,
      })
      .from(expense)
      .where(and(inArray(expense.purchaseId, matchedIds), notDeleted(expense)));
    for (const row of expRows) {
      if (!row.purchaseId) continue;
      const pCode = codeById.get(row.purchaseId);
      if (pCode) expensesByPurchase.get(pCode)?.add(row.shortcode);
    }
    return expensesByPurchase;
  }

  if (loaded.input.targetKind === "product") {
    const allowedCode = loaded.input.productShortcode;
    for (const action of actions) {
      if (
        action.kind !== "update_product_metadata" &&
        action.kind !== "attach_product_cover" &&
        action.kind !== "record_browser_evidence"
      ) {
        throw createAppError(
          "OPERATION_KIND_UNSUPPORTED",
          `Action kind ${action.kind} is not supported on a Product investigation.`,
        );
      }
      if (
        (action.kind === "update_product_metadata" ||
          action.kind === "attach_product_cover") &&
        action.productShortcode !== allowedCode
      ) {
        throw createAppError(
          "OPERATION_KIND_UNSUPPORTED",
          `Action ${action.id} must target ${allowedCode}.`,
        );
      }
      if (action.kind === "record_browser_evidence") {
        if (action.detailUrl) {
          throw createAppError(
            "OPERATION_KIND_UNSUPPORTED",
            `Action ${action.id} cannot record an order detailUrl on a Product investigation.`,
          );
        }
        for (const ev of action.productEvidence ?? []) {
          if (ev.productShortcode !== allowedCode) {
            throw createAppError(
              "OPERATION_KIND_UNSUPPORTED",
              `Action ${action.id} productEvidence must target ${allowedCode}.`,
            );
          }
        }
      }
    }
    return expensesByPurchase;
  }

  const purchaseId = parseEntityId("purchase", loaded.input.purchaseId);
  const targetExpenses = await q
    .select({ shortcode: expense.shortcode })
    .from(expense)
    .where(and(eq(expense.purchaseId, purchaseId), notDeleted(expense)));
  expensesByPurchase.set(
    loaded.input.purchaseShortcode,
    new Set(targetExpenses.map((row) => row.shortcode)),
  );
  for (const action of actions) {
    if (
      action.purchaseShortcode &&
      action.purchaseShortcode !== loaded.input.purchaseShortcode
    ) {
      throw createAppError(
        "OPERATION_KIND_UNSUPPORTED",
        `Action ${action.id} targets ${action.purchaseShortcode}, outside frozen target ${loaded.input.purchaseShortcode}.`,
      );
    }
  }
  return expensesByPurchase;
}

type RunObservedSegment = {
  isTitle: boolean;
  lower: string;
  gtinSpans: Map<string, [number, number]>;
};

type RunObservedProductLink = {
  url: string;
  textTokens: Set<string>;
};

type RunObservedPageEvidence = {
  complete: boolean;
  productTitle: ReadonlySet<string> | null;
  finalProductUrl: string | null;
  productLinks: RunObservedProductLink[];
  segments: RunObservedSegment[];
};

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiAlnum(code: number): boolean {
  return isAsciiDigit(code) || isAsciiLetter(code);
}

function digitsOnlyFromText(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (isAsciiDigit(code)) out += text[i];
  }
  return out;
}

/** True when `raw` is a bare GTIN barcode (digits/spaces/hyphens only + valid GS1 check digit). */
function isBareGtinValue(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    const code = trimmed.charCodeAt(i);
    if (!isAsciiDigit(code) && ch !== "-" && ch !== " ") return false;
  }
  return isValidGs1CheckDigit(digitsOnlyFromText(trimmed));
}

/** Extracts contiguous bounded digit/hyphen/space spans (8–14 digits) for exact GTIN checks. */
function extractDigitGroupSpans(text: string): Map<string, [number, number]> {
  const spans = new Map<string, [number, number]>();
  let i = 0;
  while (i < text.length) {
    if (!isAsciiDigit(text.charCodeAt(i))) {
      i++;
      continue;
    }
    const startIdx = i;
    let digits = "";
    let j = i;
    while (j < text.length) {
      const ch = text[j]!;
      const code = text.charCodeAt(j);
      if (isAsciiDigit(code)) {
        digits += ch;
        j++;
      } else if (
        (ch === "-" || ch === " ") &&
        j + 1 < text.length &&
        isAsciiDigit(text.charCodeAt(j + 1))
      ) {
        j++;
      } else {
        break;
      }
    }
    const beforeOk =
      startIdx === 0 || !isAsciiAlnum(text.charCodeAt(startIdx - 1));
    const afterOk = j === text.length || !isAsciiAlnum(text.charCodeAt(j));
    if (beforeOk && afterOk && digits.length >= 8 && digits.length <= 14) {
      spans.set(digits, [startIdx, j]);
    }
    i = j;
  }
  return spans;
}

// A hyphen or slash can continue a SKU, even when the prefix is a
// complete catalog identifier in its own right.
function boundedSkuIndex(text: string, sku: string): number {
  if (!sku) return -1;
  const continuation = /[\p{L}\p{M}\p{N}_./-]/u;
  for (let i = text.indexOf(sku); i !== -1; i = text.indexOf(sku, i + 1)) {
    if (
      !continuation.test(text.charAt(i - 1)) &&
      !continuation.test(text.charAt(i + sku.length))
    )
      return i;
  }
  return -1;
}

type RunObservedEvidence = {
  urls: Set<string>;
  pages: RunObservedPageEvidence[];
  observations: BrowserCommandObservation[];
  stagedEvidence: ReadonlyMap<string, string>;
};

async function collectRunObservedEvidence(
  db: Database,
  runId: RunId,
  generation: string,
  initialUrl?: string | null,
): Promise<RunObservedEvidence> {
  const rows = await completedRunPages(db, runId, generation);
  const urls = new Set<string>();
  const addTo = (set: Set<string>, raw: string | null | undefined) => {
    const parsed = parseVerifiedBrowserUrl(raw);
    if (parsed) set.add(parsed.toString());
  };
  addTo(urls, initialUrl);
  const pages: RunObservedPageEvidence[] = [];
  for (const row of rows) {
    const productLinks: RunObservedProductLink[] = [];
    addTo(urls, row.url);
    const obs = row.observation;
    if (!obs) continue;
    addTo(urls, obs.url);
    addTo(urls, obs.finalUrl);
    let finalProductUrl: string | null = null;
    if (obs.kind === "product") {
      // Only trust the verified final product URL — never pre-redirect row.url
      // or obs.url, which may be a receipt/order URL that redirected here.
      finalProductUrl =
        parseVerifiedBrowserUrl(obs.finalUrl)?.toString() ?? null;
    }
    for (const link of obs.links ?? []) {
      addTo(urls, link.href);
      if (obs.kind !== "product" && link.kind === "product") {
        const parsedLink = parseVerifiedBrowserUrl(link.href)?.toString();
        if (parsedLink) {
          productLinks.push({
            url: parsedLink,
            textTokens: titleEvidenceTokenSet(link.label ?? ""),
          });
        }
      }
    }
    // Capture flattens identifiers from JSON-LD variants and recommendations.
    // Only a title, line or table row can bind an identifier to this item.
    const rawSegments: string[] = [
      ...(obs.kind === "product" ? [obs.title] : []),
      // Tables have their own schema limits. Budget only the free text.
      ...(obs.text ?? "")
        .split("\n")
        .filter((line) => line.trim().length >= 3)
        .slice(0, 600),
      ...(obs.tables ?? []).flatMap((t) =>
        (t.rows ?? []).map((cells) => cells.join(" ")),
      ),
    ];
    const segments: RunObservedSegment[] = rawSegments
      .map((s) => s.trim().toLowerCase())
      .filter((s) => s.length >= 3)
      .map((lower) => ({
        lower,
        isTitle:
          obs.kind === "product" && lower === obs.title.trim().toLowerCase(),
        gtinSpans: extractDigitGroupSpans(lower),
      }));
    pages.push({
      complete: !obs.truncated && !obs.challenge.detected,
      productTitle:
        obs.kind === "product" ? titleEvidenceTokenSet(obs.title) : null,
      finalProductUrl,
      productLinks,
      segments,
    });
  }
  return {
    urls,
    pages,
    stagedEvidence: await stagedImageEvidence(rows),
    observations: rows.flatMap((row) =>
      row.observation ? [row.observation] : [],
    ),
  };
}

function resolveProposalTerminalStatus(
  summary: BrowserRepairApplySummary,
  hadActions: boolean,
): BrowserRepairProposalStatus {
  if (!hadActions) return "findings_only";
  if (summary.appliedCount > 0 && summary.failedCount === 0) return "applied";
  if (summary.appliedCount > 0 && summary.failedCount > 0)
    return "partially_applied";
  if (summary.appliedCount === 0 && summary.failedCount > 0) return "failed";
  return "findings_only";
}

type PartitionPurchaseInfo = {
  id: PurchaseId;
  vendorId: typeof purchase.$inferSelect.vendorId | null;
  vendorSlug: string | null;
  orderId: string | null;
  locatorDetailUrl: string | null;
  expensesByCode: Map<
    string,
    {
      kind: string;
      productExpected: boolean;
      productId: ProductId | null;
      name: string;
    }
  >;
};

type PartitionProductInfo = {
  id: ProductId;
  name: string;
  hasImage: boolean;
  brandId: string | null;
};

async function loadPartitionLookupMaps(
  db: Database,
  loaded: NonNullable<Awaited<ReturnType<typeof loadActivePurchaseRepairRun>>>,
  actions: readonly BrowserRepairAction[],
) {
  const q = repositoryQueries(db);
  const targetPurchaseCodes = new Set<string>();
  const prodCodes = new Set<string>();
  for (const action of actions) {
    if (action.purchaseShortcode)
      targetPurchaseCodes.add(action.purchaseShortcode);
    if (
      action.kind === "attach_product_cover" ||
      action.kind === "update_product_metadata"
    ) {
      prodCodes.add(action.productShortcode);
    } else if (
      action.kind === "link_expense_product" &&
      action.existingProductShortcode
    ) {
      prodCodes.add(action.existingProductShortcode);
    } else if (action.kind === "record_browser_evidence") {
      for (const entry of action.productEvidence ?? [])
        prodCodes.add(entry.productShortcode);
    }
  }
  if (
    loaded.input.targetKind !== "vendor_account" &&
    loaded.input.targetKind !== "product"
  ) {
    targetPurchaseCodes.add(loaded.input.purchaseShortcode);
  }

  const purchaseInfoByCode = new Map<string, PartitionPurchaseInfo>();
  if (targetPurchaseCodes.size > 0) {
    const pRows = await q
      .select({
        id: purchase.id,
        shortcode: purchase.shortcode,
        vendorId: purchase.vendorId,
        orderId: purchase.orderId,
      })
      .from(purchase)
      .where(
        and(
          inArray(purchase.shortcode, [...targetPurchaseCodes]),
          memberOwnsPurchase(loaded.member),
          notDeleted(purchase),
        ),
      );
    const pIds = pRows.map((p) => p.id);
    const vIds = [
      ...new Set(
        pRows
          .map((p) => p.vendorId)
          .filter((v): v is NonNullable<typeof v> => Boolean(v)),
      ),
    ];
    const [expRows, locatorByPurchase, vendorRows] = await Promise.all([
      pIds.length > 0
        ? q
            .select({
              purchaseId: expense.purchaseId,
              shortcode: expense.shortcode,
              kind: expense.lineKind,
              productExpected: captureProductExpectedSql(),
              productId: expense.productId,
              name: expense.name,
            })
            .from(expense)
            .where(and(inArray(expense.purchaseId, pIds), notDeleted(expense)))
        : Promise.resolve([]),
      repairOrderPages(db, loaded.member, pIds),
      vIds.length > 0
        ? q
            .select({ id: vendor.id, name: vendor.name })
            .from(vendor)
            .where(and(inArray(vendor.id, vIds), notDeleted(vendor)))
        : Promise.resolve([]),
    ]);
    const vendorNameById = new Map(vendorRows.map((v) => [v.id, v.name]));
    const expByPurchase = new Map<
      string,
      PartitionPurchaseInfo["expensesByCode"]
    >();
    for (const e of expRows) {
      if (!e.purchaseId) continue;
      let m = expByPurchase.get(e.purchaseId);
      if (!m) {
        m = new Map();
        expByPurchase.set(e.purchaseId, m);
      }
      m.set(e.shortcode, {
        kind: e.kind,
        productExpected: e.productExpected,
        productId: e.productId,
        name: e.name,
      });
    }
    for (const p of pRows) {
      purchaseInfoByCode.set(p.shortcode, {
        id: p.id,
        vendorId: p.vendorId,
        vendorSlug: p.vendorId
          ? vendorSourceSlug(vendorNameById.get(p.vendorId))
          : null,
        orderId: p.orderId ?? null,
        locatorDetailUrl: locatorByPurchase.get(p.id) ?? null,
        expensesByCode: expByPurchase.get(p.id) ?? new Map(),
      });
    }
  }

  const prodInfoByCode = new Map<string, PartitionProductInfo>();
  if (prodCodes.size > 0) {
    const prodRows = await q
      .select({
        id: product.id,
        shortcode: product.shortcode,
        name: product.name,
        brandId: product.brandId,
        hasImage: productHasDisplayableImageSql(sql.raw('"Product"."id"')),
      })
      .from(product)
      .where(
        and(inArray(product.shortcode, [...prodCodes]), notDeleted(product)),
      );
    for (const r of prodRows) {
      prodInfoByCode.set(r.shortcode, {
        id: r.id,
        name: r.name,
        hasImage: Boolean(r.hasImage),
        brandId: r.brandId ?? null,
      });
    }
  }
  return { purchaseInfoByCode, prodInfoByCode };
}

function isValidGs1CheckDigit(digits: string): boolean {
  if (!/^(?:\d{8}|\d{12}|\d{13}|\d{14})$/u.test(digits)) return false;
  const padded = digits.padStart(14, "0");
  let sum = 0;
  for (let i = 0; i < 13; i++) {
    const d = padded.charCodeAt(i) - 48;
    sum += i % 2 === 0 ? d * 3 : d;
  }
  const expected = (10 - (sum % 10)) % 10;
  return expected === padded.charCodeAt(13) - 48;
}

type LineProductEvidence = {
  gtin?: string;
  sku?: string;
  productUrl?: string;
};

// Remove the actual identifier span before comparing names. A SKU such
// as RED-12 cannot itself supply a missing color or quantity.
function segmentItemName(
  seg: RunObservedSegment,
  kind: "gtin" | "sku",
  value: string,
) {
  const sku = value.toLowerCase();
  const start = kind === "sku" ? boundedSkuIndex(seg.lower, sku) : -1;
  const span =
    kind === "gtin"
      ? seg.gtinSpans.get(value)
      : ([start, start + sku.length] as const);
  if (!span || span[0] < 0) return null;
  const [index, end] = span;
  const prefix = seg.lower
    .slice(0, index)
    .replace(/\b(?:sku|gtin|upc|ean)\s*[:#-]?\s*$/u, "");
  return titleEvidenceTokenSet(prefix + " " + seg.lower.slice(end));
}

function pageAssociatesIdentifierWithTitles(
  page: RunObservedPageEvidence,
  titles: readonly string[],
  kind: "gtin" | "sku",
  value: string,
): boolean {
  // A recommendation can contain a complete item name and identifier.
  // On a dedicated listing the page title must independently agree.
  const { productTitle } = page;
  return page.segments.some((seg) => {
    const name = segmentItemName(seg, kind, value);
    if (!name || !matchesProductTitles(name, titles)) return false;
    return (
      !productTitle || seg.isTitle || matchesProductTitles(productTitle, titles)
    );
  });
}

// A repeated label can point to distinct variants. Require one destination
// across this generation, and never let a link override its observed listing.
function uniquelyObservedProductUrl(
  pages: readonly RunObservedPageEvidence[],
  titles: readonly string[],
  normalizedUrl: string,
): boolean {
  const matches = (tokens: ReadonlySet<string>) =>
    matchesProductTitles(tokens, titles);
  let found = false;
  for (const page of pages) {
    if (page.productTitle && page.finalProductUrl) {
      const selected = page.finalProductUrl === normalizedUrl;
      if (selected !== matches(page.productTitle)) return false;
      if (selected) found = true;
    }
    for (const link of page.productLinks) {
      if (!matches(link.textTokens)) continue;
      if (link.url !== normalizedUrl) return false;
      found = true;
    }
  }
  return found;
}

// A saved locator can match future captures by either URL or SKU. Both
// must belong to this variant on the same completed listing.
function supportsProductLocator(
  pages: readonly RunObservedPageEvidence[],
  name: string | undefined,
  entry: { url: string; sku?: string },
) {
  const url = verifiedPageUrl(entry.url);
  if (!name || !url || !uniquelyObservedProductUrl(pages, [name], url))
    return false;
  return pages.some(
    (page) =>
      page.complete &&
      page.finalProductUrl === url &&
      (entry.sku === undefined ||
        pageAssociatesIdentifierWithTitles(page, [name], "sku", entry.sku)),
  );
}

async function isVerifiedUniqueProductMatch(
  db: Database,
  member: CaptureMember,
  options: {
    expenseTitle: string;
    existingShortcode: string;
    vendorId: VendorId | null;
    principalCount: number;
    evidence?: LineProductEvidence;
    observedEvidence?: RunObservedEvidence;
  },
): Promise<boolean> {
  const {
    expenseTitle,
    existingShortcode,
    vendorId,
    evidence,
    observedEvidence,
  } = options;
  const identifiers: Array<{
    kind: "gtin" | "sku";
    value: string;
  }> = [];
  if (evidence?.gtin) {
    if (!isBareGtinValue(evidence.gtin)) {
      // Invalid or malformed GTIN cannot support automatic linking.
      return false;
    }
    identifiers.push({
      kind: "gtin",
      value: digitsOnlyFromText(evidence.gtin),
    });
  }
  if (evidence?.sku) {
    const sku = evidence.sku.trim();
    if (sku) {
      // Refuse automatic linking when a bare GTIN barcode is placed in the SKU
      // slot instead of silently skipping verification.
      if (isBareGtinValue(sku)) {
        return false;
      }
      identifiers.push({ kind: "sku", value: sku });
    }
  }
  const normalizedUrl = evidence?.productUrl
    ? (parseVerifiedBrowserUrl(evidence.productUrl)?.toString() ?? undefined)
    : undefined;
  if (evidence?.productUrl && !normalizedUrl) {
    return false;
  }

  // Every proposal-supplied identifier or product URL must be associated with
  // the target expense item on a completed Run observation (dedicated product
  // page or same receipt line/row/product-link) — never cross-item page-wide
  // matches or redirected receipt URLs.
  const hasEvidence = identifiers.length > 0 || Boolean(normalizedUrl);
  if (hasEvidence) {
    if (!observedEvidence || observedEvidence.pages.length === 0) {
      return false;
    }
    const scope = vendorId
      ? { vendorIds: [vendorId], exactVendorIds: [vendorId] }
      : { vendorIds: [], exactVendorIds: [] };
    const matched = await findProductMatch(
      db,
      member,
      {
        ...(normalizedUrl ? { url: normalizedUrl } : {}),
        ...(identifiers.length > 0 ? { identifiers } : {}),
      },
      scope,
    );
    // A reused listing or SKU can resolve to a different catalog variant.
    // Require the same evidence to support both names, as for creation.
    const titles =
      matched.kind === "matched"
        ? [expenseTitle, matched.name]
        : [expenseTitle];
    for (const id of identifiers) {
      if (
        !observedEvidence.pages.some((p) =>
          pageAssociatesIdentifierWithTitles(p, titles, id.kind, id.value),
        )
      ) {
        return false;
      }
    }
    if (
      normalizedUrl &&
      !uniquelyObservedProductUrl(observedEvidence.pages, titles, normalizedUrl)
    ) {
      return false;
    }

    if (matched.kind === "matched") {
      // Unique identifier/listing match: accept only if it agrees with the target
      // Product; reject immediately on conflict!
      return matched.shortcode === existingShortcode;
    }
    if (matched.kind === "ambiguous") {
      return false;
    }
    // Strong identifiers provided but matched nothing — fall through to exact
    // title check only when no GTIN was provided (a valid GTIN absent from the
    // existing Product's identifiers should go to review rather than auto-link).
    if (identifiers.some((id) => id.kind === "gtin")) return false;
  }

  const trimmedTitle = expenseTitle.trim();
  if (!trimmedTitle) return false;
  const bulk = await lookupBulkProductCandidates(db, {
    items: [{ name: trimmedTitle }],
    maxCandidatesPerItem: 8,
  });
  const candidates = flattenBulkEntryCandidates(bulk.entries[0]);
  const exactMatches = candidates.filter(
    (c) => c.matchReason === "external_id" || c.matchReason === "exact_name",
  );
  return (
    exactMatches.length === 1 &&
    exactMatches[0]?.shortcode === existingShortcode
  );
}

async function classifyExistingProductLinkTier(
  db: Database,
  member: CaptureMember,
  expenseTitle: string,
  existingShortcode: string,
  prodInfo: PartitionProductInfo | undefined,
  vendorId: VendorId | null,
  principalCount: number,
  evidence: LineProductEvidence | undefined,
  observedEvidence: RunObservedEvidence,
): Promise<2 | 3> {
  if (!prodInfo) return 3;
  const uniqueExact = await isVerifiedUniqueProductMatch(db, member, {
    expenseTitle,
    existingShortcode,
    vendorId,
    principalCount,
    evidence,
    observedEvidence,
  });
  return uniqueExact ? 2 : 3;
}

function isObservedCreateProductEvidence(options: {
  expenseTitle: string;
  principalCount: number;
  createProduct: NonNullable<
    Extract<
      BrowserRepairAction,
      { kind: "link_expense_product" }
    >["createProduct"]
  >;
  observedEvidence?: RunObservedEvidence;
}): boolean {
  const { expenseTitle, createProduct, observedEvidence } = options;
  if (!observedEvidence || observedEvidence.pages.length === 0) {
    return false;
  }
  const sku = createProduct.sku?.trim();
  const normalizedUrl = createProduct.productUrl
    ? parseVerifiedBrowserUrl(createProduct.productUrl)?.toString()
    : undefined;
  if (createProduct.productUrl && !normalizedUrl) {
    return false;
  }
  // Require at least one concrete observed product identity signal (SKU or
  // product URL) associated with BOTH the expense title and new product name
  // at the item level (dedicated product page or same line/table-row/product-link
  // — never redirected receipt URLs or cross-item matches).
  if (!sku && !normalizedUrl) {
    return false;
  }
  const titles = [expenseTitle, createProduct.name];
  if (sku) {
    if (isBareGtinValue(sku)) {
      return false;
    }
    if (
      !observedEvidence.pages.some((p) =>
        pageAssociatesIdentifierWithTitles(p, titles, "sku", sku),
      )
    ) {
      return false;
    }
  }
  if (
    normalizedUrl &&
    !uniquelyObservedProductUrl(observedEvidence.pages, titles, normalizedUrl)
  ) {
    return false;
  }
  return true;
}

async function classifyCreateProductTier(
  db: Database,
  expenseTitle: string,
  principalCount: number,
  createProduct: NonNullable<
    Extract<
      BrowserRepairAction,
      { kind: "link_expense_product" }
    >["createProduct"]
  >,
  vendorId: VendorId | null,
  vendorSlug: string | null,
  observedEvidence: RunObservedEvidence,
): Promise<2 | 3> {
  if (
    !isObservedCreateProductEvidence({
      expenseTitle,
      principalCount,
      createProduct,
      observedEvidence,
    })
  ) {
    return 3;
  }
  const sku = createProduct.sku?.trim();
  const keys = sku
    ? await candidateIdentifierKeys(db, vendorId, vendorSlug)
    : [];
  const bulk = await lookupBulkProductCandidates(db, {
    items: [
      {
        name: createProduct.name,
        ...(createProduct.brand ? { brandName: createProduct.brand } : {}),
        ...(sku && keys.length
          ? { externalIds: keys.map((key) => ({ ...key, externalId: sku })) }
          : {}),
      },
    ],
    maxCandidatesPerItem: 8,
  });
  const candidates = flattenBulkEntryCandidates(bulk.entries[0]);
  const hasStrongCatalogMatch = candidates.some(
    (c) => c.matchReason === "external_id" || c.matchReason === "exact_name",
  );
  return hasStrongCatalogMatch ? 3 : 2;
}

// A URL in a page's links proves neither the destination nor which
// Purchase it belongs to. Bind one side independently before filling the other.
async function supportsAutomaticOrderRepair(
  db: Database,
  member: CaptureMember,
  action: Extract<
    BrowserRepairAction,
    { kind: "update_purchase_metadata" | "record_browser_evidence" }
  >,
  target:
    | Pick<PartitionPurchaseInfo, "id" | "vendorId" | "orderId">
    | undefined,
  observations: readonly BrowserCommandObservation[],
  lock: boolean,
) {
  const number =
    action.kind === "update_purchase_metadata" ? action.orderId : undefined;
  const destination =
    action.kind === "update_purchase_metadata"
      ? action.orderLocatorUrl
      : action.detailUrl;
  if (!number && !destination) return true;
  if (
    !target?.vendorId ||
    (number && target.orderId !== null && number !== target.orderId)
  )
    return false;
  if (target.orderId && !destination) return true;
  const orderId = target.orderId ?? number;
  if (!orderId || (await isOrderTakenBack(db, target, orderId))) return false;
  const { source } = await automaticOrderSource(db, member, {
    vendorId: target.vendorId,
    purchaseId: target.id,
    orderId,
    destination,
    requireSavedNumber: !target.orderId,
    lock,
  });
  return (
    !!source &&
    supportsOrderFinding(
      observations,
      source,
      { orderId },
      "complete_detail",
    ) &&
    (target.orderId === orderId ||
      !(await orderNumberTouchesMail(
        db,
        member.ledgerPartyId,
        target.vendorId,
        [orderId],
      )))
  );
}

function linkedPackageConflict(
  lines: Iterable<Pick<ApplyExpenseRow, "kind" | "productId" | "name">>,
  item: { id: ProductId; name: string },
) {
  for (const line of lines) {
    if (
      line.productId === item.id &&
      line.kind === expenseLineKindSchema.enum.principal &&
      conflictingPackageSizes(line.name, item.name)
    )
      return true;
  }
  return false;
}

async function classifyActionAutoTier(
  db: Database,
  member: CaptureMember,
  action: BrowserRepairAction,
  pInfo: PartitionPurchaseInfo | undefined,
  prodInfoByCode: ReadonlyMap<string, PartitionProductInfo>,
  observedEvidence: RunObservedEvidence,
): Promise<1 | 2 | 3 | 4> {
  if (action.kind === "attach_parcel_line") return 3;
  if (action.kind === "note_financial_discrepancy") return 4;
  const conflicts = (code: string) => {
    const item = prodInfoByCode.get(code);
    return (
      pInfo &&
      item &&
      linkedPackageConflict(pInfo.expensesByCode.values(), item)
    );
  };
  if (
    (action.kind === "attach_product_cover" ||
      action.kind === "update_product_metadata") &&
    conflicts(action.productShortcode)
  )
    return 3;

  if (
    action.kind === "record_browser_evidence" ||
    action.kind === "update_purchase_metadata"
  ) {
    if (
      action.kind === "record_browser_evidence" &&
      action.productEvidence?.some(
        (entry) =>
          conflicts(entry.productShortcode) ||
          !supportsProductLocator(
            observedEvidence.pages,
            prodInfoByCode.get(entry.productShortcode)?.name,
            entry,
          ),
      )
    )
      return 3;
    const url =
      action.kind === "record_browser_evidence"
        ? action.detailUrl
        : action.orderLocatorUrl;
    if (
      url &&
      pInfo?.locatorDetailUrl &&
      pInfo.locatorDetailUrl !== parseVerifiedBrowserUrl(url)?.toString()
    )
      return 3;
    return (await supportsAutomaticOrderRepair(
      db,
      member,
      action,
      pInfo,
      observedEvidence.observations,
      false,
    ))
      ? 1
      : 3;
  }

  if (action.kind === "attach_product_cover") {
    const existing = prodInfoByCode.get(action.productShortcode);
    return existing && !existing.hasImage ? 1 : 3;
  }

  if (action.kind === "update_product_metadata") {
    const existing = prodInfoByCode.get(action.productShortcode);
    const overwritesBrand = Boolean(action.brand && existing?.brandId);
    return !action.name && !overwritesBrand && existing ? 1 : 3;
  }

  const exp = pInfo?.expensesByCode.get(action.expenseShortcode);
  if (!exp || !exp.productExpected || exp.productId !== null) {
    return 3;
  }
  const principalCount = [...(pInfo?.expensesByCode.values() ?? [])].filter(
    (e) => e.kind === expenseLineKindSchema.enum.principal,
  ).length;
  if (action.existingProductShortcode) {
    return classifyExistingProductLinkTier(
      db,
      member,
      exp.name,
      action.existingProductShortcode,
      prodInfoByCode.get(action.existingProductShortcode),
      pInfo?.vendorId ?? null,
      principalCount,
      action.evidenceIdentifiers,
      observedEvidence,
    );
  }
  if (!action.createProduct) return 3;
  return classifyCreateProductTier(
    db,
    exp.name,
    principalCount,
    action.createProduct,
    pInfo?.vendorId ?? null,
    pInfo?.vendorSlug ?? null,
    observedEvidence,
  );
}

async function partitionAutoApproveActions(
  db: Database,
  loaded: NonNullable<Awaited<ReturnType<typeof loadActivePurchaseRepairRun>>>,
  actions: readonly BrowserRepairAction[],
  observedEvidence: RunObservedEvidence,
): Promise<{
  autoActionIds: string[];
  reviewActionIds: string[];
  tierByActionId: Map<string, 1 | 2 | 3 | 4>;
}> {
  const autoActionIds: string[] = [];
  const reviewActionIds: string[] = [];
  const tierByActionId = new Map<string, 1 | 2 | 3 | 4>();
  const { purchaseInfoByCode, prodInfoByCode } = await loadPartitionLookupMaps(
    db,
    loaded,
    actions,
  );
  const defaultPurchaseCode =
    loaded.input.targetKind !== "vendor_account" &&
    loaded.input.targetKind !== "product"
      ? loaded.input.purchaseShortcode
      : undefined;

  // Hold any duplicate createProduct SKU, URL or normalized name within the same
  // proposal for member review so two Tier 2 actions never create duplicates.
  const createSkuCounts = new Map<string, number>();
  const createUrlCounts = new Map<string, number>();
  const createNameCounts = new Map<string, number>();
  for (const action of actions) {
    if (action.kind !== "link_expense_product" || !action.createProduct) {
      continue;
    }
    const pCode = action.purchaseShortcode ?? defaultPurchaseCode;
    const pInfo = pCode ? purchaseInfoByCode.get(pCode) : undefined;
    const sku = action.createProduct.sku?.trim().toLowerCase();
    if (sku && pInfo?.vendorId) {
      const key = `${pInfo.vendorId}:${sku}`;
      createSkuCounts.set(key, (createSkuCounts.get(key) ?? 0) + 1);
    }
    const url = parseVerifiedBrowserUrl(action.createProduct.productUrl)?.href;
    if (url) createUrlCounts.set(url, (createUrlCounts.get(url) ?? 0) + 1);
    const normName = action.createProduct.name.trim().toLowerCase();
    if (normName) {
      createNameCounts.set(normName, (createNameCounts.get(normName) ?? 0) + 1);
    }
  }

  for (const action of actions) {
    const pCode = action.purchaseShortcode ?? defaultPurchaseCode;
    const pInfo = pCode ? purchaseInfoByCode.get(pCode) : undefined;
    let tier = await classifyActionAutoTier(
      db,
      loaded.member,
      action,
      pInfo,
      prodInfoByCode,
      observedEvidence,
    );
    if (
      tier === 2 &&
      action.kind === "link_expense_product" &&
      action.createProduct
    ) {
      const sku = action.createProduct.sku?.trim().toLowerCase();
      const skuKey = sku && pInfo?.vendorId ? `${pInfo.vendorId}:${sku}` : null;
      const normName = action.createProduct.name.trim().toLowerCase();
      const url = parseVerifiedBrowserUrl(
        action.createProduct.productUrl,
      )?.href;
      if (
        (url && (createUrlCounts.get(url) ?? 0) > 1) ||
        (skuKey && (createSkuCounts.get(skuKey) ?? 0) > 1) ||
        (normName && (createNameCounts.get(normName) ?? 0) > 1)
      ) {
        tier = 3;
      }
    }
    if (tier === 1 || tier === 2) {
      const brand =
        action.kind === "update_product_metadata"
          ? action.brand
          : action.kind === "link_expense_product"
            ? action.createProduct?.brand
            : undefined;
      if (brand && (await needsProductBrandReview(db, brand))) tier = 3;
    }
    tierByActionId.set(action.id, tier);
    if (tier === 1 || tier === 2) autoActionIds.push(action.id);
    else reviewActionIds.push(action.id);
  }

  return { autoActionIds, reviewActionIds, tierByActionId };
}

function validateProposalActionReferences(
  actions: readonly BrowserRepairAction[],
  runInput: PurchaseRepairRunInput,
  expensesByPurchase: ReadonlyMap<string, ReadonlySet<string>>,
  stagedEvidence: ReadonlyMap<string, string>,
  observedUrls: ReadonlySet<string>,
  settings: Awaited<ReturnType<typeof readMemberSettings>>,
) {
  const defaultPurchaseCode =
    runInput.targetKind !== "vendor_account" &&
    runInput.targetKind !== "product"
      ? runInput.purchaseShortcode
      : "";
  const locatorTargets = new Set<string>();
  for (const action of actions) {
    if (action.kind === "link_expense_product") {
      const targetCode = action.purchaseShortcode ?? defaultPurchaseCode;
      if (!expensesByPurchase.get(targetCode)?.has(action.expenseShortcode)) {
        throw createAppError(
          "OPERATION_KIND_UNSUPPORTED",
          `Expense ${action.expenseShortcode} does not belong to target Purchase ${targetCode}.`,
        );
      }
      if (!action.existingProductShortcode && !action.createProduct) {
        throw createAppError(
          "OPERATION_KIND_UNSUPPORTED",
          `Action ${action.id} must specify existingProductShortcode or createProduct.`,
        );
      }
      if (
        action.createProduct?.stagedMediaKey &&
        !stagedEvidence.has(action.createProduct.stagedMediaKey)
      ) {
        throw createAppError(
          "OPERATION_KIND_UNSUPPORTED",
          `Action ${action.id} references staged media not observed in this Run.`,
        );
      }
      if (action.createProduct?.productUrl) {
        const parsed = parseVerifiedBrowserUrl(action.createProduct.productUrl);
        if (
          !parsed ||
          !isOriginAllowedForRun(
            parsed.hostname,
            runInput.allowedOrigins,
            settings,
          )
        ) {
          throw createAppError(
            "OPERATION_KIND_UNSUPPORTED",
            `Action ${action.id} references a productUrl outside this Run's approved origins.`,
          );
        }
      }
    } else if (action.kind === "attach_product_cover") {
      if (!stagedEvidence.has(action.stagedMediaKey)) {
        throw createAppError(
          "OPERATION_KIND_UNSUPPORTED",
          `Action ${action.id} references staged media not observed in this Run.`,
        );
      }
    } else if (
      action.kind === "update_purchase_metadata" ||
      action.kind === "record_browser_evidence"
    ) {
      const destination =
        action.kind === "update_purchase_metadata"
          ? action.orderLocatorUrl
          : action.detailUrl;
      if (destination) {
        const parsed = parseVerifiedBrowserUrl(destination);
        if (
          !parsed ||
          !isOriginAllowedForRun(
            parsed.hostname,
            runInput.allowedOrigins,
            settings,
          ) ||
          !observedUrls.has(parsed.toString())
        ) {
          throw createAppError(
            "OPERATION_KIND_UNSUPPORTED",
            `Action ${action.id} references an order URL that was not observed on an approved origin in this Run.`,
          );
        }
        // Both actions write the same locator and need a single undo record.
        const target = action.purchaseShortcode ?? defaultPurchaseCode;
        if (locatorTargets.has(target))
          throw createAppError(
            "OPERATION_KIND_UNSUPPORTED",
            "Propose only one order URL per Purchase. Keep product listing evidence separate.",
          );
        locatorTargets.add(target);
      }
      if (action.kind !== "record_browser_evidence") continue;
      for (const ev of action.productEvidence ?? []) {
        const parsed = parseVerifiedBrowserUrl(ev.url);
        if (
          !parsed ||
          !isOriginAllowedForRun(
            parsed.hostname,
            runInput.allowedOrigins,
            settings,
          )
        ) {
          throw createAppError(
            "OPERATION_KIND_UNSUPPORTED",
            `Action ${action.id} references productEvidence URL outside this Run's approved origins.`,
          );
        }
      }
    }
  }
}

function requireParcelQuote(
  action: Extract<BrowserRepairAction, { kind: "attach_parcel_line" }>,
  observations: readonly BrowserCommandObservation[],
  allowedOrigins: readonly string[],
  settings: Awaited<ReturnType<typeof readMemberSettings>>,
) {
  const url = parseVerifiedBrowserUrl(action.sourceUrl);
  if (
    !url ||
    !isOriginAllowedForRun(url.hostname, allowedOrigins, settings) ||
    !observations.some(
      (obs) =>
        !obs.challenge.detected &&
        !obs.incomplete &&
        !obs.truncated &&
        obs.finalUrl === url.toString() &&
        quotesParcelNumber(
          obs.text,
          action.evidenceQuote,
          action.trackingNumber,
        ),
    )
  )
    throw createAppError(
      "OPERATION_KIND_UNSUPPORTED",
      "Parcel review requires a target expense and an exact quote including the tracking number from a complete observed page.",
    );
}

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
    throw createAppError("RUN_CONTROL_REFUSED", "Run is no longer active.");
  }
  if (loaded.run.dispatchEventId !== input.generation) {
    throw createAppError("RUN_CONTROL_REFUSED", "Run generation is stale.");
  }

  const targetScope = scopeTargetOf(loaded.input);
  const q = repositoryQueries(db);

  // Fast-path idempotent replay BEFORE reading live staged media reservations,
  // so a replay after decision/cleanup returns the existing scoped proposal.
  const [existingBeforeCompute] = await q
    .select()
    .from(browserRepairProposal)
    .where(
      and(
        eq(browserRepairProposal.id, input.proposalId),
        eq(browserRepairProposal.runId, runId),
      ),
    )
    .limit(1);
  if (existingBeforeCompute) {
    return {
      proposalId: existingBeforeCompute.id,
      status: existingBeforeCompute.status,
      approvedActionIds: existingBeforeCompute.approvedActionIds ?? null,
      decisionNote: existingBeforeCompute.decisionNote ?? null,
      autoApprovedActionIds:
        existingBeforeCompute.applyResult?.autoApprovedActionIds,
      pendingReviewActionIds:
        existingBeforeCompute.applyResult?.pendingReviewActionIds,
      applyResult: existingBeforeCompute.applyResult ?? null,
    };
  }

  const expensesByPurchase = await validateProposalScopeAndExpenses(
    db,
    loaded,
    input.proposal.actions,
  );

  const [observedEvidence, settings] = await Promise.all([
    collectRunObservedEvidence(
      db,
      runId,
      input.generation,
      loaded.input.initialUrl,
    ),
    readMemberSettings(db, loaded.member),
  ]);
  const stagedEvidence = observedEvidence.stagedEvidence;
  const observedUrls = observedEvidence.urls;

  const allowedSource = (url: string) => {
    const parsed = parseVerifiedBrowserUrl(url);
    return (
      !!parsed &&
      isOriginAllowedForRun(
        parsed.hostname,
        loaded.input.allowedOrigins,
        settings,
      )
    );
  };
  const listing = repairLabel(
    loaded.input,
    observedEvidence.observations,
    allowedSource,
  );
  validateProposalActionReferences(
    input.proposal.actions,
    loaded.input,
    expensesByPurchase,
    stagedEvidence,
    observedUrls,
    settings,
  );

  const parcelLines = input.proposal.actions.filter(
    (action) => action.kind === "attach_parcel_line",
  );
  for (const action of parcelLines) {
    if (
      !expensesByPurchase
        .get(action.purchaseShortcode)
        ?.has(action.expenseShortcode)
    )
      throw createAppError(
        "OPERATION_KIND_UNSUPPORTED",
        "Parcel review requires a target expense on this purchase.",
      );
    requireParcelQuote(
      action,
      observedEvidence.observations,
      loaded.input.allowedOrigins,
      settings,
    );
  }
  await validateParcelLines(db, parcelLines);
  for (const finding of input.proposal.findings) {
    if (finding.sourceUrl && !allowedSource(finding.sourceUrl)) {
      throw createAppError(
        "OPERATION_KIND_UNSUPPORTED",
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
        !observedEvidence.observations.some(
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

  await validateMissingOrderFindings(
    db,
    observedEvidence.observations,
    loaded,
    input.proposal.findings,
  );

  // Bind the exact SHA-256 content digest of every referenced staged image AND
  // enforce independent visual product verification against those exact bytes before
  // computing proposalHash so unverified, mismatched, or swapped images cannot
  // be proposed or applied.
  const stagedMediaDigests = await computeStagedMediaDigests(
    db,
    runId,
    input.generation,
    input.proposal.actions,
  );
  const reviewed = await checkImportOffers(
    db,
    loaded.member,
    loaded.input,
    input.proposal,
    observedEvidence.observations,
  );
  const boundProposal = {
    ...(await addTrackingFindings(
      db,
      loaded.member,
      loaded.input,
      reviewed,
      observedEvidence.observations,
      allowedSource,
    )),
    ...(Object.keys(stagedMediaDigests).length > 0
      ? { stagedMediaDigests }
      : { stagedMediaDigests: undefined }),
  };
  if (boundProposal.stagedMediaDigests === undefined) {
    delete boundProposal.stagedMediaDigests;
  }

  const proposalHash = await computeProposalHash(boundProposal);

  const isFindingsOnly =
    loaded.input.mode === "investigate" ||
    isUnattended(loaded.run) ||
    boundProposal.actions.length === 0;

  // Partition repair actions into Tier 1-2 (auto-apply with Undo) vs Tier 3-4 (member review).
  const partition = isFindingsOnly
    ? {
        autoActionIds: [] as string[],
        reviewActionIds: [] as string[],
        tierByActionId: new Map<string, 1 | 2 | 3 | 4>(),
      }
    : await partitionAutoApproveActions(
        db,
        loaded,
        boundProposal.actions,
        observedEvidence,
      );

  // Prebind any staged images needed for immediate Tier 1-2 auto-apply outside the DB transaction.
  const preboundAutoImages =
    partition.autoActionIds.length > 0
      ? await prebindValidatedStagedImages(
          db,
          loaded.member,
          stagedEvidence,
          boundProposal.stagedMediaDigests,
          boundProposal.actions,
          new Set(partition.autoActionIds),
        )
      : new Map<string, PreboundStagedImage>();

  memoryCheckpoint(
    "proposal.checked",
    {
      pages: observedEvidence.observations.length,
      findings: boundProposal.findings.length,
    },
    runId,
  );
  let dbCommitted = false;
  try {
    const result = await withTransaction(db, async (tx) => {
      const txDb = databaseForTransaction(tx);
      await runAfterCommit(txDb, async () => {
        dbCommitted = true;
      });
      const [existing] = await tx
        .select()
        .from(browserRepairProposal)
        .where(
          and(
            eq(browserRepairProposal.id, input.proposalId),
            eq(browserRepairProposal.runId, runId),
          ),
        )
        .limit(1);
      if (existing) {
        return {
          proposalId: existing.id,
          status: existing.status,
          approvedActionIds: existing.approvedActionIds ?? null,
          decisionNote: existing.decisionNote ?? null,
          autoApprovedActionIds: existing.applyResult?.autoApprovedActionIds,
          pendingReviewActionIds: existing.applyResult?.pendingReviewActionIds,
          applyResult: existing.applyResult ?? null,
        };
      }

      await lockMoneyForActions(
        txDb,
        boundProposal.actions,
        partition.autoActionIds,
      );
      // Transactionally lock and revalidate the Run before performing any
      // automatic Tier 1-2 repairs or persisting the proposal.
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
            isNull(runTable.deletedAt),
            isNull(runTable.retiredAt),
          ),
        )
        .for("no key update")
        .limit(1);
      if (
        !lockedRun ||
        lockedRun.status !== "running" ||
        lockedRun.dispatchEventId !== input.generation ||
        lockedRun.actorUserId !== loaded.member.userId ||
        lockedRun.ledgerPartyId !== loaded.member.ledgerPartyId ||
        !(await mayContinue(txDb, loaded))
      ) {
        throw createAppError(
          "RUN_CONTROL_REFUSED",
          "Run is no longer active for this generation.",
        );
      }
      await authorize?.(txDb);

      if (listing)
        await stageListingReview(txDb, listing.shortcode, listing.label);
      const now = new Date();
      if (isFindingsOnly) {
        await tx.insert(browserRepairProposal).values({
          id: input.proposalId,
          runId,
          purchaseId: targetScope.purchaseId,
          vendorAccountId: targetScope.vendorAccountId,
          productId: targetScope.productId,
          ledgerPartyId: loaded.member.ledgerPartyId,
          userId: loaded.member.userId,
          generation: input.generation,
          piTaskId: input.piTaskId,
          status: "findings_only",
          proposal: boundProposal,
          proposalHash,
          createdAt: now,
          updatedAt: now,
        });
        await releaseUnusedRunStagedMedia(txDb, runId, loaded.member, now);
        return {
          proposalId: input.proposalId,
          status: "findings_only" as const,
          approvedActionIds: null,
          decisionNote: null,
          autoApprovedActionIds: [],
          pendingReviewActionIds: [],
          applyResult: null,
        };
      }

      let applyResult: BrowserRepairApplySummary | null = null;
      if (partition.autoActionIds.length > 0) {
        applyResult = await executeProposalActionsInTx({
          txDb,
          runId,
          member: loaded.member,
          runInput: loaded.input,
          actions: boundProposal.actions,
          selectedActionIds: partition.autoActionIds,
          preboundImages: preboundAutoImages,
          settings,
          decisionSource: "auto",
          tierByActionId: partition.tierByActionId,
          requireUnlinkedForAuto: true,
          observedEvidence,
          autoApprovedActionIds: partition.autoActionIds,
          pendingReviewActionIds: partition.reviewActionIds,
        });
      }

      const allAuto = partition.reviewActionIds.length === 0;
      const finalStatus: BrowserRepairProposalStatus = allAuto
        ? applyResult
          ? resolveProposalTerminalStatus(applyResult, true)
          : "findings_only"
        : "proposed";

      await tx.insert(browserRepairProposal).values({
        id: input.proposalId,
        runId,
        purchaseId: targetScope.purchaseId,
        vendorAccountId: targetScope.vendorAccountId,
        productId: targetScope.productId,
        ledgerPartyId: loaded.member.ledgerPartyId,
        userId: loaded.member.userId,
        generation: input.generation,
        piTaskId: input.piTaskId,
        status: finalStatus,
        proposal: boundProposal,
        proposalHash,
        approvedActionIds: allAuto ? partition.autoActionIds : null,
        applyResult,
        appliedAt: applyResult ? now : null,
        createdAt: now,
        updatedAt: now,
      });

      if (allAuto) {
        await releaseUnusedRunStagedMedia(txDb, runId, loaded.member, now);
      }

      return {
        proposalId: input.proposalId,
        status: finalStatus,
        approvedActionIds: allAuto ? partition.autoActionIds : null,
        decisionNote: null,
        autoApprovedActionIds: partition.autoActionIds,
        pendingReviewActionIds: partition.reviewActionIds,
        applyResult,
      };
    });

    for (const entry of preboundAutoImages.values()) {
      await releaseBoundImageUpload(
        db,
        entry.bound,
        entry.linked ? (entry.reused ? "unused" : "attached") : "unused",
      );
    }
    return result;
  } catch (error) {
    for (const entry of preboundAutoImages.values()) {
      await releaseBoundImageUpload(
        db,
        entry.bound,
        dbCommitted
          ? entry.linked
            ? entry.reused
              ? "unused"
              : "attached"
            : "unused"
          : "failed",
      );
    }
    throw error;
  }
}

export async function readBrowserRepairProposal(
  db: Database,
  runId: RunId,
  rawInput: z.input<typeof readBrowserRepairProposalInput>,
) {
  const input = readBrowserRepairProposalInput.parse(rawInput);
  const [row] = await repositoryQueries(db)
    .select()
    .from(browserRepairProposal)
    .where(
      and(
        eq(browserRepairProposal.id, input.proposalId),
        eq(browserRepairProposal.runId, runId),
      ),
    )
    .limit(1);
  if (!row) {
    return {
      proposalId: input.proposalId,
      status: "expired" as const,
      approvedActionIds: null,
      decisionNote: null,
    };
  }
  if (input.expireIfProposed && row.status === "proposed") {
    const now = new Date();
    const expired = await withTransaction(db, async (tx) => {
      const updated = await tx
        .update(browserRepairProposal)
        .set({ status: "expired", updatedAt: now })
        .where(
          and(
            eq(browserRepairProposal.id, row.id),
            eq(browserRepairProposal.status, "proposed"),
          ),
        )
        .returning({ id: browserRepairProposal.id });
      if (updated.length !== 1) return false;
      await releaseUnusedRunStagedMedia(
        databaseForTransaction(tx),
        runId,
        { userId: row.userId, ledgerPartyId: row.ledgerPartyId },
        now,
      );
      return true;
    });
    if (expired) {
      return {
        proposalId: row.id,
        status: "expired" as const,
        approvedActionIds: null,
        decisionNote: "Approval window expired.",
      };
    }
    // Concurrent member decision won the race; re-read and return the winner.
    const [latest] = await repositoryQueries(db)
      .select()
      .from(browserRepairProposal)
      .where(
        and(
          eq(browserRepairProposal.id, row.id),
          eq(browserRepairProposal.runId, runId),
        ),
      )
      .limit(1);
    if (latest) {
      return {
        proposalId: latest.id,
        status: latest.status,
        approvedActionIds: latest.approvedActionIds ?? null,
        decisionNote: latest.decisionNote ?? null,
      };
    }
  }
  return {
    proposalId: row.id,
    status: row.status,
    approvedActionIds: row.approvedActionIds ?? null,
    decisionNote: row.decisionNote ?? null,
  };
}

export async function decideBrowserRepairProposal(
  db: Database,
  actor: { userId: UserId },
  party: CurrentParty,
  runShortcodeValue: string,
  rawInput: BrowserApprovalDecisionInput,
  options?: {
    beforeWrite?: (tx: Database) => Promise<void>;
    requireAllNonFinancial?: boolean;
  },
) {
  const input = browserApprovalDecisionInput.parse(rawInput);
  const scope = await findRunScopeByShortcode(db, runShortcodeValue);
  if (
    !scope ||
    scope.public.purpose !== "purchase_repair" ||
    scope.actorUserId !== actor.userId ||
    scope.ledgerPartyId !== party.id
  ) {
    throw createAppError(
      "FOREIGN_ORIGIN",
      "Only the initiating member can approve or reject this repair proposal.",
    );
  }

  const decided = await withTransaction(db, async (tx) => {
    if (options?.beforeWrite) {
      await options.beforeWrite(databaseForTransaction(tx));
    }
    const [lockedRun] = await tx
      .select()
      .from(runTable)
      .where(
        and(
          eq(runTable.id, scope.public.runId),
          isNull(runTable.deletedAt),
          isNull(runTable.retiredAt),
        ),
      )
      .for("no key update")
      .limit(1);
    if (!lockedRun || lockedRun.status !== "running") {
      throw createAppError(
        "RUN_CONTROL_REFUSED",
        `Run is ${lockedRun?.status ?? "unavailable"} and cannot accept repair approvals.`,
      );
    }
    const parsedRunInput = purchaseRepairRunInput.safeParse(lockedRun.input);
    if (!parsedRunInput.success || parsedRunInput.data.mode !== "repair") {
      throw createAppError(
        "RUN_CONTROL_REFUSED",
        "Only repair-mode Runs can accept repair approvals.",
      );
    }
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
    if (!row) {
      throw createAppError("RUN_NOT_FOUND", "Repair proposal was not found.");
    }
    const targetScope = scopeTargetOf(parsedRunInput.data);
    if (
      row.userId !== actor.userId ||
      row.ledgerPartyId !== party.id ||
      !proposalMatchesTargetScope(row, targetScope) ||
      row.generation !== lockedRun.dispatchEventId
    ) {
      throw createAppError(
        "RUN_CONTROL_REFUSED",
        "Repair proposal does not match the active Run generation or target scope.",
      );
    }
    if (row.status !== "proposed") {
      const persistedSorted = [...(row.approvedActionIds ?? [])].sort();
      const requestedSorted = [...(input.approvedActionIds ?? [])].sort();
      const matchesApproved =
        input.decision === "approved" &&
        (row.status === "approved" || row.status === "applied") &&
        persistedSorted.length === requestedSorted.length &&
        persistedSorted.every((id, idx) => id === requestedSorted[idx]);
      const matchesRejected =
        input.decision === "rejected" && row.status === "rejected";
      if (!matchesApproved && !matchesRejected) {
        throw createAppError(
          "RUN_CONTROL_REFUSED",
          `Repair proposal was already ${row.status} with a different decision.`,
        );
      }
      return row;
    }

    const expectedProposalHash = await computeProposalHash(row.proposal);
    if (expectedProposalHash !== row.proposalHash) {
      throw createAppError(
        "RUN_CONTROL_REFUSED",
        "Repair proposal hash verification failed.",
      );
    }

    const pendingReviewIds = row.applyResult?.pendingReviewActionIds;
    const validSet = new Set(
      pendingReviewIds && pendingReviewIds.length > 0
        ? pendingReviewIds
        : row.proposal.actions.map((action) => action.id),
    );
    const reviewableActions = row.proposal.actions.filter((action) =>
      validSet.has(action.id),
    );
    let approvedIds: string[] = [];
    let approvalHash: string | null = null;
    if (input.decision === "approved") {
      if (
        options?.requireAllNonFinancial &&
        reviewableActions.some((action) => !isNonFinancialRepairAction(action))
      ) {
        throw createAppError(
          "RUN_CONTROL_REFUSED",
          "Proposals containing financial or discrepancy actions must be reviewed and approved in Cubby web.",
        );
      }
      const requested = input.approvedActionIds ?? [];
      if (requested.length === 0) {
        throw createAppError(
          "OPERATION_KIND_UNSUPPORTED",
          "Explicitly select at least one valid action to approve.",
        );
      }
      const unknown = requested.filter((id) => !validSet.has(id));
      if (unknown.length > 0) {
        throw createAppError(
          "OPERATION_KIND_UNSUPPORTED",
          `Unknown action id(s): ${unknown.join(", ")}`,
        );
      }
      approvedIds = [...requested];
      approvalHash = await computeApprovalHash({
        proposalId: row.id,
        proposalHash: row.proposalHash,
        generation: row.generation,
        purchaseId: row.purchaseId,
        vendorAccountId: row.vendorAccountId,
        productId: row.productId,
        approvedActionIds: approvedIds,
      });
    }

    const nextStatus =
      input.decision === "approved"
        ? ("approved" as const)
        : ("rejected" as const);
    const now = new Date();
    const [updated] = await tx
      .update(browserRepairProposal)
      .set({
        status: nextStatus,
        approvedActionIds: approvedIds,
        approvalHash,
        decisionNote: input.note ?? null,
        decidedAt: now,
        updatedAt: now,
      })
      .where(eq(browserRepairProposal.id, row.id))
      .returning();
    if (nextStatus === "rejected") {
      await releaseUnusedRunStagedMedia(
        databaseForTransaction(tx),
        scope.public.runId,
        { userId: actor.userId, ledgerPartyId: party.id },
        now,
      );
    }
    return updated ?? row;
  });

  const delivered = await deliverPurchaseRepairSignal({
    runId: scope.public.runId,
    signalKind: "member_approval",
    taskId: decided.piTaskId,
    key: decided.id,
    value: {
      proposalId: decided.id,
      decision: decided.status === "approved" ? "approved" : "rejected",
      approvedActionIds: decided.approvedActionIds ?? [],
      ...(decided.decisionNote ? { note: decided.decisionNote } : {}),
    },
  });
  if (!delivered.ok && delivered.status >= 500) {
    // Schedule durable coordinator fallback so reconcileSettledRepairSignals
    // delivers the persisted member decision even if the member does not retry.
    if (scope.public.dispatchEventId) {
      await scheduleCoordinatorExecution(db, {
        runId: scope.public.runId,
        purpose: runPurpose.enum.purchase_repair,
        eventId: scope.public.dispatchEventId,
        trigger: runTrigger.enum.manual,
        memberRequested: true,
      });
    }
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      "Your decision was saved, but waking the agent failed transiently. Click Approve/Reject again to resume immediately.",
    );
  }

  return {
    proposalId: decided.id,
    status: decided.status,
    approvedActionIds: decided.approvedActionIds ?? [],
  };
}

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
  },
) {
  const input = browserInterventionDecisionInput.parse(rawInput);
  const numericTaskId = Number(taskId);
  if (!Number.isSafeInteger(numericTaskId) || numericTaskId <= 0) {
    throw createAppError("OPERATION_KIND_UNSUPPORTED", "Invalid taskId.");
  }
  const scope = await findRunScopeByShortcode(db, runShortcodeValue);
  if (
    !scope ||
    scope.public.purpose !== "purchase_repair" ||
    scope.actorUserId !== actor.userId ||
    scope.ledgerPartyId !== party.id
  ) {
    throw createAppError(
      "FOREIGN_ORIGIN",
      "Only the initiating member can continue this browser investigation.",
    );
  }
  if (scope.public.status !== "running") {
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      `Run is ${scope.public.status} and cannot continue.`,
    );
  }

  // Verify the matching pending intervention BEFORE mutating Run scope or waking Pi.
  const pending = (await readBrowserProgressFromAgent(scope.public.runId))
    ?.pendingIntervention;
  if (
    !pending ||
    pending.interventionId !== input.interventionId ||
    pending.taskId !== taskId
  ) {
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      "No matching pending intervention is waiting on this Run.",
    );
  }

  let validatedUrl: URL | null = null;
  if (input.url) {
    if (pending.kind !== "missing_url" || input.action !== "continue") {
      throw createAppError(
        "OPERATION_KIND_UNSUPPORTED",
        "A new URL may only be supplied when continuing a missing_url intervention.",
      );
    }
    validatedUrl = parseVerifiedBrowserUrl(input.url);
    if (!validatedUrl) {
      throw createAppError(
        "OPERATION_KIND_UNSUPPORTED",
        "URL failed Cubby's verifiedPageUrl safety policy.",
      );
    }
    const settings = await readMemberSettings(db, {
      userId: actor.userId,
      ledgerPartyId: party.id,
    });
    const host = normalizeBrowserDomain(validatedUrl.hostname);
    if (
      !host ||
      isDeniedBrowserHost(host, effectiveDeniedDomains(settings)) ||
      !isAllowedBrowserHost(host, settings)
    ) {
      throw createAppError(
        "FOREIGN_ORIGIN",
        `Host ${validatedUrl.hostname} is denied in your Chrome Capture settings.`,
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
            isNull(runTable.deletedAt),
            isNull(runTable.retiredAt),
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
        throw createAppError(
          "RUN_CONTROL_REFUSED",
          "Run is no longer active for this generation.",
        );
      }
      const parsed = purchaseRepairRunInput.safeParse(locked.input);
      if (
        !parsed.success ||
        !locked.generation ||
        parsed.data.kind !== "purchase_repair"
      )
        throw createAppError(
          "RUN_CONTROL_REFUSED",
          "This Run no longer has an active browser scope.",
        );
      // An existing parent domain already covers its subdomains. Never
      // silently truncate a member-provided host or evict a prior approval.
      const origins = parsed.data.allowedOrigins;
      const next = purchaseRepairRunInput.safeParse({
        ...parsed.data,
        receiptStart: undefined,
        initialUrl: nextUrlString,
        allowedOrigins: isOriginAllowedForRun(host, origins, settings)
          ? origins
          : [...origins, host],
      });
      if (!next.success)
        throw createAppError(
          "RUN_CONTROL_REFUSED",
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
        throw createAppError(
          "RUN_CONTROL_REFUSED",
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
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      delivered.error ??
        "Could not wake the browser investigation agent; please retry.",
    );
  }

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
  const scope = await findRunScopeByShortcode(db, runShortcodeValue);
  if (
    !scope ||
    scope.public.purpose !== "purchase_repair" ||
    scope.actorUserId !== actor.userId ||
    scope.ledgerPartyId !== party.id
  ) {
    return null;
  }
  const [runScreenshot] = await repositoryQueries(db)
    .select({
      storageKey: browserRunScreenshot.storageKey,
      contentType: browserRunScreenshot.contentType,
    })
    .from(browserRunScreenshot)
    .where(
      and(
        eq(browserRunScreenshot.runId, scope.public.runId),
        eq(browserRunScreenshot.imageShortcode, uploadId),
        eq(browserRunScreenshot.userId, actor.userId),
        eq(browserRunScreenshot.ledgerPartyId, party.id),
      ),
    )
    .limit(1);
  if (runScreenshot) {
    const shotResponse = await getS3Object(runScreenshot.storageKey);
    if (!shotResponse.ok) return null;
    return {
      body: shotResponse.body,
      contentType: runScreenshot.contentType,
    };
  }

  const commands = await repositoryQueries(db)
    .select({ observation: browserAgentCommand.observation })
    .from(browserAgentCommand)
    .where(
      and(
        eq(browserAgentCommand.runId, scope.public.runId),
        eq(browserAgentCommand.status, "completed"),
      ),
    );
  const observedInRun = commands.some((row) =>
    (row.observation?.images ?? []).some(
      (img) => img.stagedMediaKey === uploadId,
    ),
  );
  if (!observedInRun) return null;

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
    const [reservation] = await repositoryQueries(db)
      .select({ id: browserMediaReservation.id })
      .from(browserMediaReservation)
      .innerJoin(
        browserCompanionGrant,
        eq(browserCompanionGrant.id, browserMediaReservation.grantId),
      )
      .where(
        and(
          eq(browserMediaReservation.imageId, imageId),
          eq(browserMediaReservation.userId, actor.userId),
          eq(browserMediaReservation.ledgerPartyId, party.id),
          isNull(browserMediaReservation.consumedAt),
          isNull(browserCompanionGrant.revokedAt),
        ),
      )
      .limit(1);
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
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(rawBytes);
        controller.close();
      },
    }),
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
    throw createAppError(
      "OPERATION_KIND_UNSUPPORTED",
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
  loaded: NonNullable<Awaited<ReturnType<typeof loadActivePurchaseRepairRun>>>,
  findings: readonly z.output<
    typeof saveBrowserRepairProposalInput
  >["proposal"]["findings"][number][],
): Promise<void> {
  const missingFindings = findings.filter((f) => Boolean(f.missingOrder));
  if (missingFindings.length === 0) return;

  const runInput = loaded.input;
  if (runInput.targetKind === "product") {
    throw createAppError(
      "OPERATION_KIND_UNSUPPORTED",
      "missingOrder findings are not supported on a Product investigation.",
    );
  }

  const existingOrderKeys = await (async () => {
    const q = repositoryQueries(db);
    const keys = new Set<string>();
    if (runInput.targetKind === "vendor_account") {
      const vendorAccountId = parseEntityId(
        "vendorAccount",
        runInput.vendorAccountId,
      );
      const vendorId = parseEntityId("vendor", runInput.vendorId);
      const rows = await q
        .select({ orderId: purchase.orderId })
        .from(purchase)
        .where(
          and(
            eq(purchase.vendorAccountId, vendorAccountId),
            eq(purchase.vendorId, vendorId),
            memberOwnsPurchase(loaded.member),
            notDeleted(purchase),
            isNotNull(purchase.orderId),
          ),
        );
      for (const row of rows) {
        const key = orderMemoryKey(row.orderId ?? "");
        if (key) keys.add(key);
      }
      return keys;
    }
    const purchaseId = parseEntityId("purchase", runInput.purchaseId);
    const [target] = await q
      .select({
        vendorId: purchase.vendorId,
        vendorAccountId: purchase.vendorAccountId,
        orderId: purchase.orderId,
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
    if (target?.orderId) {
      const key = orderMemoryKey(target.orderId);
      if (key) keys.add(key);
    }
    if (target?.vendorAccountId && target.vendorId) {
      const rows = await q
        .select({ orderId: purchase.orderId })
        .from(purchase)
        .where(
          and(
            eq(purchase.vendorAccountId, target.vendorAccountId),
            eq(purchase.vendorId, target.vendorId),
            memberOwnsPurchase(loaded.member),
            notDeleted(purchase),
            isNotNull(purchase.orderId),
          ),
        );
      for (const row of rows) {
        const key = orderMemoryKey(row.orderId ?? "");
        if (key) keys.add(key);
      }
    } else if (target?.vendorId) {
      const rows = await q
        .select({ orderId: purchase.orderId })
        .from(purchase)
        .where(
          and(
            eq(purchase.vendorId, target.vendorId),
            memberOwnsPurchase(loaded.member),
            notDeleted(purchase),
            isNotNull(purchase.orderId),
          ),
        );
      for (const row of rows) {
        const key = orderMemoryKey(row.orderId ?? "");
        if (key) keys.add(key);
      }
    }
    return keys;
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
      throw createAppError(
        "OPERATION_KIND_UNSUPPORTED",
        `Finding ${finding.id} has an invalid missingOrder.orderId.`,
      );
    }
    if (existingOrderKeys.has(normalizedKey)) {
      throw createAppError(
        "OPERATION_KIND_UNSUPPORTED",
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
      throw createAppError(
        "OPERATION_KIND_UNSUPPORTED",
        `Finding ${finding.id} must match the observed order ID and detail URL. If you include a date, match the labeled order date on that detail page (ISO or full English month) or its Order JSON-LD.`,
      );
    }
  }
}

/**
 * Compute exact SHA-256 digests of every staged image referenced by a proposal
 * AND enforce independent visual product verification against those exact bytes
 * (verifying Run provenance, member ownership, unconsumed reservation, live
 * grant, and `product_photo` classification for the intended product).
 */
export async function computeStagedMediaDigests(
  db: Database,
  runId: RunId,
  generation: string,
  actions: readonly BrowserRepairAction[],
): Promise<Record<string, string>> {
  const attachProductCodes = new Set<string>();
  for (const action of actions) {
    if (action.kind === "attach_product_cover") {
      attachProductCodes.add(action.productShortcode);
    }
  }

  const productNameByCode = new Map<string, string>();
  if (attachProductCodes.size > 0) {
    const rows = await repositoryQueries(db)
      .select({ shortcode: product.shortcode, name: product.name })
      .from(product)
      .where(
        and(
          inArray(product.shortcode, [...attachProductCodes]),
          notDeleted(product),
        ),
      );
    for (const row of rows) {
      productNameByCode.set(row.shortcode, row.name.trim());
    }
    for (const code of attachProductCodes) {
      if (!productNameByCode.has(code)) {
        throw createAppError(
          "OPERATION_KIND_UNSUPPORTED",
          `Product ${code} referenced by attach_product_cover was not found.`,
        );
      }
    }
  }

  const expectedProductsByKey = new Map<ImageShortcode, Set<string>>();
  const addRequirement = (key: ImageShortcode, expectedProduct: string) => {
    let set = expectedProductsByKey.get(key);
    if (!set) {
      set = new Set();
      expectedProductsByKey.set(key, set);
    }
    set.add(expectedProduct);
  };
  for (const action of actions) {
    if (
      action.kind === "link_expense_product" &&
      action.createProduct?.stagedMediaKey
    ) {
      addRequirement(
        action.createProduct.stagedMediaKey,
        action.createProduct.name,
      );
    } else if (action.kind === "attach_product_cover") {
      // Always verify against the live persisted Product name rather than an
      // optional rename action that the member may decline at approval time.
      const expectedName = productNameByCode.get(action.productShortcode);
      if (!expectedName) {
        throw createAppError(
          "OPERATION_KIND_UNSUPPORTED",
          `Product ${action.productShortcode} referenced by attach_product_cover has no name.`,
        );
      }
      addRequirement(action.stagedMediaKey, expectedName);
    }
  }

  const digests: Record<string, string> = {};
  for (const [uploadId, expectedProducts] of expectedProductsByKey) {
    try {
      const cover = await readCover(db, runId, uploadId, generation);
      if (!cover)
        throw createAppError(
          "OPERATION_KIND_UNSUPPORTED",
          "Cover exceeds the image size limit.",
        );
      for (const expectedProduct of expectedProducts) {
        const verification = await classifyStagedImageCached({
          ...cover,
          expectedProduct,
        });
        if (verification.verdict !== "product_photo") {
          throw createAppError(
            "OPERATION_KIND_UNSUPPORTED",
            `Failed visual product verification for "${expectedProduct}" (verdict: ${verification.verdict}).`,
          );
        }
      }
      digests[uploadId] = cover.photo.checksum;
    } catch (error) {
      // Identify the failed candidate without turning a revoked grant or
      // stale dispatch into a recoverable image error.
      if (
        error instanceof AppError &&
        (error.reason === "OPERATION_KIND_UNSUPPORTED" ||
          error.reason === "IMAGE_ATTACH_FAILED")
      )
        throw createAppError(
          error.reason,
          `Staged media ${uploadId}: ${error.message}`,
          error,
        );
      throw error;
    }
  }
  return digests;
}

/**
 * Enumerate settled `BrowserAgentCommand` and decided `BrowserRepairProposal`
 * signals for an active `purchase_repair` Run so `agent-host` can durably replay
 * any signal whose initial `/signal` ingress failed transiently.
 */
export async function listSettledPurchaseRepairSignals(
  db: Database,
  runId: RunId,
): Promise<
  Array<{
    signalKind: "browser_command" | "member_approval";
    taskId: string;
    key: string;
    value: Record<string, unknown>;
  }>
> {
  const loaded = await loadActivePurchaseRepairRun(db, runId);
  if (
    !loaded ||
    loaded.run.status !== "running" ||
    !loaded.run.dispatchEventId
  ) {
    return [];
  }
  const generation = loaded.run.dispatchEventId;
  const q = repositoryQueries(db);
  const [commands, proposals, recipients] = await Promise.all([
    q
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
          eq(browserAgentCommand.generation, generation),
          inArray(browserAgentCommand.status, ["completed", "failed"]),
        ),
      )
      .orderBy(asc(browserAgentCommand.createdAt)),
    q
      .select({
        id: browserRepairProposal.id,
        piTaskId: browserRepairProposal.piTaskId,
        status: browserRepairProposal.status,
        approvedActionIds: browserRepairProposal.approvedActionIds,
        decisionNote: browserRepairProposal.decisionNote,
      })
      .from(browserRepairProposal)
      .where(
        and(
          eq(browserRepairProposal.runId, runId),
          eq(browserRepairProposal.generation, generation),
          inArray(browserRepairProposal.status, ["approved", "rejected"]),
        ),
      )
      .orderBy(asc(browserRepairProposal.createdAt)),
    browserWaiters(db, runId),
  ]);

  const signals: Array<{
    signalKind: "browser_command" | "member_approval";
    taskId: string;
    key: string;
    value: Record<string, unknown>;
  }> = [];
  for (const cmd of commands) {
    for (const taskId of recipients(cmd.id, cmd.piTaskId))
      signals.push({
        signalKind: "browser_command",
        taskId,
        key: cmd.id,
        value:
          cmd.status === "completed"
            ? { commandId: cmd.id, status: "completed" }
            : {
                commandId: cmd.id,
                status: "failed",
                ...(cmd.errorCode ? { errorCode: cmd.errorCode } : {}),
              },
      });
  }
  for (const prop of proposals) {
    signals.push({
      signalKind: "member_approval",
      taskId: prop.piTaskId,
      key: prop.id,
      value: {
        proposalId: prop.id,
        decision: prop.status === "approved" ? "approved" : "rejected",
        approvedActionIds: prop.approvedActionIds ?? [],
        ...(prop.decisionNote ? { note: prop.decisionNote } : {}),
      },
    });
  }
  return signals;
}

type BoundUpload = Awaited<ReturnType<typeof bindStagedImageUpload>>;
type PreboundStagedImage = {
  evidenceRef: string;
  uploadId: ImageShortcode;
  reservationId: string;
  grantId: string;
  bound: BoundUpload;
  linked: boolean;
  reused: boolean;
};

export async function prebindValidatedStagedImages(
  db: Database,
  member: CaptureMember,
  stagedEvidence: ReadonlyMap<string, string>,
  stagedMediaDigests: Readonly<Record<string, string>> | undefined,
  actions: readonly BrowserRepairAction[],
  approvedSet: ReadonlySet<string>,
): Promise<Map<string, PreboundStagedImage>> {
  const requestedKeys = new Set<ImageShortcode>();
  for (const action of actions) {
    if (!approvedSet.has(action.id)) continue;
    if (
      action.kind === "link_expense_product" &&
      action.createProduct?.stagedMediaKey
    ) {
      requestedKeys.add(action.createProduct.stagedMediaKey);
    } else if (action.kind === "attach_product_cover") {
      requestedKeys.add(action.stagedMediaKey);
    }
  }

  const boundMap = new Map<string, PreboundStagedImage>();
  for (const uploadId of requestedKeys) {
    const evidenceRef = stagedEvidence.get(uploadId);
    if (!evidenceRef) continue;
    const expectedSha256 = stagedMediaDigests?.[uploadId];
    if (!expectedSha256) continue;
    const stagedId = await resolveLiveShortcode(db, uploadId, "image");
    if (!stagedId) continue;
    const stagedImageId = parseEntityId("image", stagedId);
    // Require unconsumed reservation owned by member AND originating grant still live.
    const [reservation] = await repositoryQueries(db)
      .select({
        id: browserMediaReservation.id,
        grantId: browserMediaReservation.grantId,
        contentType: browserMediaReservation.contentType,
        byteLength: browserMediaReservation.byteLength,
      })
      .from(browserMediaReservation)
      .innerJoin(
        browserCompanionGrant,
        eq(browserCompanionGrant.id, browserMediaReservation.grantId),
      )
      .where(
        and(
          eq(browserMediaReservation.imageId, stagedImageId),
          eq(browserMediaReservation.userId, member.userId),
          eq(browserMediaReservation.ledgerPartyId, member.ledgerPartyId),
          isNull(browserMediaReservation.consumedAt),
          eq(browserCompanionGrant.userId, member.userId),
          eq(browserCompanionGrant.ledgerPartyId, member.ledgerPartyId),
          isNull(browserCompanionGrant.revokedAt),
        ),
      )
      .limit(1);
    if (!reservation) continue;
    try {
      const bound = await bindStagedImageUpload(db, uploadId, {
        entityKind: "product",
        folder: "browser-companion",
        contentType: reservation.contentType,
        expectedBytes: reservation.byteLength,
        expectedSha256,
        browserKey: {
          userId: member.userId,
          ledgerPartyId: member.ledgerPartyId,
          grantId: reservation.grantId,
        },
      });
      boundMap.set(uploadId, {
        evidenceRef,
        uploadId,
        reservationId: reservation.id,
        grantId: reservation.grantId,
        bound,
        linked: false,
        reused: false,
      });
    } catch {
      // SILENT: an unbindable staged upload is skipped and reported as unavailable during apply.
    }
  }
  return boundMap;
}

export async function attachPreboundImageInTx(
  db: Database,
  member: CaptureMember,
  preboundMap: Map<string, PreboundStagedImage>,
  actor: ActorContext,
  productShortcode: string,
  uploadId: ImageShortcode,
): Promise<ImageShortcode | null> {
  const entry = preboundMap.get(uploadId);
  if (!entry || entry.linked) return null;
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
  entry.reused = linked.reused;
  return linked.imageId;
}

type ApplyExpenseRow = {
  id: string;
  shortcode: string;
  name: string;
  productId: ProductId | null;
  kind: string;
  amountMinor: bigint | number | null;
};

type ApplyRepairContext = {
  db: Database;
  member: CaptureMember;
  actor: ActorContext;
  kernelCtx: ReturnType<typeof buildCrudServices> & {
    db: Database;
    actorContext: ActorContext;
  };
  preboundImages: Map<string, PreboundStagedImage>;
  allowedOrigins: readonly string[];
  settings: Awaited<ReturnType<typeof readMemberSettings>>;
  purchaseId: PurchaseId | null;
  purchaseRow: {
    id: PurchaseId;
    shortcode: string;
    vendorId: typeof purchase.$inferSelect.vendorId | null;
    vendorSlug: string | null;
    orderId: string | null;
    notes: string | null;
    statedTotal: bigint | number | null;
  } | null;
  vendorId: typeof purchase.$inferSelect.vendorId | null;
  vendorSlug: string | null;
  expenseByShortcode: Map<string, ApplyExpenseRow>;
  allowedProductShortcodes: Set<string>;
  runningNotes: { value: string };
  runningOrderId: { value: string | null };
  decisionSource: "auto" | "member";
  approvedAt?: Date | null;
  tier?: 1 | 2 | 3 | 4;
  requireUnlinkedForAuto: boolean;
  observedEvidence?: RunObservedEvidence;
};

async function createProductForLinkAction(
  ctx: ApplyRepairContext,
  createSpec: NonNullable<
    Extract<
      BrowserRepairAction,
      { kind: "link_expense_product" }
    >["createProduct"]
  >,
): Promise<
  | {
      ok: true;
      productShortcode: string;
      attachedImageShortcode?: ImageShortcode;
    }
  | { ok: false; detail: string }
> {
  const requestedStagedKey = createSpec.stagedMediaKey
    ? imageShortcode.safeParse(createSpec.stagedMediaKey)
    : null;
  if (
    requestedStagedKey &&
    (!requestedStagedKey.success ||
      !ctx.preboundImages.has(requestedStagedKey.data))
  ) {
    return {
      ok: false,
      detail:
        "Staged cover image failed digest verification or is no longer available; skipped creating Product.",
    };
  }
  const parsedProdUrl = createSpec.productUrl
    ? parseVerifiedBrowserUrl(createSpec.productUrl)
    : null;
  const safeProdUrl =
    parsedProdUrl &&
    isOriginAllowedForRun(
      parsedProdUrl.hostname,
      ctx.allowedOrigins,
      ctx.settings,
    )
      ? parsedProdUrl.toString()
      : undefined;
  // A conflicting identity must fail this action inside its savepoint.
  const resolvedBrandCode = await resolveProductBrandName(
    ctx.db,
    createSpec.brand,
    { existingOnly: ctx.requireUnlinkedForAuto },
  );

  // Persist typed retailer_sku through Product create and fail closed on any
  // issuer resolution error or collision (for both auto and member-approved
  // creation) so we never drop a SKU and silently create a duplicate Product.
  let externalIds:
    | Array<{
        source: string;
        kind: "retailer_sku";
        externalId: string;
        url?: string;
      }>
    | undefined;
  const sku = createSpec.sku?.trim();
  if (sku && ctx.vendorId) {
    let issuerSource: string;
    try {
      issuerSource = await resolveProductIdentifierSource(ctx.db, {
        vendorId: ctx.vendorId,
      });
    } catch (error) {
      return {
        ok: false,
        detail:
          error instanceof Error
            ? `Could not verify SKU "${sku}" issuer namespace (${error.message}); refusing Product creation.`
            : `Could not verify SKU "${sku}" issuer namespace; refusing Product creation.`,
      };
    }
    // The writer already resolved the issuer. Check its SKU slot and the
    // legacy slug without reading the entire issuer registry again.
    const skuSources = new Set([issuerSource]);
    if (ctx.vendorSlug) skuSources.add(ctx.vendorSlug);
    const cols = await findProductExternalIdCollisions(ctx.db, {
      identifiers: [...skuSources].map((source) => ({
        source,
        kind: "retailer_sku" as const,
        externalId: sku,
      })),
    });
    const existingOwner = cols.results.find((r) => r.products.length > 0)
      ?.products[0];
    if (existingOwner) {
      return {
        ok: false,
        detail: `SKU "${sku}" already belongs to ${existingOwner.id}; refusing duplicate Product creation.`,
      };
    }
    externalIds = [
      {
        source: issuerSource,
        kind: "retailer_sku",
        externalId: sku,
        ...(safeProdUrl ? { url: safeProdUrl } : {}),
      },
    ];
  }

  const created = await executeEntity(
    ctx.kernelCtx,
    entityBrowserMutationCommandSchema.parse({
      action: "create",
      entity: "product",
      data: {
        name: createSpec.name,
        ...(resolvedBrandCode ? { brandId: resolvedBrandCode } : {}),
        ...(externalIds ? { externalIds } : {}),
        ...(safeProdUrl ? { notes: `Observed from ${safeProdUrl}` } : {}),
      },
    }),
  );
  const createdId = (created as { item?: { id?: unknown } }).item?.id;
  if (typeof createdId !== "string") {
    throw new Error("Creating Product returned no shortcode.");
  }
  let attachedImageShortcode: ImageShortcode | undefined;
  if (requestedStagedKey?.success) {
    const attachedImageId = await attachPreboundImageInTx(
      ctx.db,
      ctx.member,
      ctx.preboundImages,
      ctx.actor,
      createdId,
      requestedStagedKey.data,
    );
    if (!attachedImageId) {
      throw new Error(
        "Staged cover image could not be attached (reservation unavailable or grant revoked); rolled back Product creation.",
      );
    }
    attachedImageShortcode = attachedImageId;
  }
  const productUuid = await resolveLiveShortcode(ctx.db, createdId, "product");
  if (productUuid && ctx.vendorId && safeProdUrl) {
    await recordProductEvidence(ctx.db, ctx.member, {
      vendorId: ctx.vendorId,
      productId: parseEntityId("product", productUuid),
      url: safeProdUrl,
      sku: createSpec.sku ?? null,
    });
  }
  return {
    ok: true,
    productShortcode: createdId,
    ...(attachedImageShortcode ? { attachedImageShortcode } : {}),
  };
}

async function applyLinkExpenseProductAction(
  ctx: ApplyRepairContext,
  action: Extract<BrowserRepairAction, { kind: "link_expense_product" }>,
): Promise<BrowserRepairActionOutcome> {
  const failOutcome = (detail: string): BrowserRepairActionOutcome => ({
    actionId: action.id,
    kind: action.kind,
    status: "failed",
    detail,
    decisionSource: ctx.decisionSource,
    ...(ctx.tier ? { tier: ctx.tier } : {}),
  });
  const targetExpense = ctx.expenseByShortcode.get(action.expenseShortcode);
  if (!ctx.purchaseRow || !targetExpense) {
    return failOutcome(
      `Expense ${action.expenseShortcode} not found on target Purchase.`,
    );
  }
  if (ctx.requireUnlinkedForAuto) {
    const [liveExp] = await repositoryQueries(ctx.db)
      .select({
        productId: expense.productId,
        productExpected: captureProductExpectedSql(),
      })
      .from(expense)
      .where(
        and(
          eq(expense.id, parseEntityId("expense", targetExpense.id)),
          eq(expense.purchaseId, ctx.purchaseRow.id),
          notDeleted(expense),
        ),
      )
      .for("update");
    if (!liveExp)
      return failOutcome("This expense is no longer on the target purchase.");
    if (!liveExp.productExpected)
      return failOutcome("This expense no longer calls for a Product link.");
    if (liveExp.productId !== null) {
      return failOutcome(
        `Expense ${action.expenseShortcode} is already linked to a Product; refusing automatic overwrite.`,
      );
    }
  }
  const allExpenses = [...ctx.expenseByShortcode.values()];
  const principalCount = allExpenses.filter(
    (e) => e.kind === expenseLineKindSchema.enum.principal,
  ).length;
  const hasSeparateCharges = allExpenses.some(
    (e) => e.kind !== expenseLineKindSchema.enum.principal,
  );
  const landedCostAttribution = Boolean(
    principalCount === 1 &&
    !hasSeparateCharges &&
    ctx.purchaseRow.statedTotal !== null &&
    targetExpense.amountMinor !== null &&
    Number(targetExpense.amountMinor) === Number(ctx.purchaseRow.statedTotal),
  );

  let productShortcode = action.existingProductShortcode;
  let createdProductShortcode: string | undefined;
  let attachedImageShortcode: ImageShortcode | undefined;

  if (productShortcode) {
    const liveProductId = await resolveLiveShortcode(
      ctx.db,
      productShortcode,
      "product",
    );
    if (!liveProductId) {
      return failOutcome(`Existing Product ${productShortcode} was not found.`);
    }
    if (ctx.requireUnlinkedForAuto) {
      const stillUniqueExact = await isVerifiedUniqueProductMatch(
        ctx.db,
        ctx.member,
        {
          expenseTitle: targetExpense.name,
          existingShortcode: productShortcode,
          vendorId: ctx.vendorId,
          principalCount,
          evidence: action.evidenceIdentifiers,
          observedEvidence: ctx.observedEvidence,
        },
      );
      if (!stillUniqueExact) {
        return failOutcome(
          `Existing Product ${productShortcode} is no longer a verified unique match for ${action.expenseShortcode}; refusing automatic link.`,
        );
      }
    }
  } else if (action.createProduct) {
    if (ctx.requireUnlinkedForAuto) {
      if (
        !ctx.observedEvidence ||
        (await classifyCreateProductTier(
          ctx.db,
          targetExpense.name,
          principalCount,
          action.createProduct,
          ctx.vendorId,
          ctx.vendorSlug,
          ctx.observedEvidence,
        )) !== 2
      ) {
        return failOutcome(
          `New Product "${action.createProduct.name}" lacks verified Run observation evidence or conflicts with the catalog; refusing automatic creation.`,
        );
      }
    }
    const created = await createProductForLinkAction(ctx, action.createProduct);
    if (!created.ok) return failOutcome(created.detail);
    productShortcode = created.productShortcode;
    createdProductShortcode = created.productShortcode;
    attachedImageShortcode = created.attachedImageShortcode;
  }
  if (!productShortcode) {
    return failOutcome("No target Product specified.");
  }
  const linkedProductUuid = await resolveLiveShortcode(
    ctx.db,
    productShortcode,
    "product",
  );
  // Capture live prior productId, shortcode, and productQuantity right before
  // writing, and re-enforce the unlinked guard for automatic Tier 2 writes.
  const [liveExpBeforeWrite] = await repositoryQueries(ctx.db)
    .select({
      productId: expense.productId,
      productQuantity: expense.productQuantity,
      productExpected: captureProductExpectedSql(),
    })
    .from(expense)
    .where(
      and(
        eq(expense.id, parseEntityId("expense", targetExpense.id)),
        notDeleted(expense),
      ),
    )
    .limit(1);
  if (!liveExpBeforeWrite) {
    return failOutcome(
      `Expense ${action.expenseShortcode} was deleted before linking.`,
    );
  }
  if (
    ctx.requireUnlinkedForAuto &&
    (!liveExpBeforeWrite.productExpected ||
      liveExpBeforeWrite.productId !== null)
  ) {
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      `Expense ${action.expenseShortcode} is no longer eligible for automatic linking.`,
    );
  }
  const prevProductId = liveExpBeforeWrite.productId;
  const prevProductQuantity = liveExpBeforeWrite.productQuantity ?? null;
  let prevProductShortcode: string | null = null;
  if (prevProductId) {
    const [prevProd] = await repositoryQueries(ctx.db)
      .select({ shortcode: product.shortcode })
      .from(product)
      .where(eq(product.id, prevProductId))
      .limit(1);
    prevProductShortcode = prevProd?.shortcode ?? null;
  }
  await executeEntity(
    ctx.kernelCtx,
    entityBrowserMutationCommandSchema.parse({
      action: "update",
      entity: "expense",
      id: action.expenseShortcode,
      data: { productId: productShortcode },
    }),
  );
  // Read final post-link expense productQuantity and created Product updatedAt
  // AFTER executeEntity so linking's touch to Product.updatedAt is included.
  const [liveExpAfterWrite] = await repositoryQueries(ctx.db)
    .select({ productQuantity: expense.productQuantity })
    .from(expense)
    .where(eq(expense.id, parseEntityId("expense", targetExpense.id)))
    .limit(1);
  let createdProductUpdatedAt: string | undefined;
  if (createdProductShortcode && linkedProductUuid) {
    const [createdProdRow] = await repositoryQueries(ctx.db)
      .select({ updatedAt: product.updatedAt })
      .from(product)
      .where(eq(product.id, parseEntityId("product", linkedProductUuid)))
      .limit(1);
    createdProductUpdatedAt = createdProdRow?.updatedAt.toISOString();
  }
  targetExpense.productId = linkedProductUuid
    ? parseEntityId("product", linkedProductUuid)
    : null;
  ctx.allowedProductShortcodes.add(productShortcode);
  const undo: BrowserRepairUndoRecord = {
    reversible: true,
    kind: "link_expense_product",
    purchaseShortcode: ctx.purchaseRow.shortcode,
    expenseShortcode: action.expenseShortcode,
    productShortcode,
    ...(createdProductShortcode ? { createdProductShortcode } : {}),
    ...(createdProductUpdatedAt ? { createdProductUpdatedAt } : {}),
    ...(attachedImageShortcode
      ? await coverReceipt(ctx.db, productShortcode, attachedImageShortcode)
      : {}),
    before: {
      productId: prevProductId ?? null,
      productShortcode: prevProductShortcode,
      productQuantity: prevProductQuantity,
    },
    after: {
      productId: linkedProductUuid ?? null,
      productQuantity: liveExpAfterWrite?.productQuantity ?? null,
    },
  };
  return {
    actionId: action.id,
    kind: action.kind,
    status: "applied",
    detail: createdProductShortcode
      ? `Created ${productShortcode} and linked ${action.expenseShortcode}${landedCostAttribution ? " (landed-cost attribution)" : ""}.`
      : `Linked ${action.expenseShortcode} to ${productShortcode}${landedCostAttribution ? " (landed-cost attribution)" : ""}.`,
    entityShortcode: productShortcode,
    decisionSource: ctx.decisionSource,
    ...(ctx.tier ? { tier: ctx.tier } : {}),
    ...(landedCostAttribution ? { landedCostAttribution: true } : {}),
    undo,
  };
}

// Recheck after locking the Product. The purchase's Expense rows are already locked.
function checkAutomaticPackage(
  ctx: ApplyRepairContext,
  item: { id: ProductId; name: string },
) {
  if (
    ctx.decisionSource === "auto" &&
    linkedPackageConflict(ctx.expenseByShortcode.values(), item)
  )
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      "The order line and Product list different package sizes. Review the link first.",
    );
}

async function applyUpdateProductMetadataAction(
  ctx: ApplyRepairContext,
  action: Extract<BrowserRepairAction, { kind: "update_product_metadata" }>,
): Promise<BrowserRepairActionOutcome> {
  if (!ctx.allowedProductShortcodes.has(action.productShortcode)) {
    return {
      actionId: action.id,
      kind: action.kind,
      status: "failed",
      detail: `Product ${action.productShortcode} is outside this investigation's target scope.`,
      decisionSource: ctx.decisionSource,
      ...(ctx.tier ? { tier: ctx.tier } : {}),
    };
  }
  const productUuid = await resolveLiveShortcode(
    ctx.db,
    action.productShortcode,
    "product",
  );
  if (!productUuid) {
    return {
      actionId: action.id,
      kind: action.kind,
      status: "failed",
      detail: `Product ${action.productShortcode} was not found.`,
      decisionSource: ctx.decisionSource,
      ...(ctx.tier ? { tier: ctx.tier } : {}),
    };
  }
  const [existingProduct] = await repositoryQueries(ctx.db)
    .select({
      id: product.id,
      name: product.name,
      brandId: product.brandId,
      notes: product.notes,
    })
    .from(product)
    .where(eq(product.id, parseEntityId("product", productUuid)))
    .for("no key update")
    .limit(1);
  if (existingProduct) checkAutomaticPackage(ctx, existingProduct);
  const patch: Record<string, unknown> = {};
  if (action.name) {
    if (ctx.requireUnlinkedForAuto) {
      return {
        actionId: action.id,
        kind: action.kind,
        status: "failed",
        detail: `Product ${action.productShortcode} rename requires member review; refusing automatic overwrite.`,
        decisionSource: ctx.decisionSource,
        ...(ctx.tier ? { tier: ctx.tier } : {}),
      };
    }
    patch.name = action.name;
  }
  const resolvedBrandCode = await resolveProductBrandName(
    ctx.db,
    action.brand,
    { existingOnly: ctx.requireUnlinkedForAuto },
  );
  if (resolvedBrandCode) {
    if (ctx.requireUnlinkedForAuto && existingProduct?.brandId) {
      return {
        actionId: action.id,
        kind: action.kind,
        status: "failed",
        detail: `Product ${action.productShortcode} already has a brand; refusing automatic overwrite.`,
        decisionSource: ctx.decisionSource,
        ...(ctx.tier ? { tier: ctx.tier } : {}),
      };
    }
    patch.brandId = resolvedBrandCode;
  }
  if (action.notes) {
    const existing = existingProduct?.notes?.trim() ?? "";
    patch.notes = existing ? `${existing}\n\n${action.notes}` : action.notes;
  }
  if (Object.keys(patch).length === 0) {
    return {
      actionId: action.id,
      kind: action.kind,
      status: "skipped",
      detail: "No valid writable Product fields to update.",
      decisionSource: ctx.decisionSource,
      ...(ctx.tier ? { tier: ctx.tier } : {}),
    };
  }
  await executeEntity(
    ctx.kernelCtx,
    entityBrowserMutationCommandSchema.parse({
      action: "update",
      entity: "product",
      id: action.productShortcode,
      data: patch,
    }),
  );
  const [afterProduct] = await repositoryQueries(ctx.db)
    .select({
      name: product.name,
      brandId: product.brandId,
      notes: product.notes,
    })
    .from(product)
    .where(eq(product.id, parseEntityId("product", productUuid)))
    .limit(1);
  const undo: BrowserRepairUndoRecord = {
    reversible: true,
    kind: "update_product_metadata",
    productShortcode: action.productShortcode,
    before: {
      name: existingProduct?.name ?? null,
      brandId: existingProduct?.brandId ?? null,
      notes: existingProduct?.notes ?? null,
    },
    after: {
      name: afterProduct?.name ?? null,
      brandId: afterProduct?.brandId ?? null,
      notes: afterProduct?.notes ?? null,
    },
  };
  return {
    actionId: action.id,
    kind: action.kind,
    status: "applied",
    detail: `Updated metadata on ${action.productShortcode}.`,
    entityShortcode: action.productShortcode,
    decisionSource: ctx.decisionSource,
    ...(ctx.tier ? { tier: ctx.tier } : {}),
    undo,
  };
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

async function applyUpdatePurchaseMetadataAction(
  ctx: ApplyRepairContext,
  action: Extract<BrowserRepairAction, { kind: "update_purchase_metadata" }>,
): Promise<BrowserRepairActionOutcome> {
  if (!ctx.purchaseRow || !ctx.purchaseId) {
    return {
      actionId: action.id,
      kind: action.kind,
      status: "failed",
      detail: "No target Purchase available for update_purchase_metadata.",
      decisionSource: ctx.decisionSource,
      ...(ctx.tier ? { tier: ctx.tier } : {}),
    };
  }
  const beforeOrderId = ctx.runningOrderId.value;
  const beforeNotes = ctx.runningNotes.value || null;
  let writtenOrderKey: string | undefined;
  let locatorWrite: Extract<
    OrderLocatorUpsertResult,
    { written: true }
  > | null = null;

  const patch: Record<string, unknown> = {};
  // The proposal names a missing value, not a previous number that the
  // member agreed to replace. Recheck under the purchase lock on every apply.
  const fillNumber =
    action.orderId && action.orderId !== beforeOrderId ? action.orderId : null;
  if (fillNumber) {
    if (beforeOrderId !== null)
      throw new Error(
        "This purchase already has a different order number. Review the current purchase.",
      );
    // Mail reconciliation has its own effects that this action cannot undo.
    await checkRepairMailEffects(
      ctx.db,
      ctx.member.ledgerPartyId,
      ctx.vendorId,
      [fillNumber],
    );
    patch.orderId = fillNumber;
    ctx.runningOrderId.value = fillNumber;
  }
  if (action.notes) {
    ctx.runningNotes.value = ctx.runningNotes.value
      ? `${ctx.runningNotes.value}\n\n${action.notes}`
      : action.notes;
    patch.notes = ctx.runningNotes.value;
  }
  let changed = false;
  if (Object.keys(patch).length > 0) {
    await executeEntity(
      ctx.kernelCtx,
      entityBrowserMutationCommandSchema.parse({
        action: "update",
        entity: "purchase",
        id: ctx.purchaseRow.shortcode,
        data: patch,
      }),
    );
    if (fillNumber)
      await checkRepairMailEffects(
        ctx.db,
        ctx.member.ledgerPartyId,
        ctx.vendorId,
        [fillNumber],
      );
    changed = true;
  }
  if (action.orderLocatorUrl && ctx.vendorId) {
    const parsed = parseVerifiedBrowserUrl(action.orderLocatorUrl);
    if (
      parsed &&
      isOriginAllowedForRun(parsed.hostname, ctx.allowedOrigins, ctx.settings)
    ) {
      const key = orderMemoryKey(ctx.runningOrderId.value ?? "");
      if (key) {
        const locResult = await upsertOrderLocatorForRepair(
          ctx.db,
          ctx.member,
          {
            vendorId: ctx.vendorId,
            orderKey: key,
            orderId: ctx.runningOrderId.value,
            purchaseId: ctx.purchaseId,
            detailUrl: parsed.toString(),
            requireMatchingLocator: ctx.requireUnlinkedForAuto,
          },
        );
        if (!locResult.written) {
          throw createAppError(
            "RUN_CONTROL_REFUSED",
            "The order locator changed. Review the purchase and URL before replacing it.",
          );
        }
        writtenOrderKey = key;
        locatorWrite = locResult;
        changed = true;
      }
    }
  }
  if (!changed) {
    return {
      actionId: action.id,
      kind: action.kind,
      status: "skipped",
      detail: "No valid writable metadata fields to update.",
      decisionSource: ctx.decisionSource,
      ...(ctx.tier ? { tier: ctx.tier } : {}),
    };
  }
  const undo: BrowserRepairUndoRecord = {
    reversible: true,
    kind: "update_purchase_metadata",
    purchaseShortcode: ctx.purchaseRow.shortcode,
    ...(ctx.vendorId ? { vendorId: ctx.vendorId } : {}),
    ...(writtenOrderKey ? { orderKey: writtenOrderKey } : {}),
    before: {
      orderId: beforeOrderId,
      notes: beforeNotes,
      ...(locatorWrite
        ? {
            locatorDetailUrl: locatorWrite.before.detailUrl,
            locatorVerifiedAt: locatorWrite.before.verifiedAt,
            locatorPurchaseId: locatorWrite.before.purchaseId,
            locatorOrderId: locatorWrite.before.orderId,
            locatorExisted: locatorWrite.before.existed,
          }
        : {}),
    },
    after: {
      orderId: ctx.runningOrderId.value,
      notes: ctx.runningNotes.value || null,
      ...(locatorWrite
        ? {
            locatorDetailUrl: locatorWrite.after.detailUrl,
            locatorVerifiedAt: locatorWrite.after.verifiedAt,
            locatorPurchaseId: locatorWrite.after.purchaseId,
            locatorOrderId: locatorWrite.after.orderId,
          }
        : {}),
    },
  };
  return {
    actionId: action.id,
    kind: action.kind,
    status: "applied",
    detail: `Updated metadata on ${ctx.purchaseRow.shortcode}.`,
    entityShortcode: ctx.purchaseRow.shortcode,
    decisionSource: ctx.decisionSource,
    ...(ctx.tier ? { tier: ctx.tier } : {}),
    undo,
  };
}

async function applyRecordBrowserEvidenceAction(
  ctx: ApplyRepairContext,
  action: Extract<BrowserRepairAction, { kind: "record_browser_evidence" }>,
): Promise<BrowserRepairActionOutcome> {
  let recorded = 0;
  let writtenOrderKey: string | undefined;
  let locatorWrite: Extract<
    OrderLocatorUpsertResult,
    { written: true }
  > | null = null;
  if (ctx.vendorId && ctx.purchaseId && action.detailUrl) {
    const parsed = parseVerifiedBrowserUrl(action.detailUrl);
    if (
      parsed &&
      isOriginAllowedForRun(parsed.hostname, ctx.allowedOrigins, ctx.settings)
    ) {
      const key = orderMemoryKey(ctx.runningOrderId.value ?? "");
      if (key) {
        const locResult = await upsertOrderLocatorForRepair(
          ctx.db,
          ctx.member,
          {
            vendorId: ctx.vendorId,
            orderKey: key,
            orderId: ctx.runningOrderId.value,
            purchaseId: ctx.purchaseId,
            detailUrl: parsed.toString(),
            requireMatchingLocator: ctx.requireUnlinkedForAuto,
          },
        );
        if (!locResult.written) {
          throw createAppError(
            "RUN_CONTROL_REFUSED",
            "The order locator changed. Review the purchase and URL before replacing it.",
          );
        }
        writtenOrderKey = key;
        locatorWrite = locResult;
        recorded += 1;
      }
    }
  }
  const writtenProductEvidence: NonNullable<
    BrowserRepairUndoRecord["productEvidence"]
  > = [];
  if (ctx.vendorId && action.productEvidence?.length) {
    for (const ev of action.productEvidence) {
      if (!ctx.allowedProductShortcodes.has(ev.productShortcode)) continue;
      const parsed = parseVerifiedBrowserUrl(ev.url);
      if (
        !parsed ||
        !isOriginAllowedForRun(
          parsed.hostname,
          ctx.allowedOrigins,
          ctx.settings,
        )
      )
        continue;
      const [current] = await repositoryQueries(ctx.db)
        .select({ id: product.id, name: product.name })
        .from(product)
        .where(
          and(eq(product.shortcode, ev.productShortcode), notDeleted(product)),
        )
        .for("share");
      if (
        ctx.decisionSource === "auto" &&
        !supportsProductLocator(
          ctx.observedEvidence?.pages ?? [],
          current?.name,
          ev,
        )
      )
        throw createAppError(
          "RUN_CONTROL_REFUSED",
          "The listing no longer identifies this Product.",
        );
      if (!current) continue;
      checkAutomaticPackage(ctx, current);
      const normalizedUrl = verifiedPageUrl(parsed.toString());
      if (!normalizedUrl) continue;
      const inserted = await recordProductEvidence(ctx.db, ctx.member, {
        vendorId: ctx.vendorId,
        productId: current.id,
        url: normalizedUrl,
        sku: ev.sku ?? null,
      });
      if (inserted) {
        writtenProductEvidence.push({
          productId: current.id,
          url: normalizedUrl,
          sku: ev.sku ?? null,
        });
        recorded += 1;
      }
    }
  }
  const undo: BrowserRepairUndoRecord | undefined =
    recorded > 0 &&
    ctx.vendorId &&
    (writtenOrderKey || writtenProductEvidence.length > 0)
      ? {
          reversible: true,
          kind: "record_browser_evidence",
          ...(ctx.purchaseRow
            ? { purchaseShortcode: ctx.purchaseRow.shortcode }
            : {}),
          vendorId: ctx.vendorId,
          ...(writtenOrderKey ? { orderKey: writtenOrderKey } : {}),
          ...(writtenProductEvidence.length > 0
            ? { productEvidence: writtenProductEvidence }
            : {}),
          ...(locatorWrite
            ? {
                before: {
                  locatorDetailUrl: locatorWrite.before.detailUrl,
                  locatorVerifiedAt: locatorWrite.before.verifiedAt,
                  locatorPurchaseId: locatorWrite.before.purchaseId,
                  locatorOrderId: locatorWrite.before.orderId,
                  locatorExisted: locatorWrite.before.existed,
                },
                after: {
                  locatorDetailUrl: locatorWrite.after.detailUrl,
                  locatorVerifiedAt: locatorWrite.after.verifiedAt,
                  locatorPurchaseId: locatorWrite.after.purchaseId,
                  locatorOrderId: locatorWrite.after.orderId,
                },
              }
            : {}),
        }
      : undefined;
  return {
    actionId: action.id,
    kind: action.kind,
    status: recorded > 0 ? "applied" : "skipped",
    detail:
      recorded > 0
        ? `Recorded ${recorded} browser evidence locator${recorded === 1 ? "" : "s"}.`
        : "No new browser evidence locators to record.",
    ...(ctx.purchaseRow ? { entityShortcode: ctx.purchaseRow.shortcode } : {}),
    decisionSource: ctx.decisionSource,
    ...(ctx.tier ? { tier: ctx.tier } : {}),
    ...(undo ? { undo } : {}),
  };
}

async function applySingleRepairAction(
  ctx: ApplyRepairContext,
  action: BrowserRepairAction,
): Promise<BrowserRepairActionOutcome> {
  if (
    ctx.decisionSource === "auto" &&
    (action.kind === "record_browser_evidence" ||
      action.kind === "update_purchase_metadata") &&
    !(await supportsAutomaticOrderRepair(
      ctx.db,
      ctx.member,
      action,
      ctx.purchaseRow ?? undefined,
      ctx.observedEvidence?.observations ?? [],
      true,
    ))
  )
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      "The observed order no longer matches this purchase.",
    );
  // An approval given before the member undid this order does not cover it.
  if (
    ctx.decisionSource === "member" &&
    ctx.purchaseRow &&
    ((action.kind === "update_purchase_metadata" &&
      (action.orderId || action.orderLocatorUrl)) ||
      (action.kind === "record_browser_evidence" && action.detailUrl)) &&
    (await isOrderTakenBack(
      ctx.db,
      ctx.purchaseRow,
      ctx.runningOrderId.value ??
        (action.kind === "update_purchase_metadata" ? action.orderId : null),
      ctx.approvedAt,
    ))
  )
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      "This order was undone after the approval. Review it again.",
    );
  if (action.kind === "attach_parcel_line") {
    if (
      ctx.decisionSource !== "member" ||
      ctx.purchaseRow?.shortcode !== action.purchaseShortcode
    )
      throw createAppError(
        "RUN_CONTROL_REFUSED",
        "Parcel corrections require a member decision on this purchase.",
      );
    const {
      purchaseShortcode,
      shipmentShortcode,
      expenseShortcode,
      productShortcode,
      quantity,
      trackingNumber,
    } = action;
    const parcel = {
      purchaseShortcode,
      shipmentShortcode,
      expenseShortcode,
      productShortcode,
      quantity,
      trackingNumber,
    };
    const revision = await applyReviewedParcelLine(ctx.db, ctx.actor, parcel);
    return {
      actionId: action.id,
      kind: action.kind,
      status: "applied",
      detail: "Verified the parcel contents.",
      decisionSource: "member",
      entityShortcode: shipmentShortcode,
      undo: {
        reversible: true,
        kind: action.kind,
        parcel: { ...parcel, revision },
      },
    };
  }
  if (action.kind === "link_expense_product") {
    return applyLinkExpenseProductAction(ctx, action);
  }
  if (action.kind === "attach_product_cover") {
    if (!ctx.allowedProductShortcodes.has(action.productShortcode)) {
      return {
        actionId: action.id,
        kind: action.kind,
        status: "failed",
        detail: `Product ${action.productShortcode} is outside this investigation's target scope.`,
        decisionSource: ctx.decisionSource,
        ...(ctx.tier ? { tier: ctx.tier } : {}),
      };
    }
    const parsedKey = imageShortcode.safeParse(action.stagedMediaKey);
    if (!parsedKey.success) {
      return {
        actionId: action.id,
        kind: action.kind,
        status: "failed",
        detail: "Invalid staged image key.",
        decisionSource: ctx.decisionSource,
        ...(ctx.tier ? { tier: ctx.tier } : {}),
      };
    }
    if (ctx.requireUnlinkedForAuto) {
      const prodUuid = await resolveLiveShortcode(
        ctx.db,
        action.productShortcode,
        "product",
      );
      if (!prodUuid) {
        return {
          actionId: action.id,
          kind: action.kind,
          status: "failed",
          detail: `Product ${action.productShortcode} was not found.`,
          decisionSource: ctx.decisionSource,
          ...(ctx.tier ? { tier: ctx.tier } : {}),
        };
      }
      const [lockedProd] = await repositoryQueries(ctx.db)
        .select({ id: product.id, name: product.name })
        .from(product)
        .where(
          and(
            eq(product.id, parseEntityId("product", prodUuid)),
            notDeleted(product),
          ),
        )
        .for("no key update")
        .limit(1);
      if (!lockedProd) {
        return {
          actionId: action.id,
          kind: action.kind,
          status: "failed",
          detail: `Product ${action.productShortcode} was not found.`,
          decisionSource: ctx.decisionSource,
          ...(ctx.tier ? { tier: ctx.tier } : {}),
        };
      }
      checkAutomaticPackage(ctx, lockedProd);
      // Query displayable cover existence in a separate statement AFTER
      // acquiring the Product lock so any concurrent attachment committed
      // while waiting is visible under Read Committed isolation.
      const [coverState] = await repositoryQueries(ctx.db)
        .select({
          hasImage: productHasDisplayableImageSql(sql.raw('"Product"."id"')),
        })
        .from(product)
        .where(eq(product.id, lockedProd.id))
        .limit(1);
      if (coverState?.hasImage) {
        return {
          actionId: action.id,
          kind: action.kind,
          status: "failed",
          detail: `Product ${action.productShortcode} already has a cover image; refusing automatic attach.`,
          decisionSource: ctx.decisionSource,
          ...(ctx.tier ? { tier: ctx.tier } : {}),
        };
      }
    }
    const attachedImageId = await attachPreboundImageInTx(
      ctx.db,
      ctx.member,
      ctx.preboundImages,
      ctx.actor,
      action.productShortcode,
      parsedKey.data,
    );
    return {
      actionId: action.id,
      kind: action.kind,
      status: attachedImageId ? "applied" : "failed",
      detail: attachedImageId
        ? `Attached cover photo to ${action.productShortcode}.`
        : "Staged photo failed digest verification or is unavailable.",
      entityShortcode: action.productShortcode,
      decisionSource: ctx.decisionSource,
      ...(ctx.tier ? { tier: ctx.tier } : {}),
      ...(attachedImageId
        ? {
            undo: {
              reversible: true,
              kind: "attach_product_cover" as const,
              productShortcode: action.productShortcode,
              ...(await coverReceipt(
                ctx.db,
                action.productShortcode,
                attachedImageId,
              )),
            },
          }
        : {}),
    };
  }
  if (action.kind === "update_product_metadata") {
    return applyUpdateProductMetadataAction(ctx, action);
  }
  if (action.kind === "update_purchase_metadata") {
    return applyUpdatePurchaseMetadataAction(ctx, action);
  }
  if (action.kind === "record_browser_evidence") {
    return applyRecordBrowserEvidenceAction(ctx, action);
  }
  if (!ctx.purchaseRow) {
    return {
      actionId: action.id,
      kind: action.kind,
      status: "failed",
      detail: "No target Purchase available for note_financial_discrepancy.",
      decisionSource: ctx.decisionSource,
      ...(ctx.tier ? { tier: ctx.tier } : {}),
    };
  }
  const beforeNotes = ctx.runningNotes.value || null;
  const stamped = `[Browser investigation] ${action.note}`;
  ctx.runningNotes.value = ctx.runningNotes.value
    ? `${ctx.runningNotes.value}\n\n${stamped}`
    : stamped;
  await executeEntity(
    ctx.kernelCtx,
    entityBrowserMutationCommandSchema.parse({
      action: "update",
      entity: "purchase",
      id: ctx.purchaseRow.shortcode,
      data: { notes: ctx.runningNotes.value },
    }),
  );
  return {
    actionId: action.id,
    kind: action.kind,
    status: "applied",
    detail: `Recorded discrepancy note on ${ctx.purchaseRow.shortcode}.`,
    entityShortcode: ctx.purchaseRow.shortcode,
    decisionSource: ctx.decisionSource,
    ...(ctx.tier ? { tier: ctx.tier } : {}),
    undo: {
      reversible: true,
      kind: "note_financial_discrepancy",
      purchaseShortcode: ctx.purchaseRow.shortcode,
      before: { notes: beforeNotes },
      after: { notes: ctx.runningNotes.value },
    },
  };
}

type PurchaseApplyState = {
  purchaseId: PurchaseId;
  purchaseRow: {
    id: PurchaseId;
    shortcode: string;
    vendorId: typeof purchase.$inferSelect.vendorId | null;
    vendorSlug: string | null;
    orderId: string | null;
    notes: string | null;
    statedTotal: bigint | number | null;
  };
  expenseByShortcode: Map<string, ApplyExpenseRow>;
  allowedProductShortcodes: Set<string>;
  runningNotes: { value: string };
  runningOrderId: { value: string | null };
};

async function loadPurchaseApplyStateInTx(
  db: Database,
  member: CaptureMember,
  codeOrId:
    | { id: PurchaseId }
    | {
        shortcode: string;
        vendorId: typeof vendor.$inferSelect.id;
        vendorAccountId: VendorAccountId;
        reconciliation?: AccountReconciliationRequest;
      },
): Promise<PurchaseApplyState | null> {
  const q = repositoryQueries(db);
  const [pRow] = await q
    .select({
      id: purchase.id,
      shortcode: purchase.shortcode,
      vendorId: purchase.vendorId,
      orderId: purchase.orderId,
      notes: purchase.notes,
      statedTotal: purchase.statedTotal,
    })
    .from(purchase)
    .where(
      "id" in codeOrId
        ? and(
            eq(purchase.id, codeOrId.id),
            memberOwnsPurchase(member),
            notDeleted(purchase),
          )
        : and(
            eq(purchase.shortcode, codeOrId.shortcode),
            eq(purchase.vendorAccountId, codeOrId.vendorAccountId),
            purchaseWindow(codeOrId.reconciliation),
            eq(purchase.vendorId, codeOrId.vendorId),
            memberOwnsPurchase(member),
            notDeleted(purchase),
          ),
    )
    .for("no key update")
    .limit(1);
  if (!pRow) return null;
  const [vendorRow, expRows] = await Promise.all([
    pRow.vendorId
      ? q
          .select({ name: vendor.name })
          .from(vendor)
          .where(and(eq(vendor.id, pRow.vendorId), notDeleted(vendor)))
          .limit(1)
          .then((r) => r[0] ?? null)
      : Promise.resolve(null),
    q
      .select({
        id: expense.id,
        shortcode: expense.shortcode,
        name: expense.name,
        productId: expense.productId,
        kind: expense.lineKind,
        amountMinor: expense.cost,
      })
      .from(expense)
      .where(and(eq(expense.purchaseId, pRow.id), notDeleted(expense)))
      .orderBy(asc(expense.id))
      .for("no key update"),
  ]);
  const expMap = new Map(expRows.map((e) => [e.shortcode, e]));
  const linkedProdIds = [
    ...new Set(
      expRows
        .map((e) => e.productId)
        .filter((id): id is NonNullable<typeof id> => Boolean(id)),
    ),
  ];
  const allowedProds = new Set<string>();
  if (linkedProdIds.length > 0) {
    const linkedProds = await q
      .select({ shortcode: product.shortcode })
      .from(product)
      .where(and(inArray(product.id, linkedProdIds), notDeleted(product)));
    for (const p of linkedProds) allowedProds.add(p.shortcode);
  }
  return {
    purchaseId: pRow.id,
    purchaseRow: {
      ...pRow,
      vendorSlug: vendorSourceSlug(vendorRow?.name),
    },
    expenseByShortcode: expMap,
    allowedProductShortcodes: allowedProds,
    runningNotes: { value: pRow.notes ?? "" },
    runningOrderId: { value: pRow.orderId ?? null },
  };
}

async function loadApplyTargetStatesInTx(
  txDb: Database,
  member: CaptureMember,
  runInput: PurchaseRepairRunInput,
  actions: readonly BrowserRepairAction[],
  approvedIds: readonly string[],
): Promise<{
  purchaseStates: Map<string, PurchaseApplyState>;
  productOnlyAllowed: Set<string> | null;
  productOnlyVendorId: typeof purchase.$inferSelect.vendorId | null;
}> {
  const purchaseStates = new Map<string, PurchaseApplyState>();
  if (runInput.targetKind === "product") {
    const targetProductId = parseEntityId("product", runInput.productId);
    const [prodRow] = await repositoryQueries(txDb)
      .select({ id: product.id, shortcode: product.shortcode })
      .from(product)
      .where(and(eq(product.id, targetProductId), notDeleted(product)))
      .for("no key update")
      .limit(1);
    if (!prodRow) {
      throw createAppError(
        "PRODUCT_NOT_FOUND",
        "Target Product no longer exists.",
      );
    }
    return {
      purchaseStates,
      productOnlyAllowed: new Set([prodRow.shortcode]),
      productOnlyVendorId: runInput.vendorId
        ? parseEntityId("vendor", runInput.vendorId)
        : null,
    };
  }
  if (runInput.targetKind === "vendor_account") {
    const vendorId = parseEntityId("vendor", runInput.vendorId);
    const vendorAccountId = parseEntityId(
      "vendorAccount",
      runInput.vendorAccountId,
    );
    const approvedSetPre = new Set(approvedIds);
    const codes = new Set<string>();
    for (const action of actions) {
      if (approvedSetPre.has(action.id) && action.purchaseShortcode) {
        codes.add(action.purchaseShortcode);
      }
    }
    // Lock purchases in deterministic shortcode order to prevent deadlocks
    // across concurrent multi-purchase proposals.
    for (const code of [...codes].sort()) {
      const state = await loadPurchaseApplyStateInTx(txDb, member, {
        shortcode: code,
        vendorId,
        vendorAccountId,
        reconciliation: runInput.reconciliation,
      });
      if (state) purchaseStates.set(code, state);
    }
    return {
      purchaseStates,
      productOnlyAllowed: null,
      productOnlyVendorId: null,
    };
  }
  const state = await loadPurchaseApplyStateInTx(txDb, member, {
    id: parseEntityId("purchase", runInput.purchaseId),
  });
  if (!state) {
    throw createAppError(
      "PURCHASE_NOT_FOUND",
      "Target Purchase no longer exists.",
    );
  }
  purchaseStates.set(state.purchaseRow.shortcode, state);
  return {
    purchaseStates,
    productOnlyAllowed: null,
    productOnlyVendorId: null,
  };
}

async function verifyUnchangedMonetaryInTx(
  txDb: Database,
  preMonetary: ReadonlyMap<
    PurchaseId,
    {
      statedTotal: bigint | number | null;
      expenseCosts: ReadonlyMap<string, bigint | number | null>;
    }
  >,
) {
  if (preMonetary.size === 0) return;
  const q = repositoryQueries(txDb);
  const pIds = [...preMonetary.keys()];
  const [postPurchases, postExpenses] = await Promise.all([
    q
      .select({ id: purchase.id, statedTotal: purchase.statedTotal })
      .from(purchase)
      .where(and(inArray(purchase.id, pIds), notDeleted(purchase))),
    q
      .select({
        purchaseId: expense.purchaseId,
        shortcode: expense.shortcode,
        cost: expense.cost,
      })
      .from(expense)
      .where(and(inArray(expense.purchaseId, pIds), notDeleted(expense))),
  ]);
  if (postPurchases.length !== preMonetary.size) {
    throw createAppError(
      "OPERATION_KIND_UNSUPPORTED",
      "Monetary readback mismatch: target Purchase count changed during repair; rolled back.",
    );
  }
  const postPurchaseById = new Map(postPurchases.map((p) => [p.id, p]));
  const postExpensesByPurchase = new Map<
    PurchaseId,
    Map<string, bigint | number | null>
  >();
  for (const e of postExpenses) {
    if (!e.purchaseId) continue;
    let map = postExpensesByPurchase.get(e.purchaseId);
    if (!map) {
      map = new Map();
      postExpensesByPurchase.set(e.purchaseId, map);
    }
    map.set(e.shortcode, e.cost);
  }
  for (const [pId, before] of preMonetary.entries()) {
    const postP = postPurchaseById.get(pId);
    if (!postP || String(postP.statedTotal) !== String(before.statedTotal)) {
      throw createAppError(
        "OPERATION_KIND_UNSUPPORTED",
        "Monetary readback mismatch on Purchase statedTotal; rolled back.",
      );
    }
    const postExpMap = postExpensesByPurchase.get(pId) ?? new Map();
    if (postExpMap.size !== before.expenseCosts.size) {
      throw createAppError(
        "OPERATION_KIND_UNSUPPORTED",
        "Monetary readback mismatch: Purchase expense rows changed during repair; rolled back.",
      );
    }
    for (const [expCode, beforeCost] of before.expenseCosts.entries()) {
      if (!postExpMap.has(expCode)) {
        throw createAppError(
          "OPERATION_KIND_UNSUPPORTED",
          `Monetary readback mismatch: ${expCode} disappeared during repair; rolled back.`,
        );
      }
      if (String(postExpMap.get(expCode)) !== String(beforeCost)) {
        throw createAppError(
          "OPERATION_KIND_UNSUPPORTED",
          `Monetary readback mismatch on ${expCode}; rolled back.`,
        );
      }
    }
  }
}

/**
 * Brand resolution and parcel writes need the exclusive money lock. Take it
 * before the Run, any other row or individual Product scope: a direct repair
 * write locks in that order, and a later action cannot upgrade a scoped lock
 * or extend it to a second Product.
 */
async function lockMoneyForActions(
  txDb: Database,
  actions: readonly BrowserRepairAction[],
  selectedActionIds: readonly string[],
) {
  if (
    actions.some(
      (action) =>
        action.kind !== "record_browser_evidence" &&
        selectedActionIds.includes(action.id),
    )
  )
    await repositoryAcquireExclusiveMoneyLock(txDb);
}

async function executeProposalActionsInTx(opts: {
  txDb: Database;
  runId: RunId;
  member: CaptureMember;
  runInput: PurchaseRepairRunInput;
  actions: readonly BrowserRepairAction[];
  selectedActionIds: readonly string[];
  preboundImages: Map<string, PreboundStagedImage>;
  settings: Awaited<ReturnType<typeof readMemberSettings>>;
  decisionSource: "auto" | "member";
  approvedAt?: Date | null;
  tierByActionId?: ReadonlyMap<string, 1 | 2 | 3 | 4>;
  requireUnlinkedForAuto: boolean;
  parcelObservations?: readonly BrowserCommandObservation[];
  observedEvidence?: RunObservedEvidence;
  priorOutcomes?: readonly BrowserRepairActionOutcome[];
  autoApprovedActionIds?: string[];
  pendingReviewActionIds?: string[];
}): Promise<BrowserRepairApplySummary> {
  const {
    txDb,
    runId,
    member,
    runInput,
    actions,
    selectedActionIds,
    preboundImages,
    settings,
    decisionSource,
    approvedAt,
    tierByActionId,
    requireUnlinkedForAuto,
    observedEvidence,
    priorOutcomes,
    autoApprovedActionIds,
    pendingReviewActionIds,
  } = opts;

  const { purchaseStates, productOnlyAllowed, productOnlyVendorId } =
    await loadApplyTargetStatesInTx(
      txDb,
      member,
      runInput,
      actions,
      selectedActionIds,
    );

  // Snapshot pre-write monetary totals for deterministic post-write readback!
  const preMonetary = new Map<
    PurchaseId,
    {
      statedTotal: bigint | number | null;
      expenseCosts: Map<string, bigint | number | null>;
    }
  >();
  for (const state of purchaseStates.values()) {
    preMonetary.set(state.purchaseId, {
      statedTotal: state.purchaseRow.statedTotal,
      expenseCosts: new Map(
        [...state.expenseByShortcode.values()].map((e) => [
          e.shortcode,
          e.amountMinor,
        ]),
      ),
    });
  }

  let productOnlyVendorSlug: string | null = null;
  if (productOnlyVendorId) {
    const [v] = await repositoryQueries(txDb)
      .select({ name: vendor.name })
      .from(vendor)
      .where(and(eq(vendor.id, productOnlyVendorId), notDeleted(vendor)))
      .limit(1);
    productOnlyVendorSlug = vendorSourceSlug(v?.name);
  }

  const actor = buildActorContext(member.userId, "api", {
    runId,
    writeSource: decisionSource === "auto" ? "pi_repair" : "approved_repair",
  });
  const selectedSet = new Set(selectedActionIds);
  const priorByActionId = new Map(
    (priorOutcomes ?? []).map((o) => [o.actionId, o]),
  );
  const outcomes: BrowserRepairActionOutcome[] = [];
  let nextAppliedOrder =
    (priorOutcomes ?? []).reduce(
      (max, o, idx) =>
        o.status === "applied" || o.status === "undone"
          ? Math.max(max, o.appliedOrder ?? idx)
          : max,
      -1,
    ) + 1;

  for (const action of actions) {
    const prior = priorByActionId.get(action.id);
    if (prior && (prior.status === "applied" || !selectedSet.has(action.id))) {
      outcomes.push(prior);
      continue;
    }
    if (!selectedSet.has(action.id)) {
      if (decisionSource === "member") {
        outcomes.push({
          actionId: action.id,
          kind: action.kind,
          status: "skipped",
          detail: "Not selected by member.",
          decisionSource: "member",
        });
      }
      continue;
    }
    const targetPurchaseState =
      runInput.targetKind === "product"
        ? null
        : runInput.targetKind === "vendor_account"
          ? action.purchaseShortcode
            ? (purchaseStates.get(action.purchaseShortcode) ?? null)
            : null
          : (purchaseStates.get(runInput.purchaseShortcode) ?? null);
    if (runInput.targetKind !== "product" && !targetPurchaseState) {
      outcomes.push({
        actionId: action.id,
        kind: action.kind,
        status: "failed",
        detail: `Target Purchase ${action.purchaseShortcode ?? ""} no longer exists or is outside this account.`,
        decisionSource,
        ...(tierByActionId?.get(action.id)
          ? { tier: tierByActionId.get(action.id) }
          : {}),
      });
      continue;
    }
    const runningNotes = targetPurchaseState?.runningNotes ?? { value: "" };
    const runningOrderId = targetPurchaseState?.runningOrderId ?? {
      value: null,
    };
    const allowedProductShortcodes =
      targetPurchaseState?.allowedProductShortcodes ??
      productOnlyAllowed ??
      new Set<string>();
    const notesSnapshot = runningNotes.value;
    const orderIdSnapshot = runningOrderId.value;
    const productsSnapshot = new Set(allowedProductShortcodes);
    const preboundSnapshot = new Map(
      [...preboundImages.entries()].map(([k, v]) => [
        k,
        { linked: v.linked, reused: v.reused },
      ]),
    );
    try {
      const outcome = await withTransaction(txDb, async (sp) => {
        // Approval signs the excerpt, not its boundaries on the observed
        // page. A clipped legacy quote fails just this action on replay.
        if (action.kind === "attach_parcel_line")
          requireParcelQuote(
            action,
            opts.parcelObservations ?? [],
            runInput.allowedOrigins,
            settings,
          );
        const spDb = databaseForTransaction(sp);
        const spCtx: ApplyRepairContext = {
          db: spDb,
          member,
          actor,
          kernelCtx: {
            ...buildCrudServices(spDb),
            db: spDb,
            actorContext: actor,
          },
          preboundImages,
          allowedOrigins: runInput.allowedOrigins,
          settings,
          purchaseId: targetPurchaseState?.purchaseId ?? null,
          purchaseRow: targetPurchaseState?.purchaseRow ?? null,
          vendorId:
            targetPurchaseState?.purchaseRow.vendorId ?? productOnlyVendorId,
          vendorSlug:
            targetPurchaseState?.purchaseRow.vendorSlug ??
            productOnlyVendorSlug,
          expenseByShortcode:
            targetPurchaseState?.expenseByShortcode ?? new Map(),
          allowedProductShortcodes,
          runningNotes,
          runningOrderId,
          decisionSource,
          approvedAt,
          ...(tierByActionId?.get(action.id)
            ? { tier: tierByActionId.get(action.id) }
            : {}),
          requireUnlinkedForAuto,
          ...(observedEvidence ? { observedEvidence } : {}),
        };
        const result = await applySingleRepairAction(spCtx, action);
        // Brand resolution can create a Vendor before a later check refuses
        // the action. Roll back those writes just as we do for thrown errors.
        if (result.status === "failed") throw new Error(result.detail);
        return result;
      });
      outcomes.push(
        outcome.status === "applied"
          ? { ...outcome, appliedOrder: nextAppliedOrder++ }
          : outcome,
      );
    } catch (error) {
      runningNotes.value = notesSnapshot;
      runningOrderId.value = orderIdSnapshot;
      allowedProductShortcodes.clear();
      for (const code of productsSnapshot) allowedProductShortcodes.add(code);
      for (const [k, snap] of preboundSnapshot.entries()) {
        const entry = preboundImages.get(k);
        if (entry) {
          entry.linked = snap.linked;
          entry.reused = snap.reused;
        }
      }
      outcomes.push({
        actionId: action.id,
        kind: action.kind,
        status: "failed",
        detail: error instanceof Error ? error.message : String(error),
        decisionSource,
        ...(tierByActionId?.get(action.id)
          ? { tier: tierByActionId.get(action.id) }
          : {}),
      });
    }
  }

  // Deterministic fail-closed post-write readback: throws on any monetary or
  // expense-row discrepancy so the surrounding DB transaction rolls back.
  await verifyUnchangedMonetaryInTx(txDb, preMonetary);

  const sources = new Set(
    outcomes
      .filter((o) => o.status === "applied" && o.decisionSource)
      .map((o) => o.decisionSource!),
  );
  const resolvedSource: "auto" | "member" | "mixed" =
    sources.size > 1 ? "mixed" : sources.has("auto") ? "auto" : decisionSource;

  return {
    appliedCount: outcomes.filter((o) => o.status === "applied").length,
    skippedCount: outcomes.filter((o) => o.status === "skipped").length,
    failedCount: outcomes.filter((o) => o.status === "failed").length,
    undoneCount: outcomes.filter((o) => o.status === "undone").length,
    decisionSource: resolvedSource,
    readbackVerified: true,
    readbackNote: "Verified linked records and unchanged purchase totals.",
    ...(autoApprovedActionIds ? { autoApprovedActionIds } : {}),
    ...(pendingReviewActionIds ? { pendingReviewActionIds } : {}),
    outcomes,
  };
}

export async function applyBrowserRepairProposal(
  db: Database,
  runId: RunId,
  rawInput: z.input<typeof applyBrowserRepairProposalInput>,
  authorize?: (tx: Database) => Promise<void>,
) {
  const input = applyBrowserRepairProposalInput.parse(rawInput);
  const loaded = await loadActivePurchaseRepairRun(db, runId);
  if (!loaded || loaded.run.status !== "running") {
    throw createAppError("RUN_CONTROL_REFUSED", "Run is no longer active.");
  }
  if (
    loaded.run.dispatchEventId !== input.generation ||
    loaded.input.mode !== "repair"
  ) {
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      "Run generation is stale or not in repair mode.",
    );
  }

  // Fast pre-check for replay before touching R2 staged media.
  const [previewRow] = await repositoryQueries(db)
    .select()
    .from(browserRepairProposal)
    .where(
      and(
        eq(browserRepairProposal.id, input.proposalId),
        eq(browserRepairProposal.runId, runId),
      ),
    )
    .limit(1);
  if (!previewRow) {
    throw createAppError("RUN_NOT_FOUND", "Repair proposal was not found.");
  }
  if (
    (previewRow.status === "applied" ||
      previewRow.status === "partially_applied" ||
      previewRow.status === "failed" ||
      previewRow.status === "findings_only") &&
    previewRow.applyResult
  ) {
    return {
      proposalId: previewRow.id,
      status: previewRow.status,
      summary: previewRow.applyResult,
    };
  }
  if (previewRow.status !== "approved") {
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      `Proposal status is "${previewRow.status}"; explicit member approval is required before applying repairs.`,
    );
  }

  const [pages, settings] = await Promise.all([
    completedRunPages(db, runId, input.generation),
    readMemberSettings(db, loaded.member),
  ]);
  const stagedEvidence = await stagedImageEvidence(pages);
  const preboundImages = await prebindValidatedStagedImages(
    db,
    loaded.member,
    stagedEvidence,
    previewRow.proposal.stagedMediaDigests,
    previewRow.proposal.actions,
    new Set(previewRow.approvedActionIds ?? []),
  );

  let dbCommitted = false;
  try {
    const result = await withTransaction(db, async (tx) => {
      const txDb = databaseForTransaction(tx);
      await runAfterCommit(txDb, async () => {
        dbCommitted = true;
      });
      await lockMoneyForActions(
        txDb,
        previewRow.proposal.actions,
        previewRow.approvedActionIds ?? [],
      );
      const [lockedRun] = await tx
        .select()
        .from(runTable)
        .where(
          and(
            eq(runTable.id, runId),
            eq(runTable.purpose, runPurpose.enum.purchase_repair),
            isNull(runTable.deletedAt),
            isNull(runTable.retiredAt),
          ),
        )
        .for("no key update")
        .limit(1);
      if (
        !lockedRun ||
        lockedRun.status !== "running" ||
        lockedRun.dispatchEventId !== input.generation ||
        !lockedRun.actorUserId ||
        !lockedRun.ledgerPartyId
      ) {
        throw createAppError(
          "RUN_CONTROL_REFUSED",
          "Run is no longer active for this generation.",
        );
      }
      await authorize?.(txDb);
      const parsedRunInput = purchaseRepairRunInput.safeParse(lockedRun.input);
      if (!parsedRunInput.success || parsedRunInput.data.mode !== "repair") {
        throw createAppError(
          "RUN_CONTROL_REFUSED",
          "Run is not in repair mode.",
        );
      }
      const member: CaptureMember = {
        userId: lockedRun.actorUserId,
        ledgerPartyId: lockedRun.ledgerPartyId,
      };
      const targetScope = scopeTargetOf(parsedRunInput.data);

      const [row] = await tx
        .select()
        .from(browserRepairProposal)
        .where(
          and(
            eq(browserRepairProposal.id, input.proposalId),
            eq(browserRepairProposal.runId, runId),
          ),
        )
        .for("no key update")
        .limit(1);
      if (!row) {
        throw createAppError("RUN_NOT_FOUND", "Repair proposal was not found.");
      }
      if (
        (row.status === "applied" ||
          row.status === "partially_applied" ||
          row.status === "failed" ||
          row.status === "findings_only") &&
        row.applyResult
      ) {
        return {
          proposalId: row.id,
          status: row.status,
          summary: row.applyResult,
        };
      }
      if (row.status !== "approved") {
        throw createAppError(
          "RUN_CONTROL_REFUSED",
          `Proposal status is "${row.status}"; explicit member approval is required before applying repairs.`,
        );
      }
      if (
        row.generation !== lockedRun.dispatchEventId ||
        !proposalMatchesTargetScope(row, targetScope) ||
        row.userId !== member.userId ||
        row.ledgerPartyId !== member.ledgerPartyId
      ) {
        throw createAppError(
          "RUN_CONTROL_REFUSED",
          "Repair proposal scope no longer matches the active Run.",
        );
      }

      const approvedIds = row.approvedActionIds ?? [];
      const [expectedProposalHash, expectedApprovalHash] = await Promise.all([
        computeProposalHash(row.proposal),
        computeApprovalHash({
          proposalId: row.id,
          proposalHash: row.proposalHash,
          generation: row.generation,
          purchaseId: row.purchaseId,
          vendorAccountId: row.vendorAccountId,
          productId: row.productId,
          approvedActionIds: approvedIds,
        }),
      ]);
      if (
        expectedProposalHash !== row.proposalHash ||
        !row.approvalHash ||
        expectedApprovalHash !== row.approvalHash
      ) {
        throw createAppError(
          "RUN_CONTROL_REFUSED",
          "Approval hash verification failed; refusing to apply proposal.",
        );
      }

      const summary = await executeProposalActionsInTx({
        txDb,
        runId,
        member,
        runInput: parsedRunInput.data,
        actions: row.proposal.actions,
        parcelObservations: pages.flatMap((page) =>
          page.observation ? [page.observation] : [],
        ),
        selectedActionIds: approvedIds,
        preboundImages,
        settings,
        decisionSource: "member",
        approvedAt: row.decidedAt,
        requireUnlinkedForAuto: false,
        priorOutcomes: row.applyResult?.outcomes,
        autoApprovedActionIds: row.applyResult?.autoApprovedActionIds,
        pendingReviewActionIds: [],
      });

      const finalStatus = resolveProposalTerminalStatus(
        summary,
        row.proposal.actions.length > 0,
      );

      const now = new Date();
      await tx
        .update(browserRepairProposal)
        .set({
          status: finalStatus,
          applyOperationId: input.operationId,
          applyResult: summary,
          appliedAt: now,
          updatedAt: now,
        })
        .where(eq(browserRepairProposal.id, row.id));

      await releaseUnusedRunStagedMedia(txDb, runId, member, now);

      return {
        proposalId: row.id,
        status: finalStatus,
        summary,
      };
    });

    for (const entry of preboundImages.values()) {
      await releaseBoundImageUpload(
        db,
        entry.bound,
        entry.linked ? (entry.reused ? "unused" : "attached") : "unused",
      );
    }
    return result;
  } catch (error) {
    for (const entry of preboundImages.values()) {
      await releaseBoundImageUpload(
        db,
        entry.bound,
        dbCommitted
          ? entry.linked
            ? entry.reused
              ? "unused"
              : "attached"
            : "unused"
          : "failed",
      );
    }
    throw error;
  }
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

async function undoProductMetadataInTx(
  txDb: Database,
  kernelCtx: UndoKernelCtx,
  undo: BrowserRepairUndoRecord,
) {
  if (!undo.productShortcode) return;
  const prodUuid = await resolveLiveShortcode(
    txDb,
    undo.productShortcode,
    "product",
  );
  if (!prodUuid) throw new Error(`${undo.productShortcode} no longer exists.`);
  const [cur] = await repositoryQueries(txDb)
    .select({
      name: product.name,
      brandId: product.brandId,
      notes: product.notes,
    })
    .from(product)
    .where(eq(product.id, parseEntityId("product", prodUuid)))
    .for("no key update")
    .limit(1);
  if (
    !cur ||
    (cur.name ?? null) !== (undo.after?.name ?? null) ||
    (cur.brandId ?? null) !== (undo.after?.brandId ?? null) ||
    (cur.notes ?? null) !== (undo.after?.notes ?? null)
  ) {
    throw new Error(
      `${undo.productShortcode} was edited after Pi updated it; undo skipped.`,
    );
  }
  let prevBrandCode: string | null = null;
  if (undo.before?.brandId) {
    const [v] = await repositoryQueries(txDb)
      .select({ shortcode: vendor.shortcode })
      .from(vendor)
      .where(eq(vendor.id, parseEntityId("vendor", undo.before.brandId)))
      .limit(1);
    prevBrandCode = v?.shortcode ?? null;
  }
  await executeEntity(
    kernelCtx,
    entityBrowserMutationCommandSchema.parse({
      action: "update",
      entity: "product",
      id: undo.productShortcode,
      data: {
        ...(undo.before?.name ? { name: undo.before.name } : {}),
        brandId: prevBrandCode,
        notes: undo.before?.notes ?? null,
      },
    }),
  );
}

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
    await executeEntity(
      kernelCtx,
      entityBrowserMutationCommandSchema.parse({
        action: "update",
        entity: "purchase",
        id: undo.purchaseShortcode,
        data: patch,
      }),
    );
    if (numbers.length)
      await checkRepairMailEffects(txDb, partyId, cur.vendorId, numbers);
  }
  if (undo.vendorId && undo.orderKey) {
    await restoreOrderLocatorInTx(tx, partyId, undo);
  }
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
    })
    .from(expense)
    .where(eq(expense.id, parseEntityId("expense", expUuid)))
    .for("no key update")
    .limit(1);
  if (undo.after?.productId && expRow?.productId !== undo.after.productId) {
    throw new Error(
      `${undo.expenseShortcode} was modified after Pi linked it; undo skipped.`,
    );
  }
  if (
    undo.after?.productQuantity !== undefined &&
    (expRow?.productQuantity ?? null) !== (undo.after.productQuantity ?? null)
  ) {
    throw new Error(
      `${undo.expenseShortcode} quantity was modified after Pi linked it; undo skipped.`,
    );
  }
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
  await executeEntity(
    kernelCtx,
    entityBrowserMutationCommandSchema.parse({
      action: "update",
      entity: "expense",
      id: undo.expenseShortcode,
      data: {
        productId: restoreProductShortcode,
        ...(restoreProductShortcode !== null &&
        undo.before?.productQuantity !== undefined
          ? { productQuantity: undo.before.productQuantity }
          : {}),
      },
    }),
  );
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
  await executeEntity(
    kernelCtx,
    entityBrowserMutationCommandSchema.parse({
      action: "update",
      entity: "product",
      id: productShortcode,
      data: { removeImageIds: [attachedImageShortcode] },
    }),
  );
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
  const order = undo.parcel?.purchaseShortcode ?? undo.purchaseShortcode;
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
      throw createAppError(
        "RUN_CONTROL_REFUSED",
        "The purchase is no longer available to this member.",
      );
    if (undo.orderKey && orderMemoryKey(target.orderId ?? "") !== undo.orderKey)
      throw new Error("The order changed after the receipt link was saved.");
    await refuseUnderLaterReceipt(txDb, target, undo);
  }
  if (undo.kind === "attach_parcel_line") {
    if (!undo.parcel)
      throw createAppError("RUN_CONTROL_REFUSED", "Missing parcel receipt.");
    await applyReviewedParcelLine(
      txDb,
      kernelCtx.actorContext,
      undo.parcel,
      undo.parcel.revision,
    );
    return;
  }
  if (undo.kind === "link_expense_product" && undo.expenseShortcode) {
    await undoLinkExpenseProductInTx(txDb, kernelCtx, undo);
    return;
  }

  if (undo.kind === "attach_product_cover") {
    await undoProductCoverInTx(txDb, kernelCtx, undo);
    return;
  }

  if (undo.kind === "update_product_metadata") {
    await undoProductMetadataInTx(txDb, kernelCtx, undo);
    return;
  }

  if (
    undo.kind === "update_purchase_metadata" ||
    undo.kind === "note_financial_discrepancy"
  ) {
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
  options?: { beforeWrite?: (tx: Database) => Promise<void> },
): Promise<BrowserRunUndoOut> {
  const input = browserUndoDecisionInput.parse(rawInput);
  const scope = await findRunScopeByShortcode(db, runShortcodeValue);
  if (
    !scope ||
    scope.public.purpose !== "purchase_repair" ||
    scope.actorUserId !== actor.userId ||
    scope.ledgerPartyId !== party.id
  ) {
    throw createAppError(
      "FOREIGN_ORIGIN",
      "Only the initiating member can undo repairs from this Run.",
    );
  }

  return withTransaction(db, async (tx) => {
    const txDb = databaseForTransaction(tx);
    if (options?.beforeWrite) {
      await options.beforeWrite(txDb);
    }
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
          undo?.parcel ||
          undo?.purchaseShortcode ||
          undo?.kind === "attach_product_cover" ||
          undo?.kind === "update_product_metadata" ||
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
      row.status === "proposed" || row.status === "approved"
        ? row.status
        : nextAppliedCount === 0 && nextUndoneCount > 0
          ? "reverted"
          : row.status;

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

async function restoreOrderLocatorInTx(
  tx: Parameters<Parameters<typeof withTransaction>[1]>[0],
  ledgerPartyId: LedgerPartyId,
  undo: BrowserRepairUndoRecord,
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
      lineLinkProposals: browserOrderLocator.lineLinkProposals,
    })
    .from(browserOrderLocator)
    .where(where)
    .for("no key update")
    .limit(1);
  if (!cur) {
    constraintViolation("Order locator no longer exists; undo skipped.");
  }
  if (
    undo.after?.locatorDetailUrl !== undefined &&
    (cur.detailUrl ?? null) !== (undo.after.locatorDetailUrl ?? null)
  ) {
    constraintViolation(
      "Order locator URL changed after Pi saved it; undo skipped.",
    );
  }
  if (
    undo.after?.locatorPurchaseId !== undefined &&
    (cur.purchaseId ?? null) !== (undo.after.locatorPurchaseId ?? null)
  ) {
    constraintViolation(
      "Order locator purchase association changed after Pi saved it; undo skipped.",
    );
  }
  if (
    undo.after?.locatorOrderId !== undefined &&
    (cur.orderId ?? null) !== (undo.after.locatorOrderId ?? null)
  ) {
    constraintViolation(
      "Order locator order ID changed after Pi saved it; undo skipped.",
    );
  }
  if (
    undo.after?.locatorVerifiedAt !== undefined &&
    (cur.verifiedAt?.toISOString() ?? null) !==
      (undo.after.locatorVerifiedAt ?? null)
  ) {
    constraintViolation(
      "Order locator was reverified after Pi saved it; undo skipped.",
    );
  }
  const hasOtherEvidence = Boolean(
    cur.receiptFingerprint ||
    (Array.isArray(cur.lineLinkProposals) && cur.lineLinkProposals.length > 0),
  );
  if (undo.before?.locatorExisted || hasOtherEvidence) {
    // Always UPDATE pre-existing rows or rows that later gained passive
    // receiptFingerprint / lineLinkProposals, restoring URL, verifiedAt,
    // purchaseId, and orderId from the exact locked pre-write snapshot.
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
        inArray(browserRepairProposal.status, [
          "applied",
          "partially_applied",
          "failed",
          "findings_only",
          "reverted",
          "rejected",
          "expired",
        ]),
      ),
    )
    .limit(1);
  return (
    Boolean(row) || (!stopped && (await repairLeftWork(db, runId, generation)))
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
  await tx
    .update(browserRepairProposal)
    .set({ status: "expired", updatedAt: now })
    .where(
      and(
        eq(browserRepairProposal.runId, runId),
        inArray(browserRepairProposal.status, ["proposed", "approved"]),
      ),
    );
  const [runRow] = await tx
    .select({
      actorUserId: runTable.actorUserId,
      ledgerPartyId: runTable.ledgerPartyId,
    })
    .from(runTable)
    .where(eq(runTable.id, runId))
    .limit(1);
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
  const party: CurrentParty = {
    id: partyRow.id,
    shortcode: parseShortcodeFor("ledgerParty", partyRow.shortcode),
    name: partyRow.name,
  };
  const startInput: StartPurchaseRepairInput =
    rawInput.targetKind === "purchase"
      ? {
          purchaseShortcode: rawInput.shortcode,
          reconciliation: rawInput.reconciliation,
          ...(rawInput.includedOnly && { includedOnly: true as const }),
          mode: rawInput.mode,
          ...(rawInput.url ? { url: rawInput.url } : {}),
        }
      : rawInput.targetKind === "vendor_account"
        ? {
            vendorAccountShortcode: rawInput.shortcode,
            reconciliation: rawInput.reconciliation,
            ...(rawInput.includedOnly && { includedOnly: true as const }),
            mode: rawInput.mode,
            ...(rawInput.url ? { url: rawInput.url } : {}),
            ...(rawInput.focusOrderIds?.length
              ? { focusOrderNumbers: rawInput.focusOrderIds }
              : {}),
            ...(rawInput.focusPurchaseShortcodes?.length
              ? { focusPurchaseShortcodes: rawInput.focusPurchaseShortcodes }
              : {}),
          }
        : {
            productShortcode: rawInput.shortcode,
            mode: rawInput.mode,
            ...(rawInput.url ? { url: rawInput.url } : {}),
          };
  const started = await startPurchaseRepairRun(
    db,
    {
      userId: grant.member.userId,
      name: grant.memberName || partyRow.name,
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
  grant: ActiveGrant,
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
      notes: runTable.notes,
      input: runTable.input,
      createdAt: runTable.createdAt,
      actorUserId: runTable.actorUserId,
      ledgerPartyId: runTable.ledgerPartyId,
      purpose: runTable.purpose,
    })
    .from(runTable)
    .where(
      and(
        eq(runTable.shortcode, runShortcodeValue),
        eq(runTable.purpose, runPurpose.enum.purchase_repair),
        eq(runTable.actorUserId, grant.member.userId),
        eq(runTable.ledgerPartyId, grant.member.ledgerPartyId),
        isNull(runTable.deletedAt),
        isNull(runTable.retiredAt),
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

  const [latestProposal, commands, progress, attachedScreenshots] =
    await Promise.all([
      q
        .select({
          id: browserRepairProposal.id,
          generation: browserRepairProposal.generation,
          status: browserRepairProposal.status,
          proposal: browserRepairProposal.proposal,
          applyResult: browserRepairProposal.applyResult,
        })
        .from(browserRepairProposal)
        .where(eq(browserRepairProposal.runId, row.id))
        .orderBy(
          desc(browserRepairProposal.createdAt),
          desc(browserRepairProposal.id),
        )
        .limit(1)
        .then(async ([saved]) =>
          saved
            ? {
                ...saved,
                proposal: await reviewedProposal(
                  db,
                  row.id,
                  saved.generation,
                  saved.proposal,
                ),
              }
            : null,
        ),
      q
        .select({
          id: browserAgentCommand.id,
          kind: browserAgentCommand.kind,
          url: browserAgentCommand.url,
          status: browserAgentCommand.status,
          title: sql<
            string | null
          >`${browserAgentCommand.observation}->>'title'`,
          observed: sql<boolean>`${browserAgentCommand.observation} is not null`,
          completedAt: browserAgentCommand.completedAt,
        })
        .from(browserAgentCommand)
        .where(eq(browserAgentCommand.runId, row.id))
        .orderBy(
          asc(browserAgentCommand.createdAt),
          asc(browserAgentCommand.id),
        ),
      shouldReadProgress
        ? readBrowserProgressFromAgent(row.id)
        : Promise.resolve(null),
      q
        .select({
          imageShortcode: browserRunScreenshot.imageShortcode,
          pageUrl: browserRunScreenshot.pageUrl,
          title: browserRunScreenshot.title,
          note: browserRunScreenshot.note,
          createdAt: browserRunScreenshot.createdAt,
        })
        .from(browserRunScreenshot)
        .where(eq(browserRunScreenshot.runId, row.id))
        .orderBy(desc(browserRunScreenshot.createdAt))
        .limit(10),
    ]);
  const pendingIntervention =
    row.status === "running" ? progress?.pendingIntervention : null;
  let targetShortcode: string | null = null;
  let targetLabel: string | null = null;
  if (parsedInput.success) {
    if ("purchaseShortcode" in parsedInput.data) {
      targetShortcode = parsedInput.data.purchaseShortcode;
      targetLabel = `Purchase ${parsedInput.data.purchaseShortcode}`;
    } else if ("vendorAccountShortcode" in parsedInput.data) {
      targetShortcode = parsedInput.data.vendorAccountShortcode;
      targetLabel = parsedInput.data.vendorName;
    } else {
      targetShortcode = parsedInput.data.productShortcode;
      targetLabel = parsedInput.data.productName;
    }
  }

  const pendingCommand = commands.find(
    (c) => c.status === "pending" || c.status === "claimed",
  );
  const stage =
    row.status !== "running"
      ? row.status
      : pendingIntervention
        ? "awaiting_member"
        : latestProposal?.status === "proposed"
          ? "awaiting_approval"
          : latestProposal &&
              (latestProposal.status === "applied" ||
                latestProposal.status === "partially_applied" ||
                latestProposal.status === "findings_only")
            ? "completed"
            : pendingCommand
              ? "waiting_for_chrome"
              : "investigating";

  const statusNormalized: BrowserRunStatusOut["status"] =
    row.status === "running" ||
    row.status === "completed" ||
    row.status === "failed" ||
    row.status === "cancelled"
      ? row.status
      : "running";

  const sc = parseShortcodeFor("run", row.shortcode);
  const outcomeByActionId = new Map(
    (latestProposal?.applyResult?.outcomes ?? []).map((o) => [o.actionId, o]),
  );
  const pendingReviewActionIds =
    latestProposal?.applyResult?.pendingReviewActionIds ??
    (latestProposal?.status === "proposed"
      ? (latestProposal.proposal.actions ?? []).map((a) => a.id)
      : []);
  const pendingReviewSet = new Set(pendingReviewActionIds);
  const proposalActions = (latestProposal?.proposal.actions ?? []).map(
    (action) => {
      const outcome = outcomeByActionId.get(action.id);
      const stagedMediaKey =
        action.kind === "attach_product_cover"
          ? action.stagedMediaKey
          : action.kind === "link_expense_product"
            ? (action.createProduct?.stagedMediaKey ?? null)
            : null;
      return {
        id: action.id,
        kind: action.kind,
        label: action.label,
        rationale: action.rationale,
        nonFinancial: isNonFinancialRepairAction(action),
        purchaseShortcode: action.purchaseShortcode ?? null,
        outcomeStatus: outcome?.status ?? null,
        outcomeDetail: outcome?.detail ?? null,
        entityShortcode: outcome?.entityShortcode ?? null,
        reversible: Boolean(
          outcome?.status === "applied" &&
          outcome.undo?.reversible &&
          !outcome.undo.undoneAt,
        ),
        landedCostAttribution: Boolean(outcome?.landedCostAttribution),
        stagedMediaKey,
      };
    },
  );
  const hasFinancialActions = proposalActions.some(
    (a) => !a.nonFinancial && pendingReviewSet.has(a.id),
  );

  return {
    runShortcode: sc,
    status: statusNormalized,
    ...(row.currentTarget &&
      parsedInput.success &&
      parsedInput.data.targetKind !== "product" && {
        reconciliation: parsedInput.data.reconciliation,
        savedOrders:
          parsedInput.data.targetKind === "vendor_account"
            ? progress?.savedOrders
            : undefined,
      }),
    stage,
    summary: latestProposal?.proposal.summary ?? row.notes ?? null,
    targetLabel,
    targetShortcode,
    steps: await Promise.all(
      commands.map(async (cmd) => ({
        ...(cmd.status === "completed" &&
          cmd.observed && { evidenceRef: await browserEvidenceRef(cmd.id) }),
        id: cmd.id,
        kind: cmd.kind,
        url: cmd.url,
        title: cmd.title,
        status: cmd.status,
        capturedAt: cmd.completedAt?.toISOString() ?? null,
      })),
    ),
    screenshots: attachedScreenshots.map((s) => ({
      imageShortcode: s.imageShortcode,
      pageUrl: s.pageUrl,
      title: s.title,
      capturedAt: s.createdAt.toISOString(),
      note: s.note ?? null,
    })),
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
    pendingProposal: latestProposal
      ? {
          proposalId: latestProposal.id,
          status: latestProposal.status,
          summary: latestProposal.proposal.summary,
          actionCount: latestProposal.proposal.actions.length,
          findingCount: latestProposal.proposal.findings.length,
          hasFinancialActions,
          decisionSource: latestProposal.applyResult?.decisionSource ?? null,
          pendingReviewActionIds,
          actions: proposalActions,
          findings: latestProposal.proposal.findings.map((finding) => ({
            id: finding.id,
            severity: finding.severity,
            title: finding.title,
            detail: finding.detail,
            sourceUrl: finding.sourceUrl ?? null,
            missingOrderId: finding.missingOrder?.orderId ?? null,
          })),
        }
      : null,
    runUrl: `/runs/${sc}`,
  };
}

/** Bearer-authenticated instant Undo from the Chrome Side Panel. */
export async function undoBrowserRunProposalForGrant(
  db: Database,
  grant: ActiveGrant,
  runShortcodeValue: string,
  input: BrowserRunUndoInput,
): Promise<BrowserRunUndoOut> {
  const party = await resolveGrantParty(db, grant);
  return undoBrowserRepairProposal(
    db,
    { userId: grant.member.userId },
    party,
    runShortcodeValue,
    input,
    { beforeWrite: (tx) => fenceGrant(tx, grant) },
  );
}

const SCREENSHOT_MAX_BYTES = 4_000_000;

function decodeScreenshotDataUrl(dataUrl: string): {
  bytes: Uint8Array;
  contentType: "image/png" | "image/jpeg" | "image/webp";
  ext: "png" | "jpg" | "webp";
} {
  const match =
    /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/u.exec(dataUrl);
  if (!match) {
    throw createAppError(
      "OPERATION_KIND_UNSUPPORTED",
      "Screenshot must be a valid PNG, JPEG, or WebP data URL.",
    );
  }
  const contentType = match[1] as "image/png" | "image/jpeg" | "image/webp";
  const binary = atob(match[2]!);
  if (binary.length < 12 || binary.length > SCREENSHOT_MAX_BYTES) {
    throw createAppError(
      "OPERATION_KIND_UNSUPPORTED",
      "Screenshot payload is empty or exceeds the 4 MB limit.",
    );
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const isPng =
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a;
  const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const isWebp =
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50;
  if (
    (contentType === "image/png" && !isPng) ||
    (contentType === "image/jpeg" && !isJpeg) ||
    (contentType === "image/webp" && !isWebp)
  ) {
    throw createAppError(
      "OPERATION_KIND_UNSUPPORTED",
      "Screenshot bytes do not match declared image content type.",
    );
  }
  const ext =
    contentType === "image/jpeg"
      ? "jpg"
      : contentType === "image/webp"
        ? "webp"
        : "png";
  return { bytes, contentType, ext };
}

/**
 * Explicit opt-in foreground screenshot attachment for visual disputes or
 * failed extraction on a `purchase_repair` Run. Strictly scoped to the Run
 * (never attached to shared Vendors or other Runs), restricted to the Run's
 * allowed origins, and fenced atomically with the bearer grant.
 */
export async function attachBrowserRunScreenshotForGrant(
  db: Database,
  grant: ActiveGrant,
  runShortcodeValue: string,
  input: BrowserRunScreenshotInput,
): Promise<BrowserRunScreenshotOut> {
  const scope = await loadRunScopeByShortcode(db, runShortcodeValue);
  if (
    scope.public.purpose !== "purchase_repair" ||
    scope.actorUserId !== grant.member.userId ||
    scope.ledgerPartyId !== grant.member.ledgerPartyId
  ) {
    throw createAppError(
      "FOREIGN_ORIGIN",
      "Only the initiating member can attach screenshot evidence to this Run.",
    );
  }
  const [settings, runRow] = await Promise.all([
    readMemberSettings(db, grant.member),
    repositoryQueries(db)
      .select({ input: runTable.input })
      .from(runTable)
      .where(eq(runTable.id, scope.public.runId))
      .limit(1)
      .then((rows) => rows[0] ?? null),
  ]);
  const parsedRunInput = purchaseRepairRunInput.safeParse(runRow?.input);
  if (!parsedRunInput.success) {
    throw createAppError("RUN_NOT_FOUND", "Purchase repair Run input missing.");
  }
  const parsedUrl = parseVerifiedBrowserUrl(input.pageUrl);
  if (
    !parsedUrl ||
    !isOriginAllowedForRun(
      parsedUrl.hostname,
      parsedRunInput.data.allowedOrigins,
      settings,
    )
  ) {
    throw createAppError(
      "OPERATION_KIND_UNSUPPORTED",
      "Screenshot URL must be on an approved origin for this Run.",
    );
  }
  const decoded = decodeScreenshotDataUrl(input.dataUrl);
  const shortcode = generateShortcode("image");
  const storageKey = `${env.R2_KEY_PREFIX}/browser-run-screenshots/${scope.public.runId}/${shortcode}.${decoded.ext}`;
  const title = input.title?.trim() || parsedUrl.hostname;
  const now = new Date();

  await uploadToS3({
    key: storageKey,
    body: decoded.bytes,
    contentType: decoded.contentType,
  });
  try {
    await withTransaction(db, async (tx) => {
      const txDb = databaseForTransaction(tx);
      await fenceGrant(txDb, grant);
      await tx.insert(browserRunScreenshot).values({
        runId: scope.public.runId,
        ledgerPartyId: grant.member.ledgerPartyId,
        userId: grant.member.userId,
        imageShortcode: shortcode,
        storageKey,
        contentType: decoded.contentType,
        pageUrl: parsedUrl.toString(),
        title,
        note: input.note?.trim() || null,
        createdAt: now,
      });
    });
  } catch (error) {
    await deleteS3Object(storageKey).catch(() => undefined);
    throw error;
  }

  return {
    imageShortcode: shortcode,
    pageUrl: parsedUrl.toString(),
    title,
    capturedAt: now.toISOString(),
  };
}

/**
 * Bearer-authenticated inline decision from the Chrome Side Panel.
 * Atomically fences the grant inside the proposal write transaction and
 * strictly requires that approved proposals contain ONLY non-financial actions
 * (mixed proposals containing any financial/discrepancy action must be reviewed
 * in Cubby web so financial items are never silently skipped).
 */
export async function decideBrowserRunProposalForGrant(
  db: Database,
  grant: ActiveGrant,
  runShortcodeValue: string,
  input: BrowserRunDecisionInput,
): Promise<BrowserRunDecisionOut> {
  const party = await resolveGrantParty(db, grant);
  return decideBrowserRepairProposal(
    db,
    { userId: grant.member.userId },
    party,
    runShortcodeValue,
    {
      proposalId: input.proposalId,
      decision: input.decision,
      ...(input.approvedActionIds
        ? { approvedActionIds: input.approvedActionIds }
        : {}),
      ...(input.note ? { note: input.note } : {}),
    },
    {
      beforeWrite: (tx) => fenceGrant(tx, grant),
      requireAllNonFinancial: true,
    },
  );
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
  cancelled: async (tx, { runId }) => {
    await closeOpenRepairWork(tx, runId);
  },
  failed: async (tx, { runId }) => {
    await closeOpenRepairWork(tx, runId);
  },
  dispatchFailed: async (tx, runId) => {
    await closeOpenRepairWork(tx, runId);
  },
};
