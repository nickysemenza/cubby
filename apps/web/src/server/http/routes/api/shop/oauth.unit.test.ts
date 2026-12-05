import { fromPartial } from "@total-typescript/shoehorn";
import { beforeEach, expect, it, vi } from "vitest";

import type { memberShopAccount } from "~/server/domains/shop/operations/member-account";
import type { authenticate, Principal } from "~/server/http/authenticate";

import { oauthHandler } from "./oauth.impl";

const ports = {
  authenticate: vi.fn<typeof authenticate>(),
  account: vi.fn<typeof memberShopAccount>(),
};
const startHandlers = oauthHandler(true, ports);
const callbackHandlers = oauthHandler(false, ports);
const origin = "https://household.example";
const finish = vi.fn();
beforeEach(() => {
  vi.clearAllMocks();
  ports.authenticate.mockResolvedValue(
    fromPartial<Principal>({
      responseHeaders: new Headers({ "x-auth-test": "refreshed" }),
      context: {},
    }),
  );
  ports.account.mockResolvedValue(
    fromPartial<Awaited<ReturnType<typeof memberShopAccount>>>({
      startCimd: async () =>
        "https://accounts.shop.app/oauth/authorize?state=example-state",
      finishCimd: finish,
    }),
  );
});
const request = (path: string, cookie?: string) => ({
  params: {},
  request: new Request(origin + path, {
    headers: cookie ? { Cookie: cookie } : {},
  }),
});
it("authenticates both browser routes before accessing the member object", async () => {
  ports.authenticate.mockResolvedValue({
    code: "UNAUTHORIZED",
    message: "Sign in",
    status: 401,
  });
  expect(
    (await startHandlers.GET(request("/api/shop/oauth/start"))).status,
  ).toBe(401);
  expect(
    (await callbackHandlers.GET(request("/api/shop/oauth/callback"))).status,
  ).toBe(401);
  expect(ports.account).not.toHaveBeenCalled();
});
it("binds the callback to the starting browser and clears the cookie after exchange", async () => {
  const start = await startHandlers.GET(request("/api/shop/oauth/start"));
  expect(start.status).toBe(302);
  expect(start.headers.get("location")).toMatch(
    /^https:\/\/accounts\.shop\.app\//u,
  );
  expect(start.headers.get("set-cookie")).toContain("HttpOnly");
  expect(start.headers.get("cache-control")).toContain("no-store");
  const path = "/api/shop/oauth/callback?code=example&state=example-state";
  expect((await callbackHandlers.GET(request(path))).status).toBe(400);
  expect(finish).not.toHaveBeenCalled();
  const result = await callbackHandlers.GET(
    request(path, "shop_oauth_state=example-state"),
  );
  expect(result.status).toBe(302);
  expect(result.headers.get("location")).toMatch(/\/settings#shop$/u);
  expect(result.headers.get("set-cookie")).toContain("Max-Age=0");
  expect(result.headers.get("x-auth-test")).toBe("refreshed");
  expect(finish).toHaveBeenCalledWith("example-state", "example");
});
