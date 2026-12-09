import type { UserId } from "@cubby/schemas/identifiers";

import { env } from "~/env";
import { getGmailOAuthCredentials } from "~/server/cf-env";
import type { Database } from "~/server/db";
import {
  GmailApiError,
  type GmailProvider,
} from "~/server/domains/purchase-import/repo/gmail/types";
import { WorkDeferredError } from "~/server/errors/work-errors";
import { localGoogleProviderOrigin } from "~/server/lib/local-google-provider-origin";
import {
  checkCronProviderGate,
  getCronGateStub,
  recordCronProviderOutcome,
} from "~/server/machinery/cron-gate/client";

import { createBetterAuthGmailAccountStore } from "./persistence";
import { createGmailProviderFactory } from "./tokens";

/** The local Google provider's Gmail and token endpoints during E2E. */
const localGmailEndpoints = () => {
  const origin = localGoogleProviderOrigin(
    env.E2E_AUTH_TEST_MODE,
    env.E2E_GOOGLE_PROVIDER_URL,
  );
  return {
    gmailBaseUrl: origin ? `${origin}/gmail/v1` : undefined,
    tokenEndpoint: origin ? `${origin}/token` : undefined,
  };
};

/** True when the Worker or local env carries Google OAuth credentials. */
export const gmailOAuthConfigured = (): boolean => {
  const worker = getGmailOAuthCredentials();
  return Boolean(
    (worker?.clientId ?? env.GOOGLE_CLIENT_ID) &&
    (worker?.clientSecret ?? env.GOOGLE_CLIENT_SECRET),
  );
};

/** A member's Gmail API client, refreshing their stored Google token as needed. */
export async function gmailProviderForUser(
  db: Database,
  userId: UserId | string,
  expectedMailboxId?: string,
  options: { readOnly?: boolean; signal?: AbortSignal } = {},
): Promise<GmailProvider> {
  const worker = getGmailOAuthCredentials();
  const clientId = worker?.clientId ?? env.GOOGLE_CLIENT_ID;
  const clientSecret = worker?.clientSecret ?? env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret)
    throw new Error("Google OAuth is not configured for Gmail.");
  const provider = await createGmailProviderFactory({
    store: createBetterAuthGmailAccountStore(db, expectedMailboxId),
    clientId,
    clientSecret,
    readOnly: options.readOnly,
    signal: options.signal,
    ...localGmailEndpoints(),
  })(userId);
  const gateKey = `gmail:${userId}`;
  const guarded = async <T>(request: () => Promise<T>): Promise<T> => {
    const stub = getCronGateStub();
    const admission = stub
      ? await checkCronProviderGate(stub, gateKey).catch(() => ({
          admitted: true as const,
        }))
      : { admitted: true as const };
    if (!admission.admitted && admission.retryAtMs > Date.now()) {
      const until = new Date(admission.retryAtMs);
      const error = new GmailApiError({
        status: 429,
        message: "Gmail provider is waiting for shared capacity",
        retryAt: until.getTime(),
      });
      if (options.readOnly) throw error;
      const deferred = new WorkDeferredError(
        error.message,
        until,
        "rate_limit",
      );
      deferred.cause = error;
      throw deferred;
    }
    try {
      const response = await request();
      if (stub && !options.readOnly) {
        await recordCronProviderOutcome(stub, gateKey, { kind: "ok" }).catch(
          () => undefined,
        );
      }
      return response;
    } catch (error) {
      if (!(error instanceof GmailApiError) || error.retryAt === undefined)
        throw error;
      const next = new Date(error.retryAt);
      if (!options.readOnly && stub) {
        await recordCronProviderOutcome(stub, gateKey, {
          kind: "rate_limited",
          retryAfterMs: Math.max(0, next.getTime() - Date.now()),
        }).catch(() => undefined);
      }
      if (options.readOnly) throw error;
      const deferred = new WorkDeferredError(error.message, next, "rate_limit");
      deferred.cause = error;
      throw deferred;
    }
  };
  return {
    getProfile: () => guarded(() => provider.getProfile()),
    listMessages: (options) => guarded(() => provider.listMessages(options)),
    listHistory: (options) => guarded(() => provider.listHistory(options)),
    getMessage: (id) => guarded(() => provider.getMessage(id)),
    getAttachment: (id, attachmentId) =>
      guarded(() => provider.getAttachment(id, attachmentId)),
  };
}
