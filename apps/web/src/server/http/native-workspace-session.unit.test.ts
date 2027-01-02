import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it, vi } from "vite-plus/test";

import type { getAuth } from "~/server/http/auth";
import type { authenticate } from "~/server/http/authenticate";

import { nativeWorkspaceSession } from "./native-workspace-session";

function makePorts() {
  const authenticatePort = vi.fn(async () =>
    fromPartial<Awaited<ReturnType<typeof authenticate>>>({
      session: { expiresAt: new Date(Date.now() + 60_000) },
    }),
  ) as unknown as typeof authenticate;
  const getAuthPort = vi.fn(() =>
    fromPartial<ReturnType<typeof getAuth>>({
      $context: Promise.resolve({
        authCookies: {
          sessionToken: {
            name: "better-auth.session_token",
            attributes: {
              path: "/",
              sameSite: "lax",
              secure: true,
            },
          },
        },
      }),
    }),
  ) as unknown as typeof getAuth;
  return { authenticate: authenticatePort, getAuth: getAuthPort };
}

describe("nativeWorkspaceSession", () => {
  it("accepts case-insensitive bearer with flexible whitespace and avoids double-encoding percent-encoded tokens", async () => {
    const rawSigned = "tok123.sig+part/abc=";
    const encodedOnce = encodeURIComponent(rawSigned);
    const request = new Request("https://cubby.example/api/native-workspace", {
      headers: {
        authorization: `bearer   ${encodedOnce}  `,
      },
    });

    const response = await nativeWorkspaceSession(request, makePorts());

    expect(response.status).toBe(204);
    const setCookie = response.headers.get("set-cookie");
    expect(setCookie).toContain(`better-auth.session_token=${encodedOnce};`);
    expect(setCookie).not.toContain("%25");
  });

  it("rejects malformed percent-encoding in the bearer token with 401", async () => {
    const request = new Request("https://cubby.example/api/native-workspace", {
      headers: {
        authorization: "Bearer %E0%A4%A",
      },
    });

    const response = await nativeWorkspaceSession(request, makePorts());

    expect(response.status).toBe(401);
  });
});
