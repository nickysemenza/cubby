import { and, eq, isNull, lt, or } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { account } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";

/**
 * Provider-independent Google OAuth token handling for Better Auth `account`
 * rows. Gmail and Google Calendar share one Google connection, so both refresh
 * through here; each caller supplies its own authorization error so failures
 * stay scoped to the product that hit them.
 */

const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const DEFAULT_REFRESH_SKEW_MS = 60_000;
const GOOGLE_TOKEN_REQUEST_TIMEOUT_MS = 60_000;

type GoogleOAuthFetcher = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

/** The token columns of one stored Google account. */
type GoogleOAuthTokenRecord = {
  accessToken: string | null;
  refreshToken: string | null;
  accessTokenExpiresAt: Date | null;
};

/** A refresh result. `refreshToken` is present only when Google rotated it. */
export type GoogleOAuthTokenPatch = {
  accessToken: string;
  accessTokenExpiresAt: Date;
  refreshToken?: string;
};

export type GoogleAccessToken = {
  accessToken: string;
  accessTokenExpiresAt: Date | null;
};

/** @public One Better Auth Google account row, addressed by its exact `account.id`. */
export type GoogleOAuthAccount = GoogleOAuthTokenRecord & {
  id: string;
  userId: string;
  providerId: string;
  /** Google's subject id (`account.account_id`). */
  googleAccountId: string;
  scopes: string[];
};

/** @public The default refresh failure for callers without their own error. */
export class GoogleOAuthAuthorizationError extends Error {
  readonly code = "google_authorization_required";

  constructor(message: string) {
    super(message);
    this.name = "GoogleOAuthAuthorizationError";
  }
}

export type GoogleOAuthRefreshOptions = {
  clientId: string;
  clientSecret: string;
  tokenEndpoint?: string;
  fetcher?: GoogleOAuthFetcher;
  now?: () => Date;
  refreshSkewMs?: number;
  /** Aborts the token refresh, such as once the caller's claim lapses. */
  signal?: AbortSignal;
  /** Product name used in reconnect messages, such as "Gmail". */
  product?: string;
  /** Builds the caller's own authorization error. */
  authorizationError?: (message: string) => Error;
};

/** One token request's signal: its timeout, and the caller's when given. */
const googleOAuthRequestSignal = (signal?: AbortSignal): AbortSignal => {
  const timeout = AbortSignal.timeout(GOOGLE_TOKEN_REQUEST_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
};

const googleRefreshResponse = z.object({
  access_token: z.string().optional(),
  expires_in: z.number().finite().optional(),
  refresh_token: z.string().optional(),
  error: z.string().optional(),
  error_description: z.string().optional(),
});
type GoogleRefreshResponse = z.infer<typeof googleRefreshResponse>;

const isUsableToken = (value: unknown): value is string =>
  z.string().min(1).safeParse(value).success;

const parseGoogleScopes = (scope: string | null | undefined) =>
  (scope ?? "")
    .split(/[,\s]+/)
    .map((value) => value.trim())
    .filter(Boolean);

const isFreshGoogleAccessToken = (
  record: GoogleOAuthTokenRecord,
  now: Date,
  refreshSkewMs = DEFAULT_REFRESH_SKEW_MS,
): record is GoogleOAuthTokenRecord & {
  accessToken: string;
  accessTokenExpiresAt: Date;
} =>
  isUsableToken(record.accessToken) &&
  record.accessTokenExpiresAt !== null &&
  record.accessTokenExpiresAt.getTime() > now.getTime() + refreshSkewMs;

const authorizationErrorFor = (options: GoogleOAuthRefreshOptions) =>
  options.authorizationError ??
  ((message: string) => new GoogleOAuthAuthorizationError(message));

const parseRefreshResponse = async (
  response: Response,
  signal: AbortSignal,
  options: GoogleOAuthRefreshOptions,
): Promise<GoogleRefreshResponse> => {
  let body: GoogleRefreshResponse = {};
  try {
    body = googleRefreshResponse.parse(await response.json());
  } catch {
    // An aborted body read is a timeout or lost claim, not a refusal.
    signal.throwIfAborted();
    // SILENT: an unparseable body leaves `body` at its `{}` default; the
    // `!response.ok` branch below already falls back to `HTTP ${status}`
    // when none of `body`'s fields are usable.
  }
  if (!response.ok) {
    const detail = isUsableToken(body.error_description)
      ? body.error_description
      : isUsableToken(body.error)
        ? body.error
        : `HTTP ${response.status}`;
    throw authorizationErrorFor(options)(
      `${options.product ?? "Google"} token refresh failed: ${detail}`,
    );
  }
  return body;
};

/**
 * Returns the stored access token while fresh; otherwise refreshes it and
 * returns the patch to persist. A refresh that omits `refresh_token` keeps the
 * stored one: the patch then carries no `refreshToken`.
 */
async function resolveGoogleAccessToken(
  record: GoogleOAuthTokenRecord,
  options: GoogleOAuthRefreshOptions,
): Promise<{ token: GoogleAccessToken; patch: GoogleOAuthTokenPatch | null }> {
  const now = (options.now ?? (() => new Date()))();
  const refreshSkewMs = options.refreshSkewMs ?? DEFAULT_REFRESH_SKEW_MS;
  if (isFreshGoogleAccessToken(record, now, refreshSkewMs)) {
    return {
      token: {
        accessToken: record.accessToken,
        accessTokenExpiresAt: record.accessTokenExpiresAt,
      },
      patch: null,
    };
  }
  const fail = authorizationErrorFor(options);
  if (!isUsableToken(record.refreshToken)) {
    throw fail(
      `The connected Google account has no refresh token; reconnect ${options.product ?? "Google"}`,
    );
  }

  const fetcher = options.fetcher ?? fetch;
  const signal = googleOAuthRequestSignal(options.signal);
  const response = await fetcher(
    options.tokenEndpoint ?? GOOGLE_TOKEN_ENDPOINT,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: options.clientId,
        client_secret: options.clientSecret,
        grant_type: "refresh_token",
        refresh_token: record.refreshToken,
      }).toString(),
      signal,
    },
  ).catch((error: unknown) => {
    signal.throwIfAborted();
    throw error;
  });
  const body = await parseRefreshResponse(response, signal, options);
  if (!isUsableToken(body.access_token)) {
    throw fail(
      `${options.product ?? "Google"} token refresh returned no access token`,
    );
  }
  const expiresIn = Math.max(0, body.expires_in ?? 3600);
  const accessTokenExpiresAt = new Date(now.getTime() + expiresIn * 1000);
  const patch: GoogleOAuthTokenPatch = {
    accessToken: body.access_token,
    accessTokenExpiresAt,
  };
  if (isUsableToken(body.refresh_token))
    patch.refreshToken = body.refresh_token;
  return {
    token: { accessToken: body.access_token, accessTokenExpiresAt },
    patch,
  };
}

/** @public The Google account with exactly this `account.id`; never another row. */
export async function findGoogleOAuthAccount(
  db: Database,
  accountId: string,
): Promise<GoogleOAuthAccount | null> {
  const [row] = await getDb(db)
    .select({
      id: account.id,
      userId: account.userId,
      providerId: account.providerId,
      googleAccountId: account.accountId,
      accessToken: account.accessToken,
      refreshToken: account.refreshToken,
      accessTokenExpiresAt: account.accessTokenExpiresAt,
      scope: account.scope,
    })
    .from(account)
    .where(and(eq(account.id, accountId), eq(account.providerId, "google")))
    .limit(1);
  if (!row) return null;
  const { scope, ...rest } = row;
  return { ...rest, scopes: parseGoogleScopes(scope) };
}

/**
 * Writes refreshed tokens to exactly one `account.id`. The write is fenced on
 * the refresh token the refresh used (a reconnect that replaced the
 * credentials in the meantime wins) and on expiry (a slower concurrent
 * refresh never replaces a newer token); it keeps the stored refresh token
 * when Google did not rotate it. Returns false when the row is gone or
 * another write already won.
 */
export async function writeGoogleOAuthTokens(
  db: Database,
  accountId: string,
  patch: GoogleOAuthTokenPatch,
  usedRefreshToken: string,
): Promise<boolean> {
  // Drizzle includes query parameters (which carry raw OAuth tokens here) in
  // thrown error messages; sanitize at the write boundary so no caller or
  // diagnostic response can ever leak tokens.
  try {
    const rows = await getDb(db)
      .update(account)
      .set({
        accessToken: patch.accessToken,
        accessTokenExpiresAt: patch.accessTokenExpiresAt,
        ...(patch.refreshToken ? { refreshToken: patch.refreshToken } : {}),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(account.id, accountId),
          eq(account.providerId, "google"),
          eq(account.refreshToken, usedRefreshToken),
          or(
            isNull(account.accessTokenExpiresAt),
            lt(account.accessTokenExpiresAt, patch.accessTokenExpiresAt),
          ),
        ),
      )
      .returning({ id: account.id });
    return rows.length > 0;
  } catch {
    throw new Error("Failed to persist Google OAuth tokens.");
  }
}

/** @public */
export type GoogleOAuthAccountStore = {
  find(accountId: string): Promise<GoogleOAuthAccount | null>;
  /** Fenced as `writeGoogleOAuthTokens`; false when another write won. */
  write(
    accountId: string,
    patch: GoogleOAuthTokenPatch,
    usedRefreshToken: string,
  ): Promise<boolean>;
};

/** @public */
export const createGoogleOAuthAccountStore = (
  db: Database,
): GoogleOAuthAccountStore => ({
  find: (accountId) => findGoogleOAuthAccount(db, accountId),
  write: (accountId, patch, usedRefreshToken) =>
    writeGoogleOAuthTokens(db, accountId, patch, usedRefreshToken),
});

/** A stored token row as the shared refresh loop needs it. */
export type StoredGoogleOAuthToken = GoogleOAuthTokenRecord & {
  /** The exact Better Auth `account.id`. */
  id: string;
};

/** Refreshes attempted before settling for an unpersisted (still valid) token. */
const MAX_REFRESH_ATTEMPTS = 2;

/**
 * Resolves one account's access token, refreshing and persisting it when
 * stale. `load` reads the row (the same exact `account.id` every time);
 * `write` persists to that id, fenced on the refresh token used. When the
 * fence declines, the winner is reloaded: a fresh winning token is returned,
 * and a reconnect's new credentials are refreshed in turn.
 */
export async function resolveAndPersistGoogleAccessToken(
  load: () => Promise<StoredGoogleOAuthToken | null>,
  write: (
    accountId: string,
    patch: GoogleOAuthTokenPatch,
    usedRefreshToken: string,
  ) => Promise<boolean>,
  options: GoogleOAuthRefreshOptions & { readOnly?: boolean },
): Promise<GoogleAccessToken> {
  const fail = authorizationErrorFor(options);
  const now = options.now ?? (() => new Date());
  let record = await load();
  if (!record) throw fail("No Google account is connected");
  const accountId = record.id;
  for (let attempt = 0; attempt < MAX_REFRESH_ATTEMPTS; attempt += 1) {
    const { token, patch } = await resolveGoogleAccessToken(record, options);
    if (!patch || options.readOnly) return token;
    // `resolveGoogleAccessToken` refreshes only with a usable refresh token.
    if (await write(accountId, patch, record.refreshToken!)) return token;
    const latest = await load();
    if (!latest || latest.id !== accountId)
      throw fail("The connected Google account was removed");
    if (isFreshGoogleAccessToken(latest, now(), 0))
      return {
        accessToken: latest.accessToken,
        accessTokenExpiresAt: latest.accessTokenExpiresAt,
      };
    record = latest;
  }
  throw fail(
    "Google OAuth credentials changed while refreshing; retry the request.",
  );
}

/** @public */
export type GoogleAccessTokenResolverOptions = GoogleOAuthRefreshOptions & {
  store: GoogleOAuthAccountStore;
  /** Scopes the caller needs; a missing one is an authorization failure. */
  requiredScopes?: readonly string[];
  readOnly?: boolean;
};

/**
 * @public Resolves an access token for one exact `account.id`, refreshing and
 * persisting it when stale (`resolveAndPersistGoogleAccessToken`).
 */
export const createGoogleAccessTokenResolver = (
  options: GoogleAccessTokenResolverOptions,
): ((accountId: string) => Promise<GoogleAccessToken>) => {
  const fail = authorizationErrorFor(options);
  return (accountId) =>
    resolveAndPersistGoogleAccessToken(
      async () => {
        const record = await options.store.find(accountId);
        if (!record || record.providerId !== "google") return null;
        const missing = (options.requiredScopes ?? []).filter(
          (scope) => !record.scopes.includes(scope),
        );
        if (missing.length) {
          throw fail(
            `The connected Google account has not granted ${options.product ?? "Google"} access; reconnect Google`,
          );
        }
        return record;
      },
      (id, patch, usedRefreshToken) =>
        options.store.write(id, patch, usedRefreshToken),
      options,
    );
};
