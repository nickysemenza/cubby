import { createHash } from "node:crypto";

import { fromPartial } from "@total-typescript/shoehorn";
import { afterEach, expect, it, vi } from "vitest";

import { DEVICE_CLIENT, SHOP_RESOURCE } from "../policy/oauth";
import type { ShopAccount, ShopAccountStore } from "../repo/account-store";
import { ShopOAuthSession } from "./oauth";

const origin = "https://member.example";
const token = (overrides: Record<string, unknown> = {}) =>
  Response.json({
    access_token: "example-access",
    refresh_token: "example-refresh",
    token_type: "Bearer",
    expires_in: 3600,
    ...overrides,
  });
function harness(upstream: typeof fetch) {
  let value: ShopAccount = { credential: null, issue: null, pending: null };
  let retryUntil = 0;
  const store = fromPartial<ShopAccountStore>({
    read: async () => structuredClone(value),
    save: async (next: ShopAccount) => {
      value = structuredClone(next);
    },
    retryAfterMs: async () => Math.max(0, retryUntil - Date.now()),
    limit: async (ms: number) => {
      retryUntil = Math.max(retryUntil, Date.now() + ms);
      return retryUntil - Date.now();
    },
  });
  return new ShopOAuthSession(store, upstream);
}
afterEach(() => vi.useRealTimers());

it("binds the code exchange to a single-use challenge, state and redirect", async () => {
  const upstream = vi.fn<typeof fetch>(async () => token());
  const session = harness(upstream);
  const url = new URL(await session.startCimd(origin));
  const params = url.searchParams;
  expect(url.origin + url.pathname).toBe(
    "https://accounts.shop.app/oauth/authorize",
  );
  expect(Object.fromEntries(params)).toMatchObject({
    resource: SHOP_RESOURCE,
    scope: "personal_agent",
    code_challenge_method: "S256",
    client_id: origin + "/.well-known/shop-client.json",
  });
  await expect(session.finishCimd("wrong", "code")).rejects.toThrow("expired");
  expect(upstream).not.toHaveBeenCalled();
  const state = params.get("state")!;
  expect(await session.finishCimd(state, "example-code")).toMatchObject({
    connected: true,
    authMode: "cimd",
  });
  const fields = new URLSearchParams(String(upstream.mock.calls[0]?.[1]?.body));
  expect(Object.fromEntries(fields)).toMatchObject({
    grant_type: "authorization_code",
    client_id: params.get("client_id"),
    redirect_uri: origin + "/api/shop/oauth/callback",
    code: "example-code",
  });
  expect(
    createHash("sha256")
      .update(fields.get("code_verifier")!)
      .digest("base64url"),
  ).toBe(params.get("code_challenge"));
  await expect(session.finishCimd(state, "code")).rejects.toThrow("expired");
  expect(upstream).toHaveBeenCalledOnce();
});
it("honors device poll intervals and slow_down, rotates once, and disconnects a rejected registration", async () => {
  vi.useFakeTimers();
  const replies = [
    Response.json({
      device_code: "secret-device",
      user_code: "ABCD",
      verification_uri: "https://shop.example/activate",
      interval: 2,
      expires_in: 900,
    }),
    Response.json({ error: "authorization_pending" }, { status: 400 }),
    Response.json({ error: "slow_down" }, { status: 400 }),
    token({ expires_in: 1 }),
    token({ access_token: "rotated", refresh_token: "rotated-refresh" }),
    Response.json({ error: "invalid_client" }, { status: 400 }),
  ];
  const upstream = vi.fn<typeof fetch>(async () => replies.shift()!);
  const session = harness(upstream);
  const start = await session.startDevice();
  expect(JSON.stringify(start)).not.toContain("secret-device");
  expect(start.device).toMatchObject({
    userCode: "ABCD",
    verificationUrl: "https://shop.example/activate",
  });
  expect(
    Object.fromEntries(
      new URLSearchParams(String(upstream.mock.calls[0]?.[1]?.body)),
    ),
  ).toMatchObject({
    client_id: DEVICE_CLIENT,
    scope: "personal_agent",
    resource: SHOP_RESOURCE,
  });
  await session.pollDevice();
  expect(upstream).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(2000);
  await session.pollDevice();
  await vi.advanceTimersByTimeAsync(2000);
  expect((await session.pollDevice()).device?.nextPollAt).toBe(
    Date.now() + 7000,
  );
  await vi.advanceTimersByTimeAsync(7000);
  expect(await session.pollDevice()).toMatchObject({
    connected: true,
    authMode: "device",
    device: null,
  });
  expect(
    await Promise.all([session.accessToken(), session.accessToken()]),
  ).toEqual(["rotated", "rotated"]);
  await vi.advanceTimersByTimeAsync(3600_000);
  await expect(session.accessToken()).rejects.toThrow("invalid_client");
  expect(String(upstream.mock.calls.at(-1)?.[1]?.body)).toContain(
    "refresh_token=rotated-refresh",
  );
  expect(await session.status()).toMatchObject({
    connected: false,
    issue: expect.stringContaining("Connect again"),
  });
  await expect(session.accessToken()).rejects.toThrow("Connect again");
  expect(upstream).toHaveBeenCalledTimes(6);
});
it("backs off after a transient refresh without clearing the saved token", async () => {
  vi.useFakeTimers();
  const upstream = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(token({ expires_in: 1 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(token());
  const session = harness(upstream);
  const state = new URL(await session.startCimd(origin)).searchParams.get(
    "state",
  )!;
  await session.finishCimd(state, "code");
  await expect(session.accessToken()).rejects.toThrow("503");
  await expect(session.accessToken()).rejects.toThrow(
    "temporarily unavailable",
  );
  expect(upstream).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(2000);
  expect(await session.accessToken()).toBe("example-access");
});
it("keeps device sign-in pending and records backoff on HTTP 429", async () => {
  vi.useFakeTimers();
  const replies = [
    Response.json({
      device_code: "secret-device",
      user_code: "WXYZ",
      verification_uri: "https://shop.example/activate",
      interval: 2,
      expires_in: 900,
    }),
    new Response("Too Many Requests", {
      status: 429,
      headers: { "Retry-After": "12" },
    }),
    token(),
  ];
  const upstream = vi.fn<typeof fetch>(async () => replies.shift()!);
  const session = harness(upstream);
  await session.startDevice();
  await vi.advanceTimersByTimeAsync(2000);
  const limited = await session.pollDevice();
  expect(limited.connected).toBe(false);
  expect(limited.issue).toBeNull();
  expect(limited.device?.userCode).toBe("WXYZ");
  expect(limited.retryAfterMs).toBe(12_000);
  expect(limited.device?.nextPollAt).toBe(Date.now() + 12_000);
  await vi.advanceTimersByTimeAsync(12_000);
  expect(await session.pollDevice()).toMatchObject({
    connected: true,
    authMode: "device",
    device: null,
  });
});
