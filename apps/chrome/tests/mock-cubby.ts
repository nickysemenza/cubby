import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";

import {
  retailerIntakeExternalKey,
  retailerIntakeSubmission,
  type RetailerIntakeOrder,
} from "@cubby/schemas/retailer-intake";

import type {
  CaptureConfig,
  CaptureTask,
  PageContext,
  VendorAccountPolicy,
} from "../src/api.ts";

/**
 * A local stand-in for Cubby's browser-companion endpoints. It validates
 * receipt captures against the real intake schema, answers with the wire
 * contract's shapes and status codes, keeps everything in memory and writes
 * nothing anywhere. All data is synthetic.
 */
export type Call = { method: string; path: string; body: unknown };

export type MockCubby = {
  origin: string;
  token: string;
  connectionCode: string;
  /** Every accepted receipt capture, in order. */
  requests: RetailerIntakeOrder[];
  /** Raw receipt bodies, to prove nothing beyond the contract was sent. */
  rawBodies: string[];
  /** Distinct orders recorded (what convergence would see). */
  orders: Map<string, RetailerIntakeOrder>;
  /** Every authorized call, in order. */
  calls: Call[];
  callsTo(path: string): Call[];
  /** Bytes PUT to presigned upload URLs, by key. */
  uploads: Map<string, { contentType: string; bytes: number }>;
  config: CaptureConfig;
  /** Bumps the config; the next sync gets a new ETag. */
  setConfig(edit: (config: CaptureConfig) => void): void;
  /** Answers for `POST /context`, by page URL prefix. */
  contexts: Map<string, Partial<PageContext>>;
  /** Tasks handed out by `POST /tasks/next`, first first. */
  tasks: CaptureTask[];
  reports: { id: string; body: Record<string, unknown> }[];
  configResponses: number[];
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

export const amazonAccount: VendorAccountPolicy = {
  vendorAccountId: "VACCT-AMZ01",
  vendorName: "Amazon",
  retailerKey: "amazon",
  domains: ["amazon.com"],
  effectivePassiveCapture: true,
  effectiveQuietBackfill: false,
  effectiveBackgroundFetch: true,
  lastCaptureAt: null,
  needsHumanCount: 0,
};

export const wholeFoodsAccount: VendorAccountPolicy = {
  vendorAccountId: "VACCT-WFM01",
  vendorName: "Whole Foods Market",
  retailerKey: null,
  domains: ["wholefoodsmarket.com"],
  effectivePassiveCapture: true,
  effectiveQuietBackfill: false,
  effectiveBackgroundFetch: false,
  lastCaptureAt: null,
  needsHumanCount: 0,
};

export function defaultConfig(): CaptureConfig {
  return {
    grant: {
      id: "00000000-0000-4000-8000-000000000001",
      deviceLabel: "Test Chrome",
      status: "active",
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
      approvedDomains: ["amazon.com", "wholefoodsmarket.com"],
      deniedDomains: [],
    },
    effectiveDeniedDomains: ["blocked.example"],
    vendorAccounts: [{ ...amazonAccount }],
    activeHandoffs: [],
  };
}

const emptyContext = (): PageContext => ({
  purchase: null,
  product: null,
  recentProjects: [],
  recentProducts: [],
  domainApproved: false,
  vendorAccount: null,
});

export async function startMockCubby(): Promise<MockCubby> {
  const token = `cct_${"T".repeat(43)}`;
  const state = {
    requests: [] as RetailerIntakeOrder[],
    rawBodies: [] as string[],
    orders: new Map<string, RetailerIntakeOrder>(),
    calls: [] as Call[],
    uploads: new Map<string, { contentType: string; bytes: number }>(),
    config: defaultConfig(),
    configVersion: 1,
    contexts: new Map<string, Partial<PageContext>>(),
    tasks: [] as CaptureTask[],
    reports: [] as { id: string; body: Record<string, unknown> }[],
    configResponses: [] as number[],
    revokedBy: null as MockCubby["revokedBy"],
    uploadCount: 0,
  };
  let origin = "";
  const etag = () =>
    `"cfg-${state.configVersion}-${createHash("sha256")
      .update(JSON.stringify(state.config))
      .digest("hex")
      .slice(0, 12)}"`;

  /** Answers an authorized capture-API call. */
  type Send = (status: number, body?: unknown, extra?: object) => void;
  const answer = (
    path: string,
    method: string,
    body: Record<string, unknown> | null,
    raw: string,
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
      return send(200, state.config, { etag: tag });
    }
    if (path === "/api/capture/heartbeat") return send(200, { ok: true });
    if (path === "/api/capture/retailer" && method === "POST") {
      state.rawBodies.push(raw);
      const parsed = retailerIntakeSubmission.safeParse(body);
      if (!parsed.success)
        return send(422, {
          error: "invalid_payload",
          message: JSON.stringify(parsed.error.issues),
        });
      const { order } = parsed.data;
      state.requests.push(order);
      const key = retailerIntakeExternalKey(order.retailer, order.orderId);
      const replayed = state.orders.has(key);
      state.orders.set(key, order);
      return send(200, {
        status: replayed ? "replayed" : "ingested",
        externalKey: key,
        extractionStatus: "ok",
        extractionReason: null,
        match: replayed ? "already_captured" : "new_order",
        stage: "itemized",
        purchaseShortcode: "PUR-" + order.orderId.slice(-5),
        completenessScore: 0.8,
        openGapCount: 1,
      });
    }
    if (path === "/api/capture/media-upload") {
      const files = (body?.["files"] ?? []) as { contentType: string }[];
      return send(200, {
        uploads: files.map((file) => {
          const key = `staged/${++state.uploadCount}`;
          return {
            key,
            uploadUrl: `${origin}/upload/${encodeURIComponent(key)}`,
            contentType: file.contentType,
          };
        }),
      });
    }
    if (path === "/api/capture/clip") {
      const destination = String(body?.["destination"] ?? "auto");
      const resolved = destination === "auto" ? "document" : destination;
      const prefix =
        resolved === "recipe"
          ? "RCP"
          : resolved === "order"
            ? "PUR"
            : resolved === "document"
              ? "DOC"
              : "PRD";
      return send(200, {
        status: "saved",
        destination: resolved,
        stage: resolved === "order" ? "needs_review" : null,
        entityKind: resolved,
        entityShortcode: `${prefix}-SYN01`,
        title: String(body?.["title"] ?? ""),
        message: `Saved ${resolved} to Cubby.`,
        needsReview: resolved === "order",
      });
    }
    if (path === "/api/capture/context") {
      const pageUrl = String(body?.["url"] ?? "");
      const match = [...state.contexts.entries()].find(([prefix]) =>
        pageUrl.startsWith(prefix),
      );
      return send(200, { ...emptyContext(), ...match?.[1] });
    }
    if (path === "/api/capture/missing-orders") {
      const ids = (body?.["orderIds"] ?? []) as string[];
      return send(200, {
        missingOrders: ids
          .filter(
            (id) => !state.orders.has(retailerIntakeExternalKey("amazon", id)),
          )
          .map((id) => ({
            orderId: id,
            detailUrl: `https://www.amazon.com/gp/your-account/order-details?orderID=${id}`,
            reason: "not_in_cubby",
          })),
      });
    }
    if (path === "/api/capture/tasks/next")
      return send(200, { task: state.tasks.shift() ?? null });
    const reportMatch = /^\/api\/capture\/tasks\/([^/]+)\/report$/u.exec(path);
    if (reportMatch) {
      state.reports.push({
        id: decodeURIComponent(reportMatch[1]!),
        body: body ?? {},
      });
      return send(200, { ok: true });
    }
    if (/^\/api\/capture\/handoffs\/[^/]+\/resume$/u.test(path)) {
      state.config.activeHandoffs = [];
      state.configVersion += 1;
      return send(200, { ok: true });
    }
    return send(404, { error: "invalid_payload", message: "Not found." });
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
        raw,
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
    get requests() {
      return state.requests;
    },
    get rawBodies() {
      return state.rawBodies;
    },
    get orders() {
      return state.orders;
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
    get configResponses() {
      return state.configResponses;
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
