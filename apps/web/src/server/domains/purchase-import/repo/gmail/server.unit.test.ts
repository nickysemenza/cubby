import { describe, expect, it, vi } from "vite-plus/test";

import {
  createGmailAccessTokenResolver,
  GmailAuthorizationError,
  type GmailAccountTokenRecord,
} from "./tokens";

const NOW = new Date("2026-09-19T12:00:00.000Z");

const account = (
  patch: Partial<GmailAccountTokenRecord> = {},
): GmailAccountTokenRecord => ({
  id: "account-placeholder",
  userId: "user-placeholder",
  providerId: "google",
  accessToken: "access-old",
  refreshToken: "refresh-placeholder",
  accessTokenExpiresAt: new Date("2026-09-19T11:00:00.000Z"),
  ...patch,
});

describe("Gmail Better Auth token boundary", () => {
  it.each([false, true])(
    "refreshes expired Google credentials with readOnly=%s",
    async (readOnly) => {
      let stored = account();
      const update = vi.fn(async (_accountId, patch) => {
        stored = {
          ...stored,
          accessToken: patch.accessToken,
          refreshToken: patch.refreshToken ?? stored.refreshToken,
          accessTokenExpiresAt: patch.accessTokenExpiresAt,
        };
        return true;
      });
      const requests: { url: string; body: string }[] = [];
      const resolve = createGmailAccessTokenResolver({
        store: {
          findGoogleAccount: async () => stored,
          updateGoogleAccount: update,
        },
        clientId: "client-placeholder",
        clientSecret: "secret-placeholder",
        tokenEndpoint: "https://oauth.test/token",
        now: () => NOW,
        readOnly,
        fetcher: async (input, init) => {
          requests.push({ url: String(input), body: String(init?.body) });
          return Response.json({
            access_token: "access-new",
            expires_in: 1800,
            refresh_token: "refresh-rotated",
          });
        },
      });

      await expect(resolve("user-placeholder")).resolves.toEqual({
        accessToken: "access-new",
        accessTokenExpiresAt: new Date("2026-09-19T12:30:00.000Z"),
      });
      expect(requests).toEqual([
        {
          url: "https://oauth.test/token",
          body: expect.stringContaining("grant_type=refresh_token"),
        },
      ]);
      expect(update.mock.calls).toEqual(
        readOnly
          ? []
          : [
              [
                "account-placeholder",
                {
                  accessToken: "access-new",
                  accessTokenExpiresAt: new Date("2026-09-19T12:30:00.000Z"),
                  refreshToken: "refresh-rotated",
                },
                "refresh-placeholder",
              ],
            ],
      );
      expect(stored.refreshToken).toBe(
        readOnly ? "refresh-placeholder" : "refresh-rotated",
      );
    },
  );

  it("reuses a fresh access token without touching the refresh endpoint", async () => {
    const fetcher = vi.fn();
    const resolve = createGmailAccessTokenResolver({
      store: {
        findGoogleAccount: async () =>
          account({
            accessToken: "access-fresh",
            accessTokenExpiresAt: new Date("2026-09-19T14:00:00.000Z"),
          }),
        updateGoogleAccount: async () => true,
      },
      clientId: "client-placeholder",
      clientSecret: "secret-placeholder",
      now: () => NOW,
      fetcher,
    });

    await expect(resolve("user-placeholder")).resolves.toMatchObject({
      accessToken: "access-fresh",
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("rejects an aborted refresh read with the abort reason, not a reconnect", async () => {
    const caller = new AbortController();
    const lapsed = new Error("Synthetic lapsed claim");
    const resolve = createGmailAccessTokenResolver({
      store: {
        findGoogleAccount: async () => account(),
        updateGoogleAccount: async () => true,
      },
      clientId: "client-placeholder",
      clientSecret: "secret-placeholder",
      now: () => NOW,
      signal: caller.signal,
      fetcher: async () =>
        new Response(
          new ReadableStream({
            start(body) {
              caller.abort(lapsed);
              body.error(new Error(lapsed.message));
            },
          }),
        ),
    });

    await expect(resolve("user-placeholder")).rejects.toBe(lapsed);
  });

  it("reports reconnect when Better Auth has no refresh token", async () => {
    const resolve = createGmailAccessTokenResolver({
      store: {
        findGoogleAccount: async () => account({ refreshToken: null }),
        updateGoogleAccount: async () => true,
      },
      clientId: "client-placeholder",
      clientSecret: "secret-placeholder",
      now: () => NOW,
    });

    await expect(resolve("user-placeholder")).rejects.toBeInstanceOf(
      GmailAuthorizationError,
    );
  });

  it("returns the winning token when the fenced write declines", async () => {
    const winner = account({
      accessToken: "access-winner",
      accessTokenExpiresAt: new Date("2026-09-19T13:00:00.000Z"),
    });
    const find = vi
      .fn<() => Promise<GmailAccountTokenRecord | null>>()
      .mockResolvedValueOnce(account())
      .mockResolvedValueOnce(winner);
    const update = vi.fn(async () => false);
    const resolve = createGmailAccessTokenResolver({
      store: { findGoogleAccount: find, updateGoogleAccount: update },
      clientId: "client-placeholder",
      clientSecret: "secret-placeholder",
      now: () => NOW,
      fetcher: async () =>
        Response.json({ access_token: "access-attempted", expires_in: 600 }),
    });

    await expect(resolve("user-placeholder")).resolves.toEqual({
      accessToken: "access-winner",
      accessTokenExpiresAt: winner.accessTokenExpiresAt,
    });
    expect(update).toHaveBeenCalledWith(
      "account-placeholder",
      expect.objectContaining({ accessToken: "access-attempted" }),
      "refresh-placeholder",
    );
  });
});
