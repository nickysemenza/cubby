import {
  browserEvidenceRef,
  BROWSER_READ_BATCH_SIZE,
  browserPageLimit,
  BROWSER_COMMAND_TTL_MS,
  browserInterventionKind,
  browserRepairProposalPayload,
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
import { productShortcode } from "@cubby/schemas/identifiers";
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
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolPark,
} from "@earendil-works/pi-durable";
import { z } from "zod";

import type { RunServices } from "./environment";
import { researchPublicProduct } from "./product-research";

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

export const MemberApprovalSignal = defineSignal({
  name: "cubby.browser.member_approval",
  version: 1,
  schema: {
    type: "object",
    properties: {
      proposalId: { type: "string" },
      decision: { type: "string", enum: ["approved", "rejected"] },
      approvedActionIds: {
        type: "array",
        items: { type: "string" },
      },
      note: { type: "string" },
    },
    required: ["proposalId", "decision"],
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
  inspectedProducts?: Record<string, string>;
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
          status: doc.latestProposal.status,
          proposal: doc.latestProposal.proposal,
          approvedActionIds: doc.latestProposal.approvedActionIds,
          applyResult: doc.latestProposal.applyResult,
        }
      : null,
  };
}

// ---- Tool helpers --------------------------------------------------------

const COMMAND_PARK_MS = BROWSER_COMMAND_TTL_MS;
const MEMBER_WAIT_PARK_MS = 30 * 60_000;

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
  options?: {
    isError?: boolean;
    control?: ToolExecutionResult["control"];
  },
): ToolExecutionResult {
  return {
    output: [{ type: "text", text: JSON.stringify(value) }],
    ...(options?.isError ? { isError: true } : {}),
    ...(options?.control ? { control: options.control } : {}),
  };
}

async function recordObservationPage(
  api: ToolExecutionApi,
  context: Context,
  observation: BrowserCommandObservation,
  generation: string,
  commandId: string,
): Promise<string> {
  const evidenceRef = await browserEvidenceRef(commandId);
  return api.commit(async (tx) => {
    const doc = await tx.doc(BrowserInvestigationDoc, api.conversationId);
    return registerPage(doc, observation, evidenceRef, generation, commandId);
  }, context);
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

const PAGE_PREVIEW_BYTES = 8000;
const pageOutputLimits = {
  maxBytes: BROWSER_READ_BATCH_SIZE * PAGE_PREVIEW_BYTES + 1024,
};
function summarizeObservationForModel(
  pageRef: string,
  obs: BrowserCommandObservation,
  compact = false,
): JsonValue {
  // Repeated labels need their printed context. Never infer a position
  // from link order or use the excerpt as authority to follow a URL.
  const contextChars = 160;
  const labelCounts = new Map<string, number>();
  for (const { label } of obs.links)
    labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
  const nearbyText = (link: BrowserCommandLink) => {
    const offset = link.textOffset;
    if (
      offset === undefined ||
      labelCounts.get(link.label) === 1 ||
      !obs.text.startsWith(link.label, offset)
    )
      return;
    const before = obs.text
      .slice(Math.max(0, offset - contextChars), offset)
      .split("\n---\n")
      .at(-1)
      ?.trim();
    return before ? { precedingText: before } : undefined;
  };
  const full = {
    pageRef,
    url: obs.finalUrl,
    title: obs.title,
    kind: obs.kind,
    challenge: obs.challenge,
    headings: obs.headings,
    identifiers: obs.identifiers,
    ...(obs.jsonLdSummary ? { jsonLdSummary: obs.jsonLdSummary } : {}),
    tables: obs.tables,
    links: obs.links.map((l) => ({
      ref: l.ref,
      kind: l.kind,
      label: l.label,
      ...nearbyText(l),
      href: l.href,
    })),
    images: obs.images.map((img) => ({
      ref: img.ref,
      alt: img.alt,
      width: img.width,
      height: img.height,
      ...(img.stagedMediaKey ? { stagedMediaKey: img.stagedMediaKey } : {}),
    })),
    ...(obs.visibleOrders?.length ? { visibleOrders: obs.visibleOrders } : {}),
    ...(obs.incomplete ? { incomplete: obs.incomplete } : {}),
    text: obs.text,
    truncated: obs.truncated,
  };
  if (!compact) return full;

  // Return the whole observation when it already fits. Marking a complete
  // short listing truncated makes Pi ask for evidence it has already seen.
  const encoder = new TextEncoder();
  const bytes = (value: unknown) =>
    encoder.encode(JSON.stringify(value)).byteLength;

  if (bytes(full) <= PAGE_PREVIEW_BYTES) return full;
  const stagedImages = full.images.filter((image) => image.stagedMediaKey);
  const preview = {
    pageRef,
    url: obs.finalUrl,
    kind: obs.kind,
    challenge: obs.challenge,
    title: obs.title,
    truncated: true,
    ...(obs.incomplete ? { incomplete: obs.incomplete } : {}),
    images: stagedImages.map(({ ref, stagedMediaKey }) => ({
      ref,
      stagedMediaKey: stagedMediaKey ?? null,
    })),
  };
  // Measure the actual JSON, including UTF-8 and escaped characters.
  function fit<T>(max: number, render: (n: number) => T) {
    let lo = 0,
      hi = max;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (bytes(render(mid)) <= PAGE_PREVIEW_BYTES) lo = mid;
      else hi = mid - 1;
    }
    return render(lo);
  }
  function orderedPreview(
    positions: NonNullable<BrowserCommandObservation["positions"]>,
  ) {
    if (
      obs.challenge.detected ||
      obs.incomplete ||
      obs.tables?.length ||
      !obs.images.length ||
      !obs.links.length ||
      !obs.visibleOrders?.length
    )
      return;
    const labels = new Map<string, string>();
    for (const link of obs.links) labels.set(link.ref, link.label);
    for (const image of obs.images) labels.set(image.ref, image.alt);
    if (
      labels.size !== obs.links.length + obs.images.length ||
      new Set(positions.map((p) => p.ref)).size !== labels.size
    )
      return;
    let previous = 0;
    for (const { offset, ref } of positions) {
      if (
        !labels.has(ref) ||
        !Number.isInteger(offset) ||
        offset < previous ||
        offset > obs.text.length ||
        /[\uDC00-\uDFFF]/u.test(obs.text.charAt(offset))
      )
        return;
      previous = offset;
    }
    const seen = new Map<string, string>();
    const blocks = positions.map(({ offset, ref }, i) => {
      const label = labels.get(ref)!;
      const prior = seen.get(label);
      if (label && !prior) seen.set(label, ref);
      const rest = obs.text.slice(offset, positions[i + 1]?.offset).trim();
      return {
        token: label ? [ref, prior ?? label] : [ref],
        text: Array.from(
          label && rest.startsWith(label)
            ? rest.slice(label.length).trim()
            : rest,
        ),
      };
    });
    const intro = Array.from(obs.text.slice(0, positions[0]!.offset).trim());
    const render = (radius: number) => {
      const flow: (string | string[])[] = [];
      if (intro.length) flow.push(radius ? intro.slice(-radius).join("") : "…");
      for (const { token, text } of blocks) {
        flow.push(token);
        if (text.length)
          flow.push(
            !radius
              ? "…"
              : text.length <= 2 * radius
                ? text.join("")
                : text.slice(0, radius).join("") +
                  "…" +
                  text.slice(-radius).join(""),
          );
      }
      return { ...preview, identifiers: obs.identifiers, flow };
    };
    // Shrink prose only. Keep every occurrence or use the card preview.
    const result = fit(obs.text.length, render);
    const printed = result.flow
      .map((item) => (typeof item === "string" ? item : labels.get(item[0]!)))
      .join("\n");
    if (
      bytes(result) <= PAGE_PREVIEW_BYTES &&
      obs.visibleOrders.every(({ orderId }) => printed.includes(orderId))
    )
      return result;
  }
  if (obs.kind === "order_list" && obs.positions?.length) {
    const ordered = orderedPreview(obs.positions);
    if (ordered) return ordered;
  }
  const listing = {
    ...preview,
    identifiers: obs.identifiers,
    text: obs.text.slice(0, 1200),
  };
  // Order tables often repeat most of the text. Keep intact rows and their
  // product references whenever shortening just the prose is enough.
  if (full.tables?.length && !obs.challenge.detected) {
    const structured = { ...full, text: listing.text, truncated: true };
    if (bytes(structured) <= PAGE_PREVIEW_BYTES) return structured;
  }
  // Prefer image labels and dimensions when they fit alongside all the
  // navigation evidence already selected for the compact read.
  const withImages = <T extends { images: { ref: string }[] }>(value: T) => {
    const detailed = { ...value, images: full.images };
    if (bytes(detailed) <= PAGE_PREVIEW_BYTES) return detailed;
    const staged = { ...value, images: stagedImages };
    if (bytes(staged) <= PAGE_PREVIEW_BYTES) return staged;
    // Keep the selected links and staged labels together. Shorten only
    // the prose excerpt, leaving the saved observation intact.
    if (
      staged.images.length &&
      "text" in value &&
      typeof value.text === "string"
    ) {
      const prose = Array.from(value.text);
      while (prose.length) {
        prose.length = Math.floor(prose.length / 2);
        const shorter = { ...staged, text: prose.join("") };
        if (bytes(shorter) <= PAGE_PREVIEW_BYTES) return shorter;
      }
    }
    return value;
  };
  // Give verified orders and photos priority over unrelated links even when
  // the page does not establish which photos belong to which order.
  const orders = obs.visibleOrders ?? [];
  const compactLinks = full.links.map(({ href: _href, ...link }) => link);
  // With no photo ownership evidence, keep a short page introduction
  // alongside the gallery so linked invoices fit too.
  const history = {
    ...listing,
    text: orders.some((row) => row.imageRefs?.length)
      ? listing.text
      : Array.from(listing.text).slice(0, contextChars).join(""),
  };
  for (const candidate of [history, listing, preview]) {
    const prioritized = candidate === history;
    if (
      prioritized &&
      (!orders.length ||
        !full.images.length ||
        bytes({
          ...listing,
          images: full.images,
          visibleOrders: full.visibleOrders,
          links: compactLinks,
        }) <= PAGE_PREVIEW_BYTES)
    )
      continue;
    if (bytes(candidate) > PAGE_PREVIEW_BYTES) continue;
    if (obs.challenge.detected) return candidate;
    if (!full.links.length) return withImages(candidate);
    // Keep the existing evidence first. A follow only needs the reference.
    // Keep whole labels and all rows for each reference.
    const entries = compactLinks.map((link) => {
      const rows = orders.filter((row) => row.linkRef === link.ref);
      const { ref, label, kind } = link;
      return {
        link: prioritized && rows.length ? { ref, label, kind } : link,
        rows,
      };
    });
    if (prioritized)
      entries.sort((a, b) => Number(!!b.rows.length) - Number(!!a.rows.length));
    const pack = (count: number) => {
      const prefix = entries.slice(0, count);
      const visibleOrders = prefix.flatMap((entry) => entry.rows);
      return {
        ...candidate,
        images: prioritized ? full.images : candidate.images,
        links: prefix.map((entry) => entry.link),
        ...(visibleOrders.length ? { visibleOrders } : {}),
        ...(count < entries.length
          ? { omittedLinks: entries.length - count }
          : {}),
      };
    };
    const packed = fit(entries.length, pack);
    const visibleOrders = packed.visibleOrders ?? [];
    if (prioritized && visibleOrders.length !== orders.length) continue;
    if (bytes(packed) > PAGE_PREVIEW_BYTES) return candidate;
    const result = withImages(packed);
    // Keep photo pointers local to this preview without mutating the saved page.
    const shown = new Set(result.images.map((image) => image.ref));
    const included = new Set(visibleOrders);
    for (const row of orders) {
      if (!included.has(row))
        for (const ref of row.imageRefs ?? []) shown.delete(ref);
    }
    if (!visibleOrders.length) return result;
    return {
      ...result,
      visibleOrders: visibleOrders.map((order) => {
        if (!order.imageRefs?.some((ref) => !shown.has(ref))) return order;
        const { imageRefs, ...row } = order;
        const refs = imageRefs.filter((ref) => shown.has(ref));
        return refs.length ? { ...row, imageRefs: refs } : row;
      }),
    };
  }
  return {
    pageRef,
    kind: obs.kind,
    challenge: { detected: obs.challenge.detected },
    truncated: true,
  };
}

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
        args.errorCode === "timeout")
    ) {
      const existing = Object.values(doc.pages).find(
        (page) => page.url === verifiedUrl,
      );
      if (existing) {
        ref = existing.pageRef;
      } else {
        const nextRef = `p${doc.pageOrder.length + 1}`;
        let origin = "";
        try {
          origin = new URL(verifiedUrl).origin;
        } catch {
          // SILENT: verifiedUrl is server-validated HTTPS; fallback keeps doc valid.
        }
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
  sectionHint?: string;
  label: string;
  services: () => RunServices;
  generation: () => Promise<string | undefined>;
  api: ToolExecutionApi;
  context: Context;
}): Promise<ToolExecutionResult | ToolPark<{ commandId: string }>> {
  const { api, context } = args;
  const generation = await args.generation();
  if (!generation) {
    return jsonResult(
      { error: "Run generation is unavailable; cannot dispatch command." },
      { isError: true },
    );
  }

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

    if (result.status === "completed" && result.observation) {
      const pageRef = await recordObservationPage(
        api,
        context,
        result.observation,
        generation,
        checkpoint.commandId,
      );
      await api.details(
        {
          stage: "analyzing",
          label: `Observed ${result.observation.title || result.observation.finalUrl}`,
          url: result.observation.finalUrl,
          pageRef,
        },
        context,
      );
      return jsonResult(
        summarizeObservationForModel(pageRef, result.observation, args.compact),
      );
    }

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
    const ref = await recordObservationPage(
      api,
      context,
      saved.observation,
      generation,
      receipt,
    );
    return jsonResult(
      summarizeObservationForModel(ref, saved.observation, args.compact),
    );
  }

  const enqueued = await args.services().enqueueBrowserCommand({
    commandId,
    generation,
    piTaskId: String(api.taskId),
    kind: memo.kind ?? args.kind,
    ...(memo.kind === "follow" && args.kind === "read"
      ? { preferStart: true as const }
      : {}),
    url: args.url,
    ...(args.sectionHint ? { sectionHint: args.sectionHint } : {}),
  });

  if (enqueued.status === "refused") {
    return jsonResult(
      { ok: false, refused: enqueued.reason },
      { isError: true },
    );
  }
  if (enqueued.status === "already_completed") {
    await api.memo("browser-page-receipt", enqueued.commandId, context);
    const pageRef = await recordObservationPage(
      api,
      context,
      enqueued.observation,
      generation,
      enqueued.commandId,
    );
    return jsonResult(
      summarizeObservationForModel(pageRef, enqueued.observation, args.compact),
    );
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
      api.now() + COMMAND_PARK_MS,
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
      "Approved starting URL. Omit for the primary URL or next unvisited listing.",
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
      "Return a listing preview with page reference and staged images. History flow interleaves text with [ref, label] or [ref] in page order. l refs are links, i refs are photos. A prior ref in the label slot repeats its label only.",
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
// copy of the evidence and cannot issue an extra visit.
async function readApprovedPages(
  urls: string[],
  reason: string,
  api: ToolExecutionApi,
  context: Context,
): Promise<ToolExecutionResult | ToolPark> {
  const pages: JsonValue[] = [];
  const unique = [...new Set(urls)];
  for (const [index, url] of unique.entries()) {
    const child = await api.executeTool(
      "browser_read",
      { url, reason, compact: true },
      context,
      { key: "listing-" + index, wait: false },
    );
    if (
      (await api.getTask(child.taskId, context))?.state.status !== "terminal"
    ) {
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

const followSchema = z.toJSONSchema(
  z.object({
    pageRef: z
      .string()
      .trim()
      .min(1)
      .max(16)
      .describe(
        "Use savedEvidence.initialPage.pageRef or the pageRef of a browser result.",
      ),
    linkRef: z
      .string()
      .trim()
      .min(1)
      .max(32)
      .describe(
        "Link reference from that page's links list (e.g. l1 for 'View Receipt' or a product listing).",
      ),
    reason: z
      .string()
      .trim()
      .min(1)
      .max(240)
      .describe("Short human-readable reason for following this link."),
  }),
);

const rereadSchema = z.toJSONSchema(
  z.object({
    pageRef: z
      .string()
      .trim()
      .min(1)
      .max(16)
      .describe("Page reference to re-read (e.g. after sign-in or SPA load)."),
    sectionHint: z
      .string()
      .trim()
      .max(200)
      .optional()
      .describe(
        "An exact visible heading to start text and links at when earlier content fills the page budget. Missing or repeated headings return the usual view.",
      ),
    reason: z
      .string()
      .trim()
      .min(1)
      .max(240)
      .describe("Short reason for re-reading this page."),
  }),
);

const askMemberInput = z.strictObject({
  kind: browserInterventionKind.describe(
    "Why you need the member: sign_in, captcha, missing_url, or clarification.",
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

const imageVerification = z.object({
  stagedMediaKey: z.string().trim().min(1).max(64),
  productShortcode: productShortcode
    .optional()
    .describe(
      "Existing Product from inspect_target_purchase. Use its exact saved name for verification.",
    ),
  expectedProduct: z
    .string()
    .trim()
    .min(1)
    .max(300)
    .optional()
    .describe(
      "For a new Product only, supply the exact title you intend to create.",
    ),
});
const verifyStagedImageSchema = z.toJSONSchema(imageVerification);

const proposeRepairSchema = z.toJSONSchema(browserRepairProposalPayload);

const applyRepairSchema = z.toJSONSchema(
  z.object({
    proposalId: z
      .uuid()
      .describe("The exact proposalId approved by the member."),
  }),
);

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
      "Look for the target Product's exact registered barcode on the public web. Choose listing or specifications. Returns verified preview evidence or the remaining gap.",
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
  const cursor = selection.evidenceCursor;
  if (offset === 0 && !cursor && !selection.afterPurchase) {
    if (
      scan?.revision === revision &&
      (scan.loaded > 0 ||
        (scan.evidence &&
          data.nextEvidence?.revision === scan.evidence.revision &&
          data.nextEvidence.offset <= scan.evidence.offset))
    )
      return;
  } else {
    if (!scan || scan.revision !== revision || scan.loaded !== offset) return;
    // A fresh read can replace an unfinished page when that page changed.
    // Replaying the same first fragment must not rewind its cursor.
    const refreshed =
      !cursor &&
      scan.evidence &&
      scan.afterPurchase === selection.afterPurchase &&
      scan.evidence.revision !== data.nextEvidence?.revision;
    if (!refreshed && !matchesScanPosition(scan, selection)) return;
  }
  // Retain only complete pages on the same accepted cursor chain. This is
  // display evidence, never an approval input or a source of payment authority.
  const orders = offset === 0 ? [] : scan?.orders?.slice();
  if (orders && !data.nextEvidence) {
    for (const purchase of account.purchases) {
      const row = inspectedOrder.safeParse(purchase);
      if (row.success) orders.push(row.data);
    }
  }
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
  const products = [
    ...(data.product ? [data.product] : []),
    ...(data.purchase?.products ?? []),
    ...(data.vendorAccount?.purchases.flatMap((order) => order.products) ?? []),
  ];
  // Retain only labels already returned to this conversation. The
  // proposal writer independently checks the current Product name.
  if (!products.length) return;
  const labels = doc.inspectedProducts ?? {};
  for (const item of products) labels[item.shortcode] = item.name;
  doc.inspectedProducts = labels;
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
      if (first?.role !== "user" || typeof first.content !== "string") return;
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
              summarizeObservationForModel(
                registerPage(
                  current,
                  page.observation,
                  page.evidenceRef,
                  generation,
                ),
                page.observation,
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
      return {
        messages: [
          ...messages.slice(0, index),
          {
            ...first,
            content: JSON.stringify({
              request: first.content,
              savedEvidence: JSON.parse(saved.json),
            }),
          },
          ...messages.slice(index + 1),
        ],
      };
    },
  });
}

export function browserRepairExtension(input: {
  checkpoint?: (stage: string, counts?: Record<string, number>) => void;
  includedOnly?: boolean;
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

  // Approval already identifies the immutable selected actions. Recheck
  // them at the writer without another model turn to repeat the same ID.
  async function applyApproved(
    proposalId: string,
    generation: string,
    api: ToolExecutionApi,
    context: Context,
  ) {
    await api.details(
      {
        stage: "applying_repair",
        label: "Applying approved repairs",
        proposalId,
      },
      context,
    );

    const applied = await services().applyBrowserRepairProposal({
      proposalId,
      generation,
      operationId: `apply-repair:${String(api.taskId)}`,
    });

    await api.commit(async (tx) => {
      const doc = await tx.doc(BrowserInvestigationDoc, api.conversationId);
      if (doc.latestProposal) {
        doc.latestProposal.status = applied.status;
        doc.latestProposal.applyResult = applied.summary;
      }
      doc.stage = "completed";
      doc.stageLabel = `Applied ${applied.summary.appliedCount} repair${applied.summary.appliedCount === 1 ? "" : "s"}`;
    }, context);

    return jsonResult(z.json().parse(applied), {
      control: { terminate: true },
    });
  }

  return defineExtension({
    name: "cubby.browser_repair",
    hooks: input.initialInspection ? [input.initialInspection] : [],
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
          "Read an approved HTTPS page through connected Chrome. When both order and listing pages are needed, send all known approved URLs together in urls for compact previews. Use browser_follow with pageRef and links[].ref from a preview. Pass one url for full text, tables or omitted links. Table rowAssets use zero-based rows and page-local references. For missing photos follow the relevant product link.",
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
              const listings =
                ctx.product?.listingUrls ??
                ctx.purchase?.products.flatMap((product) =>
                  product.hasImage
                    ? []
                    : product.identifiers.flatMap((id) =>
                        id.listing ? [id.listing.url] : [],
                      ),
                ) ??
                [];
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
                "Check remaining context pages for saved listing URLs before asking the member for a missing URL.",
            });
          }
          return executeParkedBrowserCommand({
            kind: "read",
            url: targetUrl,
            compact: parsed.compact,
            label: parsed.reason,
            services,
            generation: () => generationFor(api, context),
            api,
            context,
          });
        },
      }),

      defineTool({
        name: "verify_staged_image",
        description:
          "Verify each cover with Clef before proposing it. Pass productShortcode for an inspected Product or expectedProduct for a new Product.",
        parameters: verifyStagedImageSchema,
        replay: "safe",
        execute: async (rawArgs, api, context) => {
          const {
            stagedMediaKey,
            productShortcode: code,
            expectedProduct,
          } = imageVerification.parse(rawArgs);
          const name = code
            ? (
                await api.snapshot(
                  BrowserInvestigationDoc,
                  api.conversationId,
                  context,
                )
              )?.inspectedProducts?.[code]
            : expectedProduct;
          if (!name || (code && expectedProduct))
            return jsonResult(
              {
                error:
                  "Use one inspected Product shortcode or an exact new Product title. Inspect the relevant page before verifying an existing Product.",
              },
              { isError: true },
            );
          const result = await services().verifyStagedImage({
            stagedMediaKey,
            expectedProduct: name,
          });
          return jsonResult(result);
        },
      }),

      defineTool({
        name: "browser_follow",
        description:
          "Follow one locally verified safe link (`linkRef`) discovered on an earlier observed page (`pageRef`) — such as a 'View Receipt' link or an item's product detail link.",
        parameters: followSchema,
        outputLimits: pageOutputLimits,
        replay: "safe",
        execute: async (rawArgs, api, context) => {
          const parsed = z
            .object({
              pageRef: z.string().trim().min(1),
              linkRef: z.string().trim().min(1),
              reason: z.string().trim().min(1).max(240),
            })
            .parse(rawArgs);
          const state = await api.snapshot(
            BrowserInvestigationDoc,
            api.conversationId,
            context,
          );
          const page = state?.pages[parsed.pageRef];
          const link = page?.links[parsed.linkRef];
          if (!page || !link) {
            return jsonResult(
              {
                ok: false,
                error: `Unknown pageRef '${parsed.pageRef}' or linkRef '${parsed.linkRef}'. Use a link ref from the saved page or a browser result.`,
              },
              { isError: true },
            );
          }
          return executeParkedBrowserCommand({
            kind: "follow",
            url: link.href,
            label: parsed.reason,
            services,
            generation: () => generationFor(api, context),
            api,
            context,
          });
        },
      }),

      defineTool({
        name: "browser_reread",
        description:
          "Re-read an already visited page (`pageRef`), for example after the member completes sign-in or CAPTCHA via ask_member, or after an SPA needed more time to render.",
        parameters: rereadSchema,
        outputLimits: pageOutputLimits,
        replay: "safe",
        execute: async (rawArgs, api, context) => {
          const parsed = z
            .object({
              pageRef: z.string().trim().min(1),
              sectionHint: z.string().trim().max(200).optional(),
              reason: z.string().trim().min(1).max(240),
            })
            .parse(rawArgs);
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
            sectionHint: parsed.sectionHint,
            label: parsed.reason,
            services,
            generation: () => generationFor(api, context),
            api,
            context,
          });
        },
      }),

      defineTool({
        name: "ask_member",
        description:
          "Pause durably and ask the member to sign in, solve a CAPTCHA, supply a missing order URL, or clarify an ambiguity. Resumes automatically when the member clicks Continue in Cubby.",
        parameters: askMemberSchema,
        replay: "safe",
        execute: async (rawArgs, api, context) => {
          const parsed = askMemberInput.parse(rawArgs);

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
              note: "Timed out waiting for member response.",
            });
          }

          // A new start cannot establish its own date. Do not park a task
          // for a URL the member cannot authorize through this selection.
          const selection =
            parsed.kind === "missing_url"
              ? await loadContext(api, context, parsed.sourcePage)
              : undefined;
          if (
            selection?.targetKind === "vendor_account" &&
            (selection.reconciliation?.from || selection.reconciliation?.to)
          ) {
            return jsonResult(
              {
                ok: false,
                error:
                  "Use saved pages, follow verified links or reread a visited page for this date range. Report any remaining gap.",
              },
              { isError: true },
            );
          }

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
            // Still verify the live Run. An observed page does not depend
            // on a saved-order cursor remaining valid.
            const repairCtx =
              selection ??
              (await loadContext(
                api,
                context,
                allowedUrls.has(candidate) ? undefined : parsed.sourcePage,
              ));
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
          "Submit findings and proposed actions. Report what you verified. Only the server result establishes which changes were applied.",
        parameters: proposeRepairSchema,
        replay: "safe",
        execute: async (rawArgs, api, context) => {
          const proposal = browserRepairProposalPayload.parse(rawArgs);
          const generation = await generationFor(api, context);
          if (!generation) {
            return jsonResult(
              { error: "Run generation unavailable." },
              { isError: true },
            );
          }

          if (api.wake && api.checkpoint) {
            const checkpoint = z
              .object({ proposalId: z.uuid() })
              .safeParse(api.checkpoint).data;
            if (!checkpoint) {
              return jsonResult(
                { error: "Missing proposalId checkpoint on wake." },
                { isError: true },
              );
            }
            const sig = await api.readSignal(
              MemberApprovalSignal,
              checkpoint.proposalId,
              context,
            );
            const current = await services().readBrowserRepairProposal({
              proposalId: checkpoint.proposalId,
              expireIfProposed: sig?.kind !== "value",
            });
            await api.commit(async (tx) => {
              const doc = await tx.doc(
                BrowserInvestigationDoc,
                api.conversationId,
              );
              if (doc.latestProposal) {
                doc.latestProposal.status = current.status;
                doc.latestProposal.approvedActionIds =
                  current.approvedActionIds;
              }
              doc.stage =
                current.status === "approved" ? "applying_repair" : "completed";
              doc.stageLabel =
                current.status === "approved"
                  ? "Member approved repair proposal — applying approved changes"
                  : `Proposal ${current.status}`;
            }, context);

            if (current.status === "approved")
              return applyApproved(
                checkpoint.proposalId,
                generation,
                api,
                context,
              );

            return jsonResult(
              {
                proposalId: checkpoint.proposalId,
                decision: current.status,
                ...(current.decisionNote ? { note: current.decisionNote } : {}),
              },
              { control: { terminate: true } },
            );
          }

          const memo = await api.memo<{ proposalId: string }>(
            "proposal-id",
            { proposalId: crypto.randomUUID() },
            context,
          );
          const proposalId = memo.proposalId;

          // A reset can occur after the SQL write and before Pi records it.
          input.checkpoint?.("proposal.save", {
            actions: proposal.actions.length,
            findings: proposal.findings.length,
          });
          const saved = await services().saveBrowserRepairProposal({
            proposalId,
            generation,
            piTaskId: String(api.taskId),
            proposal,
          });

          input.checkpoint?.("proposal.saved");
          const needsApproval = saved.status === "proposed";
          const autoAppliedCount = saved.applyResult?.appliedCount ?? 0;
          const pendingReviewCount = saved.pendingReviewActionIds?.length ?? 0;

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
              proposal,
              approvedActionIds: saved.approvedActionIds,
              applyResult: saved.applyResult ?? null,
            };
            doc.stage = needsApproval ? "awaiting_approval" : "completed";
            doc.stageLabel = needsApproval
              ? autoAppliedCount > 0
                ? `Applied ${autoAppliedCount} · Review ${pendingReviewCount} remaining`
                : `Review ${pendingReviewCount || proposal.actions.length} change${(pendingReviewCount || proposal.actions.length) === 1 ? "" : "s"}`
              : autoAppliedCount > 0
                ? `Applied ${autoAppliedCount} change${autoAppliedCount === 1 ? "" : "s"}`
                : "Investigation complete";
          }, context);

          await api.details(
            {
              stage: needsApproval ? "awaiting_approval" : "completed",
              proposalId,
              actionCount: proposal.actions.length,
              autoAppliedCount,
              pendingReviewCount,
              findingCount: proposal.findings.length,
            },
            context,
          );

          input.checkpoint?.("proposal.committed");
          if (!needsApproval) {
            if (saved.status === "approved")
              return applyApproved(proposalId, generation, api, context);
            return jsonResult(
              {
                proposalId,
                status: saved.status,
                summary: proposal.summary,
                autoAppliedCount,
                findingCount: proposal.findings.length,
                ...(saved.applyResult
                  ? { applyResult: saved.applyResult }
                  : {}),
              },
              { control: { terminate: true } },
            );
          }

          return {
            kind: "sleep",
            signals: [MemberApprovalSignal.key(proposalId)],
            until: api.now() + MEMBER_WAIT_PARK_MS,
            checkpoint: { proposalId },
          };
        },
      }),

      // Older durable conversations may have already unlocked this tool.
      // New proposals never advertise or unlock it.
      defineTool({
        name: "apply_purchase_repair",
        deferred: true,
        description:
          "Apply ONLY the member-approved repair actions from an approved proposal through Cubby's validated writers, then finish the Run.",
        parameters: applyRepairSchema,
        replay: "safe",
        execute: async (rawArgs, api, context) => {
          const parsed = z.object({ proposalId: z.uuid() }).parse(rawArgs);
          const generation = await generationFor(api, context);
          if (!generation) {
            return jsonResult(
              { error: "Run generation unavailable." },
              { isError: true },
            );
          }

          return applyApproved(parsed.proposalId, generation, api, context);
        },
      }),
      // Cover checks are cached per Run. An included-only Run cannot fund
      // the first check, so there is no earlier verdict for it to reuse.
    ].filter(
      (tool) => !input.includedOnly || tool.name !== "verify_staged_image",
    ),
  });
}
