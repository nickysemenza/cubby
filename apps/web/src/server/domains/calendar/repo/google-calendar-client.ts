import { retryAfterMs, retryWithBackoff } from "@cubby/shared/retry";
import { z } from "zod";

import { env } from "~/env";
import { GOOGLE_CALENDAR_READONLY_SCOPE } from "~/lib/google-auth-constants";
import { getGmailOAuthCredentials } from "~/server/cf-env";
import type { Database } from "~/server/db";
import {
  createGoogleAccessTokenResolver,
  createGoogleOAuthAccountStore,
  type GoogleAccessToken,
} from "~/server/lib/google-oauth";
import { localGoogleProviderOrigin } from "~/server/lib/local-google-provider-origin";

/**
 * Read-only Google Calendar API v3 client. Calendar failures carry their own
 * error classes so a revoked Calendar grant never marks Gmail disconnected.
 */

const DEFAULT_BASE_URL = "https://www.googleapis.com/calendar/v3";
const REQUEST_TIMEOUT_MS = 60_000;
const MAX_TRANSIENT_RETRIES = 2;

/** Google's system calendars that `calendarList` may omit. */
const GOOGLE_SPECIAL_CALENDARS = [
  {
    id: "addressbook#contacts@group.v.calendar.google.com",
    kind: "birthdays",
    name: "Birthdays",
    color: "#9a9cff",
  },
  {
    id: "en.usa#holiday@group.v.calendar.google.com",
    kind: "us_holidays",
    name: "Holidays in United States",
    color: "#4caf50",
  },
] as const;

/** The Calendar grant is missing, revoked or refused (401, 403 insufficientPermissions). */
export class GoogleCalendarAuthError extends Error {
  readonly code = "auth_required";
  readonly status: number | null;
  readonly reason: string | null;
  constructor(
    message: string,
    options: { status?: number | null; reason?: string | null } = {},
  ) {
    super(message);
    this.name = "GoogleCalendarAuthError";
    this.status = options.status ?? null;
    this.reason = options.reason ?? null;
  }
}

/** The sync token expired (410 Gone): restart with a full import. */
export class GoogleCalendarSyncExpiredError extends Error {
  readonly code = "sync_token_expired";
  constructor(message = "Google Calendar sync token expired") {
    super(message);
    this.name = "GoogleCalendarSyncExpiredError";
  }
}

/** This calendar is gone or no longer readable by the account (404, 403). */
export class GoogleCalendarNotFoundError extends Error {
  readonly code = "calendar_unavailable";
  constructor(message: string) {
    super(message);
    this.name = "GoogleCalendarNotFoundError";
  }
}

/** Any other API failure; `transient` for 429 and 5xx. */
class GoogleCalendarApiError extends Error {
  readonly code: "api_not_enabled" | "rate_limited" | "api_error";
  readonly status: number;
  readonly reason: string | null;
  readonly transient: boolean;
  readonly retryAfterMs: number | null;
  constructor(options: {
    status: number;
    message: string;
    code?: "api_not_enabled" | "rate_limited" | "api_error";
    reason?: string | null;
    retryAfterMs?: number | null;
  }) {
    super(options.message);
    this.name = "GoogleCalendarApiError";
    this.status = options.status;
    this.reason = options.reason ?? null;
    this.transient = options.status === 429 || options.status >= 500;
    this.code =
      options.code ?? (options.status === 429 ? "rate_limited" : "api_error");
    this.retryAfterMs = options.retryAfterMs ?? null;
  }
}

/**
 * The only failure codes Calendar sync stores, returns or logs, each with a
 * fixed message. Raw error text never leaves the process: a database error
 * can echo query parameters, which include OAuth tokens.
 */
const GOOGLE_CALENDAR_ERRORS = {
  auth_required:
    "Google Calendar authorization is required. Reconnect Google in Settings.",
  api_not_enabled:
    "Google Calendar API is not enabled in this Google Cloud project.",
  calendar_unavailable: "This Google calendar is no longer accessible.",
  rate_limited: "Google Calendar rate limit reached; retrying later.",
  sync_token_expired: "Sync cursor expired; restarting full import.",
  api_error: "Google Calendar returned an upstream error.",
  sync_failed: "Google Calendar sync failed.",
} as const;
export type GoogleCalendarErrorCode = keyof typeof GOOGLE_CALENDAR_ERRORS;

const isGoogleCalendarErrorCode = (
  code: string,
): code is GoogleCalendarErrorCode =>
  Object.hasOwn(GOOGLE_CALENDAR_ERRORS, code);

/** The fixed message for a stored code; unknown or legacy codes read as `sync_failed`. */
export const googleCalendarErrorMessage = (code: string): string =>
  GOOGLE_CALENDAR_ERRORS[
    isGoogleCalendarErrorCode(code) ? code : "sync_failed"
  ];

/** An allowlisted code and fixed message for any failure; never its raw text. */
export function safeGoogleCalendarError(error: unknown): {
  code: GoogleCalendarErrorCode;
  message: string;
} {
  const code: GoogleCalendarErrorCode =
    error instanceof GoogleCalendarAuthError ||
    error instanceof GoogleCalendarNotFoundError ||
    error instanceof GoogleCalendarSyncExpiredError ||
    error instanceof GoogleCalendarApiError
      ? error.code
      : "sync_failed";
  return { code, message: GOOGLE_CALENDAR_ERRORS[code] };
}

const errorBody = z
  .object({
    error: z
      .object({
        message: z.string().optional(),
        errors: z.array(z.object({ reason: z.string().optional() })).optional(),
      })
      .optional(),
  })
  .loose();

const calendarListEntry = z
  .object({
    id: z.string(),
    summary: z.string().optional(),
    summaryOverride: z.string().optional(),
    description: z.string().optional(),
    backgroundColor: z.string().optional(),
    timeZone: z.string().optional(),
    accessRole: z.string().optional(),
    primary: z.boolean().optional(),
    deleted: z.boolean().optional(),
  })
  .loose();

const calendarListPage = z
  .object({
    items: z.array(calendarListEntry).optional(),
    nextPageToken: z.string().optional(),
  })
  .loose();

const calendarResource = z
  .object({
    id: z.string(),
    summary: z.string().optional(),
    description: z.string().optional(),
    timeZone: z.string().optional(),
  })
  .loose();

const eventTime = z
  .object({
    date: z.string().optional(),
    dateTime: z.string().optional(),
    timeZone: z.string().optional(),
  })
  .loose();

const googleEvent = z
  .object({
    id: z.string(),
    status: z.string().optional(),
    etag: z.string().optional(),
    updated: z.string().optional(),
    iCalUID: z.string().optional(),
    eventType: z.string().optional(),
    summary: z.string().optional(),
    location: z.string().optional(),
    htmlLink: z.string().optional(),
    start: eventTime.optional(),
    end: eventTime.optional(),
    recurrence: z.array(z.string()).optional(),
    recurringEventId: z.string().optional(),
    originalStartTime: eventTime.optional(),
    attendees: z
      .array(
        z
          .object({
            self: z.boolean().optional(),
            responseStatus: z.string().optional(),
          })
          .loose(),
      )
      .optional(),
  })
  .loose();
export type GoogleCalendarApiEvent = z.infer<typeof googleEvent>;

const eventsPage = z
  .object({
    items: z.array(googleEvent).optional(),
    nextPageToken: z.string().optional(),
    nextSyncToken: z.string().optional(),
    timeZone: z.string().optional(),
  })
  .loose();

type GoogleCalendarListItem = {
  remoteCalendarId: string;
  kind: "google" | "birthdays" | "us_holidays";
  name: string;
  backgroundColor: string;
  timeZone: string | null;
  accessRole: string | null;
  primary: boolean;
  isCubbySubscription: boolean;
};

type GoogleCalendarEventsPage = {
  events: GoogleCalendarApiEvent[];
  nextPageToken: string | null;
  nextSyncToken: string | null;
  timeZone: string | null;
};

type Fetcher = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

type GoogleCalendarClientOptions = {
  baseUrl?: string;
  fetcher?: Fetcher;
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
};

const CUBBY_FEED_MARKERS = [
  "cubby.nickysemenza.com/api/calendar/",
  "/api/calendar/feed",
  "cubby.nickysemenza.com",
];

/** Cubby's outbound ICS feed, subscribed back into Google as a calendar. */
const looksLikeCubbySubscription = (entry: {
  id: string;
  summary?: string;
  description?: string;
}) => {
  const haystack = [entry.id, entry.summary ?? "", entry.description ?? ""]
    .join("\n")
    .toLowerCase();
  return (
    CUBBY_FEED_MARKERS.some((marker) => haystack.includes(marker)) ||
    /^cubby\b/i.test(entry.summary ?? "")
  );
};

const kindOf = (calendarId: string): GoogleCalendarListItem["kind"] =>
  GOOGLE_SPECIAL_CALENDARS.find((special) => special.id === calendarId)?.kind ??
  "google";

const requestSignal = (signal?: AbortSignal) => {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
};

async function toApiError(
  response: Response,
  context: { calendarScoped: boolean },
): Promise<Error> {
  let message = `Google Calendar API returned HTTP ${response.status}`;
  let reason: string | undefined;
  try {
    const body = errorBody.parse(await response.json());
    message = body.error?.message ?? message;
    reason = body.error?.errors?.[0]?.reason;
  } catch {
    // SILENT: an unreadable error body keeps the status-based message.
  }
  const { status } = response;
  if (status === 410) return new GoogleCalendarSyncExpiredError(message);
  if (
    status === 403 &&
    (reason === "accessNotConfigured" ||
      /has not been used in project|is disabled/i.test(message))
  )
    return new GoogleCalendarApiError({
      status,
      code: "api_not_enabled",
      reason: reason ?? "accessNotConfigured",
      message,
    });
  if (
    status === 401 ||
    (status === 403 &&
      (reason === "insufficientPermissions" ||
        reason === "authError" ||
        !context.calendarScoped))
  )
    return new GoogleCalendarAuthError(message, {
      status,
      reason: reason ?? null,
    });
  if (
    context.calendarScoped &&
    (status === 404 || (status === 403 && reason === "forbidden"))
  )
    return new GoogleCalendarNotFoundError(message);
  if (
    status === 403 &&
    (reason === "rateLimitExceeded" || reason === "userRateLimitExceeded")
  )
    return new GoogleCalendarApiError({
      status: 429,
      reason,
      message,
      retryAfterMs: retryAfterMs(response.headers.get("retry-after")),
    });
  if (context.calendarScoped && status === 403)
    return new GoogleCalendarNotFoundError(message);
  return new GoogleCalendarApiError({
    status,
    reason: reason ?? null,
    message,
    retryAfterMs: retryAfterMs(response.headers.get("retry-after")),
  });
}

/** A Calendar API client bound to one access token. */
function createGoogleCalendarClient(
  accessToken: string,
  options: GoogleCalendarClientOptions = {},
) {
  const baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
  const fetcher = options.fetcher ?? fetch;
  const get = async (
    path: string,
    params: Record<string, string | undefined>,
    context: { calendarScoped: boolean },
  ): Promise<unknown> => {
    const url = new URL(`${baseUrl}${path}`);
    for (const [key, value] of Object.entries(params))
      if (value !== undefined) url.searchParams.set(key, value);
    return retryWithBackoff(
      async () => {
        const signal = requestSignal(options.signal);
        const response = await fetcher(url, {
          headers: { authorization: `Bearer ${accessToken}` },
          signal,
        }).catch((error: unknown) => {
          options.signal?.throwIfAborted();
          throw error;
        });
        if (!response.ok) throw await toApiError(response, context);
        return response.json();
      },
      {
        sleep: options.sleep,
        signal: options.signal,
        delayFor: (outcome, attempt) => {
          if (outcome.ok) return null;
          const { error } = outcome;
          if (
            !(error instanceof GoogleCalendarApiError) ||
            !error.transient ||
            attempt >= MAX_TRANSIENT_RETRIES
          )
            return null;
          return Math.min(
            30_000,
            error.retryAfterMs ?? 500 * 2 ** attempt + Math.random() * 250,
          );
        },
      },
    );
  };

  return {
    /**
     * Every calendar on the account (hidden ones included), plus Google's
     * Birthdays and US Holidays calendars probed directly when the list omits
     * them. A probe Google refuses is left out.
     */
    async listCalendars(): Promise<GoogleCalendarListItem[]> {
      const out: GoogleCalendarListItem[] = [];
      let pageToken: string | undefined;
      do {
        const page = calendarListPage.parse(
          await get(
            "/users/me/calendarList",
            { showHidden: "true", maxResults: "250", pageToken },
            { calendarScoped: false },
          ),
        );
        for (const entry of page.items ?? []) {
          if (entry.deleted) continue;
          const special = GOOGLE_SPECIAL_CALENDARS.find(
            (s) => s.id === entry.id,
          );
          out.push({
            remoteCalendarId: entry.id,
            kind: kindOf(entry.id),
            name:
              entry.summaryOverride ??
              entry.summary ??
              special?.name ??
              entry.id,
            backgroundColor: entry.backgroundColor ?? special?.color ?? "",
            timeZone: entry.timeZone ?? null,
            accessRole: entry.accessRole ?? null,
            primary: entry.primary === true,
            isCubbySubscription: looksLikeCubbySubscription(entry),
          });
        }
        pageToken = page.nextPageToken;
      } while (pageToken);
      for (const special of GOOGLE_SPECIAL_CALENDARS) {
        if (out.some((item) => item.remoteCalendarId === special.id)) continue;
        try {
          const resource = calendarResource.parse(
            await get(
              `/calendars/${encodeURIComponent(special.id)}`,
              {},
              { calendarScoped: true },
            ),
          );
          out.push({
            remoteCalendarId: resource.id,
            kind: special.kind,
            name: resource.summary ?? special.name,
            backgroundColor: special.color,
            timeZone: resource.timeZone ?? null,
            accessRole: "reader",
            primary: false,
            isCubbySubscription: false,
          });
        } catch (error) {
          // A refused probe only means the account lacks that calendar.
          if (!(error instanceof GoogleCalendarNotFoundError)) throw error;
        }
      }
      return out;
    },

    /**
     * One page of a calendar's events with stable parameters, so a sync token
     * from a full import keeps working: masters and exceptions, deletions
     * included, no time bounds or ordering.
     */
    async listEventsPage(
      calendarId: string,
      cursor: { syncToken?: string | null; pageToken?: string | null } = {},
    ): Promise<GoogleCalendarEventsPage> {
      const page = eventsPage.parse(
        await get(
          `/calendars/${encodeURIComponent(calendarId)}/events`,
          {
            singleEvents: "false",
            showDeleted: "true",
            maxResults: "2500",
            syncToken: cursor.syncToken ?? undefined,
            pageToken: cursor.pageToken ?? undefined,
          },
          { calendarScoped: true },
        ),
      );
      return {
        events: page.items ?? [],
        nextPageToken: page.nextPageToken ?? null,
        nextSyncToken: page.nextSyncToken ?? null,
        timeZone: page.timeZone ?? null,
      };
    },
  };
}

export type GoogleCalendarClient = ReturnType<
  typeof createGoogleCalendarClient
>;

const localCalendarEndpoints = () => {
  const origin = localGoogleProviderOrigin(
    env.E2E_AUTH_TEST_MODE,
    env.E2E_GOOGLE_PROVIDER_URL,
  );
  return {
    baseUrl: origin ? `${origin}/calendar/v3` : undefined,
    tokenEndpoint: origin ? `${origin}/token` : undefined,
  };
};

/** Whether Google OAuth credentials are configured in the active environment. */
export function googleCalendarOAuthConfigured(): boolean {
  const worker = getGmailOAuthCredentials();
  const clientId = worker?.clientId ?? env.GOOGLE_CLIENT_ID;
  const clientSecret = worker?.clientSecret ?? env.GOOGLE_CLIENT_SECRET;
  return Boolean(clientId && clientSecret);
}

/**
 * A Calendar client for one exact Better Auth `account.id`, refreshing and
 * persisting its token as needed. A missing Calendar grant is a
 * `GoogleCalendarAuthError`, never a Gmail one.
 */
export async function googleCalendarClientForAccount(
  db: Database,
  accountId: string,
  options: { signal?: AbortSignal; fetcher?: Fetcher } = {},
): Promise<GoogleCalendarClient> {
  const worker = getGmailOAuthCredentials();
  const clientId = worker?.clientId ?? env.GOOGLE_CLIENT_ID;
  const clientSecret = worker?.clientSecret ?? env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret)
    throw new GoogleCalendarAuthError(
      "Google OAuth is not configured for Google Calendar.",
    );
  const endpoints = localCalendarEndpoints();
  const resolve = createGoogleAccessTokenResolver({
    store: createGoogleOAuthAccountStore(db),
    requiredScopes: [GOOGLE_CALENDAR_READONLY_SCOPE],
    product: "Google Calendar",
    authorizationError: (message) => new GoogleCalendarAuthError(message),
    clientId,
    clientSecret,
    tokenEndpoint: endpoints.tokenEndpoint,
    fetcher: options.fetcher,
    signal: options.signal,
  });
  const token: GoogleAccessToken = await resolve(accountId);
  return createGoogleCalendarClient(token.accessToken, {
    baseUrl: endpoints.baseUrl,
    fetcher: options.fetcher,
    signal: options.signal,
  });
}
