import { buildActorContext } from "@cubby/schemas/context";
import {
  parseEntityId,
  parseShortcodeFor,
  userId as userIdSchema,
} from "@cubby/schemas/identifiers";
import { sha256Hex } from "@cubby/shared/sha256";
import { describe, expect, it, vi } from "vite-plus/test";

import type { CaptureBinding, GrantLookup } from "../repo/grants";
import {
  createCaptureHandlers,
  MAX_CAPTURE_BODY_BYTES,
  type CaptureEndpointDeps,
} from "./capture-endpoint";

const ORIGIN = "https://cubby.example.test";
const EXTENSION = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
const TOKEN = `cct_${"A".repeat(43)}`;

const memberUser = userIdSchema.parse("user-synthetic-1");
const binding: CaptureBinding = {
  userId: memberUser,
  ledgerPartyId: parseEntityId(
    "ledgerParty",
    "00000000-0000-4000-8000-000000000001",
  ),
  retailer: "amazon",
  vendorId: parseEntityId("vendor", "00000000-0000-4000-8000-000000000002"),
  vendorShortcode: parseShortcodeFor("vendor", "VEN-AAAA"),
  vendorName: "Example Retailer",
  vendorAccountId: parseEntityId(
    "vendorAccount",
    "00000000-0000-4000-8000-000000000003",
  ),
  vendorAccountShortcode: parseShortcodeFor("vendorAccount", "VACCT-AAAA"),
  accountLabel: "Example Retailer · Member",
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

const statusRow = {
  retailer: "amazon" as const,
  accountLabel: binding.accountLabel,
  lastCaptureAt: null,
  captureCount: 0,
};

function harness(initial: GrantLookup["kind"] = "active") {
  const state = { kind: initial, captured: new Set<string>() };
  const deps = {
    lookupGrant: vi.fn(async (tokenHash: string): Promise<GrantLookup> => {
      if (tokenHash !== (await sha256Hex(TOKEN))) return { kind: "missing" };
      if (state.kind === "active")
        return { kind: "active", grantId: "g1", binding, status: statusRow };
      if (state.kind === "missing") return { kind: "missing" };
      return { kind: state.kind, grantId: "g1", status: statusRow };
    }),
    revokeGrantByToken: vi.fn(async () => {
      state.kind = "revoked";
      return true;
    }),
    recordGrantCapture: vi.fn(async () => {}),
    nativeMember: vi.fn(async (request: Request) =>
      request.headers.get("authorization") === "Bearer native-session"
        ? {
            member: {
              userId: memberUser,
              ledgerPartyId: binding.ledgerPartyId,
            },
            actor: buildActorContext(memberUser, "api"),
          }
        : null,
    ),
    browserMember: vi.fn(async (request: Request) =>
      request.headers.get("cookie") === "session=1"
        ? {
            member: {
              userId: memberUser,
              ledgerPartyId: binding.ledgerPartyId,
            },
            actor: buildActorContext(memberUser, "web"),
          }
        : null,
    ),
    resolveMemberBinding: vi.fn(async (_member, _retailer, code: string) =>
      code === "VACCT-AAAA" ? binding : null,
    ),
    orderAccountConflict: vi.fn(async () => false),
    previewAndIngest: vi.fn(async (_binding, _actor, captured) => {
      const replayed = state.captured.has(captured.orderId);
      state.captured.add(captured.orderId);
      return {
        status: replayed ? ("replayed" as const) : ("ingested" as const),
        externalKey: `amazon:${captured.orderId}`,
        match: replayed
          ? ("already_captured" as const)
          : ("new_order" as const),
      };
    }),
    readSettings: vi.fn(async () => ({ grants: [], eligibleAccounts: [] })),
    insertGrant: vi.fn(async () => ({
      id: "00000000-0000-4000-8000-0000000000aa",
      retailer: "amazon" as const,
      vendorAccountId: binding.vendorAccountShortcode,
      accountLabel: binding.accountLabel,
      createdAt: new Date(0).toISOString(),
      revokedAt: null,
      lastCaptureAt: null,
      captureCount: 0,
    })),
    revokeMemberGrant: vi.fn(async () => true),
    actorFor: (id) => buildActorContext(id, "api"),
    mintToken: () => TOKEN,
  } satisfies CaptureEndpointDeps;
  return { deps, state, handlers: createCaptureHandlers(deps) };
}

const capture = (
  body: unknown,
  headers: Record<string, string> = {
    authorization: `CubbyCapture ${TOKEN}`,
    origin: EXTENSION,
  },
) =>
  new Request(`${ORIGIN}/api/capture/retailer`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

const submission = { version: 1, client: "chrome_extension", order };

async function post(
  handlers: ReturnType<typeof harness>["handlers"],
  request: Request,
) {
  const response = await handlers.retailer.POST({ request, params: {} });
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    body: text ? (JSON.parse(text) as Record<string, unknown>) : null,
  };
}

describe("POST /api/capture/retailer with a capture key", () => {
  it("ingests once, then replays a duplicate visit", async () => {
    const { handlers, deps } = harness();
    const first = await post(handlers, capture(submission));
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      status: "ingested",
      match: "new_order",
    });
    expect(first.headers.get("access-control-allow-origin")).toBe(EXTENSION);
    const second = await post(handlers, capture(submission));
    expect(second.body).toMatchObject({
      status: "replayed",
      match: "already_captured",
    });
    expect(deps.previewAndIngest).toHaveBeenCalledTimes(2);
    expect(deps.previewAndIngest.mock.calls[0]?.[0]).toBe(binding);
    expect(deps.recordGrantCapture).toHaveBeenCalledTimes(2);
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
        headers: { authorization: `CubbyCapture ${TOKEN}`, origin: EXTENSION },
      }),
      params: {},
    });
    expect(revoke.status).toBe(204);
    const after = await post(handlers, capture(submission));
    expect(after.status).toBe(401);
    expect(after.body).toMatchObject({ error: "grant_revoked" });
    expect(deps.previewAndIngest).not.toHaveBeenCalled();
  });

  it("stops when the bound account is no longer the member's", async () => {
    const { handlers, deps } = harness("binding_invalid");
    const result = await post(handlers, capture(submission));
    expect(result.status).toBe(403);
    expect(result.body).toMatchObject({ error: "binding_invalid" });
    expect(deps.previewAndIngest).not.toHaveBeenCalled();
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
    expect(deps.previewAndIngest).not.toHaveBeenCalled();
  });

  it("refuses an order filed under another account", async () => {
    const { handlers, deps } = harness();
    deps.orderAccountConflict.mockResolvedValueOnce(true);
    const result = await post(handlers, capture(submission));
    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ error: "account_conflict" });
    expect(deps.previewAndIngest).not.toHaveBeenCalled();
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

  it("answers the extension's preflight only", async () => {
    const { handlers } = harness();
    const ok = await handlers.retailer.OPTIONS({
      request: new Request(`${ORIGIN}/api/capture/retailer`, {
        method: "OPTIONS",
        headers: { origin: EXTENSION },
      }),
      params: {},
    });
    expect(ok.headers.get("access-control-allow-headers")).toContain(
      "authorization",
    );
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
});

describe("POST /api/capture/retailer with a native session", () => {
  const native = (body: unknown) =>
    capture(body, { authorization: "Bearer native-session" });

  it("requires the member's own account for the retailer", async () => {
    const { handlers, deps } = harness();
    const missing = await post(
      handlers,
      native({ ...submission, client: "ios_share" }),
    );
    expect(missing.status).toBe(422);
    const foreign = await post(
      handlers,
      native({
        ...submission,
        client: "ios_share",
        vendorAccountId: "VACCT-BBBB",
      }),
    );
    expect(foreign.status).toBe(403);
    const own = await post(
      handlers,
      native({
        ...submission,
        client: "ios_share",
        vendorAccountId: "VACCT-AAAA",
      }),
    );
    expect(own.status).toBe(200);
    expect(deps.recordGrantCapture).not.toHaveBeenCalled();
    expect(deps.previewAndIngest.mock.calls[0]?.[1].userId).toBe(memberUser);
  });

  it("refuses an unauthenticated request", async () => {
    const { handlers } = harness();
    expect((await post(handlers, capture(submission, {}))).status).toBe(401);
  });
});

describe("grant management", () => {
  it("issues a one-time connection code for the member's own account", async () => {
    const { handlers, deps } = harness();
    const response = await handlers.grants.POST({
      request: new Request(`${ORIGIN}/api/capture/grants`, {
        method: "POST",
        headers: { origin: ORIGIN, cookie: "session=1" },
        body: JSON.stringify({
          retailer: "amazon",
          vendorAccountId: "VACCT-AAAA",
        }),
      }),
      params: {},
    });
    expect(response.status).toBe(201);
    const body = (await response.json()) as { connectionCode: string };
    expect(body.connectionCode.endsWith(`.${TOKEN}`)).toBe(true);
    expect(deps.insertGrant).toHaveBeenCalledWith(
      binding,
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
      params: { grantId: "00000000-0000-4000-8000-0000000000aa" },
    });
    expect(anonymous.status).toBe(401);
    expect(deps.insertGrant).not.toHaveBeenCalled();
    expect(deps.revokeMemberGrant).not.toHaveBeenCalled();
  });

  it("lists eligible accounts to a native bearer but never issues to one", async () => {
    const { handlers, deps } = harness();
    const list = await handlers.grants.GET({
      request: new Request(`${ORIGIN}/api/capture/grants`, {
        headers: { authorization: "Bearer native-session" },
      }),
      params: {},
    });
    expect(list.status).toBe(200);
    expect(deps.nativeMember).toHaveBeenCalledTimes(1);
    const issue = await handlers.grants.POST({
      request: new Request(`${ORIGIN}/api/capture/grants`, {
        method: "POST",
        headers: { authorization: "Bearer native-session" },
        body: JSON.stringify({
          retailer: "amazon",
          vendorAccountId: "VACCT-AAAA",
        }),
      }),
      params: {},
    });
    expect(issue.status).toBe(403);
    expect(deps.insertGrant).not.toHaveBeenCalled();
  });

  it("reports the extension's own grant status", async () => {
    const { handlers } = harness();
    const response = await handlers.grant.GET({
      request: new Request(`${ORIGIN}/api/capture/grant`, {
        headers: { authorization: `CubbyCapture ${TOKEN}`, origin: EXTENSION },
      }),
      params: {},
    });
    expect(await response.json()).toMatchObject({
      status: "active",
      retailer: "amazon",
    });
  });
});
