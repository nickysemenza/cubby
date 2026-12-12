import { createServer, type IncomingMessage, type Server } from "node:http";

import {
  historySubmission,
  pageEvidenceSubmission,
  retailerIntakeExternalKey,
  retailerIntakeSubmission,
  type HistorySummary,
  type RetailerIntakeOrder,
} from "@cubby/schemas/retailer-intake";

/**
 * A local stand-in for Cubby's capture endpoints. It validates every capture
 * against the real intake schema and answers with the same status codes and
 * error codes as `apps/web/src/server/domains/retailer-capture`; it keeps
 * captures in memory and writes nothing anywhere.
 */
type HistorySubmission = { version: 1; orders: HistorySummary[] };

export type MockCubby = {
  origin: string;
  token: string;
  connectionCode: string;
  /** Every accepted capture request, in order. */
  requests: RetailerIntakeOrder[];
  evidence: unknown[];
  histories: HistorySubmission[];
  respondToHistory?: (input: HistorySubmission) => {
    missing: string[];
    held: string[];
  };
  /** Raw bodies, to prove nothing beyond the contract was sent. */
  rawBodies: string[];
  /** Distinct orders recorded (what convergence would see). */
  orders: Map<string, RetailerIntakeOrder>;
  /** Simulates revoking the key from Cubby web settings. */
  revoke(): void;
  revokedBy: "member_web" | "extension" | null;
  close(): Promise<void>;
};

const readBody = (request: IncomingMessage) =>
  new Promise<string>((resolve, reject) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => (body += chunk));
    request.on("end", () => resolve(body));
    request.on("error", reject);
  });

export async function startMockCubby(): Promise<MockCubby> {
  const token = `cct_${"T".repeat(43)}`;
  const state = {
    requests: [] as RetailerIntakeOrder[],
    evidence: [] as unknown[],
    histories: [] as HistorySubmission[],
    rawBodies: [] as string[],
    orders: new Map<string, RetailerIntakeOrder>(),
    revokedBy: null as MockCubby["revokedBy"],
  };

  const server: Server = createServer((request, response) => {
    void (async () => {
      const origin = request.headers.origin ?? "";
      const headers: Record<string, string> = {
        "content-type": "application/json",
        vary: "Origin",
      };
      if (origin.startsWith("chrome-extension://")) {
        headers["access-control-allow-origin"] = origin;
        headers["access-control-allow-methods"] = "GET, POST, DELETE, OPTIONS";
        headers["access-control-allow-headers"] = "authorization, content-type";
      }
      const send = (status: number, body?: unknown) => {
        response.writeHead(status, headers);
        response.end(body === undefined ? undefined : JSON.stringify(body));
      };
      if (request.method === "OPTIONS") return send(204);
      if (origin && !origin.startsWith("chrome-extension://"))
        return send(403, {
          error: "origin_forbidden",
          message: "Not allowed.",
        });
      if (request.headers.cookie)
        return send(400, { error: "invalid_payload", message: "No cookies." });
      const presented = /^CubbyCapture (\S+)$/u.exec(
        request.headers.authorization ?? "",
      )?.[1];
      if (presented !== token)
        return send(401, {
          error: "unauthorized",
          message: "Unknown capture key.",
        });

      const path = new URL(request.url ?? "/", "http://mock").pathname;
      if (path === "/api/capture/grant") {
        if (request.method === "DELETE") {
          state.revokedBy ??= "extension";
          return send(204);
        }
        return send(200, {
          status: state.revokedBy ? "revoked" : "active",
          retailer: "amazon",
          accountLabel: "Example Retailer · Member",
          lastCaptureAt: null,
          captureCount: state.orders.size,
        });
      }
      if (path === "/api/capture/evidence" && request.method === "POST") {
        if (state.revokedBy) return send(401, { error: "grant_revoked" });
        const body = pageEvidenceSubmission.parse(
          JSON.parse(await readBody(request)),
        );
        state.evidence.push(...body.items);
        return send(200, { saved: body.items.length, replayed: 0, held: 0 });
      }
      if (path === "/api/capture/history" && request.method === "POST") {
        if (state.revokedBy) return send(401, { error: "grant_revoked" });
        const parsed = historySubmission.safeParse(
          JSON.parse(await readBody(request)),
        );
        if (!parsed.success) return send(422, { error: "invalid_payload" });
        state.histories.push(parsed.data);
        return send(
          200,
          mock.respondToHistory?.(parsed.data) ?? { missing: [], held: [] },
        );
      }
      if (path === "/api/capture/retailer" && request.method === "POST") {
        if (state.revokedBy)
          return send(401, {
            error: "grant_revoked",
            message: "This capture key was revoked.",
          });
        const raw = await readBody(request);
        state.rawBodies.push(raw);
        const parsed = retailerIntakeSubmission.safeParse(JSON.parse(raw));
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
          match: replayed ? "already_captured" : "new_order",
        });
      }
      return send(404, { error: "invalid_payload", message: "Not found." });
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  const origin = `http://127.0.0.1:${address.port}`;
  const encodedOrigin = Buffer.from(origin).toString("base64url");
  const mock: MockCubby = {
    origin,
    token,
    connectionCode: `cubbycap1.${encodedOrigin}.${token}`,
    get requests() {
      return state.requests;
    },
    get evidence() {
      return state.evidence;
    },
    get histories() {
      return state.histories;
    },
    get rawBodies() {
      return state.rawBodies;
    },
    get orders() {
      return state.orders;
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
  return mock;
}
