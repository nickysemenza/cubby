import { fromPartial } from "@total-typescript/shoehorn";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import { withCfEnv } from "~/server/cf-env";
import { withInvocationDb } from "~/server/db";
import { getAuth } from "~/server/http/auth";

import { adoptLegacySession } from "./legacy-session";

const ctx = withTestDb();

const oldSecret = "synthetic-retired-secret-for-session-rotation-1";
const newSecret = "synthetic-current-secret-for-session-rotation-2";
const base = {
  NODE_ENV: "production",
  ALLOW_SIGNUP: "true",
  E2E_AUTH_TEST_MODE: "true",
  APP_ORIGIN: "https://fixture.example",
};
const before = fromPartial<Env>({ ...base, BETTER_AUTH_SECRET: oldSecret });
const after = fromPartial<Env>({
  ...base,
  BETTER_AUTH_SECRET: newSecret,
  BETTER_AUTH_LEGACY_SECRET: oldSecret,
});

const call = (path: string, init?: RequestInit) =>
  new Request(`https://fixture.example/api/auth${path}`, init);
const inWorker = <T>(env: Env, run: () => Promise<T>) =>
  withInvocationDb(ctx.databaseUrl, () => withCfEnv(env, run));
const handle = (env: Env, request: Request) =>
  inWorker(env, () => getAuth().handler(request));
const sessionEmail = async (env: Env, request: Request) => {
  const response = await handle(env, request);
  const body: { user?: { email: string } } | null = await response.json();
  return body?.user?.email ?? null;
};

it("keeps browser and native sessions and the OAuth key across a secret rotation", async () => {
  const email = "rotation@fixture.example";
  const signedUp = await handle(
    before,
    call("/sign-up/email", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://fixture.example",
      },
      body: JSON.stringify({
        email,
        password: "synthetic-password",
        name: "Synthetic Member",
      }),
    }),
  );
  expect(signedUp.status).toBe(200);
  const cookie = signedUp.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  const bearer = signedUp.headers.get("set-auth-token");
  expect(bearer).toBeTruthy();

  const keys = await (await handle(before, call("/jwks"))).json();

  const credentials: HeadersInit[] = [
    { cookie },
    { authorization: `Bearer ${bearer}` },
  ];
  for (const headers of credentials) {
    const request = () => call("/get-session", { headers });
    expect(await sessionEmail(before, request())).toBe(email);
    expect(await sessionEmail(after, request())).toBeNull();
    expect(
      await sessionEmail(after, adoptLegacySession(request(), after)),
    ).toBe(email);
  }

  // The key made under the retired secret still decrypts, so it still signs.
  const token = await inWorker(after, () =>
    getAuth().api.signJWT({ body: { payload: { sub: "synthetic" } } }),
  );
  expect(token.token).toBeTruthy();
  expect(await (await handle(after, call("/jwks"))).json()).toEqual(keys);
});

it("leaves a forged session alone", () => {
  const forged = call("/get-session", {
    headers: {
      cookie: "__Secure-better-auth.session_token=stolen.c2lnbmF0dXJl",
      authorization: "Bearer stolen.c2lnbmF0dXJl",
    },
  });
  expect(adoptLegacySession(forged, after)).toBe(forged);
});
