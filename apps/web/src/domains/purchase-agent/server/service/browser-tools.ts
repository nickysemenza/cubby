import {
  browserEvidenceRef,
  browserPageReference,
  BROWSER_READ_BATCH_SIZE,
  browserPageLimit,
  BROWSER_COMMAND_TTL_MS,
  browserRepairProposalStatus,
  piRepairReport,
  savedOrderProgress,
  inspectedOrder,
  type BrowserCommandImage,
  type BrowserCommandLink,
  type BrowserCommandObservation,
  type BrowserLiveState,
  type BrowserRepairApplySummary,
  type BrowserRepairProposalPayload,
  type BrowserRepairProposalStatus,
  type PurchaseRepairMode,
} from "@cubby/schemas/browser-repair";
import {
  productResearchFocus,
  productResearchResult,
  type purchaseRepairContextMcpResult,
  REPAIR_EVIDENCE_GUIDANCE,
  repairContextSelection,
  REPAIR_CONTEXT_MAX_BYTES,
} from "@cubby/schemas/purchase-agent-services";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  type Conversation,
  GenerationTask,
  hook,
  defineDoc,
  defineExtension,
  defineSignal,
  defineTool,
  type Extension,
  type TaskId,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolPark,
} from "@earendil-works/pi-durable";
import { z } from "zod";

import {
  PAGE_PREVIEW_BYTES,
  summarizeObservationForModel,
} from "./browser-preview";
import type { RunServices } from "./environment";
import { researchPublicProduct } from "./product-research";
import { repairTurnHook } from "./repair-turns";

// ---- Durable Pi Signals --------------------------------------------------

export const BrowserCommandSignal = defineSignal({
  name: "cubby.browser.command_result",
  version: 1,
  schema: {
    type: "object",
    properties: {
      commandId: { type: "string" },
      status: { type: "string" },
      errorCode: { type: "string" },
      observedUrl: { type: "string" },
    },
    required: ["commandId", "status"],
    additionalProperties: false,
  } as const,
});

export const MemberInterventionSignal = defineSignal({
  name: "cubby.browser.member_intervention",
  version: 1,
  schema: {
    type: "object",
    properties: {
      interventionId: { type: "string" },
      action: { type: "string", enum: ["continue", "cancel"] },
      url: { type: "string" },
      note: { type: "string" },
    },
    required: ["interventionId", "action"],
    additionalProperties: false,
  } as const,
});

// ---- Durable Conversation Document ---------------------------------------

type StoredPageRecord = {
  generation?: string;
  requestedUrl?: string;
  commandId?: string;
  evidenceRef?: string;
  pageRef: string;
  url: string;
  origin: string;
  title: string;
  kind: string;
  links: Record<string, BrowserCommandLink>;
  orderLinkRefs?: string[]; // Earlier snapshots have no printed numbers.
  visibleOrders?: BrowserCommandObservation["visibleOrders"];
  orderHeading?: string;
  openedOrder?: true;
  images: Record<string, BrowserCommandImage>;
};

export type BrowserInvestigationDocState = {
  mode: PurchaseRepairMode | "";
  purchaseShortcode: string;
  vendorAccountShortcode?: string;
  productShortcode?: string;
  targetLabel?: string;
  accountScan?: AccountScan;
  initialRead?: { generation: string; json: string };
  stage:
    | "inspecting_cubby"
    | "waiting_for_chrome"
    | "analyzing"
    | "awaiting_member"
    | "awaiting_approval"
    | "applying_repair"
    | "completed";
  stageLabel: string;
  activeUrl: string;
  observationsUsed: number;
  maxObservations?: number;
  pages: Record<string, StoredPageRecord>;
  pageOrder: string[];
  pendingIntervention: {
    interventionId: string;
    taskId: string;
    kind: "sign_in" | "captcha" | "missing_url" | "clarification";
    prompt: string;
    openUrl: string;
  } | null;
  latestProposal: {
    generation?: string;
    proposalId: string;
    taskId: string;
    status: BrowserRepairProposalStatus;
    proposal: BrowserRepairProposalPayload;
    approvedActionIds: string[] | null;
    applyResult: BrowserRepairApplySummary | null;
  } | null;
};

export const BROWSER_INVESTIGATION_DOC_KIND = "cubby.browser.investigation";
export const BROWSER_INVESTIGATION_DOC_VERSION = 1;

export const BrowserInvestigationDoc = defineDoc<BrowserInvestigationDocState>({
  kind: BROWSER_INVESTIGATION_DOC_KIND,
  version: BROWSER_INVESTIGATION_DOC_VERSION,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: (): BrowserInvestigationDocState => ({
    mode: "",
    purchaseShortcode: "",
    vendorAccountShortcode: "",
    productShortcode: "",
    targetLabel: "",
    stage: "inspecting_cubby",
    stageLabel: "Inspecting target in Cubby",
    activeUrl: "",
    observationsUsed: 0,
    pages: {},
    pageOrder: [],
    pendingIntervention: null,
    latestProposal: null,
  }),
  checkpointWhen: () => true,
});

export function projectSavedOrders(
  doc: BrowserInvestigationDocState | undefined,
) {
  if (!doc?.accountScan) return;
  const saved = savedOrderProgress.safeParse(doc.accountScan).data;
  if (!saved) return;
  // A detail can be visited before the history page or appear on multiple
  // pages. Only join exact destinations from the same dispatch.
  const destinations = new Map<string, string | undefined>();
  const headings = new Map<string, string>();
  const visited = new Set<string>();
  const latest = doc.pageOrder.at(-1);
  const generation = latest && doc.pages[latest]?.generation;
  for (const ref of doc.pageOrder) {
    const page = doc.pages[ref];
    if (!generation || page?.generation !== generation) continue;
    if (page.openedOrder) visited.add(page.url);
    if (page.orderHeading) headings.set(page.url, page.orderHeading);
    for (const { linkRef, orderId } of page.visibleOrders ?? []) {
      const href = page.links[linkRef]?.href;
      if (!href) continue;
      const id = orderId.replace(/^#\s*/u, "");
      destinations.set(
        href,
        destinations.has(href) && destinations.get(href) !== id
          ? undefined
          : id,
      );
    }
    for (const key of page.orderLinkRefs ?? []) {
      const href = page.links[key]?.href;
      if (href) destinations.set(href, undefined);
    }
  }
  if (!destinations.size) return saved;
  // An exchange can mention its original order and look like a listing.
  // Count navigation only. This never establishes purchase identity.
  const opened = [...destinations].filter(
    ([url, id]) => visited.has(url) || (id && headings.get(url) === id),
  ).length;
  return { ...saved, storeDetails: { opened, total: destinations.size } };
}

// Older investigations kept the first private read but only counts for
// subsequent pages. Never combine it with a scan from a different revision.
const initialOrders = z.object({
  vendorAccount: z.object({
    shortcode: z.string(),
    accountRevision: z.string(),
    purchases: z.array(inspectedOrder),
  }),
});
function inspectedOrders(doc: BrowserInvestigationDocState) {
  const scan = doc.accountScan;
  if (!scan || !doc.vendorAccountShortcode) return;
  if (scan.orders) return scan.orders;
  if (!doc.initialRead || !scan.loaded) return;
  let read: unknown;
  try {
    read = JSON.parse(doc.initialRead.json);
  } catch {
    // SILENT: An unreadable legacy snapshot cannot substantiate any order rows.
    return;
  }
  const account = initialOrders.safeParse(read).data?.vendorAccount;
  if (
    account?.shortcode === doc.vendorAccountShortcode &&
    account.accountRevision === scan.revision
  )
    return account.purchases.slice(0, scan.loaded);
}

function normalizeProposalStatus(raw: string): BrowserRepairProposalStatus {
  const parsed = browserRepairProposalStatus.safeParse(raw);
  if (parsed.success) return parsed.data;
  return raw === "partially_applied" ? "applied" : "findings_only";
}

export function projectBrowserLiveState(
  doc: BrowserInvestigationDocState | undefined,
): BrowserLiveState | undefined {
  if (!doc) return undefined;
  const lastPage = doc.pageOrder.at(-1);
  const generation = doc.latestProposal
    ? doc.latestProposal.generation
    : lastPage && doc.pages[lastPage]?.generation;
  const stagedImages: Record<
    string,
    { src: string; alt: string; pageUrl: string }
  > = {};
  for (const ref of doc.pageOrder) {
    const page = doc.pages[ref];
    if (!page) continue;
    for (const img of Object.values(page.images)) {
      if (img.stagedMediaKey) {
        stagedImages[img.stagedMediaKey] = {
          src: img.src,
          alt: img.alt,
          pageUrl: page.url,
        };
      }
    }
  }
  return {
    ...(doc.mode ? { mode: doc.mode } : {}),
    ...(doc.purchaseShortcode
      ? { purchaseShortcode: doc.purchaseShortcode }
      : {}),
    ...(doc.vendorAccountShortcode
      ? { vendorAccountShortcode: doc.vendorAccountShortcode }
      : {}),
    ...(doc.productShortcode ? { productShortcode: doc.productShortcode } : {}),
    ...(doc.targetLabel ? { targetLabel: doc.targetLabel } : {}),
    savedOrders: projectSavedOrders(doc),
    inspectedOrders: inspectedOrders(doc),
    stage: doc.stage,
    stageLabel: doc.stageLabel,
    ...(doc.activeUrl ? { activeUrl: doc.activeUrl } : {}),
    observationsUsed: doc.observationsUsed,
    maxObservations: doc.maxObservations ?? BROWSER_READ_BATCH_SIZE,
    visitedPages: doc.pageOrder
      .map((ref) => doc.pages[ref])
      .filter((page): page is StoredPageRecord => Boolean(page))
      .map((page) => ({
        pageRef: page.pageRef,
        orderHeading: page.orderHeading,
        ...(generation && page.generation === generation && page.openedOrder
          ? { inspectedDetail: true as const }
          : {}),
        url: page.url,
        title: page.title,
        kind: page.kind,
      })),
    ...(Object.keys(stagedImages).length > 0 ? { stagedImages } : {}),
    pendingIntervention: doc.pendingIntervention
      ? {
          interventionId: doc.pendingIntervention.interventionId,
          taskId: doc.pendingIntervention.taskId,
          kind: doc.pendingIntervention.kind,
          prompt: doc.pendingIntervention.prompt,
          ...(doc.pendingIntervention.openUrl
            ? { openUrl: doc.pendingIntervention.openUrl }
            : {}),
        }
      : null,
    latestProposal: doc.latestProposal
      ? {
          proposalId: doc.latestProposal.proposalId,
          taskId: doc.latestProposal.taskId,
          status: normalizeProposalStatus(doc.latestProposal.status),
          proposal: doc.latestProposal.proposal,
          approvedActionIds: doc.latestProposal.approvedActionIds,
          applyResult: doc.latestProposal.applyResult,
        }
      : null,
  };
}

// ---- Tool helpers --------------------------------------------------------

/** Then the Run ends. Cubby starts again once the member has signed in. */
const MEMBER_WAIT_PARK_MS = 60_000;

function normalizeHttpsUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const parsed = URL.parse(raw.trim());
  if (
    !parsed ||
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.hash
  ) {
    return null;
  }
  return parsed.toString();
}

function jsonResult(
  value: JsonValue,
  options?: Pick<ToolExecutionResult, "isError" | "details" | "control">,
): ToolExecutionResult {
  return {
    output: [{ type: "text", text: JSON.stringify(value) }],
    ...options,
  };
}

function registerPage(
  doc: BrowserInvestigationDocState,
  observation: BrowserCommandObservation,
  evidenceRef: string,
  generation: string,
  commandId?: string,
) {
  const existing = doc.pageOrder.find(
    (ref) =>
      doc.pages[ref]?.evidenceRef === evidenceRef ||
      (commandId && doc.pages[ref]?.commandId === commandId),
  );
  if (existing) return existing;
  const pageRef = `p${doc.pageOrder.length + 1}`;
  const links: Record<string, BrowserCommandLink> = {};
  for (const link of observation.links) {
    links[link.ref] = link;
  }
  const images: Record<string, BrowserCommandImage> = {};
  for (const img of observation.images) {
    images[img.ref] = img;
  }
  const heading =
    observation.kind === "order_list" &&
    !observation.visibleOrders?.length &&
    observation.url === observation.finalUrl
      ? /^order\s+#([^\s#]{1,64})$/iu.exec(
          observation.headings?.[0]?.trim() ?? "",
        )?.[1]
      : undefined;
  doc.pages[pageRef] = {
    ...(commandId && { commandId }),
    evidenceRef,
    generation,
    pageRef,
    requestedUrl: observation.url,
    url: observation.finalUrl,
    origin: observation.origin,
    title: observation.title,
    kind: observation.kind,
    ...(!observation.challenge.detected &&
      !observation.incomplete && {
        ...(observation.kind === "order_list" &&
        observation.visibleOrders?.length
          ? { visibleOrders: observation.visibleOrders }
          : {}),
        ...(heading ? { orderHeading: heading } : {}),
        ...(observation.kind === "order" &&
        observation.url === observation.finalUrl
          ? { openedOrder: true as const }
          : {}),
      }),
    links,
    images,
  };
  doc.pageOrder.push(pageRef);
  doc.observationsUsed += 1;
  doc.stage = "analyzing";
  doc.stageLabel = `Analyzed ${observation.title || observation.finalUrl}`;
  doc.activeUrl = observation.finalUrl;
  return pageRef;
}

/** A page a write can cite carries the reference of Cubby's stored copy. */
const citablePage = (
  preview: JsonValue,
  { kind }: BrowserCommandObservation,
  savedPageRef: string | undefined,
): JsonValue =>
  (kind === "order" || kind === "page" || kind === "product") &&
  savedPageRef &&
  typeof preview === "object" &&
  preview !== null &&
  !Array.isArray(preview)
    ? { ...preview, savedPageRef }
    : preview;

const pageOutputLimits = {
  maxBytes: BROWSER_READ_BATCH_SIZE * PAGE_PREVIEW_BYTES + 2048,
};

async function recordFailedBrowserCommand(args: {
  api: ToolExecutionApi;
  context: Context;
  verifiedUrl: string | null;
  label: string;
  status: string;
  errorCode: string | null | undefined;
  errorMessage: string | null | undefined;
}): Promise<ToolExecutionResult> {
  const { api, context, verifiedUrl } = args;
  const failedPageRef = await api.commit(async (tx) => {
    const doc = await tx.doc(BrowserInvestigationDoc, api.conversationId);
    let ref: string | undefined;
    if (
      verifiedUrl &&
      (args.errorCode === "login_required" ||
        args.errorCode === "captcha" ||
        args.errorCode === "timeout" ||
        args.errorCode === "browser_away")
    ) {
      const existing = Object.values(doc.pages).find(
        (page) => page.url === verifiedUrl,
      );
      if (existing) {
        ref = existing.pageRef;
      } else {
        const nextRef = `p${doc.pageOrder.length + 1}`;
        const origin = URL.parse(verifiedUrl)?.origin ?? "";
        doc.pages[nextRef] = {
          pageRef: nextRef,
          url: verifiedUrl,
          origin,
          title: args.label || verifiedUrl,
          kind: "challenge",
          links: {},
          images: {},
        };
        doc.pageOrder.push(nextRef);
        ref = nextRef;
      }
    }
    doc.stage = "analyzing";
    doc.stageLabel = args.errorMessage ?? `Browser command ${args.status}`;
    return ref;
  }, context);

  return jsonResult({
    ok: false,
    status: args.status,
    errorCode: args.errorCode ?? args.status,
    errorMessage:
      args.errorMessage ??
      "Chrome could not read that page. Consider calling ask_member if sign-in or CAPTCHA is needed.",
    ...(verifiedUrl ? { url: verifiedUrl } : {}),
    ...(failedPageRef ? { pageRef: failedPageRef } : {}),
  });
}

async function executeParkedBrowserCommand(args: {
  kind: "read" | "reread" | "follow";
  compact?: boolean;
  url: string;
  label: string;
  services: () => RunServices;
  generation: string | undefined;
  api: ToolExecutionApi;
  context: Context;
}): Promise<ToolExecutionResult | ToolPark<{ commandId: string }>> {
  const { api, context, generation } = args;
  if (!generation) {
    return jsonResult(
      { error: "Run generation is unavailable; cannot dispatch command." },
      { isError: true },
    );
  }

  // Fresh and cached receipts must register the same evidence and show the same preview.
  const present = async (
    observation: BrowserCommandObservation,
    id: string,
  ) => {
    const evidenceRef = await browserEvidenceRef(id);
    const pageRef = await api.commit(async (tx) => {
      const doc = await tx.doc(BrowserInvestigationDoc, api.conversationId);
      return registerPage(doc, observation, evidenceRef, generation, id);
    }, context);
    return jsonResult(
      citablePage(
        summarizeObservationForModel(pageRef, observation, args.compact),
        observation,
        await browserPageReference(id),
      ),
      api.wake && api.checkpoint
        ? {
            details: {
              stage: "analyzing",
              label: `Observed ${observation.title || observation.finalUrl}`,
              url: observation.finalUrl,
              pageRef,
            },
          }
        : undefined,
    );
  };

  // Wake path: either Chrome delivered the BrowserCommandSignal or the park timed out.
  if (api.wake && api.checkpoint) {
    const checkpoint = z
      .object({ commandId: z.uuid() })
      .safeParse(api.checkpoint).data;
    if (!checkpoint) {
      return jsonResult(
        { error: "Missing commandId checkpoint on wake." },
        { isError: true },
      );
    }
    const signalState = await api.readSignal(
      BrowserCommandSignal,
      checkpoint.commandId,
      context,
    );
    const timedOut = signalState?.kind !== "value";
    const result = await args.services().readBrowserCommand({
      commandId: checkpoint.commandId,
      expireIfPending: timedOut,
    });

    if (result.status === "completed" && result.observation)
      return present(result.observation, checkpoint.commandId);

    return recordFailedBrowserCommand({
      api,
      context,
      verifiedUrl: result.url,
      label: args.label,
      status: result.status,
      errorCode: result.errorCode,
      errorMessage: result.errorMessage,
    });
  }

  // Fresh call (or replay before park): memoize commandId so a crash/restart
  // never enqueues a second command.
  // A model may copy the exact observed href into browser_read. Dispatch
  // the same follow as a pageRef/linkRef. The server still checks the
  // parent chain on enqueue, lease and report. Freeze the route on replay.
  let kind = args.kind;
  if (kind === "read") {
    const state = await api.snapshot(
      BrowserInvestigationDoc,
      api.conversationId,
      context,
    );
    const observed = Object.values(state?.pages ?? {}).some(
      (page) =>
        page.generation === generation &&
        Object.values(page.links).some((link) => link.href === args.url),
    );
    if (observed) kind = "follow";
  }
  const memo = await api.memo<{ commandId: string; kind?: typeof args.kind }>(
    "browser-command-id",
    { commandId: crypto.randomUUID(), kind },
    context,
  );
  const commandId = memo.commandId;

  // A cache hit uses the source command's ID. Persist that receipt before
  // recording its page so a replay after expiry cannot queue a second visit.
  const receipt = await api.memo<string>("browser-page-receipt", context);
  if (receipt) {
    const saved = await args
      .services()
      .readBrowserCommand({ commandId: receipt });
    if (saved.status !== "completed" || !saved.observation) {
      return jsonResult(
        {
          ok: false,
          refused: "The saved browser observation is no longer available.",
        },
        { isError: true },
      );
    }
    return present(saved.observation, receipt);
  }

  const after = FOLLOWING_CALL.exec(api.callId)?.[1];
  const enqueued = await args.services().enqueueBrowserCommand({
    commandId,
    generation,
    piTaskId: String(api.taskId),
    kind: memo.kind ?? args.kind,
    ...(memo.kind === "follow" && args.kind === "read"
      ? { preferStart: true as const }
      : {}),
    ...(after && { after }),
    url: args.url,
  });

  if (enqueued.status === "refused") {
    return jsonResult(
      { ok: false, refused: enqueued.reason },
      { isError: true },
    );
  }
  if (enqueued.status === "already_completed") {
    await api.memo("browser-page-receipt", enqueued.commandId, context);
    return present(enqueued.observation, enqueued.commandId);
  }
  if (enqueued.status === "already_failed") {
    return recordFailedBrowserCommand({
      api,
      context,
      verifiedUrl: enqueued.url,
      label: args.label,
      status: "failed",
      errorCode: enqueued.errorCode,
      errorMessage: enqueued.errorMessage,
    });
  }

  await api.commit(async (tx) => {
    const doc = await tx.doc(BrowserInvestigationDoc, api.conversationId);
    doc.stage = "waiting_for_chrome";
    doc.stageLabel = args.label;
    doc.activeUrl = enqueued.url;
  }, context);

  await api.details(
    {
      stage: "waiting_for_chrome",
      label: args.label,
      url: enqueued.url,
      commandId: enqueued.commandId,
    },
    context,
  );

  // Park durably: the Durable Object can hibernate until Chrome posts the
  // result (waking via `BrowserCommandSignal`) or the deadline arrives.
  return {
    kind: "sleep",
    signals: [BrowserCommandSignal.key(enqueued.commandId)],
    until: Math.min(
      api.now() + BROWSER_COMMAND_TTL_MS,
      Date.parse(enqueued.expiresAt),
    ),
    checkpoint: { commandId: enqueued.commandId },
  };
}

// ---- Tool schemas --------------------------------------------------------

const readInput = z.object({
  url: z
    .url()
    .max(2048)
    .optional()
    .describe(
      "Approved starting URL. Omit for the primary URL, next unvisited listing or online order storefront.",
    ),
  urls: z
    .array(z.url().max(2048))
    .min(1)
    .max(BROWSER_READ_BATCH_SIZE)
    .optional()
    .describe(
      "Group only the approved pages needed for the task in one turn. Skip the order page for listing-only questions. Returns compact evidence in request order. Stops on a refusal or challenge.",
    ),
  compact: z
    .boolean()
    .optional()
    .describe(
      "Return a shorter preview, as grouped pages do. A cut page says so with omittedTextChars.",
    ),
  reason: z
    .string()
    .trim()
    .min(1)
    .max(240)
    .describe("Reason shown in progress."),
});
const readSchema = z.toJSONSchema(readInput);

// One Chrome tab per investigation. Each child retains the single-page command,
// grant checks and timeout. Rejoining by key after each wake needs no second
// copy of the evidence and cannot issue an extra visit. One page is queued ahead,
// so Chrome goes on while Pi saves the last. Its key then names the task it
// follows, and Cubby holds it until that task's page was read.
const FOLLOWING_CALL = /\/listing-\d+-after-(\d+)$/u;
async function readApprovedPages(
  targets: string[],
  reason: string,
  api: ToolExecutionApi,
  context: Context,
  pageRef?: string,
): Promise<ToolExecutionResult | ToolPark> {
  const pages: JsonValue[] = [];
  const unique = [...new Set(targets)];
  const open = (target: string, index: number, before?: TaskId) =>
    api.executeTool(
      pageRef ? "browser_follow" : "browser_read",
      {
        ...(pageRef ? { pageRef, linkRef: target } : { url: target }),
        reason,
        compact: true,
      },
      context,
      {
        key: `listing-${index}` + (before ? `-after-${before}` : ""),
        wait: false,
      },
    );
  let before: TaskId | undefined;
  for (const [index, target] of unique.entries()) {
    const child = await open(target, index, before);
    const status = async () =>
      (await api.getTask(child.taskId, context))?.state.status;
    // It sleeps once its page is queued. Only then can another wait for it.
    let state = await status();
    for (
      let i = 0;
      i < 40 && (state === "pending" || state === "running");
      i++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      state = await status();
    }
    // Kept, as the next page has to have the same key after each wake.
    const queued = await api.memo<boolean>(
      `listing-${index}-queued`,
      state === "sleeping",
      context,
    );
    before = queued ? child.taskId : undefined;
    if (state !== "terminal") {
      const next = unique[index + 1];
      if (next && queued) await open(next, index + 1, before);
      await api.details(
        {
          stage: "waiting_for_chrome",
          label: reason,
          position: index + 1,
          total: unique.length,
        },
        context,
      );
      return { kind: "wait", on: [child.taskId], policy: "allSettled" };
    }
    const result = await child.result(context);
    const output = result.structuredOutput;
    let page: JsonValue;
    try {
      page = typeof output === "string" ? JSON.parse(output) : (output ?? null);
    } catch {
      // SILENT: A truncated child response yields an explicit no_page_result and stops the group.
      page = null;
    }
    const observed = z
      .object({
        pageRef: z.string(),
        challenge: z.object({ detected: z.boolean() }),
      })
      .safeParse(page);
    pages.push(page ?? { ok: false, errorCode: "no_page_result" });
    if (
      result.isError ||
      !observed.success ||
      observed.data.challenge.detected
    ) {
      return jsonResult({
        pages,
        stoppedAt: index + 1,
        remaining: unique.length - index - 1,
      });
    }
  }
  return jsonResult({ pages, remaining: 0 });
}

const linkRef = z.string().trim().min(1).max(32);
const followInput = z.object({
  pageRef: z.string().trim().min(1).max(16),
  linkRef: z
    .union([linkRef, z.array(linkRef).min(1).max(BROWSER_READ_BATCH_SIZE)])
    .describe(
      "One link ref or a list of independent link refs from the same page. Groups return compact results and stop on refusal or challenge.",
    ),
  ...readInput.pick({ reason: true, compact: true }).shape,
});

const rereadInput = z.object({
  pageRef: followInput.shape.pageRef.describe(
    "Page reference to re-read (e.g. after sign-in or SPA load).",
  ),
  reason: readInput.shape.reason,
});

const askMemberInput = z.strictObject({
  kind: z
    .enum(["sign_in", "captcha"])
    .describe(
      "Why you need the member: sign_in or captcha. Report anything else as a finding.",
    ),
  prompt: z
    .string()
    .trim()
    .min(1)
    .max(600)
    .describe("Clear one-sentence instruction telling the member what to do."),
  openUrl: z
    .string()
    .url()
    .optional()
    .describe("Optional HTTPS URL for a 1-click 'Open in Chrome' button."),
  sourcePage: repairContextSelection
    .optional()
    .describe(
      "When openUrl comes from a later saved page, supply the entire nextSelection used to read it, including accountRevision.",
    ),
});
const askMemberSchema = z.toJSONSchema(askMemberInput);

const proposeRepairSchema = z.toJSONSchema(piRepairReport);

// ---- Extension builder ---------------------------------------------------

const researchProductInput = z.strictObject({ focus: productResearchFocus });

function productResearchTool(
  services: () => RunServices,
  generationFor: (
    api: ToolExecutionApi,
    context: Context,
  ) => Promise<string | undefined>,
  ask: Parameters<typeof researchPublicProduct>[2],
) {
  return defineTool({
    name: "research_public_product",
    description:
      "Look for the target Product on the public web. Choose listing or specifications. Returns verified barcode evidence, a possible listing, or the remaining gap.",
    parameters: z.toJSONSchema(researchProductInput),
    replay: "safe",
    execute: async (args, api, context) => {
      const research = services().productResearch;
      const generation = await generationFor(api, context);
      if (!research || !generation)
        return jsonResult({ status: "unverified", reason: "stale_target" });
      const { focus } = researchProductInput.parse(args);
      return jsonResult(
        productResearchResult.parse(
          await researchPublicProduct(
            research,
            { callId: api.callId, generation, focus },
            ask,
          ),
        ),
      );
    },
  });
}

export function publicProductResearchExtension(input: {
  services: () => RunServices;
  ask: Parameters<typeof researchPublicProduct>[2];
  generationFor: (
    api: ToolExecutionApi,
    context: Context,
  ) => Promise<string | undefined>;
}): Extension {
  return defineExtension({
    name: "cubby.public_product_research",
    tools: [
      productResearchTool(input.services, input.generationFor, input.ask),
    ],
  });
}

type SavedEvidence = z.output<typeof purchaseRepairContextMcpResult>;

type AccountScan = {
  orders?: NonNullable<BrowserLiveState["inspectedOrders"]>;
  revision: string;
  total: number;
  loaded: number;
  afterPurchase: string | null;
  evidence: { revision: string; offset: number } | null;
};

function matchesScanPosition(
  scan: AccountScan,
  selection: z.input<typeof repairContextSelection>,
) {
  return (
    scan.afterPurchase === (selection.afterPurchase ?? null) &&
    scan.evidence?.revision === selection.evidenceCursor?.revision &&
    scan.evidence?.offset === selection.evidenceCursor?.offset
  );
}

// A revision belongs to the entire ordered account. Nested evidence only
// belongs to the current purchase page, so keep the completed prefix.
export function discardRefusedContinuation(
  doc: Pick<BrowserInvestigationDocState, "accountScan">,
  selection: z.input<typeof repairContextSelection>,
  scope: "account" | "evidence",
) {
  const scan = doc.accountScan;
  if (!scan || selection.orderNumbers) return;
  if (
    selection.accountRevision
      ? scan.revision !== selection.accountRevision
      : !selection.afterPurchase || !matchesScanPosition(scan, selection)
  )
    return;
  if (scope === "evidence") {
    if (!scan.evidence || !matchesScanPosition(scan, selection)) return;
    if (scan.afterPurchase) {
      scan.evidence = null;
      return;
    }
  }
  delete doc.accountScan;
}

function isRedundantInitialAccountRead(
  scan: BrowserInvestigationDocState["accountScan"],
  revision: string,
  nextEvidence: SavedEvidence["nextEvidence"],
): boolean {
  if (scan?.revision !== revision) return false;
  if (scan.loaded > 0) return true;
  return Boolean(
    scan.evidence &&
    nextEvidence?.revision === scan.evidence.revision &&
    nextEvidence.offset <= scan.evidence.offset,
  );
}

function canAdvanceAccountScan(
  scan: BrowserInvestigationDocState["accountScan"],
  revision: string,
  offset: number,
  selection: z.input<typeof repairContextSelection>,
  nextEvidence: SavedEvidence["nextEvidence"],
): boolean {
  const cursor = selection.evidenceCursor;
  if (offset === 0 && !cursor && !selection.afterPurchase) {
    return !isRedundantInitialAccountRead(scan, revision, nextEvidence);
  }
  if (!scan || scan.revision !== revision || scan.loaded !== offset) {
    return false;
  }
  // A fresh read can replace an unfinished page when that page changed.
  // Replaying the same first fragment must not rewind its cursor.
  const refreshed =
    !cursor &&
    Boolean(scan.evidence) &&
    scan.afterPurchase === (selection.afterPurchase ?? null) &&
    scan.evidence?.revision !== nextEvidence?.revision;
  return refreshed || matchesScanPosition(scan, selection);
}

function collectAccountOrders(
  scan: BrowserInvestigationDocState["accountScan"],
  offset: number,
  purchases: NonNullable<SavedEvidence["vendorAccount"]>["purchases"],
  hasNextEvidence: boolean,
) {
  const orders = offset === 0 ? [] : scan?.orders?.slice();
  if (!orders || hasNextEvidence) return orders;
  for (const purchase of purchases) {
    const row = inspectedOrder.safeParse(purchase);
    if (row.success) orders.push(row.data);
  }
  return orders;
}

// Count only a continuous prefix of complete saved orders. A lookup, a
// replayed page or the last fragment in isolation cannot advance the scan.
export function recordAccountPage(
  doc: Pick<BrowserInvestigationDocState, "accountScan">,
  data: SavedEvidence,
  selection: z.input<typeof repairContextSelection> = {},
) {
  const account = data.vendorAccount;
  if (!account || account.filteredOrderNumbers || selection.orderNumbers)
    return;
  const {
    accountRevision: revision,
    totalPurchases: total,
    purchaseOffset: offset,
  } = account;
  if (!revision || total === undefined || offset === undefined) return;
  const scan = doc.accountScan;
  if (
    !canAdvanceAccountScan(scan, revision, offset, selection, data.nextEvidence)
  ) {
    return;
  }
  // Retain only complete pages on the same accepted cursor chain. This is
  // display evidence, never an approval input or a source of payment authority.
  const orders = collectAccountOrders(
    scan,
    offset,
    account.purchases,
    Boolean(data.nextEvidence),
  );
  doc.accountScan = {
    ...(total > 0 && orders ? { orders } : {}),
    revision,
    total,
    loaded: offset + (data.nextEvidence ? 0 : account.purchases.length),
    afterPurchase:
      (data.nextEvidence
        ? selection.afterPurchase
        : account.nextAfterPurchase) ?? null,
    evidence: data.nextEvidence ?? null,
  };
}

// MCP reads and direct inspections supply the same saved evidence. Only a
// direct inspection changes the active browser step and page.
export function recordSavedEvidence(
  doc: BrowserInvestigationDocState,
  data: SavedEvidence,
  selection?: z.input<typeof repairContextSelection>,
) {
  const limit = browserPageLimit(data);
  if (limit === BROWSER_READ_BATCH_SIZE) delete doc.maxObservations;
  else doc.maxObservations = limit;
  recordAccountPage(doc, data, selection);
}

function recordInspection(
  doc: BrowserInvestigationDocState,
  data: SavedEvidence,
  selection?: z.input<typeof repairContextSelection>,
) {
  recordSavedEvidence(doc, data, selection);
  const label =
    data.targetKind === "vendor_account" && data.vendorAccount
      ? `${data.vendorAccount.shortcode} (${data.vendorAccount.vendorName})`
      : data.targetKind === "product" && data.product
        ? `${data.product.shortcode} (${data.product.name})`
        : data.savedPage
          ? `the saved page (${data.savedPage.vendorName})`
          : data.purchase
            ? `${data.purchase.shortcode} (${data.purchase.vendorName ?? "Unknown vendor"})`
            : "Target";
  doc.mode = data.mode;
  doc.purchaseShortcode = data.purchase?.shortcode ?? "";
  doc.vendorAccountShortcode = data.vendorAccount?.shortcode ?? "";
  doc.productShortcode = data.product?.shortcode ?? "";
  doc.targetLabel = label;
  doc.stage = "analyzing";
  doc.stageLabel = `Loaded ${label}`;
  if (
    data.initialUrl &&
    !selection?.afterPurchase &&
    !selection?.evidenceCursor &&
    !selection?.orderNumbers
  )
    doc.activeUrl = data.initialUrl;

  return label;
}

// A private Run always starts with the same MCP read. Project it into the
// provider request only. Never echo evidence into a member message, a system
// prompt, another generation or a public research Run.
export function initialInspectionHook(input: {
  root: (context: Context) => Promise<Conversation>;
  generation: (taskId: string) => string | undefined;
  read: (generation: string, context: Context) => Promise<SavedEvidence>;
}) {
  return hook(GenerationTask, {
    beforeRequest: async ({ messages }, api, context) => {
      const index = messages.findIndex((message) => message.role !== "system");
      const first = messages[index];
      if (first?.role !== "user") return;
      const generation = input.generation(String(api.taskId));
      if (!generation) return;
      const root = await input.root(context);
      if (root.id !== api.conversationId) return;
      const doc = await api.snapshot(BrowserInvestigationDoc, root.id, context);
      let saved = doc?.initialRead;
      if (!saved) {
        if (doc?.mode || messages.length !== index + 1) return;
        const { initialPage: page, ...data } = await input.read(
          generation,
          context,
        );
        saved = await root.commit(async (tx) => {
          const current = await tx.doc(BrowserInvestigationDoc, root.id);
          if (!current.mode) {
            recordInspection(current, data);
            const initialPage =
              page &&
              citablePage(
                summarizeObservationForModel(
                  registerPage(
                    current,
                    page.observation,
                    page.evidenceRef,
                    generation,
                  ),
                  page.observation,
                ),
                page.observation,
                page.pageRef,
              );
            current.initialRead = {
              generation,
              json: JSON.stringify({ ...data, initialPage }),
            };
          }
          return current.initialRead ? { ...current.initialRead } : undefined;
        }, context);
      }
      if (saved?.generation !== generation) return;
      // Keep photo blocks in order. Only the provider sees the extra evidence.
      const content =
        typeof first.content === "string"
          ? `{"request":${JSON.stringify(first.content)},"savedEvidence":${saved.json}}`
          : [
              ...first.content,
              {
                type: "text" as const,
                text: `{"savedEvidence":${saved.json}}`,
              },
            ];
      return {
        messages: [
          ...messages.slice(0, index),
          { ...first, content },
          ...messages.slice(index + 1),
        ],
      };
    },
  });
}

export function browserRepairExtension(input: {
  checkpoint?: (stage: string, counts?: Record<string, number>) => void;
  /** Nobody is there to answer. */
  unattended?: boolean;
  /** The Run has one saved page and opens none. */
  savedPage?: boolean;
  initialInspection?: ReturnType<typeof initialInspectionHook>;
  services: () => RunServices;
  loadContext: (
    api: ToolExecutionApi,
    context: Context,
    selection?: z.input<typeof repairContextSelection>,
  ) => Promise<z.output<typeof purchaseRepairContextMcpResult>>;
  generationFor: (
    api: ToolExecutionApi,
    context: Context,
  ) => Promise<string | undefined>;
}): Extension {
  const { services, generationFor, loadContext } = input;

  const withheld = new Set(
    input.savedPage
      ? ["ask_member", "browser_read", "browser_follow", "browser_reread"]
      : input.unattended
        ? ["ask_member"]
        : [],
  );
  return defineExtension({
    name: "cubby.browser_repair",
    hooks: [
      repairTurnHook(),
      ...(input.initialInspection ? [input.initialInspection] : []),
    ],
    tools: [
      defineTool({
        name: "inspect_target_purchase",
        description:
          "Load the target Purchase, Vendor Account or Product with saved evidence, gaps, allowed origins and catalog candidates. Call first with {} unless the host already supplied savedEvidence. " +
          REPAIR_EVIDENCE_GUIDANCE,
        parameters: z.toJSONSchema(repairContextSelection),
        outputLimits: { maxBytes: REPAIR_CONTEXT_MAX_BYTES },
        replay: "safe",
        execute: async (args, api, context) => {
          const selection = repairContextSelection.parse(args);
          const data = await loadContext(api, context, selection);
          const label = await api.commit(async (tx) => {
            const doc = await tx.doc(
              BrowserInvestigationDoc,
              api.conversationId,
            );
            return recordInspection(doc, data, selection);
          }, context);
          await api.details(
            {
              stage: "inspecting_cubby",
              label: `Loaded ${label}`,
            },
            context,
          );
          return jsonResult(z.json().parse(data));
        },
      }),

      defineTool({
        name: "browser_read",
        description:
          "Read an approved HTTPS page through connected Chrome. text is the page in reading order: [l3] stands before the words link l3 covers, [l4 Name] is a link and [i2 Name] a photo with no printed name, and otherLinks are its menus. Follow a link with browser_follow, its pageRef and l ref. Send several known pages together in urls for shorter previews. A Purchase's items are linked from its order page alone. Open their listings only for a missing cover.",
        parameters: readSchema,
        // Each child is bounded above. Allow room for the complete group and
        // wrapper so a full response cannot lose the final page to truncation.
        outputLimits: pageOutputLimits,
        replay: "safe",
        execute: async (rawArgs, api, context) => {
          const parsed = readInput.parse(rawArgs);
          if (parsed.urls) {
            if (parsed.url)
              return jsonResult(
                { error: "Choose url or urls." },
                { isError: true },
              );
            return readApprovedPages(parsed.urls, parsed.reason, api, context);
          }
          let targetUrl =
            parsed.url ??
            (await api.memo<string>("browser-default-url", context));
          if (!targetUrl) {
            const ctx = await loadContext(api, context);
            const primary =
              ctx.initialUrl ??
              ctx.purchase?.orderUrl ??
              ctx.purchase?.locatorDetailUrl ??
              ctx.vendorAccount?.vendorWebsite ??
              ctx.vendorAccount?.savedOrderUrls[0];
            let next = primary;
            if (!next) {
              const listings = ctx.product?.listingUrls ?? [];
              if (listings.length) {
                const state = await api.snapshot(
                  BrowserInvestigationDoc,
                  api.conversationId,
                  context,
                );
                const visited = new Set(
                  Object.values(state?.pages ?? {}).flatMap((page) =>
                    page.kind === "challenge"
                      ? []
                      : [page.url, page.requestedUrl],
                  ),
                );
                next = listings.find((url) => !visited.has(url));
                if (!next)
                  return jsonResult({
                    ok: false,
                    errorCode: "listings_visited",
                    errorMessage:
                      "Use the existing observations. Check later context pages for additional listings. Reread incomplete pages explicitly.",
                  });
              } else if (
                ctx.orderEvidence === "online_account" &&
                ctx.purchase?.gaps?.includes("missing_order_url")
              ) {
                next = ctx.purchase.vendorWebsite ?? undefined;
              }
            }
            // A replay must keep its selection even after the page enters the document.
            if (next)
              targetUrl = await api.memo<string>(
                "browser-default-url",
                next,
                context,
              );
          }
          if (!targetUrl) {
            return jsonResult({
              ok: false,
              errorCode: "missing_url",
              errorMessage:
                "No URL is saved for this. Check the remaining context pages for one. If none has it, report that as a finding. Do not ask the member.",
            });
          }
          return executeParkedBrowserCommand({
            kind: "read",
            url: targetUrl,
            compact: parsed.compact,
            label: parsed.reason,
            services,
            generation: await generationFor(api, context),
            api,
            context,
          });
        },
      }),

      defineTool({
        name: "browser_follow",
        description:
          "Follow verified links from a saved pageRef. Group independent order links by passing their refs together in linkRef.",
        parameters: z.toJSONSchema(followInput),
        outputLimits: pageOutputLimits,
        replay: "safe",
        execute: async (rawArgs, api, context) => {
          const parsed = followInput.parse(rawArgs);
          const generation = await generationFor(api, context);
          const state = await api.snapshot(
            BrowserInvestigationDoc,
            api.conversationId,
            context,
          );
          const page = state?.pages[parsed.pageRef];
          const refs = Array.isArray(parsed.linkRef)
            ? parsed.linkRef
            : [parsed.linkRef];
          const destinations = new Map<string, string>();
          for (const ref of refs) {
            const href = page?.links?.[ref]?.href;
            if (!generation || page?.generation !== generation || !href)
              return jsonResult(
                {
                  ok: false,
                  error: `Unknown pageRef '${parsed.pageRef}' or linkRef '${ref}'. Use a link ref from the saved page or a browser result.`,
                },
                { isError: true },
              );
            if (!destinations.has(href)) destinations.set(href, ref);
          }
          if (Array.isArray(parsed.linkRef))
            return readApprovedPages(
              [...destinations.values()],
              parsed.reason,
              api,
              context,
              parsed.pageRef,
            );
          return executeParkedBrowserCommand({
            kind: "follow",
            url: page!.links[parsed.linkRef]!.href,
            compact: parsed.compact,
            label: parsed.reason,
            services,
            generation,
            api,
            context,
          });
        },
      }),

      defineTool({
        name: "browser_reread",
        description:
          "Re-read an already visited page (`pageRef`), for example after the member completes sign-in or CAPTCHA via ask_member, or after an SPA needed more time to render.",
        parameters: z.toJSONSchema(rereadInput),
        outputLimits: pageOutputLimits,
        replay: "safe",
        execute: async (rawArgs, api, context) => {
          const parsed = rereadInput.parse(rawArgs);
          const state = await api.snapshot(
            BrowserInvestigationDoc,
            api.conversationId,
            context,
          );
          const page = state?.pages[parsed.pageRef];
          if (!page) {
            return jsonResult(
              { ok: false, error: `Unknown pageRef '${parsed.pageRef}'.` },
              { isError: true },
            );
          }
          return executeParkedBrowserCommand({
            kind: "reread",
            url: page.url,
            label: parsed.reason,
            services,
            generation: await generationFor(api, context),
            api,
            context,
          });
        },
      }),

      defineTool({
        name: "ask_member",
        description:
          "Pause for the member only when a confirmed sign-in or CAPTCHA blocks a page you need. Report a missing URL or anything unclear as a finding instead.",
        parameters: askMemberSchema,
        replay: "safe",
        execute: async (rawArgs, api, context) => {
          if (api.wake && api.checkpoint) {
            const checkpoint = z
              .object({ interventionId: z.string() })
              .safeParse(api.checkpoint).data;
            const sig = checkpoint
              ? await api.readSignal(
                  MemberInterventionSignal,
                  checkpoint.interventionId,
                  context,
                )
              : undefined;
            const interventionValue =
              sig?.kind === "value"
                ? z
                    .object({
                      action: z.enum(["continue", "cancel"]),
                      url: z.string().optional(),
                      note: z.string().optional(),
                    })
                    .safeParse(sig.value).data
                : undefined;
            await api.commit(async (tx) => {
              const doc = await tx.doc(
                BrowserInvestigationDoc,
                api.conversationId,
              );
              doc.pendingIntervention = null;
              doc.stage = "analyzing";
              doc.stageLabel =
                interventionValue?.action === "continue"
                  ? "Member resumed investigation"
                  : "Member wait ended";
            }, context);
            if (interventionValue) {
              return jsonResult({
                action: interventionValue.action,
                ...(interventionValue.url
                  ? { url: interventionValue.url }
                  : {}),
                ...(interventionValue.note
                  ? { note: interventionValue.note }
                  : {}),
              });
            }
            return jsonResult({
              action: "timeout",
              note: "The member did not answer in time. Open no page of that store again. Save what is proven and report what is missing.",
            });
          }

          const request = askMemberInput.safeParse(rawArgs);
          if (!request.success)
            return jsonResult(
              {
                ok: false,
                error:
                  "Provide a sign-in or CAPTCHA blocker and a member instruction. Report other gaps as findings.",
              },
              { isError: true },
            );
          const parsed = request.data;

          // A search from the store's home page is not worth a member's time.
          const target = await loadContext(api, context);
          if (
            target.mode === "repair" &&
            target.purchase?.orderUrl === null &&
            !target.initialUrl
          )
            return jsonResult(
              {
                ok: false,
                error:
                  "No order page is known, so this Run does not wait. Report the sign-in or bot check and what is still missing.",
              },
              { isError: true },
            );

          const sourcePage =
            parsed.sourcePage && Object.keys(parsed.sourcePage).length
              ? parsed.sourcePage
              : undefined;

          let verifiedOpenUrl = "";
          if (parsed.openUrl) {
            const candidate = normalizeHttpsUrl(parsed.openUrl);
            if (!candidate) {
              return jsonResult(
                {
                  ok: false,
                  error:
                    "openUrl must be a valid HTTPS URL without credentials.",
                },
                { isError: true },
              );
            }
            const [docSnap, generation] = await Promise.all([
              api.snapshot(
                BrowserInvestigationDoc,
                api.conversationId,
                context,
              ),
              generationFor(api, context),
            ]);
            const allowedUrls = new Set<string>();
            const addUrl = (raw: string | null | undefined) => {
              const v = normalizeHttpsUrl(raw);
              if (v) allowedUrls.add(v);
            };
            for (const page of Object.values(docSnap?.pages ?? {})) {
              if (!generation || page.generation !== generation) continue;
              addUrl(page.url);
              for (const link of Object.values(page.links)) addUrl(link.href);
            }
            // The target already verified the live Run. A current observed
            // URL does not depend on a saved-order cursor remaining valid.
            const repairCtx =
              sourcePage && !allowedUrls.has(candidate)
                ? await loadContext(api, context, sourcePage)
                : target;
            addUrl(repairCtx.initialUrl);
            addUrl(repairCtx.purchase?.orderUrl);
            addUrl(repairCtx.purchase?.locatorDetailUrl);
            addUrl(repairCtx.purchase?.vendorWebsite);
            addUrl(repairCtx.vendorAccount?.vendorWebsite);
            for (const url of repairCtx.vendorAccount?.savedOrderUrls ?? []) {
              addUrl(url);
            }
            for (const p of repairCtx.vendorAccount?.purchases ?? []) {
              addUrl(p.orderUrl);
              addUrl(p.locatorDetailUrl);
            }
            for (const url of repairCtx.product?.listingUrls ?? []) {
              addUrl(url);
            }
            if (!allowedUrls.has(candidate)) {
              return jsonResult(
                {
                  ok: false,
                  error:
                    "openUrl must match an authorized URL for this Purchase or an observed page/link in this Run.",
                },
                { isError: true },
              );
            }
            verifiedOpenUrl = candidate;
          }

          const memo = await api.memo<{ interventionId: string }>(
            "intervention-id",
            { interventionId: crypto.randomUUID() },
            context,
          );
          const interventionId = memo.interventionId;

          await api.commit(async (tx) => {
            const doc = await tx.doc(
              BrowserInvestigationDoc,
              api.conversationId,
            );
            doc.stage = "awaiting_member";
            doc.stageLabel = parsed.prompt;
            doc.pendingIntervention = {
              interventionId,
              taskId: String(api.taskId),
              kind: parsed.kind,
              prompt: parsed.prompt,
              openUrl: verifiedOpenUrl,
            };
          }, context);

          await api.details(
            {
              stage: "awaiting_member",
              kind: parsed.kind,
              prompt: parsed.prompt,
              ...(verifiedOpenUrl ? { openUrl: verifiedOpenUrl } : {}),
            },
            context,
          );

          return {
            kind: "sleep",
            signals: [MemberInterventionSignal.key(interventionId)],
            until: api.now() + MEMBER_WAIT_PARK_MS,
            checkpoint: { interventionId },
          };
        },
      }),

      defineTool({
        name: "propose_purchase_repair",
        description:
          "Finish the Run: summarize what was saved, asked and left open, with cited findings.",
        parameters: proposeRepairSchema,
        replay: "safe",
        execute: async (rawArgs, api, context) => {
          const generation = await generationFor(api, context);
          if (!generation) {
            return jsonResult(
              { error: "Run generation unavailable." },
              { isError: true },
            );
          }

          const proposal = piRepairReport.parse(rawArgs);
          const memo = await api.memo<{ proposalId: string }>(
            "proposal-id",
            { proposalId: crypto.randomUUID() },
            context,
          );
          const proposalId = memo.proposalId;

          // A reset can occur after the SQL write and before Pi records it.
          input.checkpoint?.("proposal.save", {
            findings: proposal.findings.length,
          });
          const saved = await services().saveBrowserRepairProposal({
            proposalId,
            generation,
            piTaskId: String(api.taskId),
            proposal,
          });

          input.checkpoint?.("proposal.saved");
          await api.commit(async (tx) => {
            const doc = await tx.doc(
              BrowserInvestigationDoc,
              api.conversationId,
            );
            doc.latestProposal = {
              generation,
              proposalId,
              taskId: String(api.taskId),
              status: saved.status,
              proposal: {
                summary: proposal.summary,
                findings: proposal.findings,
                actions: [],
              },
              approvedActionIds: null,
              applyResult: null,
            };
            doc.stage = "completed";
            doc.stageLabel = "Investigation complete";
          }, context);

          const findingCount = proposal.findings.length;
          await api.details(
            { stage: "completed", proposalId, findingCount },
            context,
          );

          input.checkpoint?.("proposal.committed");
          return jsonResult(
            {
              proposalId,
              status: saved.status,
              summary: proposal.summary,
              findingCount,
            },
            { control: { terminate: true } },
          );
        },
      }),
    ].filter((tool) => !withheld.has(tool.name)),
  });
}
