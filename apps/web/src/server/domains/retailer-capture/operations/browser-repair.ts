import {
  BROWSER_COMMAND_LEASE_MS,
  BROWSER_COMMAND_MAX_OBSERVATIONS,
  BROWSER_COMMAND_TTL_MS,
  browserAgentCommandResultInput,
  browserApprovalDecisionInput,
  browserInterventionDecisionInput,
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
  type RunId,
  type UserId,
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
  type PurchaseRepairContextResult,
} from "@cubby/schemas/purchase-agent-services";
import { runPurpose, runTrigger } from "@cubby/schemas/run-fields";
import {
  browserHostMatchesDomain,
  isDeniedBrowserHost,
  normalizeBrowserDomain,
} from "@cubby/shared/browser-domains";
import { sha256Hex } from "@cubby/shared/sha256";
import { and, asc, desc, eq, gt, inArray, isNull, lt, sql } from "drizzle-orm";
import type { z } from "zod";

import { verifiedPageUrl } from "~/lib/vendor/safe-page-url";
import { getPurchaseImportRunAgentNamespace } from "~/server/cf-env";
import { getS3Object } from "~/server/clients/s3";
import type { Database } from "~/server/db";
import {
  browserAgentCommand,
  browserCompanionGrant,
  browserMediaReservation,
  browserOrderLocator,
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
  expense,
  financialTransaction,
  financialTransactionAllocation,
  image as imageTable,
  product,
  purchase,
  run as runTable,
  vendor,
} from "~/server/db/schema";
import {
  bindStagedImageUpload,
  linkBoundImageUpload,
  releaseBoundImageUpload,
} from "~/server/domains/image/repo/image-storage";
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
  isApprovedHost,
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
  if (!isApprovedHost(normalized, settings)) return false;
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

async function computeApprovalHash(input: {
  proposalId: string;
  proposalHash: string;
  generation: string;
  purchaseId: string;
  approvedActionIds: readonly string[];
}): Promise<string> {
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

  const purchaseId = parseEntityId("purchase", loaded.input.purchaseId);
  const q = repositoryQueries(db);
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
): Promise<StartPurchaseRepairOut> {
  const input = startPurchaseRepairInput.parse(rawInput);
  const member: CaptureMember = {
    userId: actor.userId,
    ledgerPartyId: party.id,
  };
  const settings = await readMemberSettings(db, member);

  const [target] = await repositoryQueries(db)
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
    ? await repositoryQueries(db)
        .select({ website: vendor.website, name: vendor.name })
        .from(vendor)
        .where(and(eq(vendor.id, target.vendorId), notDeleted(vendor)))
        .limit(1)
    : [];

  const [locator] = await repositoryQueries(db)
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

  const allowedOriginsSet = new Set<string>();
  for (const candidate of [
    initialParsed?.hostname,
    parseVerifiedBrowserUrl(locator?.detailUrl)?.hostname,
    parseVerifiedBrowserUrl(vendorRow?.website)?.hostname,
  ]) {
    if (!candidate) continue;
    const normalized = normalizeBrowserDomain(candidate);
    if (
      normalized &&
      !isForbiddenBrowserHost(normalized) &&
      !isDeniedBrowserHost(normalized, effectiveDeniedDomains(settings))
    ) {
      allowedOriginsSet.add(normalized);
    }
  }

  const runInput: PurchaseRepairRunInput = {
    kind: "purchase_repair",
    mode: input.mode,
    purchaseId: target.id,
    purchaseShortcode: parseShortcodeFor("purchase", target.shortcode),
    initialUrl: initialParsed?.toString() ?? null,
    allowedOrigins: [...allowedOriginsSet],
  };

  const created = await withTransaction(db, async (tx) => {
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
      vendorId: target.vendorId ?? null,
      vendorAccountId: null,
      purpose: runPurpose.enum.purchase_repair,
      coordinatorModel: coordinatorModelFor("purchase_repair"),
      trigger: runTrigger.enum.manual,
      cause: "member_request",
      status: "running",
      dispatchEventId: eventId,
      agentSessionId: importRunAgentIdentity(id, "purchase_repair"),
      notes: `${input.mode === "repair" ? "Investigate & repair" : "Investigate"} ${target.shortcode}${vendorRow?.name ? ` (${vendorRow.name})` : ""}`,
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
  const purchaseId = parseEntityId("purchase", input.purchaseId);
  const q = repositoryQueries(db);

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
        hasImage: productHasDisplayableImageSql(product.id),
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

  const linkedTransactions: PurchaseRepairContextResult["purchase"]["linkedTransactions"] =
    [];
  const links = await q
    .select({
      shortcode: financialTransaction.shortcode,
      amountMinor: financialTransaction.amount,
      date: financialTransaction.transactionDate,
      merchant: financialTransaction.merchant,
    })
    .from(financialTransactionAllocation)
    .innerJoin(
      financialTransaction,
      eq(financialTransaction.id, financialTransactionAllocation.transactionId),
    )
    .where(
      and(
        eq(financialTransactionAllocation.purchaseId, purchaseId),
        notDeleted(financialTransactionAllocation),
        notDeleted(financialTransaction),
      ),
    )
    .limit(20);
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

  const catalogCandidates: PurchaseRepairContextResult["purchase"]["catalogCandidates"] =
    [];
  const candidateRows = await q
    .select({
      shortcode: product.shortcode,
      name: product.name,
      hasImage: productHasDisplayableImageSql(product.id),
    })
    .from(product)
    .where(notDeleted(product))
    .orderBy(desc(product.updatedAt))
    .limit(20);
  for (const row of candidateRows) {
    catalogCandidates.push({
      shortcode: row.shortcode,
      name: row.name,
      brand: null,
      hasImage: Boolean(row.hasImage),
    });
  }

  return {
    mode: input.mode,
    purchase: {
      id: purchaseRow.id,
      shortcode: purchaseRow.shortcode,
      vendorName: vendorRow?.name ?? null,
      vendorWebsite:
        parseVerifiedBrowserUrl(vendorRow?.website)?.toString() ?? null,
      orderId: purchaseRow.orderId ?? null,
      orderUrl:
        parseVerifiedBrowserUrl(locator?.detailUrl)?.toString() ??
        parseVerifiedBrowserUrl(input.initialUrl)?.toString() ??
        null,
      purchaseDate: purchaseRow.date ? String(purchaseRow.date) : null,
      statedTotal:
        purchaseRow.statedTotal !== null
          ? Number(purchaseRow.statedTotal) / 100
          : null,
      currency: purchaseRow.sourceCurrency ?? "USD",
      notes: purchaseRow.notes ?? null,
      locatorDetailUrl:
        parseVerifiedBrowserUrl(locator?.detailUrl)?.toString() ?? null,
      expenses: expenseRows.map((row) => {
        const linked = row.productId
          ? productMap.get(row.productId)
          : undefined;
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
      }),
      linkedTransactions,
      catalogCandidates,
    },
    allowedOrigins: input.allowedOrigins,
    initialUrl: parseVerifiedBrowserUrl(input.initialUrl)?.toString() ?? null,
    hasConnectedBrowser: await hasConnectedBrowserGrant(db, member),
  };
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
      const sanitizedObservation = {
        ...input.observation,
        finalUrl: finalParsed.toString(),
        origin: finalParsed.origin,
        links: sanitizedLinks,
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

  const purchaseId = parseEntityId("purchase", loaded.input.purchaseId);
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

  // Verify every referenced Expense belongs to the frozen target Purchase.
  const targetExpenses = await q
    .select({ shortcode: expense.shortcode })
    .from(expense)
    .where(and(eq(expense.purchaseId, purchaseId), notDeleted(expense)));
  const validExpenseShortcodes = new Set(
    targetExpenses.map((row) => row.shortcode),
  );

  const observedStagedKeys = await collectRunObservedStagedKeys(
    db,
    runId,
    input.generation,
  );
  const settings = await readMemberSettings(db, loaded.member);

  for (const action of input.proposal.actions) {
    if (action.kind === "link_expense_product") {
      if (!validExpenseShortcodes.has(action.expenseShortcode)) {
        throw createAppError(
          "OPERATION_KIND_UNSUPPORTED",
          `Expense ${action.expenseShortcode} does not belong to target Purchase ${loaded.input.purchaseShortcode}.`,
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
            `Action ${action.id} references a productUrl outside this Purchase's approved origins.`,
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
            `Action ${action.id} references an orderLocatorUrl outside this Purchase's approved origins.`,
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
            `Action ${action.id} references a detailUrl outside this Purchase's approved origins.`,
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
            `Action ${action.id} references productEvidence URL outside this Purchase's approved origins.`,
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

  // Bind the exact SHA-256 content digest of every referenced staged image into
  // the stored proposal before computing proposalHash so same-size R2 byte
  // replacements after approval cannot pass apply.
  const stagedMediaDigests = await computeStagedMediaDigests(
    db,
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
      purchaseId,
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
    if (
      row.userId !== actor.userId ||
      row.ledgerPartyId !== party.id ||
      row.purchaseId !==
        parseEntityId("purchase", parsedRunInput.data.purchaseId) ||
      row.generation !== lockedRun.dispatchEventId
    ) {
      throw createAppError(
        "RUN_CONTROL_REFUSED",
        "Repair proposal does not match the active Run generation or Purchase scope.",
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
      !isApprovedHost(host, settings)
    ) {
      throw createAppError(
        "FOREIGN_ORIGIN",
        `Host ${validatedUrl.hostname} is denied or not approved in your Chrome Capture settings.`,
      );
    }

    // Persist expanded scope under the active Run generation fence BEFORE waking Pi.
    const nextUrlString = validatedUrl.toString();
    await withTransaction(db, async (tx) => {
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

/**
 * Compute exact SHA-256 digests of every staged image referenced by a proposal
 * (verifying Run provenance, member ownership, unconsumed reservation, and live grant).
 */
async function computeStagedMediaDigests(
  db: Database,
  member: CaptureMember,
  observedStagedKeys: ReadonlySet<string>,
  actions: readonly BrowserRepairAction[],
): Promise<Record<string, string>> {
  const keys = new Set<ImageShortcode>();
  for (const action of actions) {
    if (
      action.kind === "link_expense_product" &&
      action.createProduct?.stagedMediaKey
    ) {
      keys.add(action.createProduct.stagedMediaKey);
    } else if (action.kind === "attach_product_cover") {
      keys.add(action.stagedMediaKey);
    }
  }
  const digests: Record<string, string> = {};
  for (const uploadId of keys) {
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
    digests[uploadId] = await sha256Hex(bytes);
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
  purchaseId: ReturnType<typeof parseEntityId<"purchase">>;
  purchaseRow: {
    id: ReturnType<typeof parseEntityId<"purchase">>;
    shortcode: string;
    vendorId: typeof purchase.$inferSelect.vendorId;
    orderId: string | null;
    notes: string | null;
  };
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
  if (!ctx.expenseByShortcode.has(action.expenseShortcode)) {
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
    const created = await executeEntity(
      ctx.kernelCtx,
      entityBrowserMutationCommandSchema.parse({
        action: "create",
        entity: "product",
        data: {
          name: action.createProduct.name,
          ...(action.createProduct.brand
            ? { brand: action.createProduct.brand }
            : {}),
          ...(safeProdUrl ? { notes: `Observed from ${safeProdUrl}` } : {}),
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
    if (ctx.purchaseRow.vendorId && safeProdUrl) {
      const productUuid = await resolveLiveShortcode(
        ctx.db,
        productShortcode,
        "product",
      );
      if (productUuid) {
        await recordProductEvidence(ctx.db, ctx.member, {
          vendorId: ctx.purchaseRow.vendorId,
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
        detail: `Product ${action.productShortcode} is not linked to target Purchase ${ctx.purchaseRow.shortcode}.`,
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
  if (action.kind === "update_purchase_metadata") {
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
    // `Purchase.orderUrl` is read-only; persist verified detail URLs through BrowserOrderLocator.
    if (action.orderLocatorUrl && ctx.purchaseRow.vendorId) {
      const parsed = parseVerifiedBrowserUrl(action.orderLocatorUrl);
      if (
        parsed &&
        isOriginAllowedForRun(parsed.hostname, ctx.allowedOrigins, ctx.settings)
      ) {
        const key = orderMemoryKey(ctx.runningOrderId.value ?? "");
        if (key) {
          await recordOrderMemory(ctx.db, ctx.member, {
            vendorId: ctx.purchaseRow.vendorId,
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
  if (action.kind === "record_browser_evidence") {
    let recorded = 0;
    if (ctx.purchaseRow.vendorId && action.detailUrl) {
      const parsed = parseVerifiedBrowserUrl(action.detailUrl);
      if (
        parsed &&
        isOriginAllowedForRun(parsed.hostname, ctx.allowedOrigins, ctx.settings)
      ) {
        const key = orderMemoryKey(ctx.runningOrderId.value ?? "");
        if (key) {
          await recordOrderMemory(ctx.db, ctx.member, {
            vendorId: ctx.purchaseRow.vendorId,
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
    if (ctx.purchaseRow.vendorId && action.productEvidence?.length) {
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
          vendorId: ctx.purchaseRow.vendorId,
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
      entityShortcode: ctx.purchaseRow.shortcode,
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
      const purchaseId = parseEntityId(
        "purchase",
        parsedRunInput.data.purchaseId,
      );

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
        row.purchaseId !== purchaseId ||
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

      const [purchaseRow] = await tx
        .select({
          id: purchase.id,
          shortcode: purchase.shortcode,
          vendorId: purchase.vendorId,
          orderId: purchase.orderId,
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
        .for("no key update")
        .limit(1);
      if (!purchaseRow) {
        throw createAppError(
          "PURCHASE_NOT_FOUND",
          "Target Purchase no longer exists.",
        );
      }

      const expenseRows = await tx
        .select({
          id: expense.id,
          shortcode: expense.shortcode,
          productId: expense.productId,
        })
        .from(expense)
        .where(and(eq(expense.purchaseId, purchaseId), notDeleted(expense)));
      const expenseByShortcode = new Map(
        expenseRows.map((e) => [e.shortcode, e]),
      );
      const linkedProductIds = [
        ...new Set(
          expenseRows
            .map((e) => e.productId)
            .filter((id): id is NonNullable<typeof id> => Boolean(id)),
        ),
      ];
      const allowedProductShortcodes = new Set<string>();
      if (linkedProductIds.length > 0) {
        const linkedProducts = await tx
          .select({ shortcode: product.shortcode })
          .from(product)
          .where(
            and(inArray(product.id, linkedProductIds), notDeleted(product)),
          );
        for (const p of linkedProducts)
          allowedProductShortcodes.add(p.shortcode);
      }

      const actor = buildActorContext(member.userId, "api", { runId });
      const approvedSet = new Set(approvedIds);
      const runningNotes = { value: purchaseRow.notes ?? "" };
      const runningOrderId = { value: purchaseRow.orderId ?? null };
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
              purchaseId,
              purchaseRow,
              expenseByShortcode,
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
