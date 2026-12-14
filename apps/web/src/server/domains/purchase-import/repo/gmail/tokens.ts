import type { UnparsedError } from "~/lib/error-utils";
import {
  GmailApiError,
  type GmailProvider,
} from "~/server/domains/purchase-import/repo/gmail/types";
import {
  resolveGoogleAccessToken,
  type GoogleAccessToken,
  type GoogleOAuthRefreshOptions,
  type GoogleOAuthTokenPatch,
} from "~/server/lib/google-oauth";

import { createGmailApiClient, type GmailFetcher } from "./client";

export type GmailAccountTokenRecord = {
  userId: string;
  providerId: string;
  accessToken: string | null;
  refreshToken: string | null;
  accessTokenExpiresAt: Date | null;
};

export type GmailAccountTokenPatch = GoogleOAuthTokenPatch;

export interface GmailAccountTokenStore {
  findGoogleAccount(userId: string): Promise<GmailAccountTokenRecord | null>;
  updateGoogleAccount(
    userId: string,
    patch: GmailAccountTokenPatch,
  ): Promise<void>;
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

  return async (userId) => {
    const account = await options.store.findGoogleAccount(userId);
    if (!account || account.providerId !== "google") {
      throw new GmailAuthorizationError("No Google account is connected");
    }
    const { token, patch } = await resolveGoogleAccessToken(
      account,
      refreshOptions,
    );
    if (patch && !options.readOnly)
      await options.store.updateGoogleAccount(userId, patch);
    return token;
  };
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
