import {
  DEFAULT_BROWSER_COMPANION_SETTINGS,
  type BrowserCompanionConfig,
  type ReleaseHeldReceiptOut,
} from "@cubby/schemas/browser-companion";
import { buildActorContext } from "@cubby/schemas/context";
import {
  parseEntityId,
  userId as userIdSchema,
} from "@cubby/schemas/identifiers";
import { sha256Hex } from "@cubby/shared/sha256";
import { describe, expect, it, vi } from "vite-plus/test";

import { createAppError } from "~/server/errors/app-error";

import {
  GrantFenceError,
  type CaptureMember,
  type GrantLookup,
  type GrantRow,
} from "../repo/grants";
import {
  createCaptureHandlers,
  MAX_CAPTURE_BODY_BYTES,
  type CaptureEndpointDeps,
  type RetailerIngestOutcome,
} from "./capture-endpoint";
import { ClipRefusal } from "./clip-handler";

const ORIGIN = "https://cubby.example.test";
const EXTENSION = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
const TOKEN = `cct_${"A".repeat(43)}`;
const GRANT_ID = "00000000-0000-4000-8000-0000000000aa";

const memberUser = userIdSchema.parse("user-synthetic-1");
const member: CaptureMember = {
  userId: memberUser,
  ledgerPartyId: parseEntityId(
    "ledgerParty",
    "00000000-0000-4000-8000-000000000001",
  ),
};

const grantRow: GrantRow = {
  id: GRANT_ID,
  userId: memberUser,
  ledgerPartyId: member.ledgerPartyId,
  deviceLabel: "Synthetic laptop",
  extensionVersion: null,
  tokenHash: "a".repeat(64),
  grantedOrigins: [],
  createdAt: new Date(0),
  revokedAt: null,
  lastSeenAt: null,
  lastCaptureAt: null,
  captureCount: 0,
};

const order = {
  retailer: "amazon",
  orderId: "111-0000000-0000001",
  pageUrl:
    "https://www.amazon.com/gp/your-account/order-details?orderID=111-0000000-0000001",
  orderedAt: "2026-01-15",
  currency: "USD",
  grandTotal: 10,
  lines: [{ title: "Synthetic Widget", quantity: 1, amount: 10 }],
  extractorVersion: "amazon-1",
};

const config: BrowserCompanionConfig = {
  version: 1,
  member: { name: "Synthetic member" },
  grant: { id: GRANT_ID, deviceLabel: grantRow.deviceLabel },
  settings: DEFAULT_BROWSER_COMPANION_SETTINGS,
  vendorAccounts: [],
  approvedDomains: DEFAULT_BROWSER_COMPANION_SETTINGS.approvedDomains,
  effectiveDeniedDomains: [],
  activeHandoffs: [],
};

const unexpected = () => {
  throw new Error("not called in this test");
};

function harness(initial: GrantLookup["kind"] = "active") {
  const state = { kind: initial, captured: new Set<string>() };
  const deps = {
    lookupGrant: vi.fn(async (tokenHash: string): Promise<GrantLookup> => {
      if (tokenHash !== (await sha256Hex(TOKEN))) return { kind: "missing" };
      if (state.kind === "active")
        return {
          kind: "active",
          grant: grantRow,
          member,
          memberName: "Synthetic member",
        };
      if (state.kind === "missing") return { kind: "missing" };
      return {
        kind: state.kind,
        grant: { ...grantRow, revokedAt: new Date(1) },
      };
    }),
    revokeGrantByToken: vi.fn(async () => {
      state.kind = "revoked";
      return true;
    }),
    sessionMember: vi.fn(async (request: Request) =>
      request.headers.get("cookie") === "session=1"
        ? { member, actor: buildActorContext(memberUser, "web") }
        : null,
    ),
    ingestRetailerOrder: vi.fn(
      async (_grant, captured): Promise<RetailerIngestOutcome> => {
        const replayed = state.captured.has(captured.orderId);
        state.captured.add(captured.orderId);
        return {
          status: replayed ? ("replayed" as const) : ("ingested" as const),
          externalKey: `amazon:${captured.orderId}`,
          extractionStatus: "ok" as const,
          extractionReason: null,
          match: replayed
            ? ("already_captured" as const)
            : ("new_order" as const),
          stage: "settled" as const,
          purchaseShortcode: null,
          completenessScore: 1,
          openGapCount: 0,
        };
      },
    ),
    overview: vi.fn(unexpected),
    insertGrant: vi.fn(async (_member, deviceLabel: string) => ({
      id: GRANT_ID,
      deviceLabel,
      extensionVersion: null,
      grantedOrigins: [],
      createdAt: new Date(0).toISOString(),
      revokedAt: null,
      lastSeenAt: null,
      lastCaptureAt: null,
      captureCount: 0,
    })),
    revokeMemberGrant: vi.fn(async () => true),
    readSettings: vi.fn(async () => DEFAULT_BROWSER_COMPANION_SETTINGS),
    updateSettings: vi.fn(unexpected),
    config: vi.fn(async () => config),
    heartbeat: vi.fn(async () => undefined),
    mediaUpload: vi.fn(unexpected),
    clip: vi.fn(async (): Promise<never> => {
      throw new ClipRefusal("domain_denied", "Cubby never reads this site.");
    }),
    context: vi.fn(unexpected),
    missingOrders: vi.fn(unexpected),
    claimTask: vi.fn(unexpected),
    reportTask: vi.fn(async () => null),
    handoffs: vi.fn(async () => ({ handoffs: [] })),
    resumeHandoff: vi.fn(async () => false),
    releaseHeldReceipt: vi.fn(
      async (): Promise<ReleaseHeldReceiptOut | null> => null,
    ),
    mintToken: () => TOKEN,
  } satisfies CaptureEndpointDeps;
  return { deps, state, handlers: createCaptureHandlers(deps) };
}

const keyed = { authorization: `CubbyCapture ${TOKEN}`, origin: EXTENSION };

const capture = (body: unknown, headers: Record<string, string> = keyed) =>
  new Request(`${ORIGIN}/api/capture/retailer`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

const submission = { version: 1, client: "chrome_extension", order };

async function read(response: Response) {
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    body: text ? (JSON.parse(text) as Record<string, unknown>) : null,
  };
}

const post = (
  handlers: ReturnType<typeof harness>["handlers"],
  request: Request,
) =>
  Promise.resolve(handlers.retailer.POST({ request, params: {} })).then(read);

describe("POST /api/capture/retailer with a browser key", () => {
  it("ingests once, then replays a duplicate visit, with its stage", async () => {
    const { handlers, deps } = harness();
    const first = await post(handlers, capture(submission));
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      status: "ingested",
      match: "new_order",
      stage: "settled",
    });
    expect(first.headers.get("access-control-allow-origin")).toBe(EXTENSION);
    const second = await post(handlers, capture(submission));
    expect(second.body).toMatchObject({
      status: "replayed",
      match: "already_captured",
    });
    expect(deps.ingestRetailerOrder).toHaveBeenCalledTimes(2);
    expect(deps.ingestRetailerOrder.mock.calls[0]?.[0]).toMatchObject({
      grantId: GRANT_ID,
      member,
    });
  });

  it("refuses without a key, with an unknown key, and after revocation", async () => {
    const { handlers, deps } = harness();
    expect(
      (await post(handlers, capture(submission, { origin: EXTENSION }))).status,
    ).toBe(401);
    const unknown = await post(
      handlers,
      capture(submission, {
        authorization: `CubbyCapture cct_${"B".repeat(43)}`,
        origin: EXTENSION,
      }),
    );
    expect(unknown.status).toBe(401);
    const revoke = await handlers.grant.DELETE({
      request: new Request(`${ORIGIN}/api/capture/grant`, {
        method: "DELETE",
        headers: keyed,
      }),
      params: {},
    });
    expect(revoke.status).toBe(204);
    const after = await post(handlers, capture(submission));
    expect(after.status).toBe(401);
    expect(after.body).toMatchObject({ error: "grant_revoked" });
    expect(after.headers.get("access-control-allow-origin")).toBe(EXTENSION);
    expect(deps.ingestRetailerOrder).not.toHaveBeenCalled();
  });

  it("stops when the key's member no longer holds the login", async () => {
    const { handlers, deps } = harness("binding_invalid");
    const result = await post(handlers, capture(submission));
    expect(result.status).toBe(403);
    expect(result.body).toMatchObject({ error: "binding_invalid" });
    expect(deps.ingestRetailerOrder).not.toHaveBeenCalled();
  });

  it("refuses a client-chosen account, other origins and oversize bodies", async () => {
    const { handlers, deps } = harness();
    const chosen = await post(
      handlers,
      capture({ ...submission, vendorAccountId: "VACCT-BBBB" }),
    );
    expect(chosen.status).toBe(422);
    const foreign = await post(
      handlers,
      capture(submission, {
        authorization: `CubbyCapture ${TOKEN}`,
        origin: "https://evil.example.test",
      }),
    );
    expect(foreign.status).toBe(403);
    expect(foreign.headers.get("access-control-allow-origin")).toBeNull();
    const huge = await post(
      handlers,
      capture(
        JSON.stringify({
          ...submission,
          padding: "x".repeat(MAX_CAPTURE_BODY_BYTES),
        }),
      ),
    );
    expect(huge.status).toBe(413);
    expect(deps.ingestRetailerOrder).not.toHaveBeenCalled();
  });

  it("maps an ownership conflict to 409", async () => {
    const { handlers, deps } = harness();
    deps.ingestRetailerOrder.mockResolvedValueOnce("account_conflict");
    const result = await post(handlers, capture(submission));
    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ error: "account_conflict" });
  });

  it("names contract issues without echoing the payload", async () => {
    const { handlers } = harness();
    const result = await post(
      handlers,
      capture({
        ...submission,
        order: { ...order, pageUrl: "https://www.amazon.com/s?k=widget" },
      }),
    );
    expect(result.status).toBe(422);
    expect(JSON.stringify(result.body)).toContain("order.pageUrl");
  });

  it("answers the extension's preflight only, allowing If-None-Match", async () => {
    const { handlers } = harness();
    const ok = await handlers.retailer.OPTIONS({
      request: new Request(`${ORIGIN}/api/capture/retailer`, {
        method: "OPTIONS",
        headers: { origin: EXTENSION },
      }),
      params: {},
    });
    expect(ok.headers.get("access-control-allow-headers")).toContain(
      "if-none-match",
    );
    expect(ok.headers.get("access-control-expose-headers")).toBe("ETag");
    expect(ok.headers.get("access-control-allow-credentials")).toBeNull();
    const web = await handlers.retailer.OPTIONS({
      request: new Request(`${ORIGIN}/api/capture/retailer`, {
        method: "OPTIONS",
        headers: { origin: "https://evil.example.test" },
      }),
      params: {},
    });
    expect(web.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("rejects a native session bearer and an unauthenticated request", async () => {
    const { handlers, deps } = harness();
    expect(
      (
        await post(
          handlers,
          capture(submission, { authorization: "Bearer native-session" }),
        )
      ).status,
    ).toBe(401);
    expect((await post(handlers, capture(submission, {}))).status).toBe(401);
    expect(deps.ingestRetailerOrder).not.toHaveBeenCalled();
  });
});

describe("GET /api/capture/config", () => {
  const get = (
    handlers: ReturnType<typeof harness>["handlers"],
    extra: Record<string, string> = {},
  ) =>
    Promise.resolve(
      handlers.config.GET({
        request: new Request(`${ORIGIN}/api/capture/config`, {
          headers: { ...keyed, ...extra },
        }),
        params: {},
      }),
    ).then(read);

  it("serves an ETag and answers a matching If-None-Match with 304", async () => {
    const { handlers } = harness();
    const first = await get(handlers);
    expect(first.status).toBe(200);
    const etag = first.headers.get("etag");
    expect(etag).toMatch(/^W\/"[0-9a-f]{32}"$/u);
    expect(first.headers.get("access-control-expose-headers")).toBe("ETag");
    expect(first.body).toMatchObject({ version: 1, grant: { id: GRANT_ID } });
    const again = await get(handlers, { "if-none-match": etag! });
    expect(again.status).toBe(304);
    expect(again.body).toBeNull();
    expect(again.headers.get("etag")).toBe(etag);
  });

  it("sends a fresh body once the config changes", async () => {
    const { handlers, deps } = harness();
    const etag = (await get(handlers)).headers.get("etag")!;
    deps.config.mockResolvedValueOnce({
      ...config,
      approvedDomains: [...config.approvedDomains, "example.test"],
    });
    const changed = await get(handlers, { "if-none-match": etag });
    expect(changed.status).toBe(200);
    expect(changed.headers.get("etag")).not.toBe(etag);
  });

  it("refuses a revoked key", async () => {
    const { handlers, deps } = harness("revoked");
    expect((await get(handlers)).status).toBe(401);
    expect(deps.config).not.toHaveBeenCalled();
  });
});

describe("token-authenticated JSON routes", () => {
  it("keeps CORS headers on a clip refusal", async () => {
    const { handlers } = harness();
    const response = await read(
      await handlers.clip.POST({
        request: new Request(`${ORIGIN}/api/capture/clip`, {
          method: "POST",
          headers: { ...keyed, "content-type": "application/json" },
          body: JSON.stringify({
            destination: "product",
            pageUrl: "https://bank.example.test/account",
            title: "Synthetic page",
          }),
        }),
        params: {},
      }),
    );
    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ error: "domain_denied" });
    expect(response.headers.get("access-control-allow-origin")).toBe(EXTENSION);
  });

  it("refuses a report on a task this browser does not hold", async () => {
    const { handlers, deps } = harness();
    const response = await read(
      await handlers.taskReport.POST({
        request: new Request(`${ORIGIN}/api/capture/tasks/x/report`, {
          method: "POST",
          headers: { ...keyed, "content-type": "application/json" },
          body: JSON.stringify({ outcome: "completed" }),
        }),
        params: { taskId: "00000000-0000-4000-8000-0000000000bb" },
      }),
    );
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ error: "conflict" });
    expect(deps.reportTask).toHaveBeenCalledWith(
      expect.objectContaining({ grantId: GRANT_ID }),
      "00000000-0000-4000-8000-0000000000bb",
      { outcome: "completed" },
    );
  });

  it("answers expected failures inside a handler as typed JSON with CORS", async () => {
    const heartbeat = (deps: ReturnType<typeof harness>["deps"]) =>
      Promise.resolve(
        createCaptureHandlers(deps).heartbeat.POST({
          request: new Request(`${ORIGIN}/api/capture/heartbeat`, {
            method: "POST",
            headers: { ...keyed, "content-type": "application/json" },
            body: JSON.stringify({
              extensionVersion: "1.0.0",
              grantedOrigins: ["https://www.amazon.com/*"],
            }),
          }),
          params: {},
        }),
      ).then(read);
    const cases: Array<[unknown, number, string]> = [
      [new GrantFenceError("grant_revoked"), 401, "grant_revoked"],
      [new GrantFenceError("binding_invalid"), 403, "binding_invalid"],
      [createAppError("OPERATION_NOT_FOUND", "Gone."), 404, "not_found"],
      [createAppError("RECORD_WORK_STALE", "Stale."), 409, "conflict"],
      [
        createAppError("IMAGE_ATTACH_FAILED", "Too big."),
        422,
        "invalid_payload",
      ],
    ];
    for (const [error, status, code] of cases) {
      const { deps } = harness();
      deps.heartbeat.mockRejectedValueOnce(error);
      const response = await heartbeat(deps);
      expect(response.status).toBe(status);
      expect(response.body).toMatchObject({ error: code });
      expect(response.headers.get("access-control-allow-origin")).toBe(
        EXTENSION,
      );
    }
    const { deps } = harness();
    deps.heartbeat.mockRejectedValueOnce(new Error("database down"));
    const unexpected = await heartbeat(deps);
    expect(unexpected.status).toBe(500);
    expect(unexpected.body).toMatchObject({ error: "internal_error" });
    expect(unexpected.headers.get("access-control-allow-origin")).toBe(
      EXTENSION,
    );
  });

  it("records a heartbeat without a body", async () => {
    const { handlers, deps } = harness();
    const response = await handlers.heartbeat.POST({
      request: new Request(`${ORIGIN}/api/capture/heartbeat`, {
        method: "POST",
        headers: { ...keyed, "content-type": "application/json" },
        body: JSON.stringify({
          extensionVersion: "1.0.0",
          grantedOrigins: ["https://www.amazon.com/*"],
        }),
      }),
      params: {},
    });
    expect(response.status).toBe(204);
    expect(deps.heartbeat).toHaveBeenCalledOnce();
  });

  it("lists handoffs for a key or a Cubby session, not anonymously", async () => {
    const { handlers, deps } = harness();
    const viaKey = await handlers.handoffs.GET({
      request: new Request(`${ORIGIN}/api/capture/handoffs`, {
        headers: keyed,
      }),
      params: {},
    });
    expect(viaKey.status).toBe(200);
    const viaSession = await handlers.handoffs.GET({
      request: new Request(`${ORIGIN}/api/capture/handoffs`, {
        headers: { cookie: "session=1" },
      }),
      params: {},
    });
    expect(viaSession.status).toBe(200);
    const anonymous = await handlers.handoffs.GET({
      request: new Request(`${ORIGIN}/api/capture/handoffs`),
      params: {},
    });
    expect(anonymous.status).toBe(401);
    expect(deps.handoffs).toHaveBeenCalledTimes(2);
  });
});

describe("POST /api/capture/held-receipts/:id/release", () => {
  const OBSERVATION = "00000000-0000-4000-8000-0000000000dd";
  const release = (
    handlers: ReturnType<typeof harness>["handlers"],
    headers: Record<string, string>,
    observationId = OBSERVATION,
  ) =>
    Promise.resolve(
      handlers.heldReceiptRelease.POST({
        request: new Request(
          `${ORIGIN}/api/capture/held-receipts/${observationId}/release`,
          { method: "POST", headers },
        ),
        params: { observationId },
      }),
    ).then(read);

  it("releases only for a signed-in member, never a browser key", async () => {
    const { handlers, deps } = harness();
    // A browser key is neither a session nor same-origin.
    expect((await release(handlers, keyed)).status).toBe(403);
    expect(
      (await release(handlers, { authorization: keyed.authorization })).status,
    ).toBe(401);
    expect(deps.releaseHeldReceipt).not.toHaveBeenCalled();
    const missing = await release(handlers, {
      origin: ORIGIN,
      cookie: "session=1",
    });
    expect(missing.status).toBe(404);
    deps.releaseHeldReceipt.mockResolvedValueOnce({
      released: true as const,
      purchaseShortcode: null,
    });
    const ok = await release(handlers, { origin: ORIGIN, cookie: "session=1" });
    expect(ok).toMatchObject({
      status: 200,
      body: { released: true, purchaseShortcode: null },
    });
    expect(deps.releaseHeldReceipt).toHaveBeenLastCalledWith(
      expect.objectContaining({ member }),
      OBSERVATION,
    );
  });

  it("refuses a cross-site release and a malformed id", async () => {
    const { handlers, deps } = harness();
    expect(
      (
        await release(handlers, {
          origin: "https://evil.example.test",
          cookie: "session=1",
        })
      ).status,
    ).toBe(403);
    expect(
      (await release(handlers, { cookie: "session=1" }, "not-a-uuid")).status,
    ).toBe(422);
    expect(deps.releaseHeldReceipt).not.toHaveBeenCalled();
  });
});

describe("grant management", () => {
  it("issues a one-time connection code for the signed-in member", async () => {
    const { handlers, deps } = harness();
    const response = await handlers.grants.POST({
      request: new Request(`${ORIGIN}/api/capture/grants`, {
        method: "POST",
        headers: { origin: ORIGIN, cookie: "session=1" },
        body: JSON.stringify({ deviceLabel: "Synthetic laptop" }),
      }),
      params: {},
    });
    expect(response.status).toBe(201);
    const body = (await response.json()) as { connectionCode: string };
    expect(body.connectionCode.endsWith(`.${TOKEN}`)).toBe(true);
    expect(deps.insertGrant).toHaveBeenCalledWith(
      member,
      "Synthetic laptop",
      await sha256Hex(TOKEN),
    );
  });

  it("refuses cross-origin and unauthenticated grant changes", async () => {
    const { handlers, deps } = harness();
    const crossSite = await handlers.grants.POST({
      request: new Request(`${ORIGIN}/api/capture/grants`, {
        method: "POST",
        headers: { origin: "https://evil.example.test", cookie: "session=1" },
        body: "{}",
      }),
      params: {},
    });
    expect(crossSite.status).toBe(403);
    const anonymous = await handlers.grantById.DELETE({
      request: new Request(`${ORIGIN}/api/capture/grants/x`, {
        method: "DELETE",
        headers: { origin: ORIGIN },
      }),
      params: { grantId: GRANT_ID },
    });
    expect(anonymous.status).toBe(401);
    expect(deps.insertGrant).not.toHaveBeenCalled();
    expect(deps.revokeMemberGrant).not.toHaveBeenCalled();
  });

  it("reports the extension's own grant status", async () => {
    const { handlers } = harness();
    const response = await handlers.grant.GET({
      request: new Request(`${ORIGIN}/api/capture/grant`, { headers: keyed }),
      params: {},
    });
    expect(await response.json()).toMatchObject({
      status: "active",
      deviceLabel: "Synthetic laptop",
      memberName: "Synthetic member",
    });
  });
});
