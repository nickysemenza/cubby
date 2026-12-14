import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";

import {
  browserClipInput,
  browserClipOut,
  browserCompanionConfig,
  browserCompanionHeartbeatInput,
  browserContextInput,
  browserContextOut,
  browserMediaUploadInput,
  browserMediaUploadOut,
  browserMissingOrdersInput,
  browserMissingOrdersOut,
  browserTaskClaimInput,
  browserTaskClaimOut,
  browserTaskReportInput,
  browserTaskReportOut,
  resumeBrowserHandoffOut,
  type BrowserClipInput,
  type BrowserOrderStatus,
  type BrowserTaskReportInput,
} from "@cubby/schemas/browser-companion";

/**
 * A local stand-in for Cubby's browser-companion endpoints. Every request body
 * is parsed with the server's own schema from
 * `@cubby/schemas/browser-companion`, and every answer is parsed with the
 * server's output schema before it is sent, so drift on either side fails the
 * test that hit it. It keeps everything in memory and writes nothing
 * anywhere. All data is synthetic.
 */
type WireInput<Schema extends { _zod: { input: unknown } }> =
  Schema["_zod"]["input"];

export type MockConfig = WireInput<typeof browserCompanionConfig>;
export type MockVendorAccount = MockConfig["vendorAccounts"][number];
export type MockHandoff = MockConfig["activeHandoffs"][number];
export type MockContext = WireInput<typeof browserContextOut>;
export type MockClipAnswer = WireInput<typeof browserClipOut>;
/** What Cubby holds for one order number, for missing-orders and context. */
export type MockOrder = {
  status: BrowserOrderStatus;
  purchaseShortcode?: string;
  unlinkedItemCount?: number;
  missingCoverCount?: number;
};
export type MockTask = NonNullable<
  WireInput<typeof browserTaskClaimOut>["task"]
>;

export type Call = { method: string; path: string; body: unknown };
/** A request or answer that does not match the server's schema. */
export type ContractViolation = {
  path: string;
  side: "request" | "response";
  issues: unknown;
};

export type MockCubby = {
  origin: string;
  token: string;
  connectionCode: string;
  /** Every accepted clip, parsed, in order. */
  clips: ClipInput[];
  /** Orders Cubby holds, by normalized order number; others are missing. */
  orders: Map<string, MockOrder>;
  /** Overrides for the next clip answers, first first. */
  clipAnswers: Partial<MockClipAnswer>[];
  /** Every authorized call, in order. */
  calls: Call[];
  callsTo(path: string): Call[];
  /** Bytes PUT to presigned upload URLs, by staged media key. */
  uploads: Map<string, { contentType: string; bytes: number }>;
  config: MockConfig;
  /** Bumps the config; the next sync gets a new ETag. */
  setConfig(edit: (config: MockConfig) => void): void;
  /** Answers for `POST /context`, by page URL prefix. */
  contexts: Map<string, Partial<MockContext>>;
  /** Tasks handed out by `POST /tasks/next`, first first. */
  tasks: MockTask[];
  reports: { id: string; body: BrowserTaskReportInput }[];
  /** What Cubby answered each report, in order. */
  reportAnswers: WireInput<typeof browserTaskReportOut>[];
  configResponses: number[];
  /** Requests and answers that broke the wire contract; must stay empty. */
  violations: ContractViolation[];
  revoke(): void;
  revokedBy: "member_web" | "extension" | null;
  close(): Promise<void>;
};

const readBody = (request: IncomingMessage) =>
  new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });

/** Shortcode body characters (no 0/O, 1/I/L), as Cubby mints them. */
const SHORTCODE_CHARS = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

/**
 * An order number as Cubby compares it: trimmed, leading `#` dropped,
 * upper-cased, hyphens kept (`#SYN-1001` is `SYN-1001`, never `SYN1001`).
 */
export const orderKey = (orderId: string) =>
  orderId.trim().replace(/^#\s*/u, "").toUpperCase();

type ClipInput = BrowserClipInput;

/**
 * The clip rules Cubby's clip handler enforces beyond the schema, checked on
 * the raw body: `approveDomain: true` always names its `approveDomainScope`,
 * which never keeps a leading `www.`; a `background` clip names its `taskId`
 * and no other trigger does; a `backfill` clip (a quiet backfill) is only for
 * an approved store whose effective quiet backfill is on. A member-clicked
 * sync is `manual`.
 */
function clipRuleIssues(raw: Record<string, unknown>, config: MockConfig) {
  const issues: string[] = [];
  const scope = raw["approveDomainScope"];
  if (raw["approveDomain"] === true && typeof scope !== "string")
    issues.push("approveDomain without approveDomainScope");
  if (typeof scope === "string" && /^www\./iu.test(scope.trim()))
    issues.push("approveDomainScope keeps www.");
  if (raw["approveDomain"] !== true && scope !== undefined)
    issues.push("approveDomainScope without approveDomain");
  const trigger = raw["trigger"];
  if ((trigger === "background") !== (raw["taskId"] !== undefined))
    issues.push("taskId goes with trigger background only");
  if (trigger === "backfill") {
    const host = URL.canParse(String(raw["pageUrl"]))
      ? new URL(String(raw["pageUrl"])).hostname
      : "";
    const account = config.vendorAccounts.find((candidate) =>
      covers(candidate.vendorDomains, host),
    );
    const quiet =
      account?.quietBackfill.value ?? config.settings.quietOrderListBackfill;
    if (!covers(config.approvedDomains, host) || !quiet)
      issues.push("backfill on a store without quiet backfill");
  }
  return issues;
}

/** The synthetic Purchase shortcode the mock files an order under. */
export const purchaseShortcodeFor = (orderId: string) =>
  "PUR-" +
  orderKey(orderId)
    .replaceAll(/[^A-Z0-9]/gu, "")
    .padStart(5, "2")
    .slice(-5)
    .replaceAll(/[01]/gu, "2")
    .replaceAll(/[ILO]/gu, "X")
    .replaceAll(/\d/gu, (digit) => SHORTCODE_CHARS[Number(digit)]!);

/** A VendorAccount override set explicitly to `value`. */
export const policy = (value: boolean) => ({
  mode: "explicit" as const,
  storedValue: value,
  value,
  fallbackValue: value,
  source: "vendorAccount",
  matchesFallback: true,
  canReset: true,
});

/** A VendorAccount override left unset: it follows the member default. */
const inherited = (value: boolean) => ({
  mode: "inherit" as const,
  storedValue: null,
  value,
  fallbackValue: value,
  source: "member",
  matchesFallback: true,
  canReset: false,
});

/** Re-resolves inherited overrides from the member defaults, as Cubby does. */
function resolveInherited(config: MockConfig) {
  const defaults = {
    passiveCapture: config.settings.passiveOrderCapture,
    quietBackfill: config.settings.quietOrderListBackfill,
    backgroundFetch: config.settings.backgroundOrderFetch,
  };
  for (const account of config.vendorAccounts)
    for (const [field, value] of Object.entries(defaults) as [
      keyof typeof defaults,
      boolean,
    ][])
      if (account[field].mode === "inherit")
        account[field] = { ...account[field], value, fallbackValue: value };
}

const health = () => ({
  lastCaptureAt: null,
  needsHumanCount: 0,
  chromePermissionHealthy: true,
});

/** The synthetic store's account: known to Cubby, not yet approved. */
export const shopAccount: MockVendorAccount = {
  vendorAccountId: "VACCT-SHP22",
  vendorId: "VEN-SHP22",
  vendorName: "Example Shop",
  accountLabel: "Example Member",
  vendorDomains: ["shop.example"],
  siblingDomains: [],
  passiveCapture: policy(true),
  quietBackfill: policy(false),
  backgroundFetch: inherited(false),
  health: health(),
};

export function defaultConfig(): MockConfig {
  return {
    version: 1,
    grant: {
      id: "00000000-0000-4000-8000-000000000001",
      deviceLabel: "Test Chrome",
    },
    member: { name: "Example Member" },
    settings: {
      passiveOrderCapture: true,
      quietOrderListBackfill: false,
      checkoutBadgeDetection: true,
      livePopupMemory: true,
      downloadPdfPrompt: true,
      aiReceiptAutoSettle: true,
      backgroundProductEnrichment: false,
      backgroundOrderFetch: false,
      backgroundDailyCap: 15,
      macSignInNotifications: true,
      approvedDomains: [],
      deniedDomains: [],
    },
    vendorAccounts: [structuredClone(shopAccount)],
    approvedDomains: [],
    effectiveDeniedDomains: ["blocked.example"],
    activeHandoffs: [],
  };
}

/** Whether `host` falls under one of `domains`. */
const covers = (domains: readonly string[], host: string) =>
  domains.some((domain) => host === domain || host.endsWith("." + domain));

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const ENTITY_PREFIX = {
  purchase: "PUR",
  product: "PRD",
  recipe: "RCP",
  project: "PRJ",
} as const;

export async function startMockCubby(): Promise<MockCubby> {
  const token = `cct_${"T".repeat(43)}`;
  const state = {
    clips: [] as ClipInput[],
    orders: new Map<string, MockOrder>(),
    clipAnswers: [] as Partial<MockClipAnswer>[],
    fingerprints: new Set<string>(),
    calls: [] as Call[],
    uploads: new Map<string, { contentType: string; bytes: number }>(),
    config: defaultConfig(),
    configVersion: 1,
    contexts: new Map<string, Partial<MockContext>>(),
    tasks: [] as MockTask[],
    reports: [] as { id: string; body: BrowserTaskReportInput }[],
    reportAnswers: [] as WireInput<typeof browserTaskReportOut>[],
    configResponses: [] as number[],
    violations: [] as ContractViolation[],
    revokedBy: null as MockCubby["revokedBy"],
    uploadCount: 0,
  };
  let origin = "";
  const etag = () =>
    `"cfg-${state.configVersion}-${createHash("sha256")
      .update(JSON.stringify(state.config))
      .digest("hex")
      .slice(0, 12)}"`;

  type Send = (status: number, body?: unknown, extra?: object) => void;
  type Schema<T> = {
    safeParse(
      value: unknown,
    ):
      | { success: true; data: T }
      | { success: false; error: { issues: unknown } };
  };

  /** Parses a request body with the server's schema, or answers 422. */
  const accept = <T>(
    path: string,
    schema: Schema<T>,
    body: unknown,
    send: Send,
  ): T | null => {
    const parsed = schema.safeParse(body ?? {});
    if (parsed.success) return parsed.data;
    state.violations.push({
      path,
      side: "request",
      issues: parsed.error.issues,
    });
    send(422, {
      error: "invalid_payload",
      message: "The request does not match the Browser Companion contract.",
      issues: parsed.error.issues,
    });
    return null;
  };

  /** Sends `body` only once the server's output schema accepts it. */
  const reply = <T>(
    path: string,
    schema: Schema<T>,
    body: unknown,
    send: Send,
    status = 200,
    extra?: object,
  ) => {
    const parsed = schema.safeParse(body);
    if (parsed.success) return send(status, parsed.data, extra);
    state.violations.push({
      path,
      side: "response",
      issues: parsed.error.issues,
    });
    return send(500, { error: "invalid_payload", message: "Mock drift." });
  };

  const stagedKey = () => {
    let n = ++state.uploadCount;
    let body = "";
    for (let index = 0; index < 5; index++) {
      body = SHORTCODE_CHARS[n % SHORTCODE_CHARS.length] + body;
      n = Math.floor(n / SHORTCODE_CHARS.length);
    }
    return "IMG-" + body;
  };

  /** `POST /api/capture/clip`. */
  const answerClip = (path: string, body: unknown, send: Send) => {
    const issues = clipRuleIssues(
      (body ?? {}) as Record<string, unknown>,
      state.config,
    );
    if (issues.length) {
      state.violations.push({ path, side: "request", issues });
      return send(422, {
        error: "invalid_payload",
        message: "The clip breaks the Browser Companion clip rules.",
        issues,
      });
    }
    const input: ClipInput | null = accept(path, browserClipInput, body, send);
    if (!input) return;
    state.clips.push(input);
    const resolved =
      input.destination === "auto" ? "document" : input.destination;
    const attachedTo = input.targetProductId
      ? ("product" as const)
      : input.targetProjectId
        ? ("project" as const)
        : input.targetPurchaseId
          ? ("purchase" as const)
          : null;
    const kind =
      resolved === "recipe"
        ? ("recipe" as const)
        : resolved === "order"
          ? ("purchase" as const)
          : resolved === "product"
            ? ("product" as const)
            : attachedTo;
    const intent = input.intent ?? "save";
    const order = resolved === "order";
    const lines = input.lineEvidence ?? [];
    // A passive revisit with the same receipt facts reads nothing.
    const deduped =
      order &&
      input.trigger === "passive" &&
      input.receiptFingerprint !== undefined &&
      state.fingerprints.has(input.receiptFingerprint);
    if (input.receiptFingerprint)
      state.fingerprints.add(input.receiptFingerprint);
    const shortcode =
      kind === "purchase"
        ? (input.targetPurchaseId ??
          (input.orderId ? purchaseShortcodeFor(input.orderId) : "PUR-SYN22"))
        : kind
          ? `${ENTITY_PREFIX[kind]}-SYN22`
          : null;
    if (order && input.orderId && !deduped)
      state.orders.set(orderKey(input.orderId), {
        status: "complete",
        purchaseShortcode: shortcode!,
      });
    return reply(
      path,
      browserClipOut,
      {
        destination: resolved,
        intent,
        stage: order
          ? "itemized"
          : resolved === "document" || resolved === "product_cover"
            ? "attached"
            : "created",
        entity:
          kind && shortcode ? { kind, shortcode, title: input.title } : null,
        preview: { summary: `Saved ${resolved} to Cubby.` },
        attachedMedia: input.stagedMediaKeys ?? [],
        domainApproved: input.approveDomain ?? false,
        reviewReasons: [],
        deduped,
        enrichment:
          order && intent === "enrich"
            ? {
                matchedLineCount: lines.length,
                ambiguousLineCount: 0,
                unmatchedLineCount: 0,
                enrichedProductsCount: lines.filter((line) => line.productUrl)
                  .length,
                linkedProductsCount: 0,
                attachedCoversCount: lines.filter((line) => line.stagedMediaKey)
                  .length,
                queuedEnrichmentCount: 0,
              }
            : null,
        ...state.clipAnswers.shift(),
      },
      send,
    );
  };

  /** `POST /api/capture/context`. */
  const answerContext = (path: string, body: unknown, send: Send) => {
    const input = accept(path, browserContextInput, body, send);
    if (!input) return;
    const match = [...state.contexts.entries()].find(([prefix]) =>
      input.url.startsWith(prefix),
    );
    const host = new URL(input.url).hostname;
    const approved = covers(state.config.approvedDomains, host);
    const account = state.config.vendorAccounts.find((candidate) =>
      covers(candidate.vendorDomains, host),
    );
    return reply(
      path,
      browserContextOut,
      {
        purchase: null,
        orderStatus: input.orderId ? "missing" : null,
        product: null,
        vendor: account
          ? { vendorId: account.vendorId, vendorName: account.vendorName }
          : null,
        recentProjects: [],
        recentProducts: [],
        domainApproved: approved,
        // The registrable store domain, as Cubby proposes it.
        suggestedApprovalDomain: approved
          ? null
          : host.split(".").slice(-2).join("."),
        vendorAccount: account ?? null,
        ...match?.[1],
      },
      send,
    );
  };

  /** `POST /api/capture/missing-orders`. */
  const answerMissingOrders = (path: string, body: unknown, send: Send) => {
    const input = accept(path, browserMissingOrdersInput, body, send);
    if (!input) return;
    const host = input.url ? new URL(input.url).hostname : input.hostname!;
    const account = state.config.vendorAccounts.find((candidate) =>
      covers(candidate.vendorDomains, host),
    );
    if (!account) {
      return reply(
        path,
        browserMissingOrdersOut,
        {
          vendor: null,
          items: [],
          missingOrderIds: [],
          unitemizedOrderIds: [],
          enrichableOrderIds: [],
          heldOrderIds: [],
        },
        send,
      );
    }
    const items = [...new Set(input.orderIds.map((id) => id.trim()))].map(
      (orderId) => {
        const known = state.orders.get(orderKey(orderId));
        return {
          orderId,
          status: known?.status ?? ("missing" as const),
          purchaseShortcode: known?.purchaseShortcode ?? null,
          unlinkedItemCount: known?.unlinkedItemCount ?? null,
          missingCoverCount: known?.missingCoverCount ?? null,
        };
      },
    );
    const ids = (status: BrowserOrderStatus) =>
      items
        .filter((item) => item.status === status)
        .map((item) => item.orderId);
    return reply(
      path,
      browserMissingOrdersOut,
      {
        vendor: {
          vendorId: account.vendorId,
          vendorName: account.vendorName,
        },
        items,
        missingOrderIds: ids("missing"),
        unitemizedOrderIds: ids("unitemized"),
        enrichableOrderIds: ids("needs_enrichment"),
        heldOrderIds: ids("held"),
      },
      send,
    );
  };

  /** Answers an authorized capture-API call. */
  const answer = (
    path: string,
    method: string,
    body: Record<string, unknown> | null,
    ifNoneMatch: string | undefined,
    send: Send,
  ) => {
    if (path === "/api/capture/grant" && method === "DELETE") {
      state.revokedBy ??= "extension";
      return send(204);
    }
    if (path === "/api/capture/config" && method === "GET") {
      const tag = etag();
      if (ifNoneMatch === tag) {
        state.configResponses.push(304);
        return send(304, undefined, { etag: tag });
      }
      state.configResponses.push(200);
      return reply(path, browserCompanionConfig, state.config, send, 200, {
        etag: tag,
      });
    }
    if (method !== "POST")
      return send(404, { error: "not_found", message: "Not found." });
    if (path === "/api/capture/heartbeat") {
      if (!accept(path, browserCompanionHeartbeatInput, body, send)) return;
      return send(204);
    }
    if (path === "/api/capture/media-upload") {
      const input = accept(path, browserMediaUploadInput, body, send);
      if (!input) return;
      return reply(
        path,
        browserMediaUploadOut,
        {
          uploads: input.files.map((file) => {
            const stagedMediaKey = stagedKey();
            return {
              stagedMediaKey,
              uploadUrl: `${origin}/upload/${stagedMediaKey}`,
              contentType: file.contentType,
            };
          }),
        },
        send,
      );
    }
    if (path === "/api/capture/clip") return answerClip(path, body, send);
    if (path === "/api/capture/context") return answerContext(path, body, send);
    if (path === "/api/capture/missing-orders")
      return answerMissingOrders(path, body, send);
    if (path === "/api/capture/tasks/next") {
      const input = accept(path, browserTaskClaimInput, body, send);
      if (!input) return;
      const index = state.tasks.findIndex(
        (task) => !input.kinds || input.kinds.includes(task.kind),
      );
      const task = index === -1 ? null : state.tasks.splice(index, 1)[0]!;
      return reply(
        path,
        browserTaskClaimOut,
        {
          task,
          remainingToday: 10,
          idleReason: task ? null : "no_gaps",
        },
        send,
      );
    }
    const reportMatch = /^\/api\/capture\/tasks\/([^/]+)\/report$/u.exec(path);
    if (reportMatch) {
      const id = decodeURIComponent(reportMatch[1]!);
      if (!UUID.test(id)) {
        state.violations.push({ path, side: "request", issues: "task id" });
        return send(422, {
          error: "invalid_payload",
          message: "Not a task id.",
        });
      }
      const input = accept(path, browserTaskReportInput, body, send);
      if (!input) return;
      state.reports.push({ id, body: input });
      // A receipt Cubby holds for review cools the gap down: it is not
      // eligible again until the member settles it.
      const held =
        input.outcome === "failed" && input.reason === "held_for_review";
      const answer = {
        accepted: true,
        stillEligible: input.outcome !== "completed" && !held,
        status:
          input.outcome === "completed"
            ? ("closed" as const)
            : input.outcome === "needs_human"
              ? ("needs_human" as const)
              : held
                ? ("cooldown" as const)
                : ("active" as const),
        heldForReview: held,
      };
      state.reportAnswers.push(answer);
      return reply(path, browserTaskReportOut, answer, send);
    }
    const resumeMatch = /^\/api\/capture\/handoffs\/([^/]+)\/resume$/u.exec(
      path,
    );
    if (resumeMatch) {
      const id = decodeURIComponent(resumeMatch[1]!);
      if (!UUID.test(id)) {
        state.violations.push({ path, side: "request", issues: "handoff id" });
        return send(422, {
          error: "invalid_payload",
          message: "Not a handoff id.",
        });
      }
      if (!state.config.activeHandoffs.some((handoff) => handoff.id === id))
        return send(404, {
          error: "not_found",
          message: "No open handoff with that id.",
        });
      state.config.activeHandoffs = state.config.activeHandoffs.filter(
        (handoff) => handoff.id !== id,
      );
      state.configVersion += 1;
      return reply(path, resumeBrowserHandoffOut, { resumed: true }, send);
    }
    return send(404, { error: "not_found", message: "Not found." });
  };

  const server: Server = createServer((request, response) => {
    void (async () => {
      const requestOrigin = request.headers.origin ?? "";
      const headers: Record<string, string> = {
        "content-type": "application/json",
        vary: "Origin",
      };
      if (requestOrigin.startsWith("chrome-extension://")) {
        headers["access-control-allow-origin"] = requestOrigin;
        headers["access-control-allow-methods"] =
          "GET, POST, PUT, DELETE, OPTIONS";
        headers["access-control-allow-headers"] =
          "authorization, content-type, if-none-match";
        headers["access-control-expose-headers"] = "etag";
      }
      const send = (status: number, body?: unknown, extra = {}) => {
        response.writeHead(status, { ...headers, ...extra });
        response.end(body === undefined ? undefined : JSON.stringify(body));
      };
      if (request.method === "OPTIONS") return send(204);
      if (requestOrigin && !requestOrigin.startsWith("chrome-extension://"))
        return send(403, {
          error: "origin_forbidden",
          message: "Not allowed.",
        });
      if (request.headers.cookie)
        return send(400, { error: "invalid_payload", message: "No cookies." });

      const url = new URL(request.url ?? "/", "http://mock");
      const path = url.pathname;
      // Presigned uploads carry no capture key, like a real object store.
      if (path.startsWith("/upload/") && request.method === "PUT") {
        const bytes = await readBody(request);
        state.uploads.set(decodeURIComponent(path.slice("/upload/".length)), {
          contentType: request.headers["content-type"] ?? "",
          bytes: bytes.length,
        });
        return send(200, {});
      }

      const presented = /^CubbyCapture (\S+)$/u.exec(
        request.headers.authorization ?? "",
      )?.[1];
      if (presented !== token)
        return send(401, {
          error: "unauthorized",
          message: "Unknown capture key.",
        });
      const raw =
        request.method === "POST" ? (await readBody(request)).toString() : "";
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
      state.calls.push({ method: request.method ?? "", path, body });
      if (state.revokedBy && !(path === "/api/capture/grant"))
        return send(401, {
          error: "grant_revoked",
          message: "This capture key was revoked.",
        });

      return answer(
        path,
        request.method ?? "",
        body,
        request.headers["if-none-match"],
        send,
      );
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  origin = `http://127.0.0.1:${address.port}`;
  const encodedOrigin = Buffer.from(origin).toString("base64url");
  return {
    origin,
    token,
    connectionCode: `cubbycap1.${encodedOrigin}.${token}`,
    get clips() {
      return state.clips;
    },
    get orders() {
      return state.orders;
    },
    get clipAnswers() {
      return state.clipAnswers;
    },
    get calls() {
      return state.calls;
    },
    callsTo: (path: string) =>
      state.calls.filter((call) => call.path === "/api/capture/" + path),
    get uploads() {
      return state.uploads;
    },
    get config() {
      return state.config;
    },
    setConfig(edit) {
      edit(state.config);
      resolveInherited(state.config);
      state.configVersion += 1;
    },
    get contexts() {
      return state.contexts;
    },
    get tasks() {
      return state.tasks;
    },
    get reports() {
      return state.reports;
    },
    get reportAnswers() {
      return state.reportAnswers;
    },
    get configResponses() {
      return state.configResponses;
    },
    get violations() {
      return state.violations;
    },
    get revokedBy() {
      return state.revokedBy;
    },
    revoke() {
      state.revokedBy = "member_web";
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** A 240×240 opaque PNG, for image staging. */
export const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAPAAAADwCAIAAACxN37FAAAB1klEQVR42u3SAQ0AAAjDsMtBDrKRhQ9oUgXLMl1wRiTA0GBoMDQYGkODocHQYGgwNIYGQ4OhwdBgaAwNhgZDg6HB0BgaDA2GBkODoTE0GBoMDYYGQ2NoMDQYGgwNhsbQYGgwNBgaQ4OhwdBgaDA0hgZDg6HB0GBoDA2GBkODocHQGBoMDYYGQ4OhMTQYGgwNhgZDY2gwNBgaDA2GxtBgaDA0GBoMjaHB0GBoMDSGBkODocHQYGgMDYYGQ4OhwdAYGgwNhgZDg6ExNBgaDA2GBkNjaDA0GBoMDYbG0GBoMDQYGgyNocHQYGgwNIZWAUODocHQYGgMDYYGQ4OhwdAYGgwNhgZDg6ExNBgaDA2GBkNjaDA0GBoMDYbG0GBoMDQYGgyNocHQYGgwNBgaQ4OhwdBgaAwNhgZDg6HB0BgaDA2GBkODoTE0GBoMDYYGQ2NoMDQYGgwNhsbQYGgwNBgaDI2hwdBgaDA0GBpDg6HB0GBoDK0ChgZDg6HB0BgaDA2GBkODoTE0GBoMDYYGQ2NoMDQYGgwNhsbQYGgwNBgaDI2hwdBgaDA0GBpDg6HB0GBoMDSGBkODocHQGBoMDYYGQ4OhMTQYGgwNhgZDY2gwNBgaDA2G5osFIGhQeOwfoEkAAAAASUVORK5CYII=",
  "base64",
);
