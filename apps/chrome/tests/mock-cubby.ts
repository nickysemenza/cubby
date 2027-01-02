import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";
import { createServer, type IncomingMessage, type Server } from "node:http";

import {
  browserClipInput,
  browserClipOut,
  browserCompanionConfig,
  browserCompanionHeartbeatInput,
  browserContextInput,
  browserContextOut,
  browserInvestigateInput,
  browserInvestigateOut,
  browserMediaUploadInput,
  browserMediaUploadOut,
  browserRunStatusOut,
  browserQuickActionInput,
  browserQuickActionOut,
  browserSearchInput,
  browserSearchOut,
  browserRunInterventionInput,
  browserRunInterventionOut,
  type BrowserClipInput,
  type BrowserInvestigateInput,
  type BrowserOrderStatus,
  type BrowserRunStatusOut,
} from "@cubby/schemas/browser-companion";

import {
  browserAgentCommandClaimOut,
  browserAgentCommandResultInput,
  browserAgentCommandResultOut,
  type BrowserAgentCommandClaimOut,
  type BrowserAgentCommandResultInput,
  browserEvidenceRequest,
  browserEvidenceResponse,
  evidenceClaimRequest,
  type BrowserEvidenceRequest,
  type BrowserEvidenceResponse,
} from "@cubby/schemas/browser-repair";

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
export type MockContext = WireInput<typeof browserContextOut>;
export type MockClipAnswer = WireInput<typeof browserClipOut>;
export type MockOrder = {
  status: BrowserOrderStatus;
  purchaseShortcode?: string;
  unlinkedItemCount?: number;
  missingCoverCount?: number;
};

export type Call = { method: string; path: string; body: unknown };
export type ContractViolation = {
  path: string;
  side: "request" | "response";
  issues: unknown;
};

type MockDoorbellAttempt = {
  url: string;
  path: string;
  topic: string | null;
  since: string | null;
  queryKeys: string[];
  origin: string;
  hasTicket: boolean;
  accepted: boolean;
};

type MockDoorbellSocket = {
  since: string | null;
  readonly closed: boolean;
  send(frame: unknown): void;
  close(code?: number, reason?: string): void;
  destroy(): void;
};

type MockDoorbell = {
  attempts: MockDoorbellAttempt[];
  connections: MockDoorbellSocket[];
  readonly revision: string;
  readonly pings: number;
  receivedMessages: string[];
  ring(revision?: string): number;
  advanceRevision(revision?: string): string;
  holdTicketsUntil(gate: Promise<void>): void;
  setRejectStatus(status: number | null): void;
};

type MockResearchHandoff = {
  id: string;
  openUrl: string;
  allowedProofUrls: string[];
};

export type MockCubby = {
  origin: string;
  sessionCookieName: string;
  sessionCookieValue: string;
  clips: ClipInput[];
  orders: Map<string, MockOrder>;
  clipAnswers: Partial<MockClipAnswer>[];
  calls: Call[];
  callsTo(path: string): Call[];
  commands: NonNullable<BrowserAgentCommandClaimOut["command"]>[];
  queueResearchHandoff(handoff: MockResearchHandoff): void;
  results: BrowserAgentCommandResultInput[];
  setEvidence(
    handler: (
      request: BrowserEvidenceRequest,
    ) =>
      | BrowserEvidenceResponse
      | null
      | Promise<BrowserEvidenceResponse | null>,
  ): void;
  uploads: Map<string, { contentType: string; bytes: number }>;
  config: MockConfig;
  setConfig(edit: (config: MockConfig) => void): void;
  /** After how many pages of a billing history it still asks for the next. */
  setPagesAsked(count: number): void;
  contexts: Map<string, Partial<MockContext>>;
  /** How the separate look for similar items ends, and when. */
  similar: { check: "checked" | "failed"; until: Promise<void> | null };
  /** Answers to `path` (`cover` for a saved recipe's) that wait, or fail. */
  held: Map<string, { until: Promise<void>; fails?: number }>;
  investigations: BrowserInvestigateInput[];
  runStatuses: Map<string, BrowserRunStatusOut>;
  configResponses: number[];
  violations: ContractViolation[];
  doorbell: MockDoorbell;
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

const SHORTCODE_CHARS = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

export const orderKey = (orderId: string) =>
  orderId.trim().replace(/^#\s*/u, "").toUpperCase();

type ClipInput = BrowserClipInput;

export const purchaseShortcodeFor = (orderId: string) =>
  "PUR-" +
  orderKey(orderId)
    .replaceAll(/[^A-Z0-9]/gu, "")
    .padStart(5, "2")
    .slice(-5)
    .replaceAll(/[01]/gu, "2")
    .replaceAll(/[ILO]/gu, "X")
    .replaceAll(/\d/gu, (digit) => SHORTCODE_CHARS[Number(digit)]!);

export const shopAccount = {
  vendorAccountId: "VACCT-SHP22",
  vendorId: "VEN-SHP22",
  vendorName: "Example Shop",
  vendorDomains: ["shop.example"],
} as const;

export function defaultConfig(): MockConfig {
  return {
    version: 2,
    labelReview: true,
    grant: {
      id: "00000000-0000-4000-8000-000000000001",
      deviceLabel: "Test Chrome",
    },
    member: { name: "Example Member" },
    knownIndex: { hashes: [] },
    quietHours: { timeZone: "UTC", startHour: 0, endHour: 0 },
  };
}

const covers = (domains: readonly string[], host: string) =>
  domains.some(
    (domain) =>
      domain === "*" || host === domain || host.endsWith("." + domain),
  );

const ENTITY_PREFIX = {
  purchase: "PUR",
  product: "PRD",
  recipe: "RCP",
  project: "PRJ",
} as const;

export async function startMockCubby(): Promise<MockCubby> {
  const sessionCookieName = "better-auth.session_token";
  const sessionCookieValue = "synthetic-session-token";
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
    similar: { check: "checked", until: null } as MockCubby["similar"],
    held: new Map() as MockCubby["held"],
    investigations: [] as BrowserInvestigateInput[],
    runStatuses: new Map<string, BrowserRunStatusOut>(),
    configResponses: [] as number[],
    violations: [] as ContractViolation[],
    revokedBy: null as MockCubby["revokedBy"],
    uploadCount: 0,
    runCount: 0,
    pagesAsked: 0,
  };
  let origin = "";
  const recordingDir = process.env["CUBBY_CAPTURE_RECORD_DIR"];
  const issued = new Map<string, MockCubby["commands"][number]>();
  const researchHandoffs: MockResearchHandoff[] = [];
  const offeredHandoffs = new Map<string, MockResearchHandoff>();
  const commands: MockCubby["commands"] = [];
  const results: MockCubby["results"] = [];
  let handleEvidence: Parameters<MockCubby["setEvidence"]>[0] | undefined;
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

  const answerClip = (path: string, body: unknown, send: Send) => {
    const input: ClipInput | null = accept(path, browserClipInput, body, send);
    if (!input) return;
    state.clips.push(input);
    const resolved =
      input.destination === "auto" ? "product" : input.destination;
    const attachedTo = input.targetProductId
      ? ("product" as const)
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
    const evidenceGroups = new Set(
      (input.evidenceDoc?.blocks ?? [])
        .map((block) => block.groupId)
        .filter(Boolean),
    ).size;
    const evidenceLinks = input.evidenceDoc?.links ?? [];
    const evidenceImages = input.evidenceDoc?.images ?? [];
    const override = state.clipAnswers.shift();
    const deduped =
      order &&
      input.trigger === "passive" &&
      input.receiptFingerprint !== undefined &&
      state.fingerprints.has(input.receiptFingerprint);
    if (input.receiptFingerprint && !override?.runShortcode)
      state.fingerprints.add(input.receiptFingerprint);
    const shortcode =
      kind === "purchase"
        ? (input.targetPurchaseId ??
          (input.orderId ? purchaseShortcodeFor(input.orderId) : "PUR-SYN22"))
        : kind
          ? `${ENTITY_PREFIX[kind]}-SYN22`
          : null;
    if (order && input.orderId && !deduped && !override?.runShortcode)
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
        stage: order ? "itemized" : "created",
        entity:
          kind && shortcode ? { kind, shortcode, title: input.title } : null,
        preview: { summary: `Saved ${resolved} to Cubby.` },
        attachedMedia: input.stagedMediaKeys ?? [],
        reviewReasons: [],
        deduped,
        enrichment:
          order && intent === "enrich"
            ? {
                matchedLineCount: evidenceGroups,
                ambiguousLineCount: 0,
                unmatchedLineCount: 0,
                enrichedProductsCount: evidenceLinks.filter(
                  (link) => link.groupId,
                ).length,
                linkedProductsCount: 0,
                attachedCoversCount: evidenceImages.filter(
                  (image) => image.stagedMediaKey,
                ).length,
                queuedEnrichmentCount: 0,
              }
            : null,
        ...override,
      },
      send,
    );
  };

  const answerIntervention = (path: string, body: unknown, send: Send) => {
    const input = accept(path, browserRunInterventionInput, body, send);
    if (!input) return;
    if (input.url)
      return send(422, {
        error: "invalid_payload",
        message: "Outside selection.",
      });
    return reply(
      path,
      browserRunInterventionOut,
      { accepted: true, action: input.action },
      send,
    );
  };

  const answerContext = async (path: string, body: unknown, send: Send) => {
    const input = accept(path, browserContextInput, body, send);
    if (!input) return;
    const match = [...state.contexts.entries()].find(([prefix]) =>
      input.url.startsWith(prefix),
    );
    const known = match?.[1];
    const found =
      input.orderId ||
      known?.purchase ||
      known?.product ||
      known?.recipe ||
      known?.charges;
    if (input.match === "similar") await state.similar.until;
    const host = new URL(input.url).hostname;
    const matchedShop = covers(shopAccount.vendorDomains, host);
    return reply(
      path,
      browserContextOut,
      {
        purchase: null,
        orderStatus: input.orderId ? "missing" : null,
        product: null,
        fuzzyProduct: null,
        recipe: null,
        fuzzyRecipe: null,
        vendor: matchedShop
          ? {
              vendorId: shopAccount.vendorId,
              vendorName: shopAccount.vendorName,
            }
          : null,
        vendorAccount: matchedShop
          ? {
              shortcode: shopAccount.vendorAccountId,
              vendorName: shopAccount.vendorName,
            }
          : null,
        orderListDiff: null,
        recentProjects: [],
        ...known,
        ...(input.match === "similar"
          ? { similar: state.similar.check }
          : input.match === "exact" && input.title && !found
            ? { fuzzyProduct: null, fuzzyRecipe: null, similar: "pending" }
            : {}),
      },
      send,
    );
  };

  function recordRequest(command: MockCubby["commands"][number] | undefined) {
    if (command && recordingDir) issued.set(command.id, command);
  }
  async function recordReport(
    path: string,
    result: BrowserAgentCommandResultInput,
  ) {
    const issuedCommand = issued.get(path.split("/").at(-2) ?? "");
    if (
      recordingDir &&
      issuedCommand &&
      issuedCommand.claimToken === result.claimToken
    ) {
      const { claimToken: _lease, ...request } = issuedCommand;
      const { claimToken: _echo, ...response } = result;
      const id = randomUUID().replaceAll("-", "").slice(0, 24);
      const observation =
        result.outcome === "completed" ? result.observation : null;
      await writeFile(
        join(recordingDir, id + ".json"),
        JSON.stringify({
          id,
          source: "synthetic",
          exchange: { request, response },
          observation,
          expected: null,
        }),
        { flag: "wx", mode: 0o600 },
      );
      issued.delete(issuedCommand.id);
    }
  }
  const startRun = (stage: string) => {
    const n = ++state.runCount;
    const runShortcode =
      `RUN-SYN${SHORTCODE_CHARS[n % SHORTCODE_CHARS.length]}${SHORTCODE_CHARS[(n + 3) % SHORTCODE_CHARS.length]}` as BrowserRunStatusOut["runShortcode"];
    const runUrl = `/runs/${runShortcode}`;
    state.runStatuses.set(runShortcode, {
      runShortcode,
      status: "running",
      stage,
      summary: null,
      steps: [],
      pendingIntervention: null,
      runUrl,
    });
    return { n, runShortcode, runUrl };
  };
  const answerQuickAction = (path: string, body: unknown, send: Send) => {
    const action = accept(path, browserQuickActionInput, body, send);
    if (!action) return;
    if (action.action !== "fill_charges")
      return reply(
        path,
        browserQuickActionOut,
        { ok: true, summary: "Saved this page.", entityUrl: "/PRJ-SYN23" },
        send,
      );
    const { stopped, hasNext, after } = action;
    const page = after?.page ?? 1;
    const asksOn = hasNext && !stopped && page <= state.pagesAsked;
    return reply(
      path,
      browserQuickActionOut,
      {
        ok: true,
        summary: stopped ? `Stopped: ${stopped}.` : "Reading 2 charges.",
        ...(asksOn
          ? { next: { page: page + 1 } }
          : { runShortcode: startRun("Reading saved page").runShortcode }),
      },
      send,
    );
  };
  const answerSearch = (path: string, body: unknown, send: Send) => {
    if (!accept(path, browserSearchInput, body, send)) return;
    const task = {
      kind: "task",
      shortcode: "TSK-SYN25",
      title: "Hang the shelves",
      subtitle: null,
      url: "/TSK-SYN25",
    };
    return reply(path, browserSearchOut, { results: [task] }, send);
  };
  const answer = async (
    path: string,
    method: string,
    body: Record<string, unknown> | null,
    ifNoneMatch: string | undefined,
    send: Send,
  ) => {
    const cover = body?.["coverUrls"] && body["targetRecipeId"];
    const held = state.held.get(
      cover ? "cover" : path.replace("/api/capture/", ""),
    );
    await held?.until;
    if (held?.fails)
      return send(held.fails, { error: "unavailable", message: "" });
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
    const runMatch = /^\/api\/capture\/runs\/([^/]+)$/u.exec(path);
    if (runMatch && method === "GET") {
      const shortcode = decodeURIComponent(runMatch[1]!);
      const found = state.runStatuses.get(shortcode);
      if (!found)
        return send(404, { error: "not_found", message: "Run not found." });
      return reply(path, browserRunStatusOut, found, send);
    }
    if (method !== "POST")
      return send(404, { error: "not_found", message: "Not found." });
    if (/^\/api\/capture\/runs\/[^/]+\/intervention$/u.test(path)) {
      return answerIntervention(path, body, send);
    }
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
    const simple = {
      "/api/capture/clip": answerClip,
      "/api/capture/context": answerContext,
      "/api/capture/quick-action": answerQuickAction,
      "/api/capture/search": answerSearch,
    }[path];
    if (simple) return simple(path, body, send);
    if (path === "/api/capture/investigate") {
      const input = accept(path, browserInvestigateInput, body, send);
      if (!input) return;
      state.investigations.push(input);
      const { n, runShortcode, runUrl } = startRun("Reading store page");
      return reply(
        path,
        browserInvestigateOut,
        {
          runId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
          runShortcode,
          runUrl,
        },
        send,
      );
    }
    if (/^\/api\/capture\/commands\/[a-f0-9-]+\/result$/u.test(path)) {
      const result = accept(path, browserAgentCommandResultInput, body, send);
      if (!result) return;
      await recordReport(path, result);
      results.push(result);
      return reply(
        path,
        browserAgentCommandResultOut,
        { accepted: true, status: result.outcome },
        send,
      );
    }
    const resumeHandoff =
      /^\/api\/capture\/research-handoffs\/([^/]+)\/resume$/u.exec(path);
    if (resumeHandoff) {
      const id = resumeHandoff[1]!;
      const handoff = offeredHandoffs.get(id);
      if (
        !handoff?.allowedProofUrls.includes(
          typeof body?.url === "string" ? body.url : "",
        )
      )
        return send(409);
      offeredHandoffs.delete(id);
      return send(200, { accepted: true });
    }
    if (path === "/api/capture/commands/next") {
      const poll: Record<string, unknown> = body ?? {};
      const { evidence } = poll;
      const request =
        evidence === undefined
          ? undefined
          : accept(path, evidenceClaimRequest, evidence, send);
      if (evidence !== undefined && !request) return;
      const command = request?.resumeParcel ? undefined : commands.shift();
      recordRequest(command);
      if (command)
        return reply(
          path,
          browserAgentCommandClaimOut,
          { command, pendingCount: commands.length },
          send,
        );
      const researchHandoff =
        poll.researchHandoff === true ? researchHandoffs.shift() : undefined;
      if (researchHandoff)
        offeredHandoffs.set(researchHandoff.id, researchHandoff);
      const manual = {
        command: null,
        pendingCount: 0,
        ...(researchHandoff && { researchHandoff }),
      };
      if (!handleEvidence || !request) return send(200, manual);
      const answer = await handleEvidence({
        ...request,
        ...("trackingOrigins" in poll && {
          trackingOrigins: evidenceClaimRequest.shape.trackingOrigins.parse(
            poll.trackingOrigins,
          ),
        }),
      });
      return reply(path, browserEvidenceResponse, answer, (status, result) =>
        status === 200
          ? send(200, {
              ...manual,
              evidence: result,
            })
          : send(status, result),
      );
    }
    if (path === "/api/capture/evidence" && handleEvidence) {
      const request = accept(path, browserEvidenceRequest, body, send);
      if (!request) return;
      const answer = await handleEvidence(request);
      if (!answer) return send(503);
      return reply(path, browserEvidenceResponse, answer, send);
    }
    return send(404, { error: "not_found", message: "Not found." });
  };

  const tickets = new Set<string>();
  const server: Server = createServer((request, response) => {
    void (async () => {
      const requestOrigin = request.headers.origin ?? "";
      const headers: Record<string, string> = {
        "content-type": "application/json",
        vary: "Origin",
      };
      if (requestOrigin.startsWith("chrome-extension://")) {
        headers["access-control-allow-origin"] = requestOrigin;
        headers["access-control-allow-credentials"] = "true";
        headers["access-control-allow-methods"] =
          "GET, POST, PUT, DELETE, OPTIONS";
        headers["access-control-allow-headers"] =
          "content-type, if-none-match, x-cubby-browser-instance, x-cubby-browser-grant, x-cubby-browser-label";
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

      const url = new URL(request.url ?? "/", "http://mock");
      const path = url.pathname;
      if (path === "/api/doorbell" && request.method === "POST") {
        if (
          !requestOrigin.startsWith("chrome-extension://") ||
          url.searchParams.get("topic") !== "capture.commands" ||
          !request.headers.cookie?.includes(
            `${sessionCookieName}=${sessionCookieValue}`,
          ) ||
          state.revokedBy
        )
          return send(403);
        if (ticketGate) await ticketGate;
        const ticket = randomUUID();
        tickets.add("cubby.capture." + ticket);
        return send(200, { ticket });
      }
      if (path.startsWith("/upload/") && request.method === "PUT") {
        const bytes = await readBody(request);
        state.uploads.set(decodeURIComponent(path.slice("/upload/".length)), {
          contentType: request.headers["content-type"] ?? "",
          bytes: bytes.length,
        });
        return send(200, {});
      }

      if (path === "/settings" && request.method === "GET") {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        response.end(
          "<!doctype html><title>Cubby Settings</title><h1>Settings</h1>",
        );
        return;
      }

      const method = request.method ?? "GET";
      const isRead = method === "GET" || method === "HEAD";
      const secFetchSite = request.headers["sec-fetch-site"];
      const secFetchMode = request.headers["sec-fetch-mode"];
      const hasValidInstance =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(
          String(request.headers["x-cubby-browser-instance"] ?? ""),
        );
      const originOk = requestOrigin
        ? requestOrigin.startsWith("chrome-extension://") ||
          requestOrigin === origin
        : isRead &&
          (secFetchSite === "same-origin" ||
            (secFetchSite === "none" &&
              secFetchMode === "cors" &&
              hasValidInstance) ||
            secFetchSite === undefined);
      if (!originOk)
        return send(403, {
          error: "origin_forbidden",
          message: "Requests must come from the Cubby extension or app.",
        });
      const expectedGrant = String(
        request.headers["x-cubby-browser-grant"] ?? "",
      ).trim();
      if (expectedGrant && expectedGrant !== state.config.grant.id) {
        return send(409, {
          error: "conflict",
          message: "Signed-in Cubby account changed; retry after syncing.",
        });
      }

      const cookieHeader = request.headers.cookie ?? "";
      if (!cookieHeader.includes(`${sessionCookieName}=${sessionCookieValue}`))
        return send(401, {
          error: "unauthorized",
          message: "Sign in to Cubby in this browser to sync.",
        });
      const instanceHeader = String(
        request.headers["x-cubby-browser-instance"] ?? "",
      );
      if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(
          instanceHeader,
        )
      ) {
        return send(422, {
          error: "invalid_payload",
          message: "Missing browser instance header.",
        });
      }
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
  let ticketGate: Promise<void> | undefined;
  let doorbellRevision: string = randomUUID();
  let doorbellRejectStatus: number | null = null;
  const doorbellAttempts: MockDoorbellAttempt[] = [];
  const doorbellConnections: MockDoorbellSocket[] = [];
  const doorbellReceivedMessages: string[] = [];

  const subscriptions = new WebSocketServer({ noServer: true });
  server.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url ?? "/", "http://mock");
    if (url.pathname !== "/api/doorbell") {
      socket.write(
        "HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
      );
      socket.destroy();
      return;
    }
    const requestOrigin = request.headers.origin ?? "";
    const protocol = request.headers["sec-websocket-protocol"] ?? "";
    const hasTicket = tickets.delete(protocol);
    const topic = url.searchParams.get("topic");
    const since = url.searchParams.get("since");
    const attempt: MockDoorbellAttempt = {
      url: request.url ?? "",
      path: url.pathname,
      topic,
      since,
      queryKeys: [...url.searchParams.keys()],
      origin: requestOrigin,
      hasTicket,
      accepted: false,
    };
    doorbellAttempts.push(attempt);

    const reject = (status: number) => {
      socket.write(
        `HTTP/1.1 ${status} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
      );
      socket.destroy();
    };

    if (doorbellRejectStatus !== null) return reject(doorbellRejectStatus);
    if (request.method !== "GET") return reject(405);
    if (topic !== "capture.commands") return reject(400);
    if (
      requestOrigin &&
      !requestOrigin.startsWith("chrome-extension://") &&
      requestOrigin !== origin
    ) {
      return reject(403);
    }
    if (!hasTicket) return reject(401);
    if (state.revokedBy) return reject(403);
    subscriptions.handleUpgrade(request, socket, head, (ws) => {
      attempt.accepted = true;
      const conn: MockDoorbellSocket = {
        since,
        // Closed and gone from the list are one fact: a socket that is still
        // closing is neither.
        get closed() {
          return !doorbellConnections.includes(conn);
        },
        send(frame) {
          ws.send(typeof frame === "string" ? frame : JSON.stringify(frame));
        },
        close(code, reason) {
          ws.close(code, reason);
        },
        destroy() {
          ws.terminate();
        },
      };
      doorbellConnections.push(conn);
      ws.on("close", () => {
        const index = doorbellConnections.indexOf(conn);
        if (index !== -1) doorbellConnections.splice(index, 1);
      });
      ws.on("error", () => ws.terminate());
      ws.on("message", (payload) => {
        const text = payload.toString();
        doorbellReceivedMessages.push(text);
        if (text !== "ping")
          return conn.close(1008, "This subscription is read-only");
        conn.send("pong");
      });
      conn.send({
        type: since !== null && since !== doorbellRevision ? "ring" : "ready",
        topic: "capture.commands",
        revision: doorbellRevision,
      });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  origin = `http://127.0.0.1:${address.port}`;
  return {
    origin,
    sessionCookieName,
    sessionCookieValue,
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
    commands,
    queueResearchHandoff: (handoff) => {
      researchHandoffs.push(handoff);
    },
    results,
    setEvidence(handler) {
      handleEvidence = handler;
    },
    get uploads() {
      return state.uploads;
    },
    get config() {
      return state.config;
    },
    setPagesAsked(count) {
      state.pagesAsked = count;
    },
    setConfig(edit) {
      edit(state.config);
      state.configVersion += 1;
    },
    similar: state.similar,
    held: state.held,
    get contexts() {
      return state.contexts;
    },
    get investigations() {
      return state.investigations;
    },
    get runStatuses() {
      return state.runStatuses;
    },
    get configResponses() {
      return state.configResponses;
    },
    get violations() {
      return state.violations;
    },
    doorbell: {
      attempts: doorbellAttempts,
      connections: doorbellConnections,
      get revision() {
        return doorbellRevision;
      },
      get pings() {
        return doorbellReceivedMessages.filter((message) => message === "ping")
          .length;
      },
      receivedMessages: doorbellReceivedMessages,
      ring(revision = randomUUID()) {
        doorbellRevision = revision;
        let reached = 0;
        for (const conn of doorbellConnections) {
          conn.send({
            type: "ring",
            topic: "capture.commands",
            revision: doorbellRevision,
          });
          reached += 1;
        }
        return reached;
      },
      advanceRevision(revision = randomUUID()) {
        doorbellRevision = revision;
        return doorbellRevision;
      },
      holdTicketsUntil(gate) {
        ticketGate = gate;
      },
      setRejectStatus(status) {
        doorbellRejectStatus = status;
      },
    },
    get revokedBy() {
      return state.revokedBy;
    },
    revoke() {
      state.revokedBy = "member_web";
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const conn of doorbellConnections) conn.destroy();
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
