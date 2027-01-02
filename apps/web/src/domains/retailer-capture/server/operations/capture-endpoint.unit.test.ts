import type { BrowserClipOut } from "@cubby/schemas/browser-companion";
import {
  parseEntityId,
  parseShortcodeFor,
  userId as userIdSchema,
} from "@cubby/schemas/identifiers";
import { describe, expect, it, vi } from "vite-plus/test";

import { createAppError } from "~/server/errors/app-error";
import { PINNED_CHROME_EXTENSION_ORIGIN } from "~/server/http/capture-origin";

import {
  GrantFenceError,
  type CaptureMember,
  type GrantLookup,
  type GrantRow,
} from "../repo/grants";
import {
  BROWSER_GRANT_HEADER,
  BROWSER_INSTANCE_HEADER,
  createCaptureHandlers,
  isNativeBearerCaptureRequest,
  MAX_CLIP_BODY_BYTES,
  type CaptureEndpointDeps,
} from "./capture-endpoint";
import { ClipRefusal } from "./clip-handler";

const ORIGIN = "https://cubby.example.test";
const EXTENSION = PINNED_CHROME_EXTENSION_ORIGIN;
const INSTANCE_ID = "00000000-0000-4000-8000-0000000000bb";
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
  installationId: INSTANCE_ID,
  deviceLabel: "Synthetic laptop",
  extensionVersion: null,
  grantedOrigins: [],
  createdAt: new Date(0),
  revokedAt: null,
  lastSeenAt: new Date(0),
  lastCaptureAt: null,
  captureCount: 0,
};

const order = {
  destination: "order",
  intent: "save",
  trigger: "manual",
  pageUrl: "https://shop.example.test/account/orders/5550001234567",
  orderId: "#501234",
  title: "Order #501234",
  compactText: "Order #501234 Synthetic widget $10.00 Total $10.00",
};

const clipped = (deduped: boolean): BrowserClipOut => ({
  destination: "order",
  intent: "save",
  stage: "settled",
  entity: { kind: "purchase", shortcode: "PUR-AAAA", title: null },
  preview: { summary: "Synthetic shop #501234" },
  attachedMedia: [],
  reviewReasons: [],
  deduped,
  enrichment: null,
});

const buildIndex = vi.fn(async () => ({ hashes: [] }));
const config: Awaited<ReturnType<CaptureEndpointDeps["config"]>> = {
  version: 2,
  member: { name: "Synthetic member" },
  grant: { id: GRANT_ID, deviceLabel: grantRow.deviceLabel },
  knownIndex: { version: "1", build: buildIndex },
  quietHours: { timeZone: "America/Los_Angeles", startHour: 23, endHour: 7 },
};

const unexpected = () => {
  throw new Error("not called in this test");
};

function harness(initial: GrantLookup["kind"] = "active") {
  const state = { kind: initial };
  const deps = {
    authenticateSession: vi.fn(async (request: Request) => {
      if (isNativeBearerCaptureRequest(request)) {
        const auth = request.headers.get("authorization") ?? "";
        return auth.trim() === "Bearer valid-native-session"
          ? { userId: memberUser }
          : null;
      }
      const cookie = request.headers.get("cookie") ?? "";
      return cookie.includes("cubby-session=valid")
        ? { userId: memberUser }
        : null;
    }),
    resolveInstance: vi.fn(
      async (_uid, installationId: string): Promise<GrantLookup> => {
        if (installationId !== INSTANCE_ID) return { kind: "missing" };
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
      },
    ),
    revokeInstance: vi.fn(async () => {
      state.kind = "revoked";
      return true;
    }),
    config: vi.fn(async () => config),
    heartbeat: vi.fn(async () => undefined),
    mediaUpload: vi.fn(unexpected),
    clip: vi.fn<CaptureEndpointDeps["clip"]>(async () => clipped(false)),
    context: vi.fn(unexpected),
    investigate: vi.fn(unexpected),
    runStatus: vi.fn(async () => null),
  } satisfies CaptureEndpointDeps;
  return { deps, state, handlers: createCaptureHandlers(deps) };
}

const safariOrigin =
  "safari-web-extension://12345678-1234-4123-8123-1234567890ab";
const keyed = {
  cookie: "cubby-session=valid",
  [BROWSER_INSTANCE_HEADER]: INSTANCE_ID,
  origin: EXTENSION,
};

const capture = (body: unknown, headers: Record<string, string> = keyed) =>
  new Request(`${ORIGIN}/api/capture/clip`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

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
) => Promise.resolve(handlers.clip.POST({ request, params: {} })).then(read);

describe("POST /api/capture/clip with a browser key", () => {
  it("forwards authenticated clips to deps.clip and returns the stage and deduped response", async () => {
    const { handlers, deps } = harness();
    deps.clip
      .mockResolvedValueOnce(clipped(false))
      .mockResolvedValueOnce(clipped(true));
    const first = await post(handlers, capture(order));
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ stage: "settled", deduped: false });
    expect(first.headers.get("access-control-allow-origin")).toBe(EXTENSION);
    const second = await post(handlers, capture(order));
    expect(second.body).toMatchObject({ stage: "settled", deduped: true });
    expect(deps.clip).toHaveBeenCalledTimes(2);
    expect(deps.clip.mock.calls[0]?.[0]).toMatchObject({
      grantId: GRANT_ID,
      member,
    });
  });

  it("refuses without a session cookie, with missing instance header, and after disablement", async () => {
    const { handlers, deps } = harness();
    expect(
      (
        await post(
          handlers,
          capture(order, {
            [BROWSER_INSTANCE_HEADER]: INSTANCE_ID,
            origin: EXTENSION,
          }),
        )
      ).status,
    ).toBe(401);
    const noInstance = await post(
      handlers,
      capture(order, {
        cookie: "cubby-session=valid",
        origin: EXTENSION,
      }),
    );
    expect(noInstance.status).toBe(422);
    const revoke = await handlers.grant.DELETE({
      request: new Request(`${ORIGIN}/api/capture/grant`, {
        method: "DELETE",
        headers: keyed,
      }),
      params: {},
    });
    expect(revoke.status).toBe(204);
    const after = await post(handlers, capture(order));
    expect(after.status).toBe(401);
    expect(after.body).toMatchObject({ error: "grant_revoked" });
    expect(after.headers.get("access-control-allow-origin")).toBe(EXTENSION);
    expect(deps.clip).not.toHaveBeenCalled();
  });

  it("stops when the key's member no longer holds the login", async () => {
    const { handlers, deps } = harness("binding_invalid");
    const result = await post(handlers, capture(order));
    expect(result.status).toBe(403);
    expect(result.body).toMatchObject({ error: "binding_invalid" });
    expect(deps.clip).not.toHaveBeenCalled();
  });

  it("looks nothing up for a browser that is off, unbound or another account's", async () => {
    const lookup = async (
      kind: GrantLookup["kind"],
      headers: Record<string, string> = {},
    ) => {
      const { handlers, deps } = harness(kind);
      const { status, body } = await read(
        await handlers.context.POST({
          request: new Request(`${ORIGIN}/api/capture/context`, {
            method: "POST",
            headers: {
              ...keyed,
              "content-type": "application/json",
              ...headers,
            },
            body: JSON.stringify({ url: "https://shop.example.test/lamp" }),
          }),
          params: {},
        }),
      );
      expect(deps.context).not.toHaveBeenCalled();
      return [status, (body as { error: string }).error];
    };
    expect(await lookup("revoked")).toEqual([401, "grant_revoked"]);
    expect(await lookup("binding_invalid")).toEqual([403, "binding_invalid"]);
    expect(await lookup("missing")).toEqual([401, "unauthorized"]);
    expect(await lookup("active", { cookie: "" })).toEqual([
      401,
      "unauthorized",
    ]);
    expect(
      await lookup("active", { "x-cubby-browser-grant": crypto.randomUUID() }),
    ).toEqual([409, "conflict"]);
  });

  it("refuses a client-chosen account, other origins and oversize bodies", async () => {
    const { handlers, deps } = harness();
    const chosen = await post(
      handlers,
      capture({ ...order, vendorAccountId: "VACCT-BBBB" }),
    );
    expect(chosen.status).toBe(422);
    const foreign = await post(
      handlers,
      capture(order, {
        cookie: "cubby-session=valid",
        [BROWSER_INSTANCE_HEADER]: INSTANCE_ID,
        origin: "https://evil.example.test",
      }),
    );
    expect(foreign.status).toBe(403);
    expect(foreign.headers.get("access-control-allow-origin")).toBeNull();
    const huge = await post(
      handlers,
      capture(
        JSON.stringify({
          ...order,
          padding: "x".repeat(MAX_CLIP_BODY_BYTES),
        }),
      ),
    );
    expect(huge.status).toBe(413);
    expect(deps.clip).not.toHaveBeenCalled();
  });

  it("decodes a valid clip when a UTF-8 character spans two stream chunks", async () => {
    const { handlers, deps } = harness();
    const title = "Café order";
    const payload = JSON.stringify({ ...order, title });
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const bytes = encoder.encode(payload);
        const split = bytes.indexOf(0xc3) + 1;
        controller.enqueue(bytes.subarray(0, split));
        controller.enqueue(bytes.subarray(split));
        controller.close();
      },
    });
    const options: RequestInit & { duplex: "half" } = {
      method: "POST",
      headers: { "content-type": "application/json", ...keyed },
      body,
      duplex: "half",
    };
    const request = new Request(`${ORIGIN}/api/capture/clip`, options);
    expect((await post(handlers, request)).status).toBe(200);
    expect(deps.clip.mock.calls[0]?.[1]).toMatchObject({ title });
  });

  it("maps an ownership conflict to 409", async () => {
    const { handlers, deps } = harness();
    deps.clip.mockRejectedValueOnce(
      new ClipRefusal("account_conflict", "Another member's order."),
    );
    const result = await post(handlers, capture(order));
    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ error: "account_conflict" });
  });

  it("names contract issues without echoing the payload", async () => {
    const { handlers } = harness();
    const result = await post(
      handlers,
      capture({
        ...order,
        pageUrl: "http://shop.example.test/orders/1",
      }),
    );
    expect(result.status).toBe(422);
    expect(JSON.stringify(result.body)).toContain("pageUrl");
    expect(JSON.stringify(result.body)).not.toContain("shop.example.test");
  });

  it("answers the pinned extension's preflight only, with credentials and If-None-Match", async () => {
    const { handlers } = harness();
    const ok = await handlers.clip.OPTIONS({
      request: new Request(`${ORIGIN}/api/capture/clip`, {
        method: "OPTIONS",
        headers: { origin: EXTENSION },
      }),
      params: {},
    });
    expect(ok.headers.get("access-control-allow-headers")).toContain(
      "if-none-match",
    );
    expect(ok.headers.get("access-control-allow-headers")).toContain(
      BROWSER_INSTANCE_HEADER,
    );
    expect(ok.headers.get("access-control-expose-headers")).toBe("ETag");
    expect(ok.headers.get("access-control-allow-credentials")).toBe("true");
    for (const origin of [
      safariOrigin,
      "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
      "https://evil.example.test",
    ]) {
      const preflight = await handlers.clip.OPTIONS({
        request: new Request(`${ORIGIN}/api/capture/clip`, {
          method: "OPTIONS",
          headers: { origin },
        }),
        params: {},
      });
      expect(preflight.headers.get("access-control-allow-origin")).toBeNull();
    }
    const safari = await post(
      handlers,
      capture(order, { ...keyed, origin: safariOrigin }),
    );
    expect(safari.status).toBe(403);
  });

  it("accepts native bearer auth only without Origin and Sec-Fetch-Site", async () => {
    const { handlers, deps } = harness();
    const native = {
      authorization: "Bearer valid-native-session",
      [BROWSER_INSTANCE_HEADER]: INSTANCE_ID,
    };
    const clip = (headers: Record<string, string>) =>
      post(handlers, capture(order, { ...native, ...headers }));
    const configRequest = (headers: Record<string, string>) =>
      handlers.config.GET({
        request: new Request(`${ORIGIN}/api/capture/config`, {
          headers: { ...native, ...headers },
        }),
        params: {},
      });
    expect((await clip({})).status).toBe(200);
    expect((await configRequest({})).status).toBe(200);
    expect((await clip({ origin: safariOrigin })).status).toBe(403);
    expect((await clip({ origin: EXTENSION })).status).toBe(401);
    expect(
      (await configRequest({ "sec-fetch-site": "same-origin" })).status,
    ).toBe(401);
    expect(deps.clip).toHaveBeenCalledTimes(1);
  });

  it("rejects a native session bearer with Origin and missing Origin on cookie mutations", async () => {
    const { handlers, deps } = harness();
    expect(
      (
        await post(
          handlers,
          capture(order, {
            authorization: "Bearer valid-native-session",
            [BROWSER_INSTANCE_HEADER]: INSTANCE_ID,
            origin: EXTENSION,
          }),
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await post(
          handlers,
          capture(order, {
            cookie: "cubby-session=valid",
            [BROWSER_INSTANCE_HEADER]: INSTANCE_ID,
          }),
        )
      ).status,
    ).toBe(403);
    expect(deps.clip).not.toHaveBeenCalled();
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
    expect(first.body).toMatchObject({ version: 2, grant: { id: GRANT_ID } });
    buildIndex.mockClear();
    const again = await get(handlers, { "if-none-match": etag! });
    expect(again.status).toBe(304);
    expect(again.body).toBeNull();
    // An unchanged config never pays for building the index.
    expect(buildIndex).not.toHaveBeenCalled();
    expect(again.headers.get("etag")).toBe(etag);
  });

  it("sends a fresh body once the config changes", async () => {
    const { handlers, deps } = harness();
    const etag = (await get(handlers)).headers.get("etag")!;
    deps.config.mockResolvedValueOnce({
      ...config,
      member: { name: "Renamed member" },
    });
    const changed = await get(handlers, { "if-none-match": etag });
    expect(changed.status).toBe(200);
    expect(changed.headers.get("etag")).not.toBe(etag);
    deps.config.mockResolvedValueOnce({
      ...config,
      knownIndex: { ...config.knownIndex, version: "2" },
    });
    expect((await get(handlers, { "if-none-match": etag })).status).toBe(200);
  });

  it("passes automaticSetup through when present and validates when omitted", async () => {
    const { handlers, deps } = harness();
    const omitted = await get(handlers);
    expect(omitted.status).toBe(200);
    expect(omitted.body).not.toHaveProperty("automaticSetup");

    deps.config.mockResolvedValueOnce({
      ...config,
      automaticSetup: {
        trackingOrigins: ["https://tools.usps.example"],
      },
    });
    const present = await get(handlers);
    expect(present.status).toBe(200);
    expect(present.body).toMatchObject({
      automaticSetup: {
        trackingOrigins: ["https://tools.usps.example"],
      },
    });
    expect(present.headers.get("etag")).not.toBe(omitted.headers.get("etag"));
  });

  it("refuses a revoked key", async () => {
    const { handlers, deps } = harness("revoked");
    expect((await get(handlers)).status).toBe(401);
    expect(deps.config).not.toHaveBeenCalled();
  });
});

describe("token-authenticated JSON routes", () => {
  it("keeps CORS headers on a clip refusal", async () => {
    const { handlers, deps } = harness();
    deps.clip.mockRejectedValueOnce(
      new ClipRefusal("domain_denied", "Cubby never reads this site."),
    );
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

  it("returns 404 when reading an unknown Pi Run shortcode", async () => {
    const { handlers, deps } = harness();
    const response = await read(
      await handlers.runStatus.GET({
        request: new Request(`${ORIGIN}/api/capture/runs/RUN-AAAA`, {
          headers: keyed,
        }),
        params: { shortcode: "RUN-AAAA" },
      }),
    );
    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ error: "not_found" });
    expect(deps.runStatus).toHaveBeenCalledWith(
      expect.objectContaining({ grantId: GRANT_ID }),
      "RUN-AAAA",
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
              grantedOrigins: ["https://shop.example.test/*"],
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
          grantedOrigins: ["https://shop.example.test/*"],
        }),
      }),
      params: {},
    });
    expect(response.status).toBe(204);
    expect(deps.heartbeat).toHaveBeenCalledOnce();
  });
});

describe("the extension's own key", () => {
  it("allows Chrome MV3 privileged extension GETs without Origin while blocking navigate/cross-site/POST without Origin", async () => {
    const { handlers } = harness();
    const mv3Get = await read(
      await handlers.config.GET({
        request: new Request(`${ORIGIN}/api/capture/config`, {
          headers: {
            cookie: "cubby-session=valid",
            [BROWSER_INSTANCE_HEADER]: INSTANCE_ID,
            "sec-fetch-site": "none",
            "sec-fetch-mode": "cors",
          },
        }),
        params: {},
      }),
    );
    expect(mv3Get.status).toBe(200);

    const navigateGet = await read(
      await handlers.config.GET({
        request: new Request(`${ORIGIN}/api/capture/config`, {
          headers: {
            cookie: "cubby-session=valid",
            [BROWSER_INSTANCE_HEADER]: INSTANCE_ID,
            "sec-fetch-site": "none",
            "sec-fetch-mode": "navigate",
          },
        }),
        params: {},
      }),
    );
    expect(navigateGet.status).toBe(403);
    expect(navigateGet.body).toMatchObject({ error: "origin_forbidden" });

    const crossSiteGet = await read(
      await handlers.config.GET({
        request: new Request(`${ORIGIN}/api/capture/config`, {
          headers: {
            cookie: "cubby-session=valid",
            [BROWSER_INSTANCE_HEADER]: INSTANCE_ID,
            "sec-fetch-site": "cross-site",
            "sec-fetch-mode": "cors",
          },
        }),
        params: {},
      }),
    );
    expect(crossSiteGet.status).toBe(403);

    const noOriginPost = await read(
      await handlers.heartbeat.POST({
        request: new Request(`${ORIGIN}/api/capture/heartbeat`, {
          method: "POST",
          headers: {
            cookie: "cubby-session=valid",
            [BROWSER_INSTANCE_HEADER]: INSTANCE_ID,
            "sec-fetch-site": "none",
            "sec-fetch-mode": "cors",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            extensionVersion: "1.0.0",
            grantedOrigins: [],
          }),
        }),
        params: {},
      }),
    );
    expect(noOriginPost.status).toBe(403);
    expect(noOriginPost.body).toMatchObject({ error: "origin_forbidden" });
    const sameOriginNoOriginPost = await read(
      await handlers.heartbeat.POST({
        request: new Request(`${ORIGIN}/api/capture/heartbeat`, {
          method: "POST",
          headers: {
            cookie: "cubby-session=valid",
            [BROWSER_INSTANCE_HEADER]: INSTANCE_ID,
            "sec-fetch-site": "same-origin",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            extensionVersion: "1.0.0",
            grantedOrigins: [],
          }),
        }),
        params: {},
      }),
    );
    expect(sameOriginNoOriginPost.status).toBe(403);
    expect(sameOriginNoOriginPost.body).toMatchObject({
      error: "origin_forbidden",
    });

    const mismatchedGrantPost = await read(
      await handlers.heartbeat.POST({
        request: new Request(`${ORIGIN}/api/capture/heartbeat`, {
          method: "POST",
          headers: {
            ...keyed,
            [BROWSER_GRANT_HEADER]: "00000000-0000-4000-8000-000000000099",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            extensionVersion: "1.0.0",
            grantedOrigins: [],
          }),
        }),
        params: {},
      }),
    );
    expect(mismatchedGrantPost.status).toBe(409);
    expect(mismatchedGrantPost.body).toMatchObject({ error: "conflict" });

    const mismatchedGrantDelete = await read(
      await handlers.grant.DELETE({
        request: new Request(`${ORIGIN}/api/capture/grant`, {
          method: "DELETE",
          headers: {
            ...keyed,
            [BROWSER_GRANT_HEADER]: "00000000-0000-4000-8000-000000000099",
          },
        }),
        params: {},
      }),
    );
    expect(mismatchedGrantDelete.status).toBe(409);
    expect(mismatchedGrantDelete.body).toMatchObject({ error: "conflict" });
  });
});

describe("capture browser evidence protocol", () => {
  it("delivers a research handoff only to an opted-in Chrome grant", async () => {
    const { deps } = harness();
    const proof = "https://shop.example.test/orders";
    const handoff = {
      id: crypto.randomUUID(),
      openUrl: proof,
      allowedProofUrls: [proof],
    };
    const claimResearchHandoff = vi.fn(async () => handoff);
    const resumeResearchHandoff = vi.fn(async () => ({ accepted: true }));
    const { commandsNext, researchHandoffResume } = createCaptureHandlers({
      ...deps,
      claimResearchHandoff,
      resumeResearchHandoff,
    });
    const request = (
      origin: string,
      headers: Record<string, string>,
      body: object,
    ) =>
      new Request(ORIGIN, {
        method: "POST",
        headers: {
          ...keyed,
          origin,
          "content-type": "application/json",
          ...headers,
        },
        body: JSON.stringify(body),
      });
    const identified = { [BROWSER_GRANT_HEADER]: GRANT_ID };
    async function poll(
      origin: string,
      headers: Record<string, string>,
      optIn: boolean,
    ) {
      return read(
        await commandsNext.POST({
          request: request(
            origin,
            headers,
            optIn ? { researchHandoff: true } : {},
          ),
          params: {},
        }),
      );
    }
    expect((await poll(EXTENSION, identified, false)).body).not.toHaveProperty(
      "researchHandoff",
    );
    expect((await poll(EXTENSION, {}, true)).body).not.toHaveProperty(
      "researchHandoff",
    );
    expect(
      (await poll(safariOrigin, identified, true)).body,
    ).not.toHaveProperty("researchHandoff");
    expect(claimResearchHandoff).not.toHaveBeenCalled();
    expect((await poll(EXTENSION, identified, true)).body).toEqual({
      command: null,
      pendingCount: 0,
      researchHandoff: handoff,
    });
    async function resume(
      origin: string,
      headers: Record<string, string>,
      body: object,
    ) {
      return researchHandoffResume.POST({
        request: request(origin, headers, body),
        params: { id: handoff.id },
      });
    }
    expect((await resume(EXTENSION, {}, { url: proof })).status).toBe(403);
    expect(
      (await resume(EXTENSION, { [BROWSER_GRANT_HEADER]: " " }, { url: proof }))
        .status,
    ).toBe(403);
    expect(
      (await resume(safariOrigin, identified, { url: proof })).status,
    ).toBe(403);
    expect(
      (
        await resume(EXTENSION, identified, {
          url: proof,
          page: "synthetic form",
        })
      ).status,
    ).toBe(422);
    expect(resumeResearchHandoff).not.toHaveBeenCalled();
    expect(
      (await read(await resume(EXTENSION, identified, { url: proof }))).body,
    ).toEqual({ accepted: true });
  });

  it("looks for a purchase to repair only after a full, idle discovery", async () => {
    const { deps } = harness();
    let unattended = true;
    const idle = { action: "claim", version: 1, claim: null } as const;
    const browserEvidence = vi.fn<
      NonNullable<CaptureEndpointDeps["browserEvidence"]>
    >(async () => idle);
    const admitPurchaseGap = vi.fn<
      NonNullable<CaptureEndpointDeps["admitPurchaseGap"]>
    >(async () => undefined);
    const claimAgentCommand = vi.fn(async () => ({
      command: null,
      pendingCount: 0,
    }));
    const { commandsNext } = createCaptureHandlers({
      ...deps,
      resolveInstance: async (userId, installationId) => ({
        ...(await deps.resolveInstance(userId, installationId)),
        unattended,
      }),
      claimAgentCommand,
      browserEvidence,
      admitPurchaseGap,
    });
    const poll = async (evidence: object, body: object = {}) =>
      read(
        await commandsNext.POST({
          request: new Request(`${ORIGIN}/api/capture/commands/next`, {
            method: "POST",
            headers: {
              ...keyed,
              "content-type": "application/json",
              [BROWSER_GRANT_HEADER]: GRANT_ID,
            },
            body: JSON.stringify({
              evidence: { action: "claim", version: 1, ...evidence },
              ...body,
            }),
          }),
          params: {},
        }),
      );
    const current = { skipImages: true };

    await poll({ pendingOnly: true }, current);
    browserEvidence.mockResolvedValueOnce({ ...idle, busy: true });
    await poll({}, current);
    unattended = false;
    await poll({}, current);
    unattended = true;
    // A build that would still upload the page's pictures.
    await poll({});
    expect(browserEvidence).toHaveBeenCalledTimes(4);
    expect(admitPurchaseGap).not.toHaveBeenCalled();
    expect(claimAgentCommand).toHaveBeenLastCalledWith(
      expect.anything(),
      undefined,
      false,
    );

    expect((await poll({}, current)).status).toBe(200);
    expect(claimAgentCommand).toHaveBeenLastCalledWith(
      expect.anything(),
      true,
      false,
    );
    expect(admitPurchaseGap).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ grantId: GRANT_ID, member }),
      false,
      undefined,
    );
    const cursor = "674995cb-f2e1-4e8c-8ab7-e24f1c90e528";
    admitPurchaseGap.mockResolvedValueOnce(cursor);
    expect(
      (
        await poll(
          {},
          { ...current, productResearch: true, productResearchCursor: cursor },
        )
      ).body,
    ).toMatchObject({ productResearchCursor: cursor });
    expect(claimAgentCommand).toHaveBeenLastCalledWith(
      expect.anything(),
      true,
      true,
    );
    expect(admitPurchaseGap).toHaveBeenLastCalledWith(
      expect.objectContaining({ grantId: GRANT_ID, member }),
      true,
      cursor,
    );
  });

  it("advertises evidence only to an explicit capability with the current grant", async () => {
    const { deps } = harness();
    const browserEvidence = vi.fn<
      NonNullable<CaptureEndpointDeps["browserEvidence"]>
    >(async () => ({ action: "claim", version: 1, claim: null }));
    const claimAgentCommand = vi.fn(async () => ({
      command: null,
      pendingCount: 0,
    }));
    const { commandsNext, evidence } = createCaptureHandlers({
      ...deps,
      claimAgentCommand,
      browserEvidence,
    });
    const call = async (body: unknown, headers: Record<string, string> = {}) =>
      read(
        await commandsNext.POST({
          request: new Request(`${ORIGIN}/api/capture/commands/next`, {
            method: "POST",
            headers: {
              ...keyed,
              "content-type": "application/json",
              ...headers,
            },
            body: JSON.stringify(body),
          }),
          params: {},
        }),
      );

    expect((await call({})).body).toEqual({ command: null, pendingCount: 0 });
    expect(
      (await call({ evidence: { action: "claim", version: 2 } })).status,
    ).toBe(422);
    expect(
      (await call({ evidence: { action: "claim", version: 1 } })).status,
    ).toBe(409);
    expect(browserEvidence).not.toHaveBeenCalled();

    expect(
      (
        await call(
          { evidence: { action: "claim", version: 1 } },
          { [BROWSER_GRANT_HEADER]: GRANT_ID },
        )
      ).body,
    ).toEqual({
      command: null,
      pendingCount: 0,
      evidence: { action: "claim", version: 1, claim: null },
    });
    expect(browserEvidence).toHaveBeenCalledWith(
      expect.objectContaining({ grantId: GRANT_ID, member }),
      { action: "claim", version: 1 },
    );

    expect(
      (
        await evidence.POST({
          request: new Request(`${ORIGIN}/api/capture/evidence`, {
            method: "POST",
            headers: {
              ...keyed,
              "content-type": "application/json",
              [BROWSER_GRANT_HEADER]: GRANT_ID,
            },
            body: JSON.stringify({
              action: "cancel",
              version: 1,
              run: "RUN-AAAA",
            }),
          }),
          params: {},
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await evidence.POST({
          request: new Request(`${ORIGIN}/api/capture/evidence`, {
            method: "POST",
            headers: {
              ...keyed,
              origin: ORIGIN,
              "content-type": "application/json",
              [BROWSER_GRANT_HEADER]: GRANT_ID,
            },
            body: JSON.stringify({
              action: "check",
              version: 1,
              run: "RUN-AAAA",
              lease: GRANT_ID,
            }),
          }),
          params: {},
        })
      ).status,
    ).toBe(403);
    expect(browserEvidence).toHaveBeenCalledTimes(1);
    claimAgentCommand.mockClear();
    const retry = {
      action: "claim",
      version: 1,
      trackingOrigins: ["https://www.ups.example"],
      resumeParcel: "RUN-AAAA",
    };
    expect(
      (await call({ evidence: retry }, { [BROWSER_GRANT_HEADER]: GRANT_ID }))
        .status,
    ).toBe(200);
    expect(claimAgentCommand).not.toHaveBeenCalled();
    expect(browserEvidence).toHaveBeenLastCalledWith(expect.anything(), retry);
    expect(
      (
        await call(
          {
            evidence: {
              action: "claim",
              version: 1,
              carriers: ["ups"],
            },
          },
          { [BROWSER_GRANT_HEADER]: GRANT_ID },
        )
      ).status,
    ).toBe(422);
    const parcelClaim = {
      action: "claim",
      version: 1,
      claim: {
        run: parseShortcodeFor("run", "RUN-AAAA"),
        lease: GRANT_ID,
        expiresAt: new Date().toISOString(),
        target: {
          kind: "carrier_tracking",
          destinationUrl: "https://track.carrier.example/t?id=999999999999",
          trackingNumber: "999999999999",
        },
      },
    } as const;
    browserEvidence.mockResolvedValueOnce(parcelClaim);
    const parcel = await call(
      {
        evidence: { action: "claim", version: 1 },
        trackingOrigins: ["https://track.carrier.example"],
      },
      { [BROWSER_GRANT_HEADER]: GRANT_ID },
    );
    expect(browserEvidence).toHaveBeenLastCalledWith(
      expect.objectContaining({ grantId: GRANT_ID }),
      {
        action: "claim",
        version: 1,
        trackingOrigins: ["https://track.carrier.example"],
      },
    );
    expect(parcel.body).toMatchObject({
      evidence: {
        action: "claim",
        claim: { target: { kind: "carrier_tracking" } },
      },
    });
    expect(parcel.body).not.toHaveProperty("receiptPreview");
    expect(parcel.body).not.toHaveProperty("receiptCharges");
  });
});
