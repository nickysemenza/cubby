import { apiKey } from "@better-auth/api-key";
import { electron } from "@better-auth/electron";
import { oauthProvider } from "@better-auth/oauth-provider";
import type { BetterAuthAdvancedOptions } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { betterAuth } from "better-auth/minimal";
import { bearer, jwt, openAPI } from "better-auth/plugins";
import { tanstackStartCookies } from "better-auth/tanstack-start";
import { and, eq } from "drizzle-orm";

import { MCP_RESOURCE, OAUTH_ISSUER, OAUTH_SCOPES } from "~/lib/auth-constants";
import {
  authorizeGoogleUserInfo,
  isGoogleIdTokenOnlyRequest,
} from "~/lib/google-auth";
import {
  GMAIL_READONLY_SCOPE,
  GOOGLE_CALENDAR_READONLY_SCOPE,
} from "~/lib/google-auth-constants";
import { drizzle } from "~/server/db";
import * as schema from "~/server/db/auth.schema";
import { forgetDoorbellSessions } from "~/server/http/doorbell-session-cache";
import { localGoogleProviderPlugin } from "~/server/http/e2e-google-provider";
import { recordSessionLookupCause } from "~/server/http/http-session-cache";
import { createWorkersCimdClientDiscovery } from "~/server/http/oauth/cimd-discovery";
import { memoizeValueInRequest } from "~/server/http/request-memo";
import {
  getAuthConfiguration,
  sameAuthConfiguration,
  type AuthConfiguration,
} from "~/server/lib/auth-configuration";
import { localGoogleProviderOrigin } from "~/server/lib/local-google-provider-origin";
import { createLogger } from "~/server/observability/log";

const betterAuthLog = createLogger("Better Auth");

const OAUTH_RESOURCE_SEED_RETRY_MESSAGE =
  "oauth-provider: could not seed `resources` at startup; retrying on first resource access.";

const BASE_URL_WARNING = "[better-auth] Base URL is not set.";

export function shouldSuppressBetterAuthLog(
  level: string,
  message: string,
  args: readonly unknown[],
): boolean {
  // Workers may initialize auth before a request-scoped database exists;
  // the OAuth provider retries this resource seed on first access. It
  // passes the original cause in args, so keep reporting connection,
  // permission, and every other seed failure.
  if (
    level === "error" &&
    message === OAUTH_RESOURCE_SEED_RETRY_MESSAGE &&
    args[0] instanceof Error &&
    args[0].message ===
      "No database instance available. On CF Workers, wrap the handler with withRequestDb()."
  ) {
    return true;
  }
  // Base URL is deliberately inferred per request (see jwt plugin comment
  // below), so this startup warning would only flood Sentry logs.
  return level === "warn" && message.startsWith(BASE_URL_WARNING);
}

const oauthResourceOptions = {
  resources: [{ identifier: MCP_RESOURCE, name: "Cubby MCP" }],
  // Concurrent cold requests may each construct a request-local Better Auth
  // instance before `$context` settles; share the resource seed mark across the
  // isolate so only one seed hits the database.
  resourceSeedScope: "process",
  enforcePerClientResources: true,
  // Claude does not send Better Auth's DCR `resources` extension, so link
  // Cubby's sole protected resource to every newly registered client.
  clientRegistrationDefaultResources: [MCP_RESOURCE],
  clientRegistrationAllowedResources: [MCP_RESOURCE],
} satisfies Partial<Parameters<typeof oauthProvider>[0]>;

async function getAuthorizedGoogleUserInfo(
  tokens: Parameters<typeof authorizeGoogleUserInfo>[0],
  clientId: string,
  verifier?: Parameters<typeof authorizeGoogleUserInfo>[4],
) {
  return authorizeGoogleUserInfo(
    tokens,
    clientId,
    async (accountId) => {
      const [existingAccount] = await drizzle
        .select({
          id: schema.account.id,
          refreshToken: schema.account.refreshToken,
          scope: schema.account.scope,
        })
        .from(schema.account)
        .where(
          and(
            eq(schema.account.providerId, "google"),
            eq(schema.account.accountId, accountId),
          ),
        )
        .limit(1);
      return existingAccount
        ? {
            id: existingAccount.id,
            hasRefreshToken: Boolean(existingAccount.refreshToken),
            scopes: existingAccount.scope?.split(",") ?? [],
          }
        : null;
    },
    async (id, scopes) => {
      // Better Auth intentionally omits scopes from returning social sign-in
      // updates, so persist Google's fresh authoritative grant here.
      await drizzle
        .update(schema.account)
        .set({ scope: scopes.join(",") })
        .where(eq(schema.account.id, id));
    },
    verifier,
  );
}

function createAuth(env: AuthConfiguration) {
  const isDev = env.NODE_ENV !== "production";
  const googleProviderOrigin = localGoogleProviderOrigin(
    env.E2E_AUTH_TEST_MODE,
    env.E2E_GOOGLE_PROVIDER_URL,
  );
  const advancedOptions: BetterAuthAdvancedOptions = {};
  // E2E only: the production Worker artifact otherwise emits Secure cookies,
  // which Playwright's Linux WebKit rejects over the harness's localhost HTTP.
  if (env.INSECURE_AUTH_COOKIES === "true") {
    advancedOptions.useSecureCookies = false;
  }
  // Workers supplies the real address in this header; local dev has no CF proxy
  // and keeps Better Auth's default resolution.
  if (!isDev) {
    advancedOptions.ipAddress = { ipAddressHeaders: ["cf-connecting-ip"] };
  }

  return betterAuth({
    secret: env.BETTER_AUTH_SECRET,
    logger: {
      log(level, message, ...args) {
        if (shouldSuppressBetterAuthLog(level, message, args)) return;
        if (level === "error") recordSessionLookupCause(message, args);
        const write =
          level === "error"
            ? betterAuthLog.error
            : level === "warn"
              ? betterAuthLog.warn
              : betterAuthLog.info;
        write(message, { args });
      },
    },
    database: drizzleAdapter(drizzle, {
      provider: "pg",
      schema,
    }),
    // Doorbell upgrades admit a verified session token from a cache; a
    // deleted session or user must stop admitting at once.
    databaseHooks: {
      session: {
        delete: {
          after: async (session) => {
            await forgetDoorbellSessions({ sessionId: session.id });
          },
        },
      },
      user: {
        delete: {
          after: async (user) => {
            await forgetDoorbellSessions({ userId: user.id });
          },
        },
      },
    },
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: false,
      // Personal instance: signup closed. Set ALLOW_SIGNUP=true temporarily to
      // open it (e.g. adding a second account), then unset.
      disableSignUp: env.ALLOW_SIGNUP !== "true",
    },
    account: {
      accountLinking: {
        trustedProviders: ["google"],
        // Google verifies the address in getGoogleUserInfo. The two existing
        // household users predate local email verification, so that verified
        // provider address is the ownership proof for the initial link.
        requireLocalEmailVerified: false,
      },
    },
    hooks: {
      before: createAuthMiddleware(async (context) => {
        if (isGoogleIdTokenOnlyRequest(context.path, context.body)) {
          throw new APIError("BAD_REQUEST", {
            code: "GOOGLE_AUTHORIZATION_CODE_REQUIRED",
            message: "Google sign-in requires the full authorization flow.",
          });
        }
      }),
    },
    // The E2E harness intentionally runs the production Worker artifact, where
    // Better Auth otherwise applies its process-local request limit to every
    // browser context as one local client. Production retains rate limiting;
    // disposable acceptance and the guarded loopback dev profile disable it.
    rateLimit: {
      // Sequential fixture packs and simulator login share the synthetic account.
      enabled:
        env.E2E_AUTH_TEST_MODE !== "true" &&
        !(
          env.NODE_ENV === "development" &&
          env.BETTER_AUTH_URL?.startsWith("http://localhost:")
        ),
    },
    session: {
      // Read session validity from a short-lived signed cookie instead of hitting
      // the DB on every getSession. Removes the serialized session+user lookups
      // that prefix every authenticated request. Works on CF Workers — it's just
      // a signed cookie, no KV/DB. Trade-off: session/user data (e.g. profile
      // edits, revocation) can be up to maxAge stale; pass ?disableCookieCache to
      // force a fresh read where freshness matters.
      cookieCache: {
        enabled: true,
        maxAge: 5 * 60, // 5 minutes
        strategy: "compact",
        refreshCache: false,
      },
      // Disable the "session must be fresh" gate on sensitive endpoints
      // (list-sessions, change-password, delete-user). better-auth defaults it to
      // 24h and compares against the session's *createdAt*, which a refresh never
      // moves — so with 7-day sessions the account page's session list 403s
      // (SESSION_NOT_FRESH) six days out of seven. The protection it buys is
      // re-authentication before those operations. We prioritize keeping
      // session management available throughout the signed-in session.
      freshAge: 0,
    },
    // The jwt plugin registers `GET /token` (mints a JWT for the current cookie
    // session). The OAuth token endpoint is `/oauth2/token`; nothing needs the
    // session-JWT one, so don't expose it.
    disabledPaths: ["/token"],
    plugins: [
      ...(googleProviderOrigin
        ? [
            localGoogleProviderPlugin(
              googleProviderOrigin,
              (tokens, verifier) =>
                getAuthorizedGoogleUserInfo(
                  tokens,
                  env.GOOGLE_CLIENT_ID!,
                  verifier,
                ),
            ),
          ]
        : []),
      apiKey({
        configId: "http-api",
        references: "user",
        defaultPrefix: "cubby_",
        enableSessionForAPIKeys: false,
        rateLimit: { enabled: false },
      }),
      // Signs OAuth access tokens (and publishes JWKS at /api/auth/jwks) so
      // /api/mcp can verify them locally without a round trip to the DB.
      //
      // `issuer` must be set explicitly: oauthProvider derives its issuer path at
      // plugin-init time, before any request exists, and this repo leaves the
      // top-level `baseURL` unset (it's inferred per request). Without this the
      // provider does `new URL("")` during init and every auth request 500s.
      // Pinning it here also makes the `iss` claim deterministic — which is what
      // server/mcp/auth.ts verifies against.
      jwt({ disableSettingJwtHeader: true, jwt: { issuer: OAUTH_ISSUER } }),
      // OAuth 2.1 authorization server. This is how Claude connects to the MCP
      // endpoint — claude.ai custom connectors and Claude Code both do RFC 7591
      // dynamic client registration + PKCE against it. Unauthenticated
      // registration is required because neither can be given a client_id ahead
      // of time; registering is harmless on its own, since a token still requires
      // an interactive login + consent from the (single) account owner.
      // Startup can precede request-scoped database access. The provider leaves a
      // failed seed retryable and seeds configured resources on first lookup.
      oauthProvider({
        loginPage: "/auth/sign-in",
        consentPage: "/oauth/consent",
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        scopes: OAUTH_SCOPES,
        extensions: [{ clientDiscovery: createWorkersCimdClientDiscovery() }],
        ...oauthResourceOptions,
      }),
      // Scalar reference for the auth surface. Dev-only UI: the JSON schema
      // endpoint (/api/auth/open-api/generate-schema) stays available in both.
      openAPI(isDev ? {} : { disableDefaultReference: true }),
      electron({ clientID: "cubby-native" }),
      // Native clients (the Swift app) cannot hold ambient cookies. After a
      // sign-in the plugin echoes the session cookie's value in a
      // `set-auth-token` response header; the client then sends it back as
      // `Authorization: Bearer <token>` and the plugin injects it as the session
      // cookie before any `getSession` runs, so every existing call site accepts
      // it unchanged. `requireSignature` accepts only the signed `token.sig` form
      // the server itself hands out, so a raw session token from the DB cannot be
      // replayed as a bearer credential. Only the session-token cookie is
      // injected. Native API clients also replay the signed session-data cache;
      // the HTTP boundary binds that cache to the supplied bearer identity.
      bearer({ requireSignature: true }),
      tanstackStartCookies(), // Must be last
    ],
    advanced: advancedOptions,
    // In dev, trust any localhost/127.0.0.1 origin regardless of port so worktree
    // dev servers (which run on auto-assigned ports — see docs/development.md "Worktrees") can
    // perform auth POSTs. The session cookie itself isn't port-scoped (RFC 6265) and
    // lives in the shared DB, so an existing login already carries across ports; this
    // only unblocks origin validation. Local previews also trust their explicit origin.
    //
    // In prod, trust only the mobile scheme. The custom domain is trusted
    // automatically as the baseURL.
    trustedOrigins: isDev
      ? (request) => {
          const base = [
            "cubby-mobile://",
            ...(env.CUBBY_DEV_PREVIEW_ORIGIN
              ? [env.CUBBY_DEV_PREVIEW_ORIGIN]
              : []),
            "http://localhost:3000",
            "http://127.0.0.1:3000",
          ];
          const origin = request?.headers.get("origin"); // undefined on init/auth.api
          const isLocal =
            origin &&
            /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
          return isLocal ? [...base, origin] : base;
        }
      : ["cubby-mobile://"],
    socialProviders:
      env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
        ? {
            google: {
              clientId: env.GOOGLE_CLIENT_ID,
              clientSecret: env.GOOGLE_CLIENT_SECRET,
              accessType: "offline",
              prompt: "consent",
              scope: [GMAIL_READONLY_SCOPE, GOOGLE_CALENDAR_READONLY_SCOPE],
              disableSignUp: true,
              getUserInfo: (tokens) =>
                getAuthorizedGoogleUserInfo(tokens, env.GOOGLE_CLIENT_ID!),
            },
          }
        : {},
  });
}

let activeConfiguration: AuthConfiguration | undefined;
let activeGeneration = 0;
let cached:
  | {
      generation: number;
      configuration: AuthConfiguration;
      auth: ReturnType<typeof createAuth>;
    }
  | undefined;

/** Cache configuration only; request/DB/execution state remains invocation-local.
 * A bindings-only deployment may reuse this isolate, so module initialization is
 * not a configuration lifetime boundary. Never share an unsettled Better Auth
 * instance across requests: on Workers (`handle_cross_request_promise_resolution`),
 * awaiting a pending `$context` promise created by an earlier request fails if
 * that request ends before `$context` settles. Promote to the isolate cache only
 * after `$context` fulfills for the current configuration generation. */
export function getAuth() {
  const configuration = getAuthConfiguration();
  if (
    !activeConfiguration ||
    !sameAuthConfiguration(activeConfiguration, configuration)
  ) {
    activeConfiguration = configuration;
    activeGeneration++;
    cached = undefined;
  }
  if (cached && cached.generation === activeGeneration) {
    return cached.auth;
  }
  const generation = activeGeneration;
  return memoizeValueInRequest(`better-auth:${generation}`, () => {
    const auth = createAuth(configuration);
    void auth.$context.then(
      () => {
        if (generation === activeGeneration && !cached) {
          cached = { generation, configuration, auth };
        }
      },
      () => {
        // SILENT: failed initialization stays uncached so the next request retries.
      },
    );
    return auth;
  });
}
