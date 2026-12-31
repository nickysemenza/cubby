import { fromPartial } from "@total-typescript/shoehorn";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { setCfEnv } from "~/server/cf-env";
import { DatabaseFreshnessFake } from "~/server/testing/database-freshness";

import {
  BROWSER_AUTH,
  CAPTURE_COMMAND_AUTH,
  API_AUTH,
  createAuthenticator,
  delegatedRunHolds,
  isChallenge,
  MCP_AUTH,
  type Principal,
  readForwardedMcpClient,
} from "./authenticate";
import { PINNED_CHROME_EXTENSION_ORIGIN } from "./capture-origin";
import { handleDoorbellUpgrade } from "./doorbell";
import {
  CAPTURE_DOORBELL_TICKET_TTL_MS,
  captureDoorbellTicketHash,
  sessionTokenHash,
} from "./doorbell-session-cache";

/**
 * The cases only the Auth step decides; the HTTP API tests cover API keys,
 * bearer sessions and cookie writes through the same authenticator.
 */

const RUN_ID = "00000000-0000-4000-8000-000000000001";

const ports = {
  getSession: vi.fn(),
  verifyApiKey: vi.fn(),
  verifyMcpToken: vi.fn(),
  context: vi.fn(),
  delegationHolds: vi.fn(),
};
const authenticate = createAuthenticator(ports);

const request = (init: RequestInit = {}) =>
  new Request("https://cubby.example/api/operations/entity.mutate", init);

const principal = (result: Awaited<ReturnType<typeof authenticate>>) => {
  if (isChallenge(result)) throw new Error(`Challenged: ${result.message}`);
  return result;
};

beforeEach(() => {
  vi.resetAllMocks();
  ports.getSession.mockResolvedValue({
    response: {
      user: { id: "user-fixture" },
      session: { id: "session-fixture", token: "token" },
    },
    headers: new Headers(),
  });
  ports.context.mockImplementation(async ({ actor }) => ({
    currentParty: async () => ({ id: "household-member" }),
    actorContext: actor,
    auth: { userId: actor.userId, sessionId: actor.sessionId },
  }));
  ports.delegationHolds.mockResolvedValue(true);
});

describe("the same-origin rule", () => {
  it("accepts the pinned extension cookie only for the Capture command ticket POST", async () => {
    const ticketRequest = (origin: string, topic = "capture.commands") =>
      new Request("https://cubby.example/api/doorbell?topic=" + topic, {
        method: "POST",
        headers: { origin, cookie: "session=fixture" },
      });
    const pinned = PINNED_CHROME_EXTENSION_ORIGIN;
    for (const req of [
      ticketRequest("https://foreign.example"),
      ticketRequest("chrome-extension://" + "a".repeat(32)),
      ticketRequest(pinned, "household.changed"),
      new Request("https://cubby.example/api/doorbell?topic=capture.commands", {
        headers: {
          origin: pinned,
          upgrade: "websocket",
          cookie: "session=fixture",
        },
      }),
    ]) {
      expect(await authenticate(req, CAPTURE_COMMAND_AUTH)).toMatchObject({
        status: 403,
        code: "FORBIDDEN",
      });
    }
    expect(
      await authenticate(ticketRequest(pinned), BROWSER_AUTH),
    ).toMatchObject({ status: 403, code: "FORBIDDEN" });
    expect(
      await authenticate(
        new Request(
          "https://cubby.example/api/doorbell?topic=capture.commands",
          {
            method: "POST",
            headers: {
              origin: pinned,
              authorization: "Bearer token.signature",
            },
          },
        ),
        CAPTURE_COMMAND_AUTH,
      ),
    ).toMatchObject({ status: 401, code: "UNAUTHORIZED" });
    expect(ports.getSession).not.toHaveBeenCalled();
    expect(
      isChallenge(
        await authenticate(ticketRequest(pinned), CAPTURE_COMMAND_AUTH),
      ),
    ).toBe(false);
    expect(ports.getSession.mock.calls[0]?.[0].query.disableCookieCache).toBe(
      true,
    );
  });
  type RequestTraits = {
    method: string;
    origin?: string;
    site?: string;
    upgrade?: string;
  };

  it.each<[string, RequestTraits]>([
    [
      "a same-origin write",
      { method: "POST", origin: "https://cubby.example" },
    ],
    [
      "a same-site fetch without Origin",
      { method: "POST", site: "same-origin" },
    ],
    ["a cross-site read", { method: "GET", origin: "https://foreign.example" }],
  ])("admits %s with a cookie", async (_name, { method, origin, site }) => {
    const headers = new Headers({ cookie: "session=fixture" });
    if (origin) headers.set("origin", origin);
    if (site) headers.set("sec-fetch-site", site);
    expect(
      isChallenge(
        await authenticate(request({ method, headers }), BROWSER_AUTH),
      ),
    ).toBe(false);
  });

  it.each<[string, RequestTraits]>([
    [
      "a cross-site write",
      { method: "POST", origin: "https://foreign.example" },
    ],
    ["a write without Origin", { method: "POST" }],
    [
      "a cross-site WebSocket upgrade",
      {
        method: "GET",
        origin: "https://foreign.example",
        upgrade: "websocket",
      },
    ],
  ])(
    "refuses %s with a cookie before verifying it",
    async (_name, { method, origin, upgrade }) => {
      const headers = new Headers({ cookie: "session=fixture" });
      if (origin) headers.set("origin", origin);
      if (upgrade) headers.set("upgrade", upgrade);
      expect(
        await authenticate(request({ method, headers }), BROWSER_AUTH),
      ).toMatchObject({ status: 403, code: "FORBIDDEN" });
      expect(ports.getSession).not.toHaveBeenCalled();
    },
  );

  it("answers a write with no credential at all as unauthenticated", async () => {
    ports.getSession.mockResolvedValue({
      response: null,
      headers: new Headers(),
    });
    expect(
      await authenticate(request({ method: "POST" }), BROWSER_AUTH),
    ).toMatchObject({ status: 401, code: "UNAUTHORIZED" });
  });

  it("exempts a bearer credential, which a foreign page cannot send ambiently", async () => {
    const result = await authenticate(
      request({
        method: "POST",
        headers: { authorization: "Bearer token.signature" },
      }),
      BROWSER_AUTH,
    );
    expect(principal(result)).toMatchObject({
      channel: "browser",
      credential: "bearer",
    });
  });
});

describe("credential policy", () => {
  it.each(["cookie", "bearer"] as const)(
    "keeps a verified %s API session human without a ledger party",
    async (credential) => {
      ports.context.mockImplementation(async ({ actor }) => ({
        actorContext: actor,
        currentParty: async () => null,
      }));
      const headers = new Headers({ origin: "https://cubby.example" });
      if (credential === "cookie") headers.set("cookie", "session=fixture");
      else headers.set("authorization", "Bearer token.signature");
      const caller = principal(
        await authenticate(request({ method: "POST", headers }), API_AUTH),
      );
      expect(caller.context.actorContext.userId).toBe("user-fixture");
      expect(caller.context.actorContext.agentId).toBeUndefined();
    },
  );

  it("refuses a credential the endpoint does not accept without verifying it", async () => {
    expect(
      await authenticate(
        request({ method: "POST", headers: { "x-api-key": "key" } }),
        BROWSER_AUTH,
      ),
    ).toMatchObject({ status: 401, code: "UNAUTHORIZED" });
    expect(ports.verifyApiKey).not.toHaveBeenCalled();
    expect(ports.getSession).not.toHaveBeenCalled();
  });
});

describe("MCP tokens", () => {
  const mcpRequest = (client?: string) =>
    request({
      method: "POST",
      headers: {
        authorization: "Bearer jws",
        ...(client && { "x-forwarded-user-agent": client }),
      },
    });

  it.each([
    ["  claude-code\t /2.1  ", "claude-code /2.1"],
    ["x".repeat(120), "x".repeat(96)],
    ["   ", undefined],
    [undefined, undefined],
  ])("bounds the client name %j", (sent, name) => {
    expect(
      readForwardedMcpClient(
        new Headers(
          sent === undefined ? {} : { "x-forwarded-user-agent": sent },
        ),
      ),
    ).toBe(name);
  });

  it("mints an MCP principal with the tool budget and no delegation", async () => {
    ports.verifyMcpToken.mockResolvedValue({
      userId: "user-fixture",
      sessionId: null,
      clientId: "client-fixture",
    });
    const minted: Principal = principal(
      await authenticate(mcpRequest("synthetic-client/1.0"), MCP_AUTH),
    );
    expect(minted).toMatchObject({
      channel: "mcp",
      credential: "mcp-token",
      delegation: null,
      budget: { ms: { read: 18_000, write: 230_000 } },
    });
    expect(minted.context.actorContext).toMatchObject({
      channel: "mcp",
      oauthClientId: "client-fixture",
      clientName: "synthetic-client/1.0",
      runId: null,
    });
  });

  it("carries a delegation only while its grant and Run hold", async () => {
    const party = {
      id: "00000000-0000-4000-8000-000000000010",
      shortcode: "PER-0001",
      name: "Synthetic Member",
    };
    const currentParty = vi.fn(async () => party);
    ports.context.mockResolvedValue({
      actorContext: {
        userId: "user-fixture",
        channel: "mcp",
        oauthClientId: "agent-fixture",
        runId: RUN_ID,
      },
      currentParty,
    });
    ports.verifyMcpToken.mockResolvedValue({
      userId: "user-fixture",
      sessionId: null,
      clientId: "agent-fixture",
      purchaseAgentRunId: RUN_ID,
      purchaseAgentModel: "synthetic-model",
      purchaseAgentGrantId: "grant-fixture",
      purchaseAgentPassToken: RUN_ID,
      purchaseAgentGeneration: "generation-1",
    });
    expect(
      principal(
        await authenticate(mcpRequest("synthetic-client/1.0"), MCP_AUTH),
      ),
    ).toMatchObject({
      delegation: {
        runId: RUN_ID,
        grantId: "grant-fixture",
        generation: "generation-1",
      },
      context: { actorContext: { runId: RUN_ID } },
    });
    // A delegated Run is named by its Run, never by what its caller reports.
    expect(ports.context).toHaveBeenLastCalledWith(
      expect.objectContaining({
        actor: expect.objectContaining({ runId: RUN_ID, clientName: null }),
      }),
    );
    expect(currentParty).toHaveBeenCalledTimes(1);
    expect(ports.delegationHolds).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ runId: RUN_ID, grantId: "grant-fixture" }),
      party,
    );

    ports.delegationHolds.mockResolvedValue(false);
    expect(await authenticate(mcpRequest(), MCP_AUTH)).toMatchObject({
      status: 401,
    });
  });

  it("refuses a verified login without a party in this household", async () => {
    ports.verifyMcpToken.mockResolvedValue({ userId: "outside-login" });
    ports.verifyApiKey.mockResolvedValue({
      valid: true,
      key: {
        id: "synthetic-key",
        configId: "http-api",
        referenceId: "outside-login",
      },
    });
    ports.context.mockResolvedValue({ currentParty: async () => null });
    const api = request({
      method: "POST",
      headers: { "x-api-key": "synthetic-key" },
    });
    expect(await authenticate(mcpRequest(), MCP_AUTH)).toMatchObject({
      status: 401,
    });
    expect(await authenticate(api, API_AUTH)).toMatchObject({ status: 401 });
  });

  it("refuses a run-scoped token without its grant", async () => {
    ports.verifyMcpToken.mockResolvedValue({
      userId: "user-fixture",
      sessionId: null,
      clientId: "agent-fixture",
      purchaseAgentRunId: RUN_ID,
      purchaseAgentModel: "synthetic-model",
    });
    expect(await authenticate(mcpRequest(), MCP_AUTH)).toMatchObject({
      status: 401,
    });
    expect(ports.context).not.toHaveBeenCalled();
  });

  it("refuses a session cookie on the MCP endpoint", async () => {
    expect(
      await authenticate(
        request({
          method: "POST",
          headers: {
            origin: "https://cubby.example",
            cookie: "better-auth.session_token=synthetic",
          },
        }),
        MCP_AUTH,
      ),
    ).toMatchObject({ status: 401 });
    expect(ports.getSession).not.toHaveBeenCalled();
  });
});

// Regression (RUN-DFBE2): a photo Run owned by the other member's party
// 401'd its own coordinator's MCP calls.
describe("a delegated Run", () => {
  const member = { id: "party-member-a" };
  const run = (
    purpose: string,
    ledgerPartyId = "party-member-b",
    actorUserId = "user-a",
  ) => ({ actorUserId, ledgerPartyId, public: { purpose } });
  it("holds a photo Run the actor started, whichever member owns it", () => {
    expect(delegatedRunHolds(run("photo_inventory"), "user-a", member)).toBe(
      true,
    );
  });
  it("holds other Runs only for the owning member's party", () => {
    expect(delegatedRunHolds(run("mail_import"), "user-a", member)).toBe(false);
    expect(
      delegatedRunHolds(run("mail_import", member.id), "user-a", member),
    ).toBe(true);
    expect(
      delegatedRunHolds(run("purchase_repair", member.id), "user-a", member),
    ).toBe(false);
  });
  it("refuses another actor's Run and an actor without a member party", () => {
    expect(
      delegatedRunHolds(
        run("photo_inventory", member.id, "user-b"),
        "user-a",
        member,
      ),
    ).toBe(false);
    expect(delegatedRunHolds(run("photo_inventory"), "user-a", null)).toBe(
      false,
    );
  });
});

it("authenticates a quiet-hours pulse from a verified session without reading the stored session or resolving an installation", async () => {
  const owner = new DatabaseFreshnessFake();
  setCfEnv(fromPartial<Env>({ DB_FRESHNESS: owner.namespace }));
  vi.useFakeTimers({ toFake: ["Date"] });
  const policy = { ...API_AUTH, householdPulse: true } as const;
  const req = new Request(
    "https://cubby.example/api/operations/observability.householdPulse",
    {
      method: "POST",
      headers: {
        authorization: "Bearer token.signature",
        "x-cubby-device": "synthetic-install",
      },
    },
  );
  try {
    vi.setSystemTime(new Date("2026-12-05T05:00:00Z"));
    expect(principal(await authenticate(req, policy)).context.auth.userId).toBe(
      "user-fixture",
    );
    expect(ports.getSession.mock.calls[0]?.[0].query.disableCookieCache).toBe(
      true,
    );
    vi.setSystemTime(new Date("2026-12-05T07:00:00Z"));
    expect(principal(await authenticate(req, policy)).context.auth.userId).toBe(
      "user-fixture",
    );
    expect(
      ports.context.mock.calls.at(-1)?.[0].headers.has("x-cubby-device"),
    ).toBe(false);
    await owner.invalidateDoorbellSessions({ sessionId: "session-fixture" });
    await expect(authenticate(req, policy)).rejects.toMatchObject({
      code: "SERVICE_UNAVAILABLE",
    });
    expect(ports.getSession).toHaveBeenCalledTimes(1);
    expect(ports.verifyApiKey).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    setCfEnv(undefined);
  }
});

it("keeps daytime cookie cache and sliding refresh for nightSnapshotRead, and verifies an uncached session once per night", async () => {
  const owner = new DatabaseFreshnessFake();
  setCfEnv(fromPartial<Env>({ DB_FRESHNESS: owner.namespace }));
  vi.useFakeTimers({ toFake: ["Date"] });
  const policy = { ...BROWSER_AUTH, nightSnapshotRead: true } as const;
  const token = "widened-night.signature";
  const req = new Request(
    "https://cubby.example/api/operations/workQueue.status",
    {
      method: "POST",
      headers: {
        origin: "https://cubby.example",
        cookie: `better-auth.session_token=${token}; better-auth.session_data=cached`,
        "x-cubby-device": "synthetic-install",
      },
    },
  );
  try {
    // Daytime (21:00 PT): standard Better Auth call without disableCookieCache / disableRefresh.
    vi.setSystemTime(new Date("2026-12-05T05:00:00Z"));
    expect(principal(await authenticate(req, policy)).context.auth.userId).toBe(
      "user-fixture",
    );
    expect(ports.getSession).toHaveBeenCalledTimes(1);
    expect(ports.getSession.mock.calls[0]?.[0].query).toBeUndefined();
    expect(
      ports.context.mock.calls.at(-1)?.[0].headers.get("x-cubby-device"),
    ).toBe("synthetic-install");

    // Quiet hours (23:00 PT): the first poll verifies against storage, and the
    // rest of the night is served from the remembered session.
    vi.setSystemTime(new Date("2026-12-05T07:00:00Z"));
    for (let poll = 0; poll < 3; poll++) {
      expect(
        principal(await authenticate(req, policy)).context.auth.userId,
      ).toBe("user-fixture");
      expect(ports.getSession).toHaveBeenCalledTimes(2);
    }
    expect(
      ports.context.mock.calls.at(-1)?.[0].headers.has("x-cubby-device"),
    ).toBe(false);
  } finally {
    vi.useRealTimers();
    setCfEnv(undefined);
  }
});

it("binds Capture tickets to the session and keeps other doorbell topics separate", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-18T12:00:00Z"));
  const sessions = new DatabaseFreshnessFake();
  const capture = new DatabaseFreshnessFake();
  const imageProcessing = {
    fetch: vi.fn().mockResolvedValue(new Response("device-subscribed")),
  };
  const captureUpgrade = vi
    .spyOn(capture, "fetch")
    .mockResolvedValue(new Response("subscribed"));
  const householdUpgrade = vi
    .spyOn(sessions, "fetch")
    .mockResolvedValue(new Response("household-subscribed"));
  await sessions.putCachedDoorbellSession({
    userId: "member-a",
    sessionId: "session-a",
    tokenHash: await sessionTokenHash("token.signature"),
    expiresAtMs: null,
    cachedUntilMs: Date.now() + 600_000,
  });
  const namespace = sessions.namespace;
  const getByName = vi
    .spyOn(namespace, "getByName")
    .mockImplementation((name: string) =>
      name === "capture:member-a" ? capture : sessions,
    );
  setCfEnv(
    fromPartial<Env>({
      DB_FRESHNESS: namespace,
      IMAGE_PROCESSING: fromPartial({ getByName: () => imageProcessing }),
    }),
  );
  try {
    const pinned = PINNED_CHROME_EXTENSION_ORIGIN;
    const cookie =
      "better-auth.session_token=token.signature; better-auth.session_data=untrusted";
    const request = (
      query: string,
      headers: Record<string, string>,
      method = "GET",
    ) =>
      handleDoorbellUpgrade(
        new Request("https://cubby.example/api/doorbell?topic=" + query, {
          method,
          headers,
        }),
      );
    const issue = (origin = pinned) =>
      request("capture.commands", { origin, cookie }, "POST");
    const protocolFor = async () => {
      const response = await issue();
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("access-control-allow-origin")).toBe(pinned);
      expect(response.headers.get("access-control-allow-credentials")).toBe(
        "true",
      );
      const { ticket } = (await response.json()) as { ticket: string };
      expect(ticket).toMatch(/^[a-f0-9-]{36}$/iu);
      expect(
        sessions.doorbellSessions.has(await captureDoorbellTicketHash(ticket)),
      ).toBe(true);
      return "cubby.capture." + ticket;
    };
    const upgrade = (
      protocol: string,
      headers: Record<string, string> = {},
      extra = "",
    ) =>
      request("capture.commands" + extra, {
        origin: pinned,
        upgrade: "websocket",
        "sec-websocket-protocol": protocol,
        ...headers,
      });
    const foreign = "https://foreign.example";
    const bearer = { authorization: "Bearer token.signature" };
    expect(
      (await request("household.changed", { origin: pinned, cookie }, "POST"))
        .status,
    ).toBe(405);
    for (const origin of [
      foreign,
      "https://cubby.example",
      "chrome-extension://" + "a".repeat(32),
    ]) {
      expect((await issue(origin)).status).toBe(403);
    }
    expect(getByName).not.toHaveBeenCalled();
    expect(
      (await request("capture.commands", { origin: pinned, ...bearer }, "POST"))
        .status,
    ).toBe(401);
    expect(
      (
        await request("capture.commands", {
          origin: pinned,
          cookie,
          upgrade: "websocket",
        })
      ).status,
    ).toBe(401);

    const protocol = await protocolFor();
    expect((await upgrade(protocol, { origin: foreign })).status).toBe(403);
    expect((await upgrade(protocol, { upgrade: "" })).status).toBe(426);
    expect((await upgrade(protocol, {}, "&ticket=bad")).status).toBe(400);
    expect(
      (await upgrade(protocol, { cookie }, "&since=rev-1&userId=member-b"))
        .status,
    ).toBe(200);
    expect(captureUpgrade).toHaveBeenCalledTimes(1);
    const forwarded = captureUpgrade.mock.calls[0]?.[0];
    expect(forwarded?.url).toBe(
      "https://cubby.example/api/doorbell?topic=capture.commands&since=rev-1",
    );
    expect(forwarded?.headers.get("sec-websocket-protocol")).toBeNull();
    expect(forwarded?.headers.get("cookie")).toBeNull();
    expect(forwarded?.headers.get("upgrade")).toBe("websocket");
    expect((await upgrade(protocol)).status).toBe(401);
    const expiring = await protocolFor();
    vi.setSystemTime(Date.now() + CAPTURE_DOORBELL_TICKET_TTL_MS);
    expect((await upgrade(expiring)).status).toBe(401);

    const household = (origin: string) =>
      request("household.changed", {
        origin,
        upgrade: "websocket",
        cookie: "better-auth.session_token=token.signature",
      });
    expect((await household(foreign)).status).toBe(403);
    expect((await household("https://cubby.example")).status).toBe(200);
    expect(householdUpgrade).toHaveBeenCalledTimes(1);
    expect(
      (
        await request("imageProcessing.work", {
          upgrade: "websocket",
          ...bearer,
        })
      ).status,
    ).toBe(200);
    expect(imageProcessing.fetch).toHaveBeenCalledTimes(1);

    const revoked = await protocolFor();
    await sessions.invalidateDoorbellSessions({ sessionId: "session-a" });
    expect((await upgrade(revoked)).status).toBe(401);
  } finally {
    vi.useRealTimers();
    setCfEnv(undefined);
  }
});
