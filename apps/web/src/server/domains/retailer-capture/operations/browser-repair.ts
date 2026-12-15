import type {
  BrowserInvestigateInput,
  BrowserInvestigateOut,
  BrowserRunDecisionInput,
  BrowserRunDecisionOut,
  BrowserRunInterventionInput,
  BrowserRunInterventionOut,
  BrowserRunStatusOut,
} from "@cubby/schemas/browser-companion";
import {
  BROWSER_COMMAND_LEASE_MS,
  BROWSER_COMMAND_MAX_OBSERVATIONS,
  BROWSER_COMMAND_TTL_MS,
  browserAgentCommandResultInput,
  browserApprovalDecisionInput,
  browserInterventionDecisionInput,
  isNonFinancialRepairAction,
  purchaseRepairRunInput,
  startPurchaseRepairInput,
  type BrowserAgentCommandClaimOut,
  type BrowserAgentCommandResultInput,
  type BrowserAgentCommandResultOut,
  type BrowserApprovalDecisionInput,
  type BrowserInterventionDecisionInput,
  type BrowserRepairAction,
  type BrowserRepairActionOutcome,
  type BrowserRepairApplySummary,
  type PurchaseRepairRunInput,
  type StartPurchaseRepairInput,
  type StartPurchaseRepairOut,
} from "@cubby/schemas/browser-repair";
import { buildActorContext, type ActorContext } from "@cubby/schemas/context";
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
  type RunId,
  type UserId,
  type VendorAccountId,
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
  verifyStagedImageInput,
  type PurchaseRepairContextResult,
  type verifyStagedImageResult,
} from "@cubby/schemas/purchase-agent-services";
import { runPurpose, runTrigger } from "@cubby/schemas/run-fields";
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
  sql,
} from "drizzle-orm";
import type { z } from "zod";

import { verifiedPageUrl } from "~/lib/vendor/safe-page-url";
import { runDecisionChoice } from "~/server/ai/decision-model";
import { BROWSER_STAGED_IMAGE_VERIFY_FEATURE } from "~/server/ai/policy/features";
import { getPurchaseImportRunAgentNamespace } from "~/server/cf-env";
import { getS3Object } from "~/server/clients/s3";
import type { Database } from "~/server/db";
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
  runAfterCommit,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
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
import {
  bindStagedImageUpload,
  linkBoundImageUpload,
  releaseBoundImageUpload,
} from "~/server/domains/image/repo/image-storage";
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
import { orderMemoryKey, recordOrderMemory } from "../repo/order-memory";
import { recordProductEvidence } from "../repo/product-evidence";
import { memberOwnsPurchase } from "../repo/purchase-scope";
import { readMemberSettings } from "../repo/settings";
import type { ActiveGrant } from "./capture-endpoint";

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

export async function startPurchaseRepairRun(
  db: Database,
  actor: {
    userId: UserId;
    name: string | null;
    email: string | null;
  },
  party: CurrentParty,
  rawInput: StartPurchaseRepairInput,
  options?: { beforeWrite?: (tx: Database) => Promise<void> },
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
      input: runInput,
    });
    await scheduleCoordinatorExecution(databaseForTransaction(tx), {
      runId: row.id,
      purpose: runPurpose.enum.purchase_repair,
      eventId,
      trigger: runTrigger.enum.manual,
      memberRequested: true,
      isNewRun: true,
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
      (e) => e.kind === "item" && e.productShortcode === null,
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

async function loadCatalogCandidates(db: Database) {
  const candidateRows = await repositoryQueries(db)
    .select({
      shortcode: product.shortcode,
      name: product.name,
      hasImage: productHasDisplayableImageSql(sql.raw('"Product"."id"')),
    })
    .from(product)
    .where(notDeleted(product))
    .orderBy(desc(product.updatedAt))
    .limit(20);
  return candidateRows.map((row) => ({
    shortcode: row.shortcode,
    name: row.name,
    brand: null,
    hasImage: Boolean(row.hasImage),
  }));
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
      throw createAppError(
        "PRODUCT_NOT_FOUND",
        "Target Product was not found.",
      );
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

  if (input.targetKind === "vendor_account") {
    const vendorId = parseEntityId("vendor", input.vendorId);
    const vendorAccountId = parseEntityId(
      "vendorAccount",
      input.vendorAccountId,
    );
    const [
      [vendorRow],
      locators,
      purchaseRows,
      knownOrderIdRows,
      catalogCandidates,
    ] = await Promise.all([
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
      q
        .select({
          id: purchase.id,
          shortcode: purchase.shortcode,
          orderId: purchase.orderId,
          date: purchase.date,
          statedTotal: purchase.statedTotal,
          sourceCurrency: purchase.sourceCurrency,
          notes: purchase.notes,
        })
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
      loadCatalogCandidates(db),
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

    const vendorWebsite =
      parseVerifiedBrowserUrl(vendorRow?.website)?.toString() ?? null;
    const purchases = purchaseRows.map((row) => {
      const rawExpenses = expenseRows.filter((e) => e.purchaseId === row.id);
      const pExpenses = rawExpenses.map((e) => {
        const linked = e.productId ? productMap.get(e.productId) : undefined;
        return {
          shortcode: e.shortcode,
          title: e.title ?? "",
          amount: e.amountMinor !== null ? Number(e.amountMinor) / 100 : 0,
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

  const catalogCandidates = await loadCatalogCandidates(db);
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
      amount: row.amountMinor !== null ? Number(row.amountMinor) / 100 : 0,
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
    };
  }

  const expensesByPurchase = await validateProposalScopeAndExpenses(
    db,
    loaded,
    input.proposal.actions,
  );

  const observedStagedKeys = await collectRunObservedStagedKeys(
    db,
    runId,
    input.generation,
  );
  const settings = await readMemberSettings(db, loaded.member);

  for (const action of input.proposal.actions) {
    if (action.kind === "link_expense_product") {
      const targetCode =
        action.purchaseShortcode ??
        (loaded.input.targetKind !== "vendor_account" &&
        loaded.input.targetKind !== "product"
          ? loaded.input.purchaseShortcode
          : "");
      const validExpenses = expensesByPurchase.get(targetCode);
      if (!validExpenses?.has(action.expenseShortcode)) {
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
            loaded.input.allowedOrigins,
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
            loaded.input.allowedOrigins,
            settings,
          )
        ) {
          throw createAppError(
            "OPERATION_KIND_UNSUPPORTED",
            `Action ${action.id} references an orderLocatorUrl outside this Run's approved origins.`,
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
            loaded.input.allowedOrigins,
            settings,
          )
        ) {
          throw createAppError(
            "OPERATION_KIND_UNSUPPORTED",
            `Action ${action.id} references a detailUrl outside this Run's approved origins.`,
          );
        }
      }
      for (const ev of action.productEvidence ?? []) {
        const parsed = parseVerifiedBrowserUrl(ev.url);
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
            `Action ${action.id} references productEvidence URL outside this Run's approved origins.`,
          );
        }
      }
    }
  }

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

  return withTransaction(db, async (tx) => {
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
      };
    }

    const now = new Date();
    const initialStatus =
      loaded.input.mode === "investigate" || boundProposal.actions.length === 0
        ? ("applied" as const)
        : ("proposed" as const);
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
      status: initialStatus,
      proposal: boundProposal,
      proposalHash,
      createdAt: now,
      updatedAt: now,
    });
    if (initialStatus === "applied") {
      await releaseUnusedRunStagedMedia(
        databaseForTransaction(tx),
        runId,
        loaded.member,
        now,
      );
    }
    return {
      proposalId: input.proposalId,
      status: initialStatus,
      approvedActionIds: null,
      decisionNote: null,
    };
  });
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

    const validSet = new Set(row.proposal.actions.map((action) => action.id));
    let approvedIds: string[] = [];
    let approvalHash: string | null = null;
    if (input.decision === "approved") {
      if (
        options?.requireAllNonFinancial &&
        row.proposal.actions.some(
          (action) => !isNonFinancialRepairAction(action),
        )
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

async function collectRunObservedUrls(
  db: Database,
  runId: RunId,
  generation: string,
): Promise<Set<string>> {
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
  const add = (raw: string | null | undefined) => {
    const parsed = parseVerifiedBrowserUrl(raw);
    if (parsed) urls.add(parsed.toString());
  };
  for (const row of rows) {
    add(row.url);
    add(row.observation?.finalUrl);
    for (const link of row.observation?.links ?? []) {
      add(link.href);
    }
  }
  return urls;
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
): Promise<boolean> {
  const entry = preboundMap.get(uploadId);
  if (!entry || entry.linked) return false;
  // Revalidate and lock the originating browser grant inside this write transaction.
  await fenceGrant(db, { member, grantId: entry.grantId });
  const productUuid = await resolveLiveShortcode(
    db,
    productShortcode,
    "product",
  );
  if (!productUuid) return false;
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
  if (!consumed.length) return false;
  const linked = await linkBoundImageUpload(
    db,
    entry.bound,
    parseEntityRef("product", productUuid),
    { actor, sourcePageUrl },
  );
  entry.linked = true;
  entry.reused = linked.reused;
  return true;
}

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
    orderId: string | null;
    notes: string | null;
  } | null;
  vendorId: typeof purchase.$inferSelect.vendorId | null;
  expenseByShortcode: Map<string, { shortcode: string }>;
  allowedProductShortcodes: Set<string>;
  sourcePageUrl: string;
  runningNotes: { value: string };
  runningOrderId: { value: string | null };
};

async function applyLinkExpenseProductAction(
  ctx: ApplyRepairContext,
  action: Extract<BrowserRepairAction, { kind: "link_expense_product" }>,
): Promise<BrowserRepairActionOutcome> {
  if (
    !ctx.purchaseRow ||
    !ctx.expenseByShortcode.has(action.expenseShortcode)
  ) {
    return {
      actionId: action.id,
      kind: action.kind,
      status: "failed",
      detail: `Expense ${action.expenseShortcode} not found on target Purchase.`,
    };
  }
  let productShortcode = action.existingProductShortcode;
  if (productShortcode) {
    const liveProductId = await resolveLiveShortcode(
      ctx.db,
      productShortcode,
      "product",
    );
    if (!liveProductId) {
      return {
        actionId: action.id,
        kind: action.kind,
        status: "failed",
        detail: `Existing Product ${productShortcode} was not found.`,
      };
    }
  } else if (action.createProduct) {
    const requestedStagedKey = action.createProduct.stagedMediaKey
      ? imageShortcode.safeParse(action.createProduct.stagedMediaKey)
      : null;
    if (
      requestedStagedKey &&
      (!requestedStagedKey.success ||
        !ctx.preboundImages.has(requestedStagedKey.data))
    ) {
      return {
        actionId: action.id,
        kind: action.kind,
        status: "failed",
        detail:
          "Staged cover image failed digest verification or is no longer available; skipped creating Product.",
      };
    }
    const parsedProdUrl = action.createProduct.productUrl
      ? parseVerifiedBrowserUrl(action.createProduct.productUrl)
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
    const noteParts = [
      action.createProduct.brand
        ? `Brand: ${action.createProduct.brand}`
        : null,
      safeProdUrl ? `Observed from ${safeProdUrl}` : null,
    ].filter((part): part is string => Boolean(part));
    const created = await executeEntity(
      ctx.kernelCtx,
      entityBrowserMutationCommandSchema.parse({
        action: "create",
        entity: "product",
        data: {
          name: action.createProduct.name,
          ...(action.createProduct.sku
            ? { model: action.createProduct.sku }
            : {}),
          ...(noteParts.length > 0 ? { notes: noteParts.join("\n") } : {}),
        },
      }),
    );
    const createdId = (created as { item?: { id?: unknown } }).item?.id;
    if (typeof createdId !== "string") {
      throw new Error("Creating Product returned no shortcode.");
    }
    productShortcode = createdId;
    if (requestedStagedKey?.success) {
      const attached = await attachPreboundImageInTx(
        ctx.db,
        ctx.member,
        ctx.preboundImages,
        ctx.actor,
        productShortcode,
        requestedStagedKey.data,
        safeProdUrl ?? ctx.sourcePageUrl,
      );
      if (!attached) {
        throw new Error(
          "Staged cover image could not be attached (reservation unavailable or grant revoked); rolled back Product creation.",
        );
      }
    }
    if (ctx.vendorId && safeProdUrl) {
      const productUuid = await resolveLiveShortcode(
        ctx.db,
        productShortcode,
        "product",
      );
      if (productUuid) {
        await recordProductEvidence(ctx.db, ctx.member, {
          vendorId: ctx.vendorId,
          productId: parseEntityId("product", productUuid),
          url: safeProdUrl,
          sku: action.createProduct.sku ?? null,
        });
      }
    }
  }
  if (!productShortcode) {
    return {
      actionId: action.id,
      kind: action.kind,
      status: "failed",
      detail: "No target Product specified.",
    };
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
  ctx.allowedProductShortcodes.add(productShortcode);
  return {
    actionId: action.id,
    kind: action.kind,
    status: "applied",
    detail: `Linked ${action.expenseShortcode} to ${productShortcode}.`,
    entityShortcode: productShortcode,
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
    };
  }
  const [existingProduct] = await repositoryQueries(ctx.db)
    .select({ notes: product.notes })
    .from(product)
    .where(eq(product.id, parseEntityId("product", productUuid)))
    .limit(1);
  const patch: Record<string, unknown> = {};
  if (action.name) patch.name = action.name;
  const noteAdditions = [
    action.brand ? `Brand: ${action.brand}` : null,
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
  return {
    actionId: action.id,
    kind: action.kind,
    status: "applied",
    detail: `Updated metadata on ${action.productShortcode}.`,
    entityShortcode: action.productShortcode,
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
    };
  }
  const patch: Record<string, unknown> = {};
  if (action.orderId) {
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
        await recordOrderMemory(ctx.db, ctx.member, {
          vendorId: ctx.vendorId,
          orderKey: key,
          orderId: ctx.runningOrderId.value,
          purchaseId: ctx.purchaseId,
          detailUrl: parsed.toString(),
          fingerprint: null,
        });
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
    };
  }
  return {
    actionId: action.id,
    kind: action.kind,
    status: "applied",
    detail: `Updated metadata on ${ctx.purchaseRow.shortcode}.`,
    entityShortcode: ctx.purchaseRow.shortcode,
  };
}

async function applyRecordBrowserEvidenceAction(
  ctx: ApplyRepairContext,
  action: Extract<BrowserRepairAction, { kind: "record_browser_evidence" }>,
): Promise<BrowserRepairActionOutcome> {
  let recorded = 0;
  if (ctx.vendorId && ctx.purchaseId && action.detailUrl) {
    const parsed = parseVerifiedBrowserUrl(action.detailUrl);
    if (
      parsed &&
      isOriginAllowedForRun(parsed.hostname, ctx.allowedOrigins, ctx.settings)
    ) {
      const key = orderMemoryKey(ctx.runningOrderId.value ?? "");
      if (key) {
        await recordOrderMemory(ctx.db, ctx.member, {
          vendorId: ctx.vendorId,
          orderKey: key,
          orderId: ctx.runningOrderId.value,
          purchaseId: ctx.purchaseId,
          detailUrl: parsed.toString(),
          fingerprint: null,
        });
        recorded += 1;
      }
    }
  }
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
      await recordProductEvidence(ctx.db, ctx.member, {
        vendorId: ctx.vendorId,
        productId: parseEntityId("product", productUuid),
        url: parsed.toString(),
        sku: ev.sku ?? null,
      });
      recorded += 1;
    }
  }
  return {
    actionId: action.id,
    kind: action.kind,
    status: recorded > 0 ? "applied" : "skipped",
    detail:
      recorded > 0
        ? `Recorded ${recorded} browser evidence locator${recorded === 1 ? "" : "s"}.`
        : "No new browser evidence locators to record.",
    ...(ctx.purchaseRow ? { entityShortcode: ctx.purchaseRow.shortcode } : {}),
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
      };
    }
    const parsedKey = imageShortcode.safeParse(action.stagedMediaKey);
    if (!parsedKey.success) {
      return {
        actionId: action.id,
        kind: action.kind,
        status: "failed",
        detail: "Invalid staged image key.",
      };
    }
    const attached = await attachPreboundImageInTx(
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
      status: attached ? "applied" : "failed",
      detail: attached
        ? `Attached cover photo to ${action.productShortcode}.`
        : "Staged photo failed digest verification or is unavailable.",
      entityShortcode: action.productShortcode,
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
    };
  }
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
  };
}

type PurchaseApplyState = {
  purchaseId: PurchaseId;
  purchaseRow: {
    id: PurchaseId;
    shortcode: string;
    vendorId: typeof purchase.$inferSelect.vendorId | null;
    orderId: string | null;
    notes: string | null;
  };
  expenseByShortcode: Map<string, { shortcode: string }>;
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
  const expRows = await q
    .select({
      id: expense.id,
      shortcode: expense.shortcode,
      productId: expense.productId,
    })
    .from(expense)
    .where(and(eq(expense.purchaseId, pRow.id), notDeleted(expense)));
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
    purchaseRow: pRow,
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
  if (previewRow.status === "applied" && previewRow.applyResult) {
    return {
      proposalId: previewRow.id,
      status: "applied" as const,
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
      // Runs immediately after PostgreSQL COMMIT, before any downstream
      // after-commit effect could throw, so committed attachments are preserved.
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
      if (row.status === "applied" && row.applyResult) {
        return {
          proposalId: row.id,
          status: "applied" as const,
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

      const { purchaseStates, productOnlyAllowed, productOnlyVendorId } =
        await loadApplyTargetStatesInTx(
          txDb,
          member,
          parsedRunInput.data,
          row.proposal.actions,
          approvedIds,
        );

      const actor = buildActorContext(member.userId, "api", { runId });
      const approvedSet = new Set(approvedIds);
      const outcomes: BrowserRepairActionOutcome[] = [];

      for (const action of row.proposal.actions) {
        if (!approvedSet.has(action.id)) {
          outcomes.push({
            actionId: action.id,
            kind: action.kind,
            status: "skipped",
            detail: "Not selected by member.",
          });
          continue;
        }
        const targetPurchaseState =
          parsedRunInput.data.targetKind === "product"
            ? null
            : parsedRunInput.data.targetKind === "vendor_account"
              ? action.purchaseShortcode
                ? (purchaseStates.get(action.purchaseShortcode) ?? null)
                : null
              : (purchaseStates.get(parsedRunInput.data.purchaseShortcode) ??
                null);
        if (
          parsedRunInput.data.targetKind !== "product" &&
          !targetPurchaseState
        ) {
          outcomes.push({
            actionId: action.id,
            kind: action.kind,
            status: "failed",
            detail: `Target Purchase ${action.purchaseShortcode ?? ""} no longer exists or is outside this account.`,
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
              allowedOrigins: parsedRunInput.data.allowedOrigins,
              settings,
              purchaseId: targetPurchaseState?.purchaseId ?? null,
              purchaseRow: targetPurchaseState?.purchaseRow ?? null,
              vendorId:
                targetPurchaseState?.purchaseRow.vendorId ??
                productOnlyVendorId,
              expenseByShortcode:
                targetPurchaseState?.expenseByShortcode ?? new Map(),
              allowedProductShortcodes,
              sourcePageUrl:
                parsedRunInput.data.initialUrl ?? "https://cubby.invalid/",
              runningNotes,
              runningOrderId,
            };
            return applySingleRepairAction(spCtx, action);
          });
          outcomes.push(outcome);
        } catch (error) {
          runningNotes.value = notesSnapshot;
          runningOrderId.value = orderIdSnapshot;
          allowedProductShortcodes.clear();
          for (const code of productsSnapshot)
            allowedProductShortcodes.add(code);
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
          });
        }
      }

      const summary: BrowserRepairApplySummary = {
        appliedCount: outcomes.filter((o) => o.status === "applied").length,
        skippedCount: outcomes.filter((o) => o.status === "skipped").length,
        failedCount: outcomes.filter((o) => o.status === "failed").length,
        outcomes,
      };

      const now = new Date();
      await tx
        .update(browserRepairProposal)
        .set({
          status: "applied",
          applyOperationId: input.operationId,
          applyResult: summary,
          appliedAt: now,
          updatedAt: now,
        })
        .where(eq(browserRepairProposal.id, row.id));

      await releaseUnusedRunStagedMedia(txDb, runId, member, now);

      return {
        proposalId: row.id,
        status: "applied" as const,
        summary,
      };
    });

    // Release R2 objects after commit: attached ones drop only the staging key;
    // unused ones drop both staging and copy keys cleanly.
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
    { beforeWrite: (tx) => fenceGrant(tx, grant) },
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

  const [latestProposal, commands, pendingIntervention] = await Promise.all([
    q
      .select({
        id: browserRepairProposal.id,
        status: browserRepairProposal.status,
        proposal: browserRepairProposal.proposal,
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
      })
      .from(browserAgentCommand)
      .where(eq(browserAgentCommand.runId, row.id))
      .orderBy(asc(browserAgentCommand.createdAt))
      .limit(12),
    row.status === "running"
      ? readPendingInterventionFromAgent(row.id)
      : Promise.resolve(null),
  ]);

  const parsedInput = purchaseRepairRunInput.safeParse(row.input);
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
  const proposalActions = (latestProposal?.proposal.actions ?? []).map(
    (action) => ({
      id: action.id,
      kind: action.kind,
      label: action.label,
      rationale: action.rationale,
      nonFinancial: isNonFinancialRepairAction(action),
      purchaseShortcode: action.purchaseShortcode ?? null,
    }),
  );
  const hasFinancialActions = proposalActions.some((a) => !a.nonFinancial);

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
