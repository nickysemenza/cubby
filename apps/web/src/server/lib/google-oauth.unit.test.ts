import { describe, expect, it, vi } from "vite-plus/test";

import {
  createGoogleAccessTokenResolver,
  GoogleOAuthAuthorizationError,
  type GoogleOAuthAccount,
} from "./google-oauth";

const NOW = new Date("2026-12-14T12:00:00.000Z");
const CALENDAR = "https://www.googleapis.com/auth/calendar.readonly";

const account = (
  patch: Partial<GoogleOAuthAccount> = {},
): GoogleOAuthAccount => ({
  id: "account-two",
  userId: "user-placeholder",
  providerId: "google",
  googleAccountId: "google-sub-placeholder",
  accessToken: "access-old",
  refreshToken: "refresh-placeholder",
  accessTokenExpiresAt: new Date("2026-12-14T11:00:00.000Z"),
  scopes: [CALENDAR],
  ...patch,
});

const refreshed = (body: Record<string, unknown>) => async () =>
  Response.json(body);

describe("shared Google OAuth token resolver", () => {
  it("reads and writes only the exact account id and keeps an omitted refresh token", async () => {
    const find = vi.fn(async () => account());
    const write = vi.fn(async () => true);
    const resolve = createGoogleAccessTokenResolver({
      store: { find, write },
      clientId: "client-placeholder",
      clientSecret: "secret-placeholder",
      now: () => NOW,
      fetcher: refreshed({ access_token: "access-new", expires_in: 600 }),
    });

    await expect(resolve("account-two")).resolves.toEqual({
      accessToken: "access-new",
      accessTokenExpiresAt: new Date("2026-12-14T12:10:00.000Z"),
    });
    expect(find).toHaveBeenCalledWith("account-two");
    expect(write).toHaveBeenCalledWith(
      "account-two",
      {
        accessToken: "access-new",
        accessTokenExpiresAt: new Date("2026-12-14T12:10:00.000Z"),
      },
      "refresh-placeholder",
    );
  });

  it("refreshes a reconnect's new credentials when the fence declines a stale write", async () => {
    const reconnected = account({ refreshToken: "refresh-reconnected" });
    const find = vi
      .fn<(id: string) => Promise<GoogleOAuthAccount | null>>()
      .mockResolvedValueOnce(account())
      .mockResolvedValue(reconnected);
    const write = vi
      .fn<
        (
          id: string,
          patch: unknown,
          usedRefreshToken: string,
        ) => Promise<boolean>
      >()
      .mockImplementation(
        async (_id, _patch, used) => used === "refresh-reconnected",
      );
    const bodies: string[] = [];
    const resolve = createGoogleAccessTokenResolver({
      store: { find, write },
      clientId: "client-placeholder",
      clientSecret: "secret-placeholder",
      now: () => NOW,
      fetcher: async (_input, init) => {
        const body = String(init?.body);
        bodies.push(body);
        return Response.json({
          access_token: body.includes("refresh-reconnected")
            ? "access-reconnected"
            : "access-stale",
          expires_in: 600,
        });
      },
    });

    await expect(resolve("account-two")).resolves.toMatchObject({
      accessToken: "access-reconnected",
    });
    expect(find).toHaveBeenCalledWith("account-two");
    expect(find).not.toHaveBeenCalledWith(
      expect.not.stringMatching(/^account-two$/),
    );
    expect(write.mock.calls.map(([id, , used]) => [id, used])).toEqual([
      ["account-two", "refresh-placeholder"],
      ["account-two", "refresh-reconnected"],
    ]);
    expect(bodies).toHaveLength(2);
  });

  it("returns the newer stored token when a concurrent refresh won the fence", async () => {
    const newer = account({
      accessToken: "access-concurrent",
      accessTokenExpiresAt: new Date("2026-12-14T13:00:00.000Z"),
    });
    const find = vi
      .fn<(id: string) => Promise<GoogleOAuthAccount | null>>()
      .mockResolvedValueOnce(account())
      .mockResolvedValueOnce(newer);
    const resolve = createGoogleAccessTokenResolver({
      store: { find, write: async () => false },
      clientId: "client-placeholder",
      clientSecret: "secret-placeholder",
      now: () => NOW,
      fetcher: refreshed({ access_token: "access-new", expires_in: 600 }),
    });

    await expect(resolve("account-two")).resolves.toEqual({
      accessToken: "access-concurrent",
      accessTokenExpiresAt: newer.accessTokenExpiresAt,
    });
  });

  it("refuses an account that has not granted a required scope", async () => {
    const fetcher = vi.fn();
    const resolve = createGoogleAccessTokenResolver({
      store: {
        find: async () => account({ scopes: [] }),
        write: async () => true,
      },
      clientId: "client-placeholder",
      clientSecret: "secret-placeholder",
      requiredScopes: [CALENDAR],
      now: () => NOW,
      fetcher,
    });

    await expect(resolve("account-two")).rejects.toBeInstanceOf(
      GoogleOAuthAuthorizationError,
    );
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("raises the caller's own error for a refused refresh", async () => {
    class SyntheticCalendarError extends Error {}
    const resolve = createGoogleAccessTokenResolver({
      store: { find: async () => account(), write: async () => true },
      clientId: "client-placeholder",
      clientSecret: "secret-placeholder",
      now: () => NOW,
      authorizationError: (message) => new SyntheticCalendarError(message),
      fetcher: async () =>
        Response.json({ error: "invalid_grant" }, { status: 400 }),
    });

    await expect(resolve("account-two")).rejects.toBeInstanceOf(
      SyntheticCalendarError,
    );
  });

  it("fails closed when successive writes keep losing the refresh fence", async () => {
    const find = vi
      .fn<(id: string) => Promise<GoogleOAuthAccount | null>>()
      .mockResolvedValueOnce(account({ refreshToken: "refresh-1" }))
      .mockResolvedValueOnce(account({ refreshToken: "refresh-2" }))
      .mockResolvedValueOnce(account({ refreshToken: "refresh-3" }));
    const resolve = createGoogleAccessTokenResolver({
      store: { find, write: async () => false },
      clientId: "client-placeholder",
      clientSecret: "secret-placeholder",
      now: () => NOW,
      fetcher: refreshed({ access_token: "access-stale", expires_in: 600 }),
    });

    await expect(resolve("account-two")).rejects.toBeInstanceOf(
      GoogleOAuthAuthorizationError,
    );
  });
});
