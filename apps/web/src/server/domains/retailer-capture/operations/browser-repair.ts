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
  BROWSER_COMMAND_LEASE_MS,
  BROWSER_COMMAND_MAX_OBSERVATIONS,
  BROWSER_COMMAND_TTL_MS,
  browserAgentCommandResultInput,
  browserApprovalDecisionInput,
  browserInterventionDecisionInput,
  browserUndoDecisionInput,
  isNonFinancialRepairAction,
  purchaseRepairRunInput,
  startPurchaseRepairInput,
  type BrowserAgentCommandClaimOut,
  type BrowserAgentCommandResultInput,
  type BrowserAgentCommandResultOut,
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
import {
  applyBrowserRepairProposalInput,
  enqueueBrowserCommandInput,
  readBrowserCommandInput,
  readBrowserRepairProposalInput,
  saveBrowserRepairProposalInput,
  searchRepairProductCandidatesInput,
  verifyStagedImageInput,
  type PurchaseRepairContextResult,
  type searchRepairProductCandidatesResult,
  type verifyStagedImageResult,
} from "@cubby/schemas/purchase-agent-services";
import { runPurpose, runTrigger } from "@cubby/schemas/run-fields";
import { generateShortcode } from "@cubby/shared";
import {
  FAST_VISION_DECISION_MODEL,
  VISION_DECISION_MODEL,
  type SupportedDecisionModel,
} from "@cubby/shared/ai/models";
import {
  browserHostMatchesDomain,
  isDeniedBrowserHost,
  normalizeBrowserDomain,
} from "@cubby/shared/browser-domains";
import { sha256Hex } from "@cubby/shared/sha256";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  sql,
} from "drizzle-orm";
import type { z } from "zod";

import { env } from "~/env";
import { verifiedPageUrl } from "~/lib/vendor/safe-page-url";
import { runDecisionChoice } from "~/server/ai/decision-model";
import { BROWSER_STAGED_IMAGE_VERIFY_FEATURE } from "~/server/ai/policy/features";
import { getPurchaseImportRunAgentNamespace } from "~/server/cf-env";
import { deleteS3Object, getS3Object, uploadToS3 } from "~/server/clients/s3";
import type { Database } from "~/server/db";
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
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  entityAttachment,
  entityExternalId,
  expense,
  financialTransaction,
  financialTransactionAllocation,
  image as imageTable,
  ledgerParty,
  product,
  purchase,
  run as runTable,
  vendor,
  vendorAccount,
} from "~/server/db/schema";
import { calculateFinancialReconciliation } from "~/server/domains/financial-transaction/repo/financial-reconciliation";
import { detachImagesFromEntity } from "~/server/domains/image/repo/image";
import {
  bindStagedImageUpload,
  linkBoundImageUpload,
  releaseBoundImageUpload,
} from "~/server/domains/image/repo/image-storage";
import { lookupBulkProductCandidates } from "~/server/domains/product/repo/bulk-candidates";
import { findProductExternalIdCollisions } from "~/server/domains/product/repo/external-id-collisions";
import {
  lookupProductIdentifierSources,
  resolveProductIdentifierSource,
} from "~/server/domains/product/repo/product-identifier-source";
import { normalizeOrderKey } from "~/server/domains/purchase-money/repo/order-identity";
import {
  emptyPurchaseFinancialAggregate,
  loadPurchaseFinancialAggregates,
  type PurchaseFinancialAggregate,
} from "~/server/domains/purchase/repo/purchase-financial-aggregates";
import { liveSettlementAllocationWhere } from "~/server/domains/purchase/repo/settlement-predicates";
import type { RunPurposeLifecycle } from "~/server/domains/run/repo/purpose-lifecycle";
import {
  loadRunScopeByShortcode,
  scheduleCoordinatorExecution,
} from "~/server/domains/run/repo/run-control";
import { resolveProductBrandName } from "~/server/domains/vendor/repo/product-brand";
import { entityBrowserMutationCommandSchema } from "~/server/entity-kernel/contracts";
import { executeEntity } from "~/server/entity-kernel/execute";
import { productHasDisplayableImageSql } from "~/server/entity-kernel/repo/image-media-sql";
import { createAppError } from "~/server/errors/app-error";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import {
  buildCrudServices,
  type CurrentParty,
} from "~/server/http/request-context";

import {
  effectiveDeniedDomains,
  isAllowedBrowserHost,
} from "../policy/browser-policy";
import { type CaptureMember, fenceGrant, withGrantFence } from "../repo/grants";
import {
  orderMemoryKey,
  upsertOrderLocatorForRepair,
  type OrderLocatorUpsertResult,
} from "../repo/order-memory";
import { recordProductEvidence } from "../repo/product-evidence";
import { memberOwnsPurchase } from "../repo/purchase-scope";
import { readMemberSettings } from "../repo/settings";
import type { ActiveGrant } from "./capture-endpoint";
import { findProductMatch } from "./context-lookup";

const CUBBY_FORBIDDEN_HOSTS = new Set([
  "cubby.nickysemenza.com",
  "localhost",
  "127.0.0.1",
]);

function isForbiddenBrowserHost(host: string): boolean {
  const normalized = normalizeBrowserDomain(host);
  if (!normalized) return true;
  if (CUBBY_FORBIDDEN_HOSTS.has(normalized)) return true;
  if (normalized.endsWith(".localhost")) return true;
  return false;
}

/**
 * Validates and normalizes a browser page URL using Cubby's canonical
 * `verifiedPageUrl` policy (rejecting redirect paths, encoded action paths,
 * action query values, credentials, ports, non-allowlisted params, and emails)
 * plus Cubby's forbidden-host guard.
 */
function parseVerifiedBrowserUrl(raw: string | null | undefined): URL | null {
  if (!raw) return null;
  const verified = verifiedPageUrl(raw);
  if (!verified) return null;
  const parsed = URL.parse(verified);
  if (!parsed || isForbiddenBrowserHost(parsed.hostname)) return null;
  return parsed;
}

function isOriginAllowedForRun(
  host: string,
  allowedOrigins: readonly string[],
  settings: Awaited<ReturnType<typeof readMemberSettings>>,
): boolean {
  const normalized = normalizeBrowserDomain(host);
  if (!normalized || isForbiddenBrowserHost(normalized)) return false;
  if (isDeniedBrowserHost(normalized, effectiveDeniedDomains(settings))) {
    return false;
  }
  if (!isAllowedBrowserHost(normalized, settings)) return false;
  if (allowedOrigins.length === 0) return false;
  return allowedOrigins.some(
    (domain) => domain !== "*" && browserHostMatchesDomain(normalized, domain),
  );
}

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

async function collectAuthorizedStartUrls(
  db: Database,
  loaded: NonNullable<Awaited<ReturnType<typeof loadActivePurchaseRepairRun>>>,
): Promise<Set<string>> {
  const urls = new Set<string>();
  const add = (raw: string | null | undefined) => {
    const parsed = parseVerifiedBrowserUrl(raw);
    if (parsed) urls.add(parsed.toString());
  };
  add(loaded.input.initialUrl);

  const q = repositoryQueries(db);
  if (loaded.input.targetKind === "vendor_account") {
    const vendorId = parseEntityId("vendor", loaded.input.vendorId);
    const vendorAccountId = parseEntityId(
      "vendorAccount",
      loaded.input.vendorAccountId,
    );
    const [vendorRow] = await q
      .select({ website: vendor.website })
      .from(vendor)
      .where(and(eq(vendor.id, vendorId), notDeleted(vendor)))
      .limit(1);
    add(vendorRow?.website);

    const locators = await q
      .select({ detailUrl: browserOrderLocator.detailUrl })
      .from(browserOrderLocator)
      .innerJoin(purchase, eq(purchase.id, browserOrderLocator.purchaseId))
      .where(
        and(
          eq(browserOrderLocator.ledgerPartyId, loaded.member.ledgerPartyId),
          eq(browserOrderLocator.vendorId, vendorId),
          eq(purchase.vendorAccountId, vendorAccountId),
          eq(purchase.vendorId, vendorId),
          memberOwnsPurchase(loaded.member),
          notDeleted(purchase),
        ),
      )
      .orderBy(desc(browserOrderLocator.updatedAt))
      .limit(20);
    for (const loc of locators) add(loc.detailUrl);
    return urls;
  }

  if (loaded.input.targetKind === "product") {
    const productId = parseEntityId("product", loaded.input.productId);
    const extRows = await q
      .select({ url: entityExternalId.url })
      .from(entityExternalId)
      .where(
        and(
          eq(entityExternalId.entityId, productId),
          eq(entityExternalId.entityKind, "product"),
          notDeleted(entityExternalId),
        ),
      )
      .limit(15);
    for (const ext of extRows) add(ext.url);

    const evRows = await q
      .select({ url: browserProductEvidence.url })
      .from(browserProductEvidence)
      .where(
        and(
          eq(browserProductEvidence.ledgerPartyId, loaded.member.ledgerPartyId),
          eq(browserProductEvidence.productId, productId),
        ),
      )
      .orderBy(desc(browserProductEvidence.observedAt))
      .limit(15);
    for (const ev of evRows) add(ev.url);
    return urls;
  }

  const purchaseId = parseEntityId("purchase", loaded.input.purchaseId);
  const locators = await q
    .select({ detailUrl: browserOrderLocator.detailUrl })
    .from(browserOrderLocator)
    .where(
      and(
        eq(browserOrderLocator.ledgerPartyId, loaded.member.ledgerPartyId),
        eq(browserOrderLocator.purchaseId, purchaseId),
      ),
    )
    .limit(10);
  for (const loc of locators) add(loc.detailUrl);

  const [purchaseRow] = await q
    .select({ vendorId: purchase.vendorId })
    .from(purchase)
    .where(
      and(
        eq(purchase.id, purchaseId),
        memberOwnsPurchase(loaded.member),
        notDeleted(purchase),
      ),
    )
    .limit(1);
  if (purchaseRow?.vendorId) {
    const [vendorRow] = await q
      .select({ website: vendor.website })
      .from(vendor)
      .where(and(eq(vendor.id, purchaseRow.vendorId), notDeleted(vendor)))
      .limit(1);
    add(vendorRow?.website);
  }
  return urls;
}

async function collectRunObservedStagedKeys(
  db: Database,
  runId: RunId,
  generation: string,
): Promise<Set<string>> {
  const rows = await repositoryQueries(db)
    .select({ observation: browserAgentCommand.observation })
    .from(browserAgentCommand)
    .where(
      and(
        eq(browserAgentCommand.runId, runId),
        eq(browserAgentCommand.generation, generation),
        eq(browserAgentCommand.status, "completed"),
      ),
    );
  const keys = new Set<string>();
  for (const row of rows) {
    for (const img of row.observation?.images ?? []) {
      if (img.stagedMediaKey) keys.add(img.stagedMediaKey);
    }
  }
  return keys;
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
  const imageIds: ReturnType<typeof parseEntityId<"image">>[] = [];
  for (const code of shortcodes) {
    const resolved = await resolveLiveShortcode(db, code, "image");
    if (resolved) imageIds.push(parseEntityId("image", resolved));
  }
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

/**
 * Buffer a typed Pi signal on `PurchaseImportRunAgentHost` and wake the Run
 * actor so the signal is delivered inside `workPage(claim)` under a live
 * Run Pass claim — never bypassing the coordinator fence.
 */
async function deliverPurchaseRepairSignal(input: {
  runId: RunId;
  signalKind: "browser_command" | "member_intervention" | "member_approval";
  taskId: string;
  key: string;
  value: Record<string, unknown>;
}): Promise<{ ok: boolean; status: number; error?: string }> {
  const agents = getPurchaseImportRunAgentNamespace();
  if (!agents) return { ok: false, status: 503, error: "Agent unavailable" };
  const stub = agents.getByName(
    importRunAgentIdentity(input.runId, "purchase_repair"),
  );
  const delays = [0, 150, 400];
  let last: { ok: boolean; status: number; error?: string } = {
    ok: false,
    status: 503,
    error: "Signal delivery failed",
  };
  for (const delayMs of delays) {
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    try {
      const response = await stub.fetch(
        new Request("https://purchase-agent.internal/signal", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            signalKind: input.signalKind,
            taskId: input.taskId,
            key: input.key,
            value: input.value,
          }),
        }),
      );
      if (response.ok) return { ok: true, status: response.status };
      const body = (await response.json().catch(() => null)) as {
        error?: string;
      } | null;
      last = {
        ok: false,
        status: response.status,
        ...(body?.error ? { error: body.error } : {}),
      };
      // Permanent 4xx refusal: never retry.
      if (response.status >= 400 && response.status < 500) return last;
    } catch (error) {
      last = {
        ok: false,
        status: 503,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
  return last;
}

async function readPendingInterventionFromAgent(runId: RunId): Promise<{
  interventionId: string;
  taskId: string;
  kind: "sign_in" | "captcha" | "missing_url" | "clarification";
  prompt?: string;
  openUrl?: string | null;
} | null> {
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
  const body = (await response.json().catch(() => null)) as {
    pendingIntervention?: {
      interventionId: string;
      taskId: string;
      kind: "sign_in" | "captcha" | "missing_url" | "clarification";
      prompt?: string;
      openUrl?: string | null;
    } | null;
  } | null;
  return body?.pendingIntervention ?? null;
}

async function lockMemberCommands(db: Database, ledgerPartyId: LedgerPartyId) {
  await repositoryQueries(db).execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${"browser-agent-cmd:" + ledgerPartyId}::text, 0))`,
  );
}

async function hasConnectedBrowserGrant(
  db: Database,
  member: CaptureMember,
): Promise<boolean> {
  const [grant] = await repositoryQueries(db)
    .select({ id: browserCompanionGrant.id })
    .from(browserCompanionGrant)
    .where(
      and(
        eq(browserCompanionGrant.userId, member.userId),
        eq(browserCompanionGrant.ledgerPartyId, member.ledgerPartyId),
        isNull(browserCompanionGrant.revokedAt),
        isNotNull(browserCompanionGrant.lastSeenAt),
      ),
    )
    .limit(1);
  return Boolean(grant);
}

async function loadActivePurchaseRepairRun(db: Database, runId: RunId) {
  const [row] = await repositoryQueries(db)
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
    .limit(1);
  if (!row) return null;
  const parsedInput = purchaseRepairRunInput.safeParse(row.input);
  if (!parsedInput.success) return null;
  if (!row.actorUserId || !row.ledgerPartyId) return null;
  return {
    run: row,
    input: parsedInput.data,
    member: {
      userId: row.actorUserId,
      ledgerPartyId: row.ledgerPartyId,
    } satisfies CaptureMember,
  };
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
      ...seeded,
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
    validatedFocusPurchases = owned
      .map((r) => parseShortcodeFor("purchase", r.shortcode))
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
  },
): Promise<StartPurchaseRepairOut> {
  const input = startPurchaseRepairInput.parse(rawInput);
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
          eq(vendorAccount.ledgerPartyId, party.id),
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
    const locators = await q
      .select({ detailUrl: browserOrderLocator.detailUrl })
      .from(browserOrderLocator)
      .innerJoin(purchase, eq(purchase.id, browserOrderLocator.purchaseId))
      .where(
        and(
          eq(browserOrderLocator.ledgerPartyId, party.id),
          eq(browserOrderLocator.vendorId, accountRow.vendorId),
          eq(purchase.vendorAccountId, accountRow.id),
          eq(purchase.vendorId, accountRow.vendorId),
          memberOwnsPurchase(member),
          notDeleted(purchase),
        ),
      )
      .orderBy(desc(browserOrderLocator.updatedAt))
      .limit(10);
    const initialParsed =
      parseVerifiedBrowserUrl(input.url) ??
      parseVerifiedBrowserUrl(vendorRow?.website) ??
      parseVerifiedBrowserUrl(locators[0]?.detailUrl);
    const allowedOrigins = collectOrigins([
      initialParsed?.hostname,
      parseVerifiedBrowserUrl(vendorRow?.website)?.hostname,
      ...locators.map(
        (loc) => parseVerifiedBrowserUrl(loc.detailUrl)?.hostname,
      ),
    ]);
    runVendorId = accountRow.vendorId;
    runVendorAccountId = accountRow.id;
    // Revalidate focused Purchase shortcodes against member-owned live rows on this account.
    const focus = await resolveVendorAccountFocusTargets(
      db,
      member,
      accountRow.id,
      accountRow.vendorId,
      input.focusOrderIds,
      input.focusPurchaseShortcodes,
    );
    runNotes = `${input.mode === "repair" ? "Investigate & repair" : "Investigate"} ${accountRow.shortcode}${vendorRow?.name ? ` (${vendorRow.name})` : ""}`;
    runInput = {
      kind: "purchase_repair",
      targetKind: "vendor_account",
      mode: input.mode,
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
    const [extRows, evRows] = await Promise.all([
      q
        .select({ url: entityExternalId.url })
        .from(entityExternalId)
        .where(
          and(
            eq(entityExternalId.entityId, productRow.id),
            eq(entityExternalId.entityKind, "product"),
            notDeleted(entityExternalId),
          ),
        )
        .limit(10),
      q
        .select({
          url: browserProductEvidence.url,
          vendorId: browserProductEvidence.vendorId,
        })
        .from(browserProductEvidence)
        .where(
          and(
            eq(browserProductEvidence.ledgerPartyId, party.id),
            eq(browserProductEvidence.productId, productRow.id),
          ),
        )
        .orderBy(desc(browserProductEvidence.observedAt))
        .limit(10),
    ]);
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
      ...extRows.map((r) => parseVerifiedBrowserUrl(r.url)?.hostname),
      ...evRows.map((r) => parseVerifiedBrowserUrl(r.url)?.hostname),
    ]);
    runVendorId = evRows[0]?.vendorId ?? productRow.brandId ?? null;
    runNotes = `${input.mode === "repair" ? "Investigate & enrich" : "Investigate"} ${productRow.shortcode} (${productRow.name.slice(0, 80)})`;
    runInput = {
      kind: "purchase_repair",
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

    const [locator] = await q
      .select({ detailUrl: browserOrderLocator.detailUrl })
      .from(browserOrderLocator)
      .where(
        and(
          eq(browserOrderLocator.ledgerPartyId, party.id),
          eq(browserOrderLocator.purchaseId, target.id),
        ),
      )
      .orderBy(desc(browserOrderLocator.updatedAt))
      .limit(1);

    const initialParsed =
      parseVerifiedBrowserUrl(input.url) ??
      parseVerifiedBrowserUrl(locator?.detailUrl);

    const allowedOrigins = collectOrigins([
      initialParsed?.hostname,
      parseVerifiedBrowserUrl(locator?.detailUrl)?.hostname,
      parseVerifiedBrowserUrl(vendorRow?.website)?.hostname,
    ]);

    runVendorId = target.vendorId ?? null;
    runNotes = `${input.mode === "repair" ? "Investigate & repair" : "Investigate"} ${target.shortcode}${vendorRow?.name ? ` (${vendorRow.name})` : ""}`;
    runInput = {
      kind: "purchase_repair",
      targetKind: "purchase",
      mode: input.mode,
      purchaseId: target.id,
      purchaseShortcode: parseShortcodeFor("purchase", target.shortcode),
      initialUrl: initialParsed?.toString() ?? null,
      allowedOrigins,
    };
  }

  const created = await withTransaction(db, async (tx) => {
    if (options?.beforeWrite) {
      await options.beforeWrite(databaseForTransaction(tx));
    }
    const id = runEntityId.parse(crypto.randomUUID());
    const eventId = crypto.randomUUID();
    const persistedRunInput: PurchaseRepairRunInput = options?.targetGrantId
      ? { ...runInput, targetGrantId: options.targetGrantId }
      : runInput;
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
      trigger: runTrigger.enum.manual,
      cause: "member_request",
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
      trigger: runTrigger.enum.manual,
      memberRequested: true,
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

function computePurchaseGaps(snapshot: {
  orderId: string | null;
  orderUrl: string | null;
  expenses: Array<{
    kind: string;
    amountMinor: bigint | number | null;
    future: boolean;
    productShortcode: string | null;
    productHasImage: boolean;
  }>;
  financialAggregate: PurchaseFinancialAggregate;
}): string[] {
  const gaps: string[] = [];
  if (!snapshot.orderId) gaps.push("missing_order_id");
  if (!snapshot.orderUrl) gaps.push("missing_order_url");
  if (
    snapshot.expenses.some(
      (e) =>
        e.kind === expenseLineKindSchema.enum.principal &&
        e.productShortcode === null,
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
  return gaps;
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

async function tryResolveBrandCode(
  db: Database,
  brandName: string | null | undefined,
): Promise<string | null> {
  const trimmed = brandName?.trim();
  if (!trimmed) return null;
  try {
    return await resolveProductBrandName(db, trimmed);
  } catch {
    // SILENT: Brand name resolution is best-effort; caller falls back to notes when unresolved.
    return null;
  }
}

async function loadRelevantCatalogCandidates(
  db: Database,
  queries: readonly string[],
) {
  const seenTitles = new Set<string>();
  const items: Array<{ name: string }> = [];
  for (const raw of queries) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length < 2) continue;
    const key = trimmed.toLowerCase();
    if (seenTitles.has(key)) continue;
    seenTitles.add(key);
    items.push({ name: trimmed.slice(0, 200) });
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
  for (const entry of bulk.entries) {
    for (const c of flattenBulkEntryCandidates(entry)) {
      if (candidateCodes.has(c.shortcode)) continue;
      candidateCodes.add(c.shortcode);
      ordered.push({
        shortcode: c.shortcode,
        name: c.name,
        brand: c.brandName,
      });
      if (ordered.length >= 25) break;
    }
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

/**
 * Resolves all candidate `retailer_sku` issuer sources for a Vendor so catalog
 * lookup, collision checks, and Tier 2 auto-approve read the exact same
 * registered issuer namespace used by `resolveProductIdentifierSource` on
 * Product creation (plus legacy name-derived fallback slug when present).
 */
async function resolveCandidateSkuSources(
  db: Database,
  vendorId: VendorId | null | undefined,
  fallbackSlug: string | null,
): Promise<string[]> {
  const sources = new Set<string>();
  if (vendorId) {
    try {
      const [lookup] = await lookupProductIdentifierSources(db, [{ vendorId }]);
      if (lookup?.source) sources.add(lookup.source);
    } catch {
      // SILENT: best-effort read-only issuer lookup; fallback slug still checked below.
    }
  }
  if (fallbackSlug) sources.add(fallbackSlug);
  return [...sources];
}

export async function searchRepairProductCandidates(
  db: Database,
  runId: RunId,
  rawInput: z.input<typeof searchRepairProductCandidatesInput>,
): Promise<z.infer<typeof searchRepairProductCandidatesResult>> {
  const input = searchRepairProductCandidatesInput.parse(rawInput);
  const loaded = await loadActivePurchaseRepairRun(db, runId);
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

  const skuSources = await resolveCandidateSkuSources(db, vendorId, vendorSlug);

  const bulkItems = input.items.map((item) => ({
    name: item.name,
    ...(item.brand ? { brandName: item.brand } : {}),
    ...(item.sku && skuSources.length > 0
      ? {
          externalIds: skuSources.map((source) => ({
            source,
            kind: "retailer_sku" as const,
            externalId: item.sku!,
          })),
        }
      : {}),
  }));
  const bulk = await lookupBulkProductCandidates(db, {
    items: bulkItems,
    maxCandidatesPerItem: 8,
  });

  const skuChecks =
    skuSources.length > 0
      ? input.items.flatMap((item) =>
          item.sku
            ? skuSources.map((source) => ({
                source,
                kind: "retailer_sku" as const,
                externalId: item.sku!,
              }))
            : [],
        )
      : [];
  const collisions =
    skuChecks.length > 0
      ? await findProductExternalIdCollisions(db, { identifiers: skuChecks })
      : { results: [] };
  const collisionBySku = new Map<
    string,
    { productShortcode: string; productName: string; externalId: string }
  >();
  for (const r of collisions.results) {
    const owner = r.products[0];
    if (owner) {
      collisionBySku.set(r.externalId, {
        productShortcode: owner.id,
        productName: owner.name,
        externalId: r.externalId,
      });
    }
  }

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
      const col = item.sku ? collisionBySku.get(item.sku) : undefined;
      return {
        query: item.name,
        candidates: flat.slice(0, 8).map((c) => ({
          shortcode: c.shortcode,
          name: c.name,
          brand: c.brandName,
          matchReason: c.matchReason,
          hasImage: hasImageMap.get(c.shortcode) ?? false,
        })),
        skuCollision: col ?? null,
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
  const [[brandRow], extRows, evRows] = await Promise.all([
    prodRow.brandId
      ? q
          .select({ name: vendor.name })
          .from(vendor)
          .where(and(eq(vendor.id, prodRow.brandId), notDeleted(vendor)))
          .limit(1)
      : Promise.resolve([]),
    q
      .select({
        provider: entityExternalId.source,
        externalId: entityExternalId.externalId,
        url: entityExternalId.url,
      })
      .from(entityExternalId)
      .where(
        and(
          eq(entityExternalId.entityId, productId),
          eq(entityExternalId.entityKind, "product"),
          notDeleted(entityExternalId),
        ),
      )
      .limit(15),
    q
      .select({ url: browserProductEvidence.url })
      .from(browserProductEvidence)
      .where(
        and(
          eq(browserProductEvidence.ledgerPartyId, member.ledgerPartyId),
          eq(browserProductEvidence.productId, productId),
        ),
      )
      .orderBy(desc(browserProductEvidence.observedAt))
      .limit(15),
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

function mergeUniquePurchases<T extends { id: string }>(
  focused: readonly T[],
  recent: readonly T[],
): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const row of focused) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    out.push(row);
  }
  for (const row of recent) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    out.push(row);
  }
  return out;
}

async function loadVendorAccountContextPurchases(
  db: Database,
  member: CaptureMember,
  vendorAccountId: VendorAccountId,
  vendorId: VendorId,
  focusPurchaseShortcodes?: readonly string[],
) {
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
  const [recent, focused] = await Promise.all([
    q
      .select(cols)
      .from(purchase)
      .where(
        and(
          eq(purchase.vendorAccountId, vendorAccountId),
          eq(purchase.vendorId, vendorId),
          memberOwnsPurchase(member),
          notDeleted(purchase),
        ),
      )
      .orderBy(desc(purchase.date), desc(purchase.createdAt))
      .limit(25),
    focusPurchaseShortcodes?.length
      ? q
          .select(cols)
          .from(purchase)
          .where(
            and(
              inArray(purchase.shortcode, focusPurchaseShortcodes),
              eq(purchase.vendorAccountId, vendorAccountId),
              eq(purchase.vendorId, vendorId),
              memberOwnsPurchase(member),
              notDeleted(purchase),
            ),
          )
          .limit(20)
      : Promise.resolve([]),
  ]);
  return mergeUniquePurchases(focused, recent);
}

export async function loadPurchaseRepairContext(
  db: Database,
  runId: RunId,
): Promise<PurchaseRepairContextResult> {
  const loaded = await loadActivePurchaseRepairRun(db, runId);
  if (!loaded) {
    throw createAppError(
      "RUN_NOT_FOUND",
      "Purchase repair Run is not available.",
    );
  }
  const { input, member } = loaded;
  const q = repositoryQueries(db);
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
    const vendorId = parseEntityId("vendor", input.vendorId);
    const vendorAccountId = parseEntityId(
      "vendorAccount",
      input.vendorAccountId,
    );
    const [[vendorRow], locators, purchaseRows, knownOrderIdRows] =
      await Promise.all([
        q
          .select({ name: vendor.name, website: vendor.website })
          .from(vendor)
          .where(and(eq(vendor.id, vendorId), notDeleted(vendor)))
          .limit(1),
        q
          .select({
            purchaseId: browserOrderLocator.purchaseId,
            detailUrl: browserOrderLocator.detailUrl,
          })
          .from(browserOrderLocator)
          .innerJoin(purchase, eq(purchase.id, browserOrderLocator.purchaseId))
          .where(
            and(
              eq(browserOrderLocator.ledgerPartyId, member.ledgerPartyId),
              eq(browserOrderLocator.vendorId, vendorId),
              eq(purchase.vendorAccountId, vendorAccountId),
              eq(purchase.vendorId, vendorId),
              memberOwnsPurchase(member),
              notDeleted(purchase),
            ),
          )
          .orderBy(desc(browserOrderLocator.updatedAt))
          .limit(40),
        loadVendorAccountContextPurchases(
          db,
          member,
          vendorAccountId,
          vendorId,
          input.focusPurchaseShortcodes,
        ),
        q
          .select({ orderId: purchase.orderId })
          .from(purchase)
          .where(
            and(
              eq(purchase.vendorAccountId, vendorAccountId),
              eq(purchase.vendorId, vendorId),
              memberOwnsPurchase(member),
              notDeleted(purchase),
              isNotNull(purchase.orderId),
            ),
          ),
      ]);

    const knownOrderIds = [
      ...new Set(
        knownOrderIdRows
          .map((row) => row.orderId?.trim())
          .filter((id): id is string => Boolean(id)),
      ),
    ];

    const purchaseIds = purchaseRows.map((p) => p.id);
    const locatorByPurchase = new Map<string, string>();
    const savedOrderUrls: string[] = [];
    const seenUrls = new Set<string>();
    for (const loc of locators) {
      const verified = parseVerifiedBrowserUrl(loc.detailUrl)?.toString();
      if (!verified) continue;
      if (loc.purchaseId && !locatorByPurchase.has(loc.purchaseId)) {
        locatorByPurchase.set(loc.purchaseId, verified);
      }
      if (!seenUrls.has(verified)) {
        seenUrls.add(verified);
        savedOrderUrls.push(verified);
      }
    }

    const [expenseRows, financialAggregates, txRows] = await Promise.all([
      purchaseIds.length > 0
        ? q
            .select({
              purchaseId: expense.purchaseId,
              shortcode: expense.shortcode,
              title: expense.name,
              amountMinor: expense.cost,
              future: expense.future,
              quantity: expense.productQuantity,
              kind: expense.lineKind,
              productId: expense.productId,
            })
            .from(expense)
            .where(
              and(
                inArray(expense.purchaseId, purchaseIds),
                notDeleted(expense),
              ),
            )
            .orderBy(asc(expense.createdAt))
        : Promise.resolve([]),
      loadPurchaseFinancialAggregates(db, purchaseIds),
      purchaseIds.length > 0
        ? q
            .select({
              purchaseId: financialTransactionAllocation.purchaseId,
              shortcode: financialTransaction.shortcode,
              amountMinor: financialTransactionAllocation.amountMinor,
              date: financialTransaction.transactionDate,
              merchant: financialTransaction.merchant,
            })
            .from(financialTransactionAllocation)
            .innerJoin(
              financialTransaction,
              eq(
                financialTransaction.id,
                financialTransactionAllocation.transactionId,
              ),
            )
            .where(
              and(
                inArray(financialTransactionAllocation.purchaseId, purchaseIds),
                liveSettlementAllocationWhere,
              ),
            )
        : Promise.resolve([]),
    ]);

    const linkedProductIds = [
      ...new Set(
        expenseRows
          .map((row) => row.productId)
          .filter((id): id is NonNullable<typeof id> => Boolean(id)),
      ),
    ];
    const productMap = new Map<
      string,
      { shortcode: string; name: string; hasImage: boolean }
    >();
    if (linkedProductIds.length > 0) {
      const products = await q
        .select({
          id: product.id,
          shortcode: product.shortcode,
          name: product.name,
          hasImage: productHasDisplayableImageSql(sql.raw('"Product"."id"')),
        })
        .from(product)
        .where(and(inArray(product.id, linkedProductIds), notDeleted(product)));
      for (const row of products) {
        productMap.set(row.id, {
          shortcode: row.shortcode,
          name: row.name,
          hasImage: Boolean(row.hasImage),
        });
      }
    }

    const catalogCandidates = await loadRelevantCatalogCandidates(
      db,
      expenseRows
        .filter((e) => !e.productId && e.title)
        .map((e) => e.title ?? ""),
    );
    const vendorWebsite =
      parseVerifiedBrowserUrl(vendorRow?.website)?.toString() ?? null;
    const purchases = purchaseRows.map((row) => {
      const rawExpenses = expenseRows.filter((e) => e.purchaseId === row.id);
      const pExpenses = rawExpenses.map((e) => {
        const linked = e.productId ? productMap.get(e.productId) : undefined;
        return {
          shortcode: e.shortcode,
          title: e.title ?? "",
          amount: e.amountMinor !== null ? Number(e.amountMinor) / 100 : null,
          quantity: e.quantity !== null ? Number(e.quantity) : null,
          kind: e.kind,
          productShortcode: linked?.shortcode ?? null,
          productName: linked?.name ?? null,
          productHasImage: linked?.hasImage ?? false,
        };
      });
      const seenTx = new Set<string>();
      const pTxs = txRows
        .filter((t) => {
          if (t.purchaseId !== row.id || seenTx.has(t.shortcode)) return false;
          seenTx.add(t.shortcode);
          return true;
        })
        .map((t) => ({
          shortcode: t.shortcode,
          amount: Number(t.amountMinor) / 100,
          date: t.date ? String(t.date) : null,
          accountName: null,
          merchant: t.merchant ?? null,
        }));
      const locatorUrl = locatorByPurchase.get(row.id) ?? null;
      const statedTotal =
        row.statedTotal !== null ? Number(row.statedTotal) / 100 : null;
      return {
        id: row.id,
        shortcode: row.shortcode,
        vendorName: vendorRow?.name ?? input.vendorName,
        vendorWebsite,
        orderId: row.orderId ?? null,
        orderUrl: locatorUrl,
        purchaseDate: row.date ? String(row.date) : null,
        statedTotal,
        currency: row.sourceCurrency ?? "USD",
        notes: row.notes ?? null,
        locatorDetailUrl: locatorUrl,
        gaps: computePurchaseGaps({
          orderId: row.orderId ?? null,
          orderUrl: locatorUrl,
          expenses: rawExpenses.map((e) => {
            const linked = e.productId
              ? productMap.get(e.productId)
              : undefined;
            return {
              kind: e.kind,
              amountMinor: e.amountMinor,
              future: Boolean(e.future),
              productShortcode: linked?.shortcode ?? null,
              productHasImage: linked?.hasImage ?? false,
            };
          }),
          financialAggregate:
            financialAggregates.get(row.id) ??
            emptyPurchaseFinancialAggregate(),
        }),
        expenses: pExpenses,
        linkedTransactions: pTxs,
      };
    });

    return {
      targetKind: "vendor_account",
      mode: input.mode,
      purchase: null,
      vendorAccount: {
        id: input.vendorAccountId,
        shortcode: input.vendorAccountShortcode,
        vendorName: vendorRow?.name ?? input.vendorName,
        vendorWebsite,
        savedOrderUrls,
        knownOrderIds,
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
      initialUrl: verifiedInitialUrl,
      hasConnectedBrowser,
    };
  }

  const purchaseId = parseEntityId("purchase", input.purchaseId);

  const [purchaseRow] = await q
    .select({
      id: purchase.id,
      shortcode: purchase.shortcode,
      vendorId: purchase.vendorId,
      orderId: purchase.orderId,
      date: purchase.date,
      statedTotal: purchase.statedTotal,
      sourceCurrency: purchase.sourceCurrency,
      notes: purchase.notes,
    })
    .from(purchase)
    .where(
      and(
        eq(purchase.id, purchaseId),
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

  const [vendorRow] = purchaseRow.vendorId
    ? await q
        .select({ name: vendor.name, website: vendor.website })
        .from(vendor)
        .where(and(eq(vendor.id, purchaseRow.vendorId), notDeleted(vendor)))
        .limit(1)
    : [];

  const [locator] = await q
    .select({ detailUrl: browserOrderLocator.detailUrl })
    .from(browserOrderLocator)
    .where(
      and(
        eq(browserOrderLocator.ledgerPartyId, member.ledgerPartyId),
        eq(browserOrderLocator.purchaseId, purchaseId),
      ),
    )
    .orderBy(desc(browserOrderLocator.updatedAt))
    .limit(1);

  const expenseRows = await q
    .select({
      id: expense.id,
      shortcode: expense.shortcode,
      title: expense.name,
      amountMinor: expense.cost,
      future: expense.future,
      quantity: expense.productQuantity,
      kind: expense.lineKind,
      productId: expense.productId,
    })
    .from(expense)
    .where(and(eq(expense.purchaseId, purchaseId), notDeleted(expense)))
    .orderBy(asc(expense.createdAt));

  const linkedProductIds = [
    ...new Set(
      expenseRows
        .map((row) => row.productId)
        .filter((id): id is NonNullable<typeof id> => Boolean(id)),
    ),
  ];

  const productMap = new Map<
    string,
    { shortcode: string; name: string; hasImage: boolean }
  >();
  if (linkedProductIds.length > 0) {
    const products = await q
      .select({
        id: product.id,
        shortcode: product.shortcode,
        name: product.name,
        hasImage: productHasDisplayableImageSql(sql.raw('"Product"."id"')),
      })
      .from(product)
      .where(and(inArray(product.id, linkedProductIds), notDeleted(product)));
    for (const row of products) {
      productMap.set(row.id, {
        shortcode: row.shortcode,
        name: row.name,
        hasImage: Boolean(row.hasImage),
      });
    }
  }

  const linkedTransactions: NonNullable<
    PurchaseRepairContextResult["purchase"]
  >["linkedTransactions"] = [];
  const [financialAggregates, links] = await Promise.all([
    loadPurchaseFinancialAggregates(db, [purchaseId]),
    q
      .select({
        shortcode: financialTransaction.shortcode,
        amountMinor: financialTransactionAllocation.amountMinor,
        date: financialTransaction.transactionDate,
        merchant: financialTransaction.merchant,
      })
      .from(financialTransactionAllocation)
      .innerJoin(
        financialTransaction,
        eq(
          financialTransaction.id,
          financialTransactionAllocation.transactionId,
        ),
      )
      .where(
        and(
          eq(financialTransactionAllocation.purchaseId, purchaseId),
          liveSettlementAllocationWhere,
        ),
      )
      .limit(20),
  ]);
  const seenTx = new Set<string>();
  for (const txRow of links) {
    if (seenTx.has(txRow.shortcode)) continue;
    seenTx.add(txRow.shortcode);
    linkedTransactions.push({
      shortcode: txRow.shortcode,
      amount: Number(txRow.amountMinor) / 100,
      date: txRow.date ? String(txRow.date) : null,
      accountName: null,
      merchant: txRow.merchant ?? null,
    });
  }

  const catalogCandidates = await loadRelevantCatalogCandidates(
    db,
    expenseRows
      .filter((e) => !e.productId && e.title)
      .map((e) => e.title ?? ""),
  );
  const locatorDetailUrl =
    parseVerifiedBrowserUrl(locator?.detailUrl)?.toString() ?? null;
  const orderUrl = locatorDetailUrl ?? verifiedInitialUrl;
  const statedTotal =
    purchaseRow.statedTotal !== null
      ? Number(purchaseRow.statedTotal) / 100
      : null;
  const mappedExpenses = expenseRows.map((row) => {
    const linked = row.productId ? productMap.get(row.productId) : undefined;
    return {
      shortcode: row.shortcode,
      title: row.title ?? "",
      amount: row.amountMinor !== null ? Number(row.amountMinor) / 100 : null,
      quantity: row.quantity !== null ? Number(row.quantity) : null,
      kind: row.kind,
      productShortcode: linked?.shortcode ?? null,
      productName: linked?.name ?? null,
      productHasImage: linked?.hasImage ?? false,
    };
  });

  return {
    targetKind: "purchase",
    mode: input.mode,
    purchase: {
      id: purchaseRow.id,
      shortcode: purchaseRow.shortcode,
      vendorName: vendorRow?.name ?? null,
      vendorWebsite:
        parseVerifiedBrowserUrl(vendorRow?.website)?.toString() ?? null,
      orderId: purchaseRow.orderId ?? null,
      orderUrl,
      purchaseDate: purchaseRow.date ? String(purchaseRow.date) : null,
      statedTotal,
      currency: purchaseRow.sourceCurrency ?? "USD",
      notes: purchaseRow.notes ?? null,
      locatorDetailUrl,
      gaps: computePurchaseGaps({
        orderId: purchaseRow.orderId ?? null,
        orderUrl,
        expenses: expenseRows.map((row) => {
          const linked = row.productId
            ? productMap.get(row.productId)
            : undefined;
          return {
            kind: row.kind,
            amountMinor: row.amountMinor,
            future: Boolean(row.future),
            productShortcode: linked?.shortcode ?? null,
            productHasImage: linked?.hasImage ?? false,
          };
        }),
        financialAggregate:
          financialAggregates.get(purchaseId) ??
          emptyPurchaseFinancialAggregate(),
      }),
      expenses: mappedExpenses,
      linkedTransactions,
      catalogCandidates,
    },
    vendorAccount: null,
    product: null,
    allowedOrigins: input.allowedOrigins,
    initialUrl: verifiedInitialUrl,
    hasConnectedBrowser,
  };
}

// ---- Clef visual verification for staged cover images --------------------

const STAGED_IMAGE_VERDICTS = [
  "product_photo",
  "wrong_product",
  "logo_or_banner",
  "unusable",
] as const;

const CLEF_MAX_BYTES = 4 * 1024 * 1024;

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function classifyStagedImageWithClef(options: {
  db: Database;
  runId: RunId;
  stagedMediaKey: ImageShortcode;
  expectedProduct: string;
  bytes: Uint8Array;
  contentType: string;
}): Promise<z.infer<typeof verifyStagedImageResult>> {
  const clefMime: "image/png" | "image/jpeg" | "image/webp" | null =
    options.contentType === "image/png"
      ? "image/png"
      : options.contentType === "image/jpeg"
        ? "image/jpeg"
        : options.contentType === "image/webp"
          ? "image/webp"
          : null;
  if (!clefMime || options.bytes.byteLength > CLEF_MAX_BYTES) {
    return {
      stagedMediaKey: options.stagedMediaKey,
      verdict: "unusable",
      confidence: 1,
      model: "deterministic-guard",
    };
  }

  const prompt = {
    subject: `Expected product: ${options.expectedProduct}`,
    rules:
      "Classify the attached image for use as a catalog cover photo for the expected product. Choose `product_photo` ONLY when the image clearly depicts the expected product itself. Choose `wrong_product` if it shows a different product. Choose `logo_or_banner` if it is a store logo, icon, promo graphic, shipping badge, or UI banner. Choose `unusable` if it is blurry, blank, placeholder, error graphic, or text-only.",
    choices: STAGED_IMAGE_VERDICTS,
  };
  const images = [
    { content_type: clefMime, base64: bytesToBase64(options.bytes) },
  ];
  const usage = {
    db: options.db,
    runId: options.runId,
    feature: "purchase_import_agent" as const,
    operation: "browser_repair.verify_staged_image",
  };
  const models: readonly SupportedDecisionModel[] = [
    FAST_VISION_DECISION_MODEL,
    VISION_DECISION_MODEL,
  ];

  for (const model of models) {
    try {
      const result = await runDecisionChoice({
        feature: BROWSER_STAGED_IMAGE_VERIFY_FEATURE,
        ...prompt,
        images,
        decisionModel: model,
        usage,
      });
      const verdict =
        result.selectedIndex !== null
          ? (STAGED_IMAGE_VERDICTS[result.selectedIndex] ?? "unusable")
          : "unusable";
      const confidence =
        result.selectedIndex !== null ? result.probability : null;
      if (
        model === FAST_VISION_DECISION_MODEL &&
        confidence !== null &&
        confidence < 0.65
      ) {
        continue;
      }
      return {
        stagedMediaKey: options.stagedMediaKey,
        verdict,
        confidence,
        model,
      };
    } catch {
      // SILENT: fall through to full Clef if clef-flash fails transiently.
    }
  }

  return {
    stagedMediaKey: options.stagedMediaKey,
    verdict: "unusable",
    confidence: null,
    model: VISION_DECISION_MODEL,
  };
}

const CLEF_VERDICT_CACHE_MAX = 128;
const clefVerdictCache = new Map<
  string,
  z.infer<typeof verifyStagedImageResult>
>();

async function classifyStagedImageCached(args: {
  db: Database;
  runId: RunId;
  stagedMediaKey: ImageShortcode;
  expectedProduct: string;
  bytes: Uint8Array;
  digest?: string;
  contentType: string;
}): Promise<z.infer<typeof verifyStagedImageResult>> {
  const digest = args.digest ?? (await sha256Hex(args.bytes));
  const cacheKey = `${args.runId}:${digest}:${args.expectedProduct.trim().toLowerCase()}`;
  const cached = clefVerdictCache.get(cacheKey);
  if (cached) {
    return { ...cached, stagedMediaKey: args.stagedMediaKey };
  }
  const verdict = await classifyStagedImageWithClef({
    db: args.db,
    runId: args.runId,
    stagedMediaKey: args.stagedMediaKey,
    expectedProduct: args.expectedProduct,
    bytes: args.bytes,
    contentType: args.contentType,
  });
  if (verdict.verdict === "product_photo") {
    if (clefVerdictCache.size >= CLEF_VERDICT_CACHE_MAX) {
      const oldest = clefVerdictCache.keys().next().value;
      if (oldest !== undefined) clefVerdictCache.delete(oldest);
    }
    clefVerdictCache.set(cacheKey, verdict);
  }
  return verdict;
}

/**
 * Visually classify a Run-staged image using Cloudflare Workers AI Clef
 * (`@cf/cloudflare/clef-flash` with `@cf/cloudflare/clef` fallback) so Pi
 * never proposes store logos, promo banners, or unrelated products as covers.
 */
export async function verifyStagedImageForRun(
  db: Database,
  runId: RunId,
  rawInput: z.input<typeof verifyStagedImageInput>,
): Promise<z.infer<typeof verifyStagedImageResult>> {
  const input = verifyStagedImageInput.parse(rawInput);
  const loaded = await loadActivePurchaseRepairRun(db, runId);
  if (
    !loaded ||
    loaded.run.status !== "running" ||
    !loaded.run.dispatchEventId
  ) {
    throw createAppError("RUN_CONTROL_REFUSED", "Run is no longer active.");
  }
  const parsedKey = imageShortcode.safeParse(input.stagedMediaKey);
  if (!parsedKey.success) {
    throw createAppError(
      "OPERATION_KIND_UNSUPPORTED",
      "Invalid stagedMediaKey.",
    );
  }
  const observedStagedKeys = await collectRunObservedStagedKeys(
    db,
    runId,
    loaded.run.dispatchEventId,
  );
  if (!observedStagedKeys.has(parsedKey.data)) {
    throw createAppError(
      "OPERATION_KIND_UNSUPPORTED",
      `Staged media ${parsedKey.data} was not observed in this Run.`,
    );
  }
  const resolvedUuid = await resolveLiveShortcode(db, parsedKey.data, "image");
  if (!resolvedUuid) {
    throw createAppError(
      "OPERATION_KIND_UNSUPPORTED",
      `Staged media ${parsedKey.data} is no longer available.`,
    );
  }
  const imageId = parseEntityId("image", resolvedUuid);
  const [row] = await repositoryQueries(db)
    .select({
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
        eq(browserMediaReservation.imageId, imageId),
        eq(browserMediaReservation.userId, loaded.member.userId),
        eq(browserMediaReservation.ledgerPartyId, loaded.member.ledgerPartyId),
        isNull(browserMediaReservation.consumedAt),
        isNull(browserCompanionGrant.revokedAt),
        notDeleted(imageTable),
      ),
    )
    .limit(1);
  if (!row) {
    throw createAppError(
      "OPERATION_KIND_UNSUPPORTED",
      `Staged media ${parsedKey.data} has no live member reservation.`,
    );
  }
  if (row.byteLength > CLEF_MAX_BYTES) {
    return {
      stagedMediaKey: parsedKey.data,
      verdict: "unusable",
      confidence: 1,
      model: "deterministic-guard",
    };
  }
  const objectRes = await getS3Object(row.key);
  if (!objectRes.ok) {
    throw createAppError(
      "OPERATION_KIND_UNSUPPORTED",
      `Staged media ${parsedKey.data} bytes could not be read.`,
    );
  }
  const bytes = new Uint8Array(await objectRes.arrayBuffer());
  if (bytes.byteLength !== row.byteLength) {
    return {
      stagedMediaKey: parsedKey.data,
      verdict: "unusable",
      confidence: 1,
      model: "deterministic-guard",
    };
  }
  return classifyStagedImageCached({
    db,
    runId,
    stagedMediaKey: parsedKey.data,
    expectedProduct: input.expectedProduct,
    bytes,
    contentType: row.contentType,
  });
}

// ---- Pi -> Server browser command queue ----------------------------------

export async function enqueueBrowserCommand(
  db: Database,
  runId: RunId,
  rawInput: z.input<typeof enqueueBrowserCommandInput>,
) {
  const input = enqueueBrowserCommandInput.parse(rawInput);
  const loaded = await loadActivePurchaseRepairRun(db, runId);
  if (!loaded || loaded.run.status !== "running") {
    return { status: "refused" as const, reason: "Run is no longer active." };
  }
  if (loaded.run.dispatchEventId !== input.generation) {
    return {
      status: "refused" as const,
      reason: "Run generation has advanced; this command is stale.",
    };
  }
  const parsedUrl = parseVerifiedBrowserUrl(input.url);
  if (!parsedUrl) {
    return {
      status: "refused" as const,
      reason:
        "URL failed Cubby's verifiedPageUrl safety policy (only safe read-only HTTPS page URLs are allowed).",
    };
  }
  const settings = await readMemberSettings(db, loaded.member);
  if (
    !isOriginAllowedForRun(
      parsedUrl.hostname,
      loaded.input.allowedOrigins,
      settings,
    )
  ) {
    return {
      status: "refused" as const,
      reason: `Host ${parsedUrl.hostname} is outside this Purchase's approved origins or is denied.`,
    };
  }
  const normalizedTarget = parsedUrl.toString();
  if (input.kind === "read") {
    const startUrls = await collectAuthorizedStartUrls(db, loaded);
    if (!startUrls.has(normalizedTarget)) {
      return {
        status: "refused" as const,
        reason:
          "browser_read may only open authorized starting URLs for this Purchase. Use browser_follow for discovered page links or ask_member(kind='missing_url') for a new URL.",
      };
    }
  } else if (input.kind === "follow") {
    const observedRows = await repositoryQueries(db)
      .select({ observation: browserAgentCommand.observation })
      .from(browserAgentCommand)
      .where(
        and(
          eq(browserAgentCommand.runId, runId),
          eq(browserAgentCommand.generation, input.generation),
          eq(browserAgentCommand.status, "completed"),
        ),
      );
    const observedLink = observedRows.some((row) =>
      (row.observation?.links ?? []).some(
        (link) =>
          parseVerifiedBrowserUrl(link.href)?.toString() === normalizedTarget,
      ),
    );
    if (!observedLink) {
      return {
        status: "refused" as const,
        reason:
          "browser_follow may only navigate to a verified link observed on an earlier page in this Run.",
      };
    }
  } else {
    const [startUrls, priorRows] = await Promise.all([
      collectAuthorizedStartUrls(db, loaded),
      repositoryQueries(db)
        .select({
          url: browserAgentCommand.url,
          observation: browserAgentCommand.observation,
        })
        .from(browserAgentCommand)
        .where(
          and(
            eq(browserAgentCommand.runId, runId),
            eq(browserAgentCommand.generation, input.generation),
          ),
        ),
    ]);
    const seenBefore =
      startUrls.has(normalizedTarget) ||
      priorRows.some(
        (row) =>
          parseVerifiedBrowserUrl(row.url)?.toString() === normalizedTarget ||
          parseVerifiedBrowserUrl(row.observation?.finalUrl)?.toString() ===
            normalizedTarget,
      );
    if (!seenBefore) {
      return {
        status: "refused" as const,
        reason:
          "browser_reread may only re-read an authorized starting URL or a page already visited in this Run.",
      };
    }
  }

  return withTransaction(db, async (tx) => {
    await lockMemberCommands(
      databaseForTransaction(tx),
      loaded.member.ledgerPartyId,
    );
    const [existing] = await tx
      .select()
      .from(browserAgentCommand)
      .where(
        and(
          eq(browserAgentCommand.id, input.commandId),
          eq(browserAgentCommand.runId, runId),
        ),
      )
      .limit(1);

    if (existing) {
      if (existing.status === "completed" && existing.observation) {
        return {
          status: "already_completed" as const,
          commandId: existing.id,
          observation: existing.observation,
        };
      }
      if (existing.status === "failed" || existing.status === "expired") {
        return {
          status: "already_failed" as const,
          commandId: existing.id,
          url: existing.url,
          errorCode: existing.errorCode ?? existing.status,
          errorMessage:
            existing.errorMessage ?? `Browser command ${existing.status}.`,
        };
      }
      return {
        status: "queued" as const,
        commandId: existing.id,
        url: existing.url,
        expiresAt: existing.expiresAt.toISOString(),
        hasConnectedBrowser: await hasConnectedBrowserGrant(
          databaseForTransaction(tx),
          loaded.member,
        ),
      };
    }

    // Instant Pi: if Chrome seeded a fresh, verified observation of this exact
    // URL when launching the Run, return it immediately without parking.
    if (input.kind === "read") {
      const [seeded] = await tx
        .select()
        .from(browserAgentCommand)
        .where(
          and(
            eq(browserAgentCommand.runId, runId),
            eq(browserAgentCommand.generation, input.generation),
            eq(browserAgentCommand.piTaskId, "seed"),
            eq(browserAgentCommand.status, "completed"),
            eq(browserAgentCommand.url, normalizedTarget),
          ),
        )
        .limit(1);
      if (seeded?.observation) {
        return {
          status: "already_completed" as const,
          commandId: seeded.id,
          observation: seeded.observation,
        };
      }
    }

    const [countRow] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(browserAgentCommand)
      .where(eq(browserAgentCommand.runId, runId));
    if ((countRow?.count ?? 0) >= BROWSER_COMMAND_MAX_OBSERVATIONS) {
      return {
        status: "refused" as const,
        reason: `Observation limit (${BROWSER_COMMAND_MAX_OBSERVATIONS}) reached for this Run.`,
      };
    }

    const now = new Date();
    const expiresAt = new Date(now.getTime() + BROWSER_COMMAND_TTL_MS);
    await tx.insert(browserAgentCommand).values({
      id: input.commandId,
      runId,
      ledgerPartyId: loaded.member.ledgerPartyId,
      userId: loaded.member.userId,
      generation: input.generation,
      piTaskId: input.piTaskId,
      kind: input.kind,
      url: parsedUrl.toString(),
      expectedHost: parsedUrl.hostname.toLowerCase(),
      sectionHint: input.sectionHint ?? null,
      status: "pending",
      targetGrantId: loaded.input.targetGrantId ?? null,
      expiresAt,
      createdAt: now,
      updatedAt: now,
    });

    return {
      status: "queued" as const,
      commandId: input.commandId,
      url: parsedUrl.toString(),
      expiresAt: expiresAt.toISOString(),
      hasConnectedBrowser: await hasConnectedBrowserGrant(
        databaseForTransaction(tx),
        loaded.member,
      ),
    };
  });
}

export async function readBrowserCommand(
  db: Database,
  runId: RunId,
  rawInput: z.input<typeof readBrowserCommandInput>,
) {
  const input = readBrowserCommandInput.parse(rawInput);
  const [row] = await repositoryQueries(db)
    .select()
    .from(browserAgentCommand)
    .where(
      and(
        eq(browserAgentCommand.id, input.commandId),
        eq(browserAgentCommand.runId, runId),
      ),
    )
    .limit(1);
  if (!row) {
    return {
      commandId: input.commandId,
      status: "expired" as const,
      url: null,
      observation: null,
      errorCode: "not_found",
      errorMessage: "Browser command was not found.",
    };
  }
  if (
    input.expireIfPending &&
    (row.status === "pending" || row.status === "claimed")
  ) {
    const now = new Date();
    const updated = await repositoryQueries(db)
      .update(browserAgentCommand)
      .set({
        status: "expired",
        claimedByGrantId: null,
        claimToken: null,
        claimExpiresAt: null,
        errorCode: "timeout",
        errorMessage:
          "Timed out waiting for Chrome to complete the page observation.",
        updatedAt: now,
        completedAt: now,
      })
      .where(
        and(
          eq(browserAgentCommand.id, row.id),
          inArray(browserAgentCommand.status, ["pending", "claimed"]),
        ),
      )
      .returning();
    if (updated.length === 1) {
      return {
        commandId: row.id,
        status: "expired" as const,
        url: row.url,
        observation: null,
        errorCode: "timeout",
        errorMessage:
          "Timed out waiting for Chrome to complete the page observation.",
      };
    }
    // Concurrent settlement won the race; re-read and return the winner.
    const [latest] = await repositoryQueries(db)
      .select()
      .from(browserAgentCommand)
      .where(
        and(
          eq(browserAgentCommand.id, row.id),
          eq(browserAgentCommand.runId, runId),
        ),
      )
      .limit(1);
    if (latest) {
      return {
        commandId: latest.id,
        status: latest.status,
        url: latest.url,
        observation: latest.observation ?? null,
        errorCode: latest.errorCode ?? null,
        errorMessage: latest.errorMessage ?? null,
      };
    }
  }
  return {
    commandId: row.id,
    status: row.status,
    url: row.url,
    observation: row.observation ?? null,
    errorCode: row.errorCode ?? null,
    errorMessage: row.errorMessage ?? null,
  };
}

// ---- Chrome claim & result reporting -------------------------------------

export async function claimNextBrowserCommand(
  db: Database,
  grant: ActiveGrant,
  now = new Date(),
): Promise<BrowserAgentCommandClaimOut> {
  return withGrantFence(db, grant, async (tx) => {
    await lockMemberCommands(tx, grant.member.ledgerPartyId);
    const q = repositoryQueries(tx);

    // Expire overdue pending/claimed commands.
    await q
      .update(browserAgentCommand)
      .set({
        status: "expired",
        errorCode: "timeout",
        errorMessage: "Command expired before Chrome returned a result.",
        claimedByGrantId: null,
        claimToken: null,
        claimExpiresAt: null,
        updatedAt: now,
        completedAt: now,
      })
      .where(
        and(
          eq(browserAgentCommand.ledgerPartyId, grant.member.ledgerPartyId),
          inArray(browserAgentCommand.status, ["pending", "claimed"]),
          lt(browserAgentCommand.expiresAt, now),
        ),
      );

    // Release lapsed leases while command TTL is still alive.
    await q
      .update(browserAgentCommand)
      .set({
        status: "pending",
        claimedByGrantId: null,
        claimToken: null,
        claimExpiresAt: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(browserAgentCommand.ledgerPartyId, grant.member.ledgerPartyId),
          eq(browserAgentCommand.status, "claimed"),
          lt(browserAgentCommand.claimExpiresAt, now),
          gt(browserAgentCommand.expiresAt, now),
        ),
      );

    const settings = await readMemberSettings(tx, grant.member);
    const candidates = await q
      .select({
        command: browserAgentCommand,
        runShortcode: runTable.shortcode,
        runStatus: runTable.status,
        runGeneration: runTable.dispatchEventId,
        runInput: runTable.input,
      })
      .from(browserAgentCommand)
      .innerJoin(runTable, eq(runTable.id, browserAgentCommand.runId))
      .where(
        and(
          eq(browserAgentCommand.ledgerPartyId, grant.member.ledgerPartyId),
          eq(browserAgentCommand.userId, grant.member.userId),
          eq(browserAgentCommand.status, "pending"),
          gt(browserAgentCommand.expiresAt, now),
          or(
            isNull(browserAgentCommand.targetGrantId),
            eq(browserAgentCommand.targetGrantId, grant.grantId),
          ),
          isNull(runTable.deletedAt),
          isNull(runTable.retiredAt),
        ),
      )
      .orderBy(asc(browserAgentCommand.createdAt))
      .limit(10);

    const valid: typeof candidates = [];
    const staleIds: string[] = [];
    for (const item of candidates) {
      const parsedRunInput = purchaseRepairRunInput.safeParse(item.runInput);
      const parsedUrl = parseVerifiedBrowserUrl(item.command.url);
      const ok =
        item.runStatus === "running" &&
        item.runGeneration === item.command.generation &&
        parsedRunInput.success &&
        parsedUrl !== null &&
        isOriginAllowedForRun(
          parsedUrl.hostname,
          parsedRunInput.data.allowedOrigins,
          settings,
        );
      if (ok) valid.push(item);
      else staleIds.push(item.command.id);
    }
    if (staleIds.length > 0) {
      await q
        .update(browserAgentCommand)
        .set({
          status: "cancelled",
          claimToken: null,
          updatedAt: now,
          completedAt: now,
        })
        .where(inArray(browserAgentCommand.id, staleIds));
    }

    const chosen = valid[0];
    if (!chosen) {
      return { command: null, pendingCount: 0 };
    }

    const claimToken = crypto.randomUUID();
    const claimExpiresAt = new Date(
      Math.min(
        now.getTime() + BROWSER_COMMAND_LEASE_MS,
        chosen.command.expiresAt.getTime(),
      ),
    );
    const claimed = await q
      .update(browserAgentCommand)
      .set({
        status: "claimed",
        claimedByGrantId: grant.grantId,
        claimToken,
        claimExpiresAt,
        updatedAt: now,
      })
      .where(
        and(
          eq(browserAgentCommand.id, chosen.command.id),
          eq(browserAgentCommand.status, "pending"),
          gt(browserAgentCommand.expiresAt, now),
        ),
      )
      .returning({ id: browserAgentCommand.id });
    if (claimed.length !== 1) {
      return { command: null, pendingCount: 0 };
    }

    return {
      command: {
        id: chosen.command.id,
        claimToken,
        runShortcode: parseShortcodeFor("run", chosen.runShortcode),
        kind: chosen.command.kind,
        url: chosen.command.url,
        expectedHost: chosen.command.expectedHost,
        sectionHint: chosen.command.sectionHint,
        claimExpiresAt: claimExpiresAt.toISOString(),
      },
      pendingCount: Math.max(0, valid.length - 1),
    };
  });
}

export async function reportBrowserCommandResult(
  db: Database,
  grant: ActiveGrant,
  commandId: string,
  rawInput: BrowserAgentCommandResultInput,
  now = new Date(),
): Promise<BrowserAgentCommandResultOut> {
  const input = browserAgentCommandResultInput.parse(rawInput);
  const settings = await readMemberSettings(db, grant.member);

  const settled = await withGrantFence(db, grant, async (tx) => {
    await lockMemberCommands(tx, grant.member.ledgerPartyId);
    const q = repositoryQueries(tx);
    const [row] = await q
      .select()
      .from(browserAgentCommand)
      .where(
        and(
          eq(browserAgentCommand.id, commandId),
          eq(browserAgentCommand.ledgerPartyId, grant.member.ledgerPartyId),
          eq(browserAgentCommand.userId, grant.member.userId),
        ),
      )
      .limit(1);
    if (!row) {
      return {
        accepted: false,
        status: "expired" as const,
        signal: null,
      };
    }
    if (
      row.status !== "claimed" ||
      row.claimedByGrantId !== grant.grantId ||
      row.claimToken === null ||
      row.claimToken !== input.claimToken ||
      (row.claimExpiresAt && row.claimExpiresAt < now)
    ) {
      return {
        accepted: false,
        status: row.status,
        signal: null,
      };
    }

    const claimFence = and(
      eq(browserAgentCommand.id, row.id),
      eq(browserAgentCommand.status, "claimed"),
      eq(browserAgentCommand.claimedByGrantId, grant.grantId),
      eq(browserAgentCommand.claimToken, input.claimToken),
    );

    const loaded = await loadActivePurchaseRepairRun(tx, row.runId);
    if (
      !loaded ||
      loaded.run.status !== "running" ||
      loaded.run.dispatchEventId !== row.generation
    ) {
      await q
        .update(browserAgentCommand)
        .set({
          status: "cancelled",
          claimedByGrantId: null,
          claimToken: null,
          claimExpiresAt: null,
          updatedAt: now,
          completedAt: now,
        })
        .where(claimFence);
      return { accepted: false, status: "cancelled" as const, signal: null };
    }

    if (input.outcome === "completed") {
      const finalParsed = parseVerifiedBrowserUrl(input.observation.finalUrl);
      if (
        !finalParsed ||
        !isOriginAllowedForRun(
          finalParsed.hostname,
          loaded.input.allowedOrigins,
          settings,
        )
      ) {
        const updated = await q
          .update(browserAgentCommand)
          .set({
            status: "failed",
            claimedByGrantId: null,
            claimToken: null,
            claimExpiresAt: null,
            errorCode: "host_changed",
            errorMessage:
              "Landed page host is not approved or is denied for this member.",
            updatedAt: now,
            completedAt: now,
          })
          .where(claimFence)
          .returning({ status: browserAgentCommand.status });
        if (updated.length !== 1) {
          return { accepted: false, status: "expired" as const, signal: null };
        }
        return {
          accepted: true,
          status: "failed" as const,
          signal: {
            runId: row.runId,
            taskId: row.piTaskId,
            key: row.id,
            value: {
              commandId: row.id,
              status: "failed",
              errorCode: "host_changed",
            },
          },
        };
      }

      const sanitizedLinks = input.observation.links.flatMap((link) => {
        const parsedLink = parseVerifiedBrowserUrl(link.href);
        if (
          !parsedLink ||
          !isOriginAllowedForRun(
            parsedLink.hostname,
            loaded.input.allowedOrigins,
            settings,
          )
        ) {
          return [];
        }
        return [{ ...link, href: parsedLink.toString() }];
      });
      const validLinkRefs = new Set(sanitizedLinks.map((link) => link.ref));
      const sanitizedVisibleOrders = input.observation.visibleOrders?.filter(
        (entry) => validLinkRefs.has(entry.linkRef),
      );
      const sanitizedObservation = {
        ...input.observation,
        finalUrl: finalParsed.toString(),
        origin: finalParsed.origin,
        links: sanitizedLinks,
        ...(sanitizedVisibleOrders
          ? { visibleOrders: sanitizedVisibleOrders }
          : {}),
      };

      const updated = await q
        .update(browserAgentCommand)
        .set({
          status: "completed",
          claimedByGrantId: null,
          claimToken: null,
          claimExpiresAt: null,
          observation: sanitizedObservation,
          errorCode: null,
          errorMessage: null,
          updatedAt: now,
          completedAt: now,
        })
        .where(claimFence)
        .returning({ status: browserAgentCommand.status });
      if (updated.length !== 1) {
        return { accepted: false, status: "expired" as const, signal: null };
      }
      return {
        accepted: true,
        status: "completed" as const,
        signal: {
          runId: row.runId,
          taskId: row.piTaskId,
          key: row.id,
          value: { commandId: row.id, status: "completed" },
        },
      };
    }

    const updated = await q
      .update(browserAgentCommand)
      .set({
        status: "failed",
        claimedByGrantId: null,
        claimToken: null,
        claimExpiresAt: null,
        errorCode: input.errorCode,
        errorMessage: input.errorMessage,
        updatedAt: now,
        completedAt: now,
      })
      .where(claimFence)
      .returning({ status: browserAgentCommand.status });
    if (updated.length !== 1) {
      return { accepted: false, status: "expired" as const, signal: null };
    }
    return {
      accepted: true,
      status: "failed" as const,
      signal: {
        runId: row.runId,
        taskId: row.piTaskId,
        key: row.id,
        value: {
          commandId: row.id,
          status: "failed",
          errorCode: input.errorCode,
          ...(input.observedUrl ? { observedUrl: input.observedUrl } : {}),
        },
      },
    };
  });

  if (settled.signal) {
    const delivered = await deliverPurchaseRepairSignal({
      runId: settled.signal.runId,
      signalKind: "browser_command",
      taskId: settled.signal.taskId,
      key: settled.signal.key,
      value: settled.signal.value,
    });
    if (!delivered.ok && delivered.status >= 500) {
      // Transient DO signal failure after retries: wake the coordinator Run Pass
      // durably via Postgres/Queue so Pi never sleeps until timeout.
      const loadedRun = await loadActivePurchaseRepairRun(
        db,
        settled.signal.runId,
      );
      if (loadedRun?.run.dispatchEventId) {
        await scheduleCoordinatorExecution(db, {
          runId: settled.signal.runId,
          purpose: runPurpose.enum.purchase_repair,
          eventId: loadedRun.run.dispatchEventId,
          trigger: runTrigger.enum.manual,
          memberRequested: true,
        });
      }
    }
  }

  return { accepted: settled.accepted, status: settled.status };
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
  lower: string;
  tokens: Set<string>;
  gtinSpans: Set<string>;
};

type RunObservedProductLink = {
  url: string;
  textTokens: Set<string>;
};

type RunObservedPageEvidence = {
  obsKind: "order" | "order_list" | "product" | "recipe" | "pdf" | "page";
  finalProductUrl: string | null;
  urls: Set<string>;
  productUrls: Set<string>;
  productLinks: RunObservedProductLink[];
  corpusLower: string;
  corpusTokens: Set<string>;
  gtinSpans: Set<string>;
  rawIdentifierValues: Set<string>;
  gtinIdentifierValues: Set<string>;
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

function extractAlnumTokens(text: string): string[] {
  const lower = text.toLowerCase();
  const out: string[] = [];
  let start = -1;
  for (let i = 0; i <= lower.length; i++) {
    const alnum = i < lower.length && isAsciiAlnum(lower.charCodeAt(i));
    if (alnum && start === -1) {
      start = i;
    } else if (!alnum && start !== -1) {
      out.push(lower.slice(start, i));
      start = -1;
    }
  }
  return out;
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
function extractDigitGroupSpans(text: string): Set<string> {
  const spans = new Set<string>();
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
      spans.add(digits);
    }
    i = j;
  }
  return spans;
}

/** True when `needleLower` appears in `haystackLower` bounded by non-alnum chars. */
function containsBoundedToken(
  haystackLower: string,
  needleLower: string,
): boolean {
  if (!needleLower) return false;
  let from = 0;
  while (from <= haystackLower.length - needleLower.length) {
    const idx = haystackLower.indexOf(needleLower, from);
    if (idx === -1) return false;
    const beforeOk =
      idx === 0 || !isAsciiAlnum(haystackLower.charCodeAt(idx - 1));
    const end = idx + needleLower.length;
    const afterOk =
      end === haystackLower.length ||
      !isAsciiAlnum(haystackLower.charCodeAt(end));
    if (beforeOk && afterOk) return true;
    from = idx + 1;
  }
  return false;
}

type RunObservedEvidence = {
  urls: Set<string>;
  pages: RunObservedPageEvidence[];
};

async function collectRunObservedEvidence(
  db: Database,
  runId: RunId,
  generation: string,
  initialUrl?: string | null,
): Promise<RunObservedEvidence> {
  const rows = await repositoryQueries(db)
    .select({
      url: browserAgentCommand.url,
      observation: browserAgentCommand.observation,
    })
    .from(browserAgentCommand)
    .where(
      and(
        eq(browserAgentCommand.runId, runId),
        eq(browserAgentCommand.generation, generation),
        eq(browserAgentCommand.status, "completed"),
      ),
    );
  const urls = new Set<string>();
  const addTo = (set: Set<string>, raw: string | null | undefined) => {
    const parsed = parseVerifiedBrowserUrl(raw);
    if (parsed) set.add(parsed.toString());
  };
  addTo(urls, initialUrl);
  const pages: RunObservedPageEvidence[] = [];
  for (const row of rows) {
    const pageUrls = new Set<string>();
    const productUrls = new Set<string>();
    const productLinks: RunObservedProductLink[] = [];
    addTo(urls, row.url);
    addTo(pageUrls, row.url);
    const obs = row.observation;
    if (!obs) continue;
    addTo(urls, obs.url);
    addTo(urls, obs.finalUrl);
    addTo(pageUrls, obs.url);
    addTo(pageUrls, obs.finalUrl);
    let finalProductUrl: string | null = null;
    if (obs.kind === "product") {
      // Only trust the verified final product URL — never pre-redirect row.url
      // or obs.url, which may be a receipt/order URL that redirected here.
      finalProductUrl =
        parseVerifiedBrowserUrl(obs.finalUrl)?.toString() ?? null;
      if (finalProductUrl) productUrls.add(finalProductUrl);
    }
    for (const link of obs.links ?? []) {
      addTo(urls, link.href);
      addTo(pageUrls, link.href);
      if (link.kind === "product") {
        const parsedLink = parseVerifiedBrowserUrl(link.href)?.toString();
        if (parsedLink) {
          productUrls.add(parsedLink);
          productLinks.push({
            url: parsedLink,
            textTokens: new Set(extractAlnumTokens(link.label ?? "")),
          });
        }
      }
    }
    const rawIdentifierValues = new Set<string>();
    const gtinIdentifierValues = new Set<string>();
    for (const rawVal of Object.values(obs.identifiers ?? {})) {
      const trimmed = rawVal.trim();
      if (!trimmed) continue;
      rawIdentifierValues.add(trimmed.toLowerCase());
      if (isBareGtinValue(trimmed)) {
        gtinIdentifierValues.add(digitsOnlyFromText(trimmed));
      }
    }
    const rawSegments: string[] = [
      ...(obs.text ?? "").split("\n"),
      ...(obs.tables ?? []).flatMap((t) =>
        (t.rows ?? []).map((cells) => cells.join(" ")),
      ),
    ];
    const segments: RunObservedSegment[] = rawSegments
      .map((s) => s.trim().toLowerCase())
      .filter((s) => s.length >= 3)
      .slice(0, 600)
      .map((lower) => ({
        lower,
        tokens: new Set(extractAlnumTokens(lower)),
        gtinSpans: extractDigitGroupSpans(lower),
      }));
    const corpusParts: string[] = [
      obs.title ?? "",
      ...(obs.headings ?? []),
      obs.text ?? "",
      obs.jsonLdSummary ?? "",
      ...(obs.tables ?? []).flatMap((t) => [
        ...(t.caption ? [t.caption] : []),
        ...(t.rows ?? []).flat(),
      ]),
    ];
    const corpusLower = corpusParts.join("\n").toLowerCase();
    pages.push({
      obsKind: obs.kind,
      finalProductUrl,
      urls: pageUrls,
      productUrls,
      productLinks,
      corpusLower,
      corpusTokens: new Set(extractAlnumTokens(corpusLower)),
      gtinSpans: extractDigitGroupSpans(corpusLower),
      rawIdentifierValues,
      gtinIdentifierValues,
      segments,
    });
  }
  return { urls, pages };
}

async function collectRunObservedUrls(
  db: Database,
  runId: RunId,
  generation: string,
  initialUrl?: string | null,
): Promise<Set<string>> {
  return (await collectRunObservedEvidence(db, runId, generation, initialUrl))
    .urls;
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
    { kind: string; productId: ProductId | null; title: string }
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
    const [expRows, locRows, vendorRows] = await Promise.all([
      pIds.length > 0
        ? q
            .select({
              purchaseId: expense.purchaseId,
              shortcode: expense.shortcode,
              kind: expense.lineKind,
              productId: expense.productId,
              title: expense.name,
            })
            .from(expense)
            .where(and(inArray(expense.purchaseId, pIds), notDeleted(expense)))
        : Promise.resolve([]),
      pIds.length > 0
        ? q
            .select({
              purchaseId: browserOrderLocator.purchaseId,
              detailUrl: browserOrderLocator.detailUrl,
            })
            .from(browserOrderLocator)
            .where(
              and(
                inArray(browserOrderLocator.purchaseId, pIds),
                eq(
                  browserOrderLocator.ledgerPartyId,
                  loaded.member.ledgerPartyId,
                ),
              ),
            )
        : Promise.resolve([]),
      vIds.length > 0
        ? q
            .select({ id: vendor.id, name: vendor.name })
            .from(vendor)
            .where(and(inArray(vendor.id, vIds), notDeleted(vendor)))
        : Promise.resolve([]),
    ]);
    const vendorNameById = new Map(vendorRows.map((v) => [v.id, v.name]));
    const locatorByPurchase = new Map<string, string | null>();
    for (const loc of locRows) {
      if (loc.purchaseId && !locatorByPurchase.has(loc.purchaseId)) {
        locatorByPurchase.set(
          loc.purchaseId,
          parseVerifiedBrowserUrl(loc.detailUrl)?.toString() ?? null,
        );
      }
    }
    const expByPurchase = new Map<
      string,
      Map<string, { kind: string; productId: ProductId | null; title: string }>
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
        productId: e.productId,
        title: e.title,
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

const EXPENSE_TITLE_STOP_WORDS = new Set([
  "a",
  "an",
  "as",
  "at",
  "by",
  "of",
  "on",
  "or",
  "to",
  "the",
  "and",
  "for",
  "with",
  "from",
  "pack",
  "item",
  "order",
  "purchase",
  "qty",
]);

const EXPENSE_TITLE_UNIT_TOKENS = new Set([
  "oz",
  "fl",
  "ml",
  "lb",
  "lbs",
  "kg",
  "mg",
  "qt",
  "pt",
  "ct",
  "pk",
  "pc",
  "pcs",
  "ea",
  "in",
  "ft",
  "cm",
  "mm",
  "gb",
  "tb",
  "mb",
  "count",
  "size",
]);

function hasAsciiDigit(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (isAsciiDigit(text.charCodeAt(i))) return true;
  }
  return false;
}

function tokenSetCorroboratesTitle(
  tokenSet: ReadonlySet<string>,
  title: string,
): boolean {
  const uniqueTokens = [...new Set(extractAlnumTokens(title))];
  const numericTokens: string[] = [];
  const variantTokens: string[] = [];
  const wordTokens: string[] = [];
  for (const tok of uniqueTokens) {
    if (hasAsciiDigit(tok)) {
      numericTokens.push(tok);
      continue;
    }
    if (EXPENSE_TITLE_UNIT_TOKENS.has(tok)) {
      variantTokens.push(tok);
      continue;
    }
    if (EXPENSE_TITLE_STOP_WORDS.has(tok)) continue;
    if (tok.length === 1) {
      variantTokens.push(tok);
      continue;
    }
    if (tok.length >= 2) {
      wordTokens.push(tok);
    }
  }
  if (numericTokens.length === 0 && wordTokens.length === 0) {
    return false;
  }
  // Require every quantity/model number, unit, and single-letter size/variant
  // token independently of word overlap (blocks "12 oz" vs "16 oz", "5 lb" vs
  // "5 kg", and "Size M" vs "Size L" without inflating the word denominator).
  for (const numTok of numericTokens) {
    if (!tokenSet.has(numTok)) return false;
  }
  for (const varTok of variantTokens) {
    if (!tokenSet.has(varTok)) return false;
  }
  if (wordTokens.length === 0) return true;
  // Evaluate distinguishing word tokens independently of shared quantities/units/sizes.
  let hits = 0;
  for (const tok of wordTokens) {
    if (tokenSet.has(tok)) hits++;
  }
  const required =
    wordTokens.length <= 2
      ? wordTokens.length
      : Math.min(
          wordTokens.length,
          Math.max(2, Math.ceil(wordTokens.length * 0.75)),
        );
  return hits >= required;
}

function pageCorroboratesExpenseTitle(
  page: RunObservedPageEvidence,
  expenseTitle: string,
): boolean {
  return tokenSetCorroboratesTitle(page.corpusTokens, expenseTitle);
}

function segmentContainsIdentifier(
  seg: RunObservedSegment,
  kind: "gtin" | "sku",
  value: string,
): boolean {
  if (kind === "gtin") return seg.gtinSpans.has(value);
  return containsBoundedToken(seg.lower, value.toLowerCase());
}

function pageContainsIdentifier(
  page: RunObservedPageEvidence,
  kind: "gtin" | "sku",
  value: string,
): boolean {
  if (kind === "gtin") {
    return page.gtinIdentifierValues.has(value) || page.gtinSpans.has(value);
  }
  const lower = value.toLowerCase();
  return (
    page.rawIdentifierValues.has(lower) ||
    containsBoundedToken(page.corpusLower, lower)
  );
}

/**
 * Checks whether an observed page associates `titles` with `identifier` at the
 * item level (either on a dedicated `"product"` page, or within the same
 * receipt line/table-row segment — never page-wide on order/receipt/list pages).
 */
function pageAssociatesIdentifierWithTitles(
  page: RunObservedPageEvidence,
  titles: readonly string[],
  kind: "gtin" | "sku",
  value: string,
): boolean {
  if (
    page.obsKind === "product" &&
    titles.every((t) => pageCorroboratesExpenseTitle(page, t)) &&
    pageContainsIdentifier(page, kind, value)
  ) {
    return true;
  }
  return page.segments.some(
    (seg) =>
      titles.every((t) => tokenSetCorroboratesTitle(seg.tokens, t)) &&
      segmentContainsIdentifier(seg, kind, value),
  );
}

/**
 * Checks whether an observed page associates `titles` with `productUrl`
 * (either via the verified final URL of a dedicated `"product"` observation, or
 * via an explicit product link whose anchor label corroborates `titles`).
 */
function pageAssociatesProductUrlWithTitles(
  page: RunObservedPageEvidence,
  titles: readonly string[],
  normalizedUrl: string,
): boolean {
  if (!page.productUrls.has(normalizedUrl)) return false;
  if (
    page.obsKind === "product" &&
    page.finalProductUrl === normalizedUrl &&
    titles.every((t) => pageCorroboratesExpenseTitle(page, t))
  ) {
    return true;
  }
  return page.productLinks.some(
    (link) =>
      link.url === normalizedUrl &&
      titles.every((t) => tokenSetCorroboratesTitle(link.textTokens, t)),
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
    for (const id of identifiers) {
      if (
        !observedEvidence.pages.some((p) =>
          pageAssociatesIdentifierWithTitles(
            p,
            [expenseTitle],
            id.kind,
            id.value,
          ),
        )
      ) {
        return false;
      }
    }
    if (
      normalizedUrl &&
      !observedEvidence.pages.some((p) =>
        pageAssociatesProductUrlWithTitles(p, [expenseTitle], normalizedUrl),
      )
    ) {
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
    !observedEvidence.pages.some((p) =>
      pageAssociatesProductUrlWithTitles(p, titles, normalizedUrl),
    )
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
  const skuSources = sku
    ? await resolveCandidateSkuSources(db, vendorId, vendorSlug)
    : [];
  const bulk = await lookupBulkProductCandidates(db, {
    items: [
      {
        name: createProduct.name,
        ...(createProduct.brand ? { brandName: createProduct.brand } : {}),
        ...(sku && skuSources.length > 0
          ? {
              externalIds: skuSources.map((source) => ({
                source,
                kind: "retailer_sku" as const,
                externalId: sku,
              })),
            }
          : {}),
      },
    ],
    maxCandidatesPerItem: 8,
  });
  const candidates = flattenBulkEntryCandidates(bulk.entries[0]);
  const hasStrongCatalogMatch = candidates.some(
    (c) => c.matchReason === "external_id" || c.matchReason === "exact_name",
  );
  let hasSkuCollision = false;
  if (sku && skuSources.length > 0) {
    const cols = await findProductExternalIdCollisions(db, {
      identifiers: skuSources.map((source) => ({
        source,
        kind: "retailer_sku" as const,
        externalId: sku,
      })),
    });
    hasSkuCollision = cols.results.some((r) => r.products.length > 0);
  }
  return !hasStrongCatalogMatch && !hasSkuCollision ? 2 : 3;
}

async function classifyActionAutoTier(
  db: Database,
  member: CaptureMember,
  action: BrowserRepairAction,
  pInfo: PartitionPurchaseInfo | undefined,
  prodInfoByCode: ReadonlyMap<string, PartitionProductInfo>,
  observedEvidence: RunObservedEvidence,
): Promise<1 | 2 | 3 | 4> {
  const observedUrls = observedEvidence.urls;
  if (action.kind === "note_financial_discrepancy") return 4;

  if (action.kind === "record_browser_evidence") {
    const normalized = action.detailUrl
      ? (parseVerifiedBrowserUrl(action.detailUrl)?.toString() ?? null)
      : null;
    const conflicts = Boolean(
      normalized &&
      pInfo?.locatorDetailUrl &&
      pInfo.locatorDetailUrl !== normalized,
    );
    return (!normalized || observedUrls.has(normalized)) && !conflicts ? 1 : 3;
  }

  if (action.kind === "update_purchase_metadata") {
    const overwritesOrder = Boolean(
      action.orderId && pInfo?.orderId && pInfo.orderId !== action.orderId,
    );
    const normalizedLoc = action.orderLocatorUrl
      ? (parseVerifiedBrowserUrl(action.orderLocatorUrl)?.toString() ?? null)
      : null;
    const conflictsLoc = Boolean(
      normalizedLoc &&
      pInfo?.locatorDetailUrl &&
      pInfo.locatorDetailUrl !== normalizedLoc,
    );
    const observedOk = !normalizedLoc || observedUrls.has(normalizedLoc);
    return !overwritesOrder && !conflictsLoc && observedOk ? 1 : 3;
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
  if (
    !exp ||
    exp.kind !== expenseLineKindSchema.enum.principal ||
    exp.productId !== null
  ) {
    return 3;
  }
  const principalCount = [...(pInfo?.expensesByCode.values() ?? [])].filter(
    (e) => e.kind === expenseLineKindSchema.enum.principal,
  ).length;
  if (action.existingProductShortcode) {
    return classifyExistingProductLinkTier(
      db,
      member,
      exp.title,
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
    exp.title,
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

  // Hold any duplicate createProduct SKU or normalized name within the same
  // proposal for member review so two Tier 2 actions never create duplicates.
  const createSkuCounts = new Map<string, number>();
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
      if (
        (skuKey && (createSkuCounts.get(skuKey) ?? 0) > 1) ||
        (normName && (createNameCounts.get(normName) ?? 0) > 1)
      ) {
        tier = 3;
      }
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
  observedStagedKeys: ReadonlySet<string>,
  observedUrls: ReadonlySet<string>,
  settings: Awaited<ReturnType<typeof readMemberSettings>>,
) {
  const defaultPurchaseCode =
    runInput.targetKind !== "vendor_account" &&
    runInput.targetKind !== "product"
      ? runInput.purchaseShortcode
      : "";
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
        !observedStagedKeys.has(action.createProduct.stagedMediaKey)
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
      if (!observedStagedKeys.has(action.stagedMediaKey)) {
        throw createAppError(
          "OPERATION_KIND_UNSUPPORTED",
          `Action ${action.id} references staged media not observed in this Run.`,
        );
      }
    } else if (action.kind === "update_purchase_metadata") {
      if (action.orderLocatorUrl) {
        const parsed = parseVerifiedBrowserUrl(action.orderLocatorUrl);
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
            `Action ${action.id} references an orderLocatorUrl that was not observed on an approved origin in this Run.`,
          );
        }
      }
    } else if (action.kind === "record_browser_evidence") {
      if (action.detailUrl) {
        const parsed = parseVerifiedBrowserUrl(action.detailUrl);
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
            `Action ${action.id} references a detailUrl that was not observed on an approved origin in this Run.`,
          );
        }
      }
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

export async function saveBrowserRepairProposal(
  db: Database,
  runId: RunId,
  rawInput: z.input<typeof saveBrowserRepairProposalInput>,
) {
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

  const [observedStagedKeys, observedEvidence, settings] = await Promise.all([
    collectRunObservedStagedKeys(db, runId, input.generation),
    collectRunObservedEvidence(
      db,
      runId,
      input.generation,
      loaded.input.initialUrl,
    ),
    readMemberSettings(db, loaded.member),
  ]);
  const observedUrls = observedEvidence.urls;

  validateProposalActionReferences(
    input.proposal.actions,
    loaded.input,
    expensesByPurchase,
    observedStagedKeys,
    observedUrls,
    settings,
  );

  for (const finding of input.proposal.findings) {
    if (finding.sourceUrl) {
      const parsed = parseVerifiedBrowserUrl(finding.sourceUrl);
      if (
        !parsed ||
        !isOriginAllowedForRun(
          parsed.hostname,
          loaded.input.allowedOrigins,
          settings,
        )
      ) {
        throw createAppError(
          "OPERATION_KIND_UNSUPPORTED",
          `Finding ${finding.id} references a sourceUrl outside this Purchase's approved origins.`,
        );
      }
    }
  }

  await validateMissingOrderFindings(
    db,
    runId,
    input.generation,
    loaded,
    input.proposal.findings,
  );

  // Bind the exact SHA-256 content digest of every referenced staged image AND
  // enforce Clef visual product verification against those exact bytes before
  // computing proposalHash so unverified, mismatched, or swapped images cannot
  // be proposed or applied.
  const stagedMediaDigests = await computeStagedMediaDigests(
    db,
    runId,
    loaded.member,
    observedStagedKeys,
    input.proposal.actions,
  );
  const boundProposal = {
    ...input.proposal,
    ...(Object.keys(stagedMediaDigests).length > 0
      ? { stagedMediaDigests }
      : { stagedMediaDigests: undefined }),
  };
  if (boundProposal.stagedMediaDigests === undefined) {
    delete boundProposal.stagedMediaDigests;
  }

  const proposalHash = await computeProposalHash(boundProposal);

  const isFindingsOnly =
    loaded.input.mode === "investigate" || boundProposal.actions.length === 0;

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
          observedStagedKeys,
          boundProposal.stagedMediaDigests,
          boundProposal.actions,
          new Set(partition.autoActionIds),
        )
      : new Map<string, PreboundStagedImage>();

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
        lockedRun.ledgerPartyId !== loaded.member.ledgerPartyId
      ) {
        throw createAppError(
          "RUN_CONTROL_REFUSED",
          "Run is no longer active for this generation.",
        );
      }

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
  const scope = await loadRunScopeByShortcode(db, runShortcodeValue);
  if (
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
  const scope = await loadRunScopeByShortcode(db, runShortcodeValue);
  if (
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
  const pending = await readPendingInterventionFromAgent(scope.public.runId);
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
        .where(eq(runTable.id, scope.public.runId))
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
      if (!parsed.success) return;
      const nextOrigins = parsed.data.allowedOrigins.includes(host)
        ? parsed.data.allowedOrigins
        : [...parsed.data.allowedOrigins, host].slice(0, 12);
      await tx
        .update(runTable)
        .set({
          input: {
            ...parsed.data,
            initialUrl: nextUrlString,
            allowedOrigins: nextOrigins,
          },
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
  const scope = await loadRunScopeByShortcode(db, runShortcodeValue);
  if (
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

/**
 * Ensures every `missingOrder` finding carries an observed order-detail URL
 * from this Run, a valid order identifier, and does not duplicate an existing
 * live Purchase in Cubby across complete account history.
 */
async function validateMissingOrderFindings(
  db: Database,
  runId: RunId,
  generation: string,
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

  const [observedUrls, existingOrderKeys] = await Promise.all([
    collectRunObservedUrls(db, runId, generation),
    (async () => {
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
    })(),
  ]);

  for (const finding of missingFindings) {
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
    if (!verifiedSource || !observedUrls.has(verifiedSource)) {
      throw createAppError(
        "OPERATION_KIND_UNSUPPORTED",
        `Finding ${finding.id} missingOrder must cite an observed order-detail sourceUrl from this Run.`,
      );
    }
  }
}

/**
 * Compute exact SHA-256 digests of every staged image referenced by a proposal
 * AND enforce Clef visual product verification against those exact bytes
 * (verifying Run provenance, member ownership, unconsumed reservation, live
 * grant, and `product_photo` classification for the intended product).
 */
async function computeStagedMediaDigests(
  db: Database,
  runId: RunId,
  member: CaptureMember,
  observedStagedKeys: ReadonlySet<string>,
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
      productNameByCode.set(row.shortcode, row.name);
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
    if (!observedStagedKeys.has(uploadId)) {
      throw createAppError(
        "OPERATION_KIND_UNSUPPORTED",
        `Staged media ${uploadId} was not observed in this Run.`,
      );
    }
    const resolvedUuid = await resolveLiveShortcode(db, uploadId, "image");
    if (!resolvedUuid) {
      throw createAppError(
        "OPERATION_KIND_UNSUPPORTED",
        `Staged media ${uploadId} is no longer available.`,
      );
    }
    const imageId = parseEntityId("image", resolvedUuid);
    const [row] = await repositoryQueries(db)
      .select({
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
          eq(browserMediaReservation.imageId, imageId),
          eq(browserMediaReservation.userId, member.userId),
          eq(browserMediaReservation.ledgerPartyId, member.ledgerPartyId),
          isNull(browserMediaReservation.consumedAt),
          isNull(browserCompanionGrant.revokedAt),
          notDeleted(imageTable),
        ),
      )
      .limit(1);
    if (!row) {
      throw createAppError(
        "OPERATION_KIND_UNSUPPORTED",
        `Staged media ${uploadId} has no live member reservation.`,
      );
    }
    const objectRes = await getS3Object(row.key);
    if (!objectRes.ok) {
      throw createAppError(
        "OPERATION_KIND_UNSUPPORTED",
        `Staged media ${uploadId} bytes could not be read.`,
      );
    }
    const bytes = new Uint8Array(await objectRes.arrayBuffer());
    if (bytes.byteLength !== row.byteLength) {
      throw createAppError(
        "OPERATION_KIND_UNSUPPORTED",
        `Staged media ${uploadId} size does not match reservation.`,
      );
    }
    const digest = await sha256Hex(bytes);
    for (const expectedProduct of expectedProducts) {
      const verification = await classifyStagedImageCached({
        db,
        runId,
        stagedMediaKey: uploadId,
        expectedProduct,
        bytes,
        digest,
        contentType: row.contentType,
      });
      if (verification.verdict !== "product_photo") {
        throw createAppError(
          "OPERATION_KIND_UNSUPPORTED",
          `Staged media ${uploadId} failed visual product verification for "${expectedProduct}" (verdict: ${verification.verdict}).`,
        );
      }
    }
    digests[uploadId] = digest;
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
  const [commands, proposals] = await Promise.all([
    q
      .select()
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
      .select()
      .from(browserRepairProposal)
      .where(
        and(
          eq(browserRepairProposal.runId, runId),
          eq(browserRepairProposal.generation, generation),
          inArray(browserRepairProposal.status, ["approved", "rejected"]),
        ),
      )
      .orderBy(asc(browserRepairProposal.createdAt)),
  ]);

  const signals: Array<{
    signalKind: "browser_command" | "member_approval";
    taskId: string;
    key: string;
    value: Record<string, unknown>;
  }> = [];
  for (const cmd of commands) {
    signals.push({
      signalKind: "browser_command",
      taskId: cmd.piTaskId,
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
  uploadId: ImageShortcode;
  reservationId: string;
  grantId: string;
  bound: BoundUpload;
  linked: boolean;
  reused: boolean;
};

async function prebindValidatedStagedImages(
  db: Database,
  member: CaptureMember,
  observedStagedKeys: ReadonlySet<string>,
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
    if (!observedStagedKeys.has(uploadId)) continue;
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

async function attachPreboundImageInTx(
  db: Database,
  member: CaptureMember,
  preboundMap: Map<string, PreboundStagedImage>,
  actor: ActorContext,
  productShortcode: string,
  uploadId: ImageShortcode,
  sourcePageUrl: string,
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
    { actor, sourcePageUrl },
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
  sourcePageUrl: string;
  runningNotes: { value: string };
  runningOrderId: { value: string | null };
  decisionSource: "auto" | "member";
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
  const resolvedBrandCode = await tryResolveBrandCode(ctx.db, createSpec.brand);
  const noteParts = [
    !resolvedBrandCode && createSpec.brand
      ? `Brand: ${createSpec.brand}`
      : null,
    safeProdUrl ? `Observed from ${safeProdUrl}` : null,
  ].filter((part): part is string => Boolean(part));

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
    const skuSources = await resolveCandidateSkuSources(
      ctx.db,
      ctx.vendorId,
      ctx.vendorSlug,
    );
    if (!skuSources.includes(issuerSource)) skuSources.unshift(issuerSource);
    const cols = await findProductExternalIdCollisions(ctx.db, {
      identifiers: skuSources.map((source) => ({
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
        ...(noteParts.length > 0 ? { notes: noteParts.join("\n") } : {}),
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
      safeProdUrl ?? ctx.sourcePageUrl,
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
      .select({ productId: expense.productId })
      .from(expense)
      .where(
        and(
          eq(expense.id, parseEntityId("expense", targetExpense.id)),
          notDeleted(expense),
        ),
      )
      .limit(1);
    if (!liveExp || liveExp.productId !== null) {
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
  if (ctx.requireUnlinkedForAuto && liveExpBeforeWrite.productId !== null) {
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      `Expense ${action.expenseShortcode} was concurrently linked; refusing automatic overwrite.`,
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
    expenseShortcode: action.expenseShortcode,
    productShortcode,
    ...(createdProductShortcode ? { createdProductShortcode } : {}),
    ...(createdProductUpdatedAt ? { createdProductUpdatedAt } : {}),
    ...(attachedImageShortcode ? { attachedImageShortcode } : {}),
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
      name: product.name,
      brandId: product.brandId,
      notes: product.notes,
    })
    .from(product)
    .where(eq(product.id, parseEntityId("product", productUuid)))
    .for("no key update")
    .limit(1);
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
  const resolvedBrandCode = await tryResolveBrandCode(ctx.db, action.brand);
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
  const noteAdditions = [
    !resolvedBrandCode && action.brand ? `Brand: ${action.brand}` : null,
    action.notes ?? null,
  ].filter((part): part is string => Boolean(part));
  if (noteAdditions.length > 0) {
    const existing = existingProduct?.notes?.trim() ?? "";
    patch.notes = existing
      ? `${existing}\n\n${noteAdditions.join("\n")}`
      : noteAdditions.join("\n");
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
  if (action.orderId) {
    if (
      ctx.requireUnlinkedForAuto &&
      beforeOrderId &&
      beforeOrderId !== action.orderId
    ) {
      return {
        actionId: action.id,
        kind: action.kind,
        status: "failed",
        detail: `${ctx.purchaseRow.shortcode} already has orderId ${beforeOrderId}; refusing automatic overwrite.`,
        decisionSource: ctx.decisionSource,
        ...(ctx.tier ? { tier: ctx.tier } : {}),
      };
    }
    patch.orderId = action.orderId;
    ctx.runningOrderId.value = action.orderId;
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
            onlyIfEmptyOrMatchingDetailUrl: ctx.requireUnlinkedForAuto,
          },
        );
        if (!locResult.written) {
          throw createAppError(
            "RUN_CONTROL_REFUSED",
            "Order locator already points to a different URL; refusing automatic overwrite.",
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
            onlyIfEmptyOrMatchingDetailUrl: ctx.requireUnlinkedForAuto,
          },
        );
        if (!locResult.written) {
          throw createAppError(
            "RUN_CONTROL_REFUSED",
            "Order locator already points to a different URL; refusing automatic overwrite.",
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
      const productUuid = await resolveLiveShortcode(
        ctx.db,
        ev.productShortcode,
        "product",
      );
      if (!productUuid) continue;
      const normalizedUrl = verifiedPageUrl(parsed.toString());
      if (!normalizedUrl) continue;
      const inserted = await recordProductEvidence(ctx.db, ctx.member, {
        vendorId: ctx.vendorId,
        productId: parseEntityId("product", productUuid),
        url: normalizedUrl,
        sku: ev.sku ?? null,
      });
      if (inserted) {
        writtenProductEvidence.push({
          productId: productUuid,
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
        .select({ id: product.id })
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
      ctx.sourcePageUrl,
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
              attachedImageShortcode: attachedImageId,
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
  tierByActionId?: ReadonlyMap<string, 1 | 2 | 3 | 4>;
  requireUnlinkedForAuto: boolean;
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

  const actor = buildActorContext(member.userId, "api", { runId });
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
          sourcePageUrl: runInput.initialUrl ?? "https://cubby.invalid/",
          runningNotes,
          runningOrderId,
          decisionSource,
          ...(tierByActionId?.get(action.id)
            ? { tier: tierByActionId.get(action.id) }
            : {}),
          requireUnlinkedForAuto,
          ...(observedEvidence ? { observedEvidence } : {}),
        };
        return applySingleRepairAction(spCtx, action);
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

  const [observedStagedKeys, settings] = await Promise.all([
    collectRunObservedStagedKeys(db, runId, input.generation),
    readMemberSettings(db, loaded.member),
  ]);
  const preboundImages = await prebindValidatedStagedImages(
    db,
    loaded.member,
    observedStagedKeys,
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
        selectedActionIds: approvedIds,
        preboundImages,
        settings,
        decisionSource: "member",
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

async function undoPurchaseMetadataInTx(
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
  if (!purUuid) throw new Error(`${undo.purchaseShortcode} no longer exists.`);
  const [cur] = await repositoryQueries(txDb)
    .select({ orderId: purchase.orderId, notes: purchase.notes })
    .from(purchase)
    .where(eq(purchase.id, parseEntityId("purchase", purUuid)))
    .for("no key update")
    .limit(1);
  if (!cur) throw new Error(`${undo.purchaseShortcode} no longer exists.`);
  const patch: Record<string, unknown> = {};
  if (undo.before?.orderId !== undefined) {
    if ((cur.orderId ?? null) !== (undo.after?.orderId ?? null)) {
      throw new Error(
        `${undo.purchaseShortcode} orderId was modified after Pi updated it; undo skipped.`,
      );
    }
    patch.orderId = undo.before.orderId;
  }
  if (undo.before?.notes !== undefined) {
    if ((cur.notes ?? null) !== (undo.after?.notes ?? null)) {
      throw new Error(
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
  }
  if (undo.vendorId && undo.orderKey) {
    await restoreOrderLocatorInTx(tx, partyId, undo);
  }
}

async function undoLinkExpenseProductInTx(
  txDb: Database,
  kernelCtx: UndoKernelCtx,
  undo: BrowserRepairUndoRecord,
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
    if (prodUuid) {
      createdProdId = parseEntityId("product", prodUuid);
      const [prodRow] = await repositoryQueries(txDb)
        .select({ updatedAt: product.updatedAt })
        .from(product)
        .where(and(eq(product.id, createdProdId), notDeleted(product)))
        .for("no key update")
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
          attachments[0]?.imageShortcode === undo.attachedImageShortcode
        : attachments.length === 0;
      createdProdUntouched = Boolean(
        prodRow &&
        undo.createdProductUpdatedAt &&
        prodRow.updatedAt.getTime() ===
          Date.parse(undo.createdProductUpdatedAt) &&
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
    const otherLinks = await repositoryQueries(txDb)
      .select({ id: expense.id })
      .from(expense)
      .where(and(eq(expense.productId, createdProdId), notDeleted(expense)))
      .limit(1);
    if (otherLinks.length === 0) {
      await executeEntity(
        kernelCtx,
        entityBrowserMutationCommandSchema.parse({
          action: "delete",
          entity: "product",
          id: undo.createdProductShortcode,
        }),
      );
    }
  }
}

async function undoSingleActionInTx(
  tx: Parameters<Parameters<typeof withTransaction>[1]>[0],
  txDb: Database,
  kernelCtx: UndoKernelCtx,
  partyId: LedgerPartyId,
  undo: BrowserRepairUndoRecord,
) {
  if (undo.kind === "link_expense_product" && undo.expenseShortcode) {
    await undoLinkExpenseProductInTx(txDb, kernelCtx, undo);
    return;
  }

  if (
    undo.kind === "attach_product_cover" &&
    undo.productShortcode &&
    undo.attachedImageShortcode
  ) {
    const [prodUuid, imgUuid] = await Promise.all([
      resolveLiveShortcode(txDb, undo.productShortcode, "product"),
      resolveLiveShortcode(txDb, undo.attachedImageShortcode, "image"),
    ]);
    if (!prodUuid || !imgUuid) {
      throw new Error(
        `Cover image or Product ${undo.productShortcode} no longer exists; undo skipped.`,
      );
    }
    const [existingAtt] = await repositoryQueries(txDb)
      .select({ id: entityAttachment.id })
      .from(entityAttachment)
      .where(
        and(
          eq(entityAttachment.entityId, parseEntityId("product", prodUuid)),
          eq(entityAttachment.imageId, parseEntityId("image", imgUuid)),
          notDeleted(entityAttachment),
        ),
      )
      .for("no key update")
      .limit(1);
    if (!existingAtt) {
      throw new Error(
        `Cover image on ${undo.productShortcode} was already detached; undo skipped.`,
      );
    }
    await detachImagesFromEntity(tx, parseEntityRef("product", prodUuid), [
      parseEntityId("image", imgUuid),
    ]);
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
  const scope = await loadRunScopeByShortcode(db, runShortcodeValue);
  if (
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
    throw new Error("Order locator no longer exists; undo skipped.");
  }
  if (
    undo.after?.locatorDetailUrl !== undefined &&
    (cur.detailUrl ?? null) !== (undo.after.locatorDetailUrl ?? null)
  ) {
    throw new Error(
      "Order locator URL changed after Pi saved it; undo skipped.",
    );
  }
  if (
    undo.after?.locatorPurchaseId !== undefined &&
    (cur.purchaseId ?? null) !== (undo.after.locatorPurchaseId ?? null)
  ) {
    throw new Error(
      "Order locator purchase association changed after Pi saved it; undo skipped.",
    );
  }
  if (
    undo.after?.locatorOrderId !== undefined &&
    (cur.orderId ?? null) !== (undo.after.locatorOrderId ?? null)
  ) {
    throw new Error(
      "Order locator order ID changed after Pi saved it; undo skipped.",
    );
  }
  if (
    undo.after?.locatorVerifiedAt !== undefined &&
    (cur.verifiedAt?.toISOString() ?? null) !==
      (undo.after.locatorVerifiedAt ?? null)
  ) {
    throw new Error(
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

export async function hasTerminalRepairProposal(
  db: Database,
  runId: RunId,
  generation: string,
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
  return Boolean(row);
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
          mode: rawInput.mode,
          ...(rawInput.url ? { url: rawInput.url } : {}),
        }
      : rawInput.targetKind === "vendor_account"
        ? {
            vendorAccountShortcode: rawInput.shortcode,
            mode: rawInput.mode,
            ...(rawInput.url ? { url: rawInput.url } : {}),
            ...(rawInput.focusOrderIds?.length
              ? { focusOrderIds: rawInput.focusOrderIds }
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

async function resolveGrantParty(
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

  const [latestProposal, commands, pendingIntervention, attachedScreenshots] =
    await Promise.all([
      q
        .select({
          id: browserRepairProposal.id,
          status: browserRepairProposal.status,
          proposal: browserRepairProposal.proposal,
          applyResult: browserRepairProposal.applyResult,
        })
        .from(browserRepairProposal)
        .where(eq(browserRepairProposal.runId, row.id))
        .orderBy(desc(browserRepairProposal.createdAt))
        .limit(1)
        .then((rows) => rows[0] ?? null),
      q
        .select({
          id: browserAgentCommand.id,
          kind: browserAgentCommand.kind,
          url: browserAgentCommand.url,
          status: browserAgentCommand.status,
          observation: browserAgentCommand.observation,
          completedAt: browserAgentCommand.completedAt,
        })
        .from(browserAgentCommand)
        .where(eq(browserAgentCommand.runId, row.id))
        .orderBy(asc(browserAgentCommand.createdAt))
        .limit(12),
      row.status === "running"
        ? readPendingInterventionFromAgent(row.id)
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
    stage,
    summary: latestProposal?.proposal.summary ?? row.notes ?? null,
    targetLabel,
    targetShortcode,
    steps: commands.map((cmd) => ({
      id: cmd.id,
      kind: cmd.kind,
      url: cmd.url,
      title: cmd.observation?.title ?? null,
      status: cmd.status,
      capturedAt: cmd.completedAt?.toISOString() ?? null,
    })),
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
