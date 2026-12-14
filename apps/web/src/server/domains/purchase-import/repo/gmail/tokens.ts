import type { UnparsedError } from "~/lib/error-utils";
import {
  GmailApiError,
  type GmailProvider,
} from "~/server/domains/purchase-import/repo/gmail/types";
import {
  resolveAndPersistGoogleAccessToken,
  type GoogleAccessToken,
  type GoogleOAuthRefreshOptions,
  type GoogleOAuthTokenPatch,
} from "~/server/lib/google-oauth";

import { createGmailApiClient, type GmailFetcher } from "./client";

export type GmailAccountTokenRecord = {
  /** The exact Better Auth `account.id` this record was read from. */
  id: string;
  userId: string;
  providerId: string;
  accessToken: string | null;
  refreshToken: string | null;
  accessTokenExpiresAt: Date | null;
};

type GmailAccountTokenPatch = GoogleOAuthTokenPatch;

export interface GmailAccountTokenStore {
  findGoogleAccount(userId: string): Promise<GmailAccountTokenRecord | null>;
  /**
   * Persist refreshed tokens to exactly `accountId`, fenced on the refresh
   * token the refresh used and on expiry; false when another write won.
   */
  updateGoogleAccount(
    accountId: string,
    patch: GmailAccountTokenPatch,
    usedRefreshToken: string,
  ): Promise<boolean>;
}

export type GmailAccessToken = GoogleAccessToken;

export class GmailAuthorizationError extends Error {
  readonly code = "gmail_authorization_required";

  constructor(message: string) {
    super(message);
    this.name = "GmailAuthorizationError";
  }
}

export const isGmailAuthorizationFailure = (
  error: UnparsedError,
): error is GmailAuthorizationError | GmailApiError =>
  error instanceof GmailAuthorizationError ||
  (error instanceof GmailApiError &&
    (error.status === 401 ||
      (error.status === 403 && error.reason === "insufficientPermissions")));

export type GmailTokenResolverOptions = {
  store: GmailAccountTokenStore;
  clientId: string;
  clientSecret: string;
  tokenEndpoint?: string;
  fetcher?: GmailFetcher;
  now?: () => Date;
  refreshSkewMs?: number;
  readOnly?: boolean;
  /** Aborts the token refresh, such as once the caller's claim lapses. */
  signal?: AbortSignal;
};

export const createGmailAccessTokenResolver = (
  options: GmailTokenResolverOptions,
): ((userId: string) => Promise<GmailAccessToken>) => {
  const refreshOptions: GoogleOAuthRefreshOptions = {
    clientId: options.clientId,
    clientSecret: options.clientSecret,
    tokenEndpoint: options.tokenEndpoint,
    fetcher: options.fetcher,
    now: options.now,
    refreshSkewMs: options.refreshSkewMs,
    signal: options.signal,
    product: "Gmail",
    authorizationError: (message) => new GmailAuthorizationError(message),
  };

  // The shared loop persists to the loaded row's exact `account.id` and, when
  // its fence declines, returns the winning token instead of the stale one.
  return (userId) =>
    resolveAndPersistGoogleAccessToken(
      async () => {
        const account = await options.store.findGoogleAccount(userId);
        return account?.providerId === "google" ? account : null;
      },
      (accountId, patch, usedRefreshToken) =>
        options.store.updateGoogleAccount(accountId, patch, usedRefreshToken),
      { ...refreshOptions, readOnly: options.readOnly },
    );
};

export type GmailProviderFactoryOptions = GmailTokenResolverOptions & {
  gmailBaseUrl?: string;
};

export const createGmailProviderFactory = (
  options: GmailProviderFactoryOptions,
): ((userId: string) => Promise<GmailProvider>) => {
  const resolveAccessToken = createGmailAccessTokenResolver(options);
  return async (userId) =>
    createGmailApiClient({
      accessToken: (await resolveAccessToken(userId)).accessToken,
      baseUrl: options.gmailBaseUrl,
      fetcher: options.fetcher,
      signal: options.signal,
    });
};
