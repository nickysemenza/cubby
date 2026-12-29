import type {
  WebFetchAttemptInput,
  WebFetchOutcome,
} from "@cubby/schemas/web-fetch";
import { z } from "zod";

import type {
  ExternalAccountGate,
  ExternalAccountGateOutcome,
  ExternalAccountMetaPatch,
  ExternalAccountQuotaPolicy,
  ExternalAccountQuotaStatus,
  ExternalAccountReservation,
  ExternalAccountReserveOptions,
  ExternalAccountState,
} from "~/server/generic/external-account/rpc";
import {
  egressCall,
  webFetchEgress,
} from "~/server/generic/web-fetch/repo/egress-client";
import {
  cleanContentType,
  redactCredentialText,
  redactWebUrl,
} from "~/server/generic/web-fetch/service/redact";

import { readParcelDeliveries, type ParcelDelivery } from "./normalize";

const PARCEL_API_ORIGIN = "https://api.parcel.app";
const PARCEL_HOST = new URL(PARCEL_API_ORIGIN).host;
const DELIVERIES_URL = `${PARCEL_API_ORIGIN}/external/deliveries/?filter_mode=recent`;
const ADD_DELIVERY_URL = `${PARCEL_API_ORIGIN}/external/add-delivery/`;

function deliveriesEnvelope(status: number, body: unknown) {
  const envelope = status === 200 ? readParcelDeliveries(body) : null;
  return {
    read:
      envelope && (envelope.malformed === 0 || envelope.deliveries.length > 0)
        ? envelope
        : null,
    envelope,
  };
}

/** Parcel allows 20 reads an hour; Cubby keeps two in reserve for "Sync now". */
export const PARCEL_READ_QUOTA = {
  bucketKey: "parcel:read",
  limit: 18,
  windowMs: 3_600_000,
  alignment: "rolling",
} as const satisfies ExternalAccountQuotaPolicy;
/** Parcel allows 20 adds a UTC day, counting failures; Cubby spends at most 15. */
export const PARCEL_ADD_QUOTA = {
  bucketKey: "parcel:add",
  limit: 15,
  windowMs: 86_400_000,
  alignment: "utc_day",
} as const satisfies ExternalAccountQuotaPolicy;
export const PARCEL_QUOTAS = [PARCEL_READ_QUOTA, PARCEL_ADD_QUOTA] as const;

const RATE_LIMIT_BASE_MS = 15 * 60_000;
const AUTH_BACKOFF_MS = 6 * 60 * 60_000;
const REQUEST_TIMEOUT_MS = 20_000;

/** The account object calls the Parcel client makes (a structural stub view). */
export type ParcelAccountPort = {
  getAccountState(): Promise<ExternalAccountState>;
  patchAccountMeta(input: {
    provider: "parcel";
    patch: ExternalAccountMetaPatch;
  }): Promise<ExternalAccountState>;
  reserveQuota(
    input: {
      quotas: readonly ExternalAccountQuotaPolicy[];
    } & ExternalAccountReserveOptions,
  ): Promise<ExternalAccountReservation>;
  reportGateOutcome(
    outcome: ExternalAccountGateOutcome,
  ): Promise<ExternalAccountGate>;
  getQuotaStatus(
    quotas: readonly ExternalAccountQuotaPolicy[],
  ): Promise<ExternalAccountQuotaStatus[]>;
};

export type ParcelFetchTelemetry = (
  attempt: WebFetchAttemptInput,
) => Promise<unknown>;

const egressTelemetry: ParcelFetchTelemetry = async (attempt) => {
  const egress = webFetchEgress();
  if (egress) await egress.recordAttempt(attempt);
};

/** The credentials the account object holds for a Parcel connection. */
const parcelCredentials = z.object({ apiKey: z.string().min(1) });

/** Parcel's per-account cache in the account object's `meta_json`. */
const parcelAccountMeta = z.object({
  recentDeliveryCount: z.int().nonnegative().nullish(),
  capReachedAtMs: z.number().nullish(),
  lastSyncedAtMs: z.number().nullish(),
  /** Bumped by the account object on every key change and disconnect. */
  connectionGeneration: z.int().nonnegative().nullish(),
});
export type ParcelAccountMeta = z.infer<typeof parcelAccountMeta>;

export function readParcelMeta(state: ExternalAccountState): ParcelAccountMeta {
  return parcelAccountMeta.safeParse(state.meta ?? {}).data ?? {};
}

/** Merges into the stored meta in one account-object transaction; `null` clears a field. */
export function patchParcelMeta(
  account: Pick<ParcelAccountPort, "patchAccountMeta">,
  patch: Partial<
    Record<
      Exclude<keyof ParcelAccountMeta, "connectionGeneration">,
      number | null
    >
  >,
) {
  const merged: ExternalAccountMetaPatch = {};
  for (const [key, value] of Object.entries(patch))
    if (value !== undefined) merged[key] = value;
  return account.patchAccountMeta({ provider: "parcel", patch: merged });
}

/** Why a call never left the Worker: the account object refused it. */
export type ParcelDeferral = {
  kind: "deferred";
  reason:
    | "disconnected"
    | "cap_paused"
    | "rate_limited"
    | "funding"
    | "quota_exhausted";
  retryAfterMs: number | null;
};

export type ParcelPullResult =
  | { kind: "ok"; deliveries: ParcelDelivery[]; malformed: number }
  | ParcelDeferral
  | { kind: "failed"; httpStatus: number | null; detail: string };

export type ParcelAddResult =
  | { kind: "registered" }
  /** A format or carrier refusal (HTTP 400): never retried. */
  | { kind: "rejected"; detail: string }
  /** Parcel's 200-delivery store is full; auto-add pauses until it is cleared. */
  | { kind: "cap_reached"; detail: string }
  | ParcelDeferral
  /** Transport, auth or server failure; a later sync may retry. */
  | { kind: "failed"; httpStatus: number | null; detail: string };

const parcelReply = z.object({
  success: z.boolean().optional(),
  error_message: z.string().nullish(),
});

/**
 * Wording of an `add-delivery` refusal because the 200-delivery store is full.
 * Hourly or daily request limits are quota, never the store cap.
 */
const CAP_WORDING =
  /\b200\b.*\bdeliver|\bmaximum\s+(?:number\s+of\s+)?deliveries\b|\bdeliver(?:y|ies)\s+limit\b|\btoo\s+many\s+deliveries\b/iu;
const RATE_WORDING =
  /\bper (?:day|hour)\b|\bdaily\b|\btoday\b|\bhourly\b|\brate\b|\brequests?\b/iu;

/** A refusal message names the store cap rather than the request rate. */
export function isParcelCapMessage(message: string): boolean {
  return CAP_WORDING.test(message) && !RATE_WORDING.test(message);
}

function outcomeFor(
  status: number | null,
  protocolError: boolean,
): WebFetchOutcome {
  if (status === null || protocolError) return "error";
  if (status === 401 || status === 403) return "auth_wall";
  if (status === 429) return "bot_blocked";
  if (status === 404) return "not_found";
  return status < 400 ? "ok" : "error";
}

function retryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const at = Date.parse(header);
  return Number.isNaN(at) ? null : Math.max(0, at - Date.now());
}

const isRecord = (body: unknown): body is Record<string, unknown> =>
  typeof body === "object" && body !== null && !Array.isArray(body);

/** Parcel's success envelope: a JSON object whose `success` is exactly `true`. */
const isSuccessEnvelope = (body: unknown): body is Record<string, unknown> =>
  isRecord(body) && body.success === true;

const isAuthOrRate = (status: number) =>
  status === 401 || status === 403 || status === 429;

/**
 * Parcel's external API, called from the Worker (never from a Durable Object):
 * each call first reserves its quota and checks the provider gate in the
 * member's `ExternalAccountDurableObject`, so a failed add still spends the
 * day's budget exactly as Parcel counts it. Every sink (the trace, the gate's
 * `lastErrorDetail`, the returned detail) gets text with the `api-key` value
 * and any credential shape removed.
 */
export class ParcelClient {
  constructor(
    private readonly account: ParcelAccountPort,
    private readonly upstream: typeof fetch = (input, init) =>
      fetch(input, init),
    private readonly telemetry: ParcelFetchTelemetry = egressTelemetry,
    private readonly applyResponse: (
      write: () => Promise<void>,
    ) => Promise<boolean> = async (write) => {
      await write();
      return true;
    },
  ) {}

  private async reserve(
    quota: ExternalAccountQuotaPolicy,
    options: ExternalAccountReserveOptions = {},
  ): Promise<{ apiKey: string } | ParcelDeferral> {
    const reservation = await this.account.reserveQuota({
      quotas: [quota],
      ...options,
    });
    if (!reservation.ok)
      return {
        kind: "deferred",
        reason: reservation.reason,
        retryAfterMs:
          reservation.reason === "disconnected" ||
          reservation.reason === "cap_paused"
            ? null
            : reservation.retryAfterMs,
      };
    const credentials = parcelCredentials.safeParse(reservation.credentials);
    if (!credentials.success)
      return { kind: "deferred", reason: "disconnected", retryAfterMs: null };
    return { apiKey: credentials.data.apiKey };
  }

  /** Best-effort trace: inputs arrive clean, and a lost trace never fails a call. */
  private async record(input: {
    url: string;
    title: string;
    status: number | null;
    contentType: string | null;
    startedAt: number;
    preview: string | null;
    error: string | null;
    protocolError?: boolean;
    entity: { type: string; id: string } | null;
  }) {
    const durationMs = Math.max(0, Date.now() - input.startedAt);
    await egressCall(
      "recordAttempt",
      () =>
        this.telemetry({
          caller: "tracking_api",
          entityType: input.entity?.type ?? null,
          entityId: input.entity?.id ?? null,
          runId: null,
          host: PARCEL_HOST,
          requestedUrl: redactWebUrl(input.url),
          finalUrl: null,
          redirects: [],
          tiers: [
            {
              tier: "direct_http",
              status: input.status,
              bytes: 0,
              durationMs,
              rejectReason: null,
            },
          ],
          outcome: outcomeFor(input.status, input.protocolError ?? false),
          httpStatus: input.status,
          contentType: cleanContentType(input.contentType),
          durationMs,
          browserMsUsed: null,
          title: input.title,
          contentPreview: input.preview,
          errorDetail: input.error,
          replayTarget: null,
        }),
      null,
    );
  }

  /** Reports a refused response to the provider gate; `detail` is already clean. */
  private async settle(
    status: number,
    response: Response,
    detail: string,
  ): Promise<void> {
    if (status === 429)
      await this.account.reportGateOutcome({
        kind: "rate_limited",
        baseMs: RATE_LIMIT_BASE_MS,
        retryAfterMs: retryAfterMs(response.headers.get("Retry-After")),
        upstream: true,
        detail,
      });
    else if (status === 401 || status === 403)
      await this.account.reportGateOutcome({
        kind: "rate_limited",
        baseMs: AUTH_BACKOFF_MS,
        // Explicit, so the gate's exponential cap never shortens an auth backoff.
        retryAfterMs: AUTH_BACKOFF_MS,
        upstream: false,
        detail,
      });
  }

  private async send(input: {
    url: string;
    title: string;
    apiKey: string;
    init: RequestInit;
    entity: { type: string; id: string } | null;
  }): Promise<
    | { ok: true; response: Response; body: unknown; startedAt: number }
    | { ok: false; detail: string }
  > {
    const startedAt = Date.now();
    let response: Response;
    let body: unknown;
    try {
      const headers = new Headers(input.init.headers);
      headers.set("api-key", input.apiKey);
      headers.set("Accept", "application/json");
      response = await this.upstream(input.url, {
        ...input.init,
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const text = await response.text();
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        // SILENT: a non-JSON body fails the envelope check below; the status still decides.
        body = null;
      }
    } catch (error) {
      const detail = redactCredentialText(
        error instanceof Error ? error.message : String(error),
        [input.apiKey],
      );
      await this.record({
        url: input.url,
        title: input.title,
        entity: input.entity,
        status: null,
        contentType: null,
        startedAt,
        preview: null,
        error: detail,
      });
      return { ok: false, detail };
    }
    return { ok: true, response, body, startedAt };
  }

  /**
   * `GET /external/deliveries/?filter_mode=recent` under the hourly read quota,
   * deferred as `disconnected` when the connection changed since `connectionGeneration`.
   */
  async pullRecentDeliveries(
    options: { connectionGeneration?: number } = {},
  ): Promise<ParcelPullResult> {
    const reserved = await this.reserve(PARCEL_READ_QUOTA, options);
    if ("kind" in reserved) return reserved;
    const sent = await this.send({
      url: DELIVERIES_URL,
      title: "Parcel deliveries",
      apiKey: reserved.apiKey,
      init: { method: "GET" },
      entity: null,
    });
    if (!sent.ok)
      return { kind: "failed", httpStatus: null, detail: sent.detail };
    const { response, body, startedAt } = sent;
    const status = response.status;
    // Only HTTP 200 carrying the envelope counts: a 202/204, an HTML page, `{}`,
    // a missing list or a list of nothing but unreadable entries is a protocol
    // error that must leave the snapshot, cap and burst state alone.
    const { envelope, read } = deliveriesEnvelope(status, body);
    const detail = redactCredentialText(
      parcelReply.safeParse(body).data?.error_message?.trim() ||
        (envelope
          ? `Parcel listed ${envelope.malformed} unreadable deliveries and none readable.`
          : response.ok
            ? `Parcel answered HTTP ${status} without a deliveries envelope.`
            : `Parcel answered HTTP ${status}.`),
      [reserved.apiKey],
    );
    await this.record({
      url: DELIVERIES_URL,
      title: "Parcel deliveries",
      status,
      contentType: response.headers.get("Content-Type"),
      startedAt,
      preview: read
        ? `${read.deliveries.length} deliveries${read.malformed ? `, ${read.malformed} unreadable` : ""}`
        : null,
      error: read ? null : detail,
      protocolError: !read && response.ok,
      entity: null,
    });
    const current = await this.applyResponse(async () => {
      if (read) await this.account.reportGateOutcome({ kind: "ok" });
      else await this.settle(status, response, detail);
    });
    if (!current)
      return { kind: "deferred", reason: "disconnected", retryAfterMs: null };
    if (!read) {
      return { kind: "failed", httpStatus: status, detail };
    }
    return { kind: "ok", ...read };
  }

  /**
   * Checks a pasted key with one live `recent` read before Cubby stores it.
   * The account may hold no key yet, so this spends no stored quota (Parcel
   * allows 20 reads an hour; Cubby budgets 18) and never touches the provider
   * gate: a mistyped key must not back off the account's working key.
   */
  async probeKey(
    apiKey: string,
  ): Promise<Exclude<ParcelPullResult, ParcelDeferral>> {
    const title = "Parcel key check";
    const sent = await this.send({
      url: DELIVERIES_URL,
      title,
      apiKey,
      init: { method: "GET" },
      entity: null,
    });
    if (!sent.ok)
      return { kind: "failed", httpStatus: null, detail: sent.detail };
    const { response, body, startedAt } = sent;
    const status = response.status;
    const { read } = deliveriesEnvelope(status, body);
    const detail = redactCredentialText(
      parcelReply.safeParse(body).data?.error_message?.trim() ||
        (status === 401 || status === 403
          ? "Parcel refused this API key."
          : response.ok
            ? `Parcel answered HTTP ${status} without a deliveries envelope.`
            : `Parcel answered HTTP ${status}.`),
      [apiKey],
    );
    await this.record({
      url: DELIVERIES_URL,
      title,
      status,
      contentType: response.headers.get("Content-Type"),
      startedAt,
      preview: read ? `${read.deliveries.length} deliveries` : null,
      error: read ? null : detail,
      protocolError: !read && response.ok,
      entity: null,
    });
    return read
      ? { kind: "ok", ...read }
      : { kind: "failed", httpStatus: status, detail };
  }

  /**
   * `POST /external/add-delivery/` under the daily add quota, reserved before
   * the request so a refusal still counts. Parcel never pushes a confirmation.
   * Amazon Logistics (`amzlus`) is refused before any quota is spent: Parcel
   * only follows Amazon orders through its own Amazon integration. An add
   * begun under an older `connectionGeneration`, or an automatic add
   * (`rejectIfCapPaused`) while the store is full, defers in the same account
   * transaction that would spend the quota.
   */
  async addDelivery(input: {
    trackingNumber: string;
    carrierCode: string;
    description: string;
    entity?: { type: string; id: string } | null;
    connectionGeneration?: number;
    rejectIfCapPaused?: boolean;
  }): Promise<ParcelAddResult> {
    if (input.carrierCode.trim().toLowerCase() === "amzlus")
      return {
        kind: "rejected",
        detail:
          "Parcel follows Amazon Logistics only through its Amazon integration; Cubby never adds amzlus deliveries.",
      };
    const reserved = await this.reserve(PARCEL_ADD_QUOTA, {
      ...(input.connectionGeneration !== undefined && {
        connectionGeneration: input.connectionGeneration,
      }),
      ...(input.rejectIfCapPaused && { rejectIfCapPaused: true }),
    });
    if ("kind" in reserved) return reserved;
    const entity = input.entity ?? null;
    const sent = await this.send({
      url: ADD_DELIVERY_URL,
      title: `Parcel add ${input.carrierCode}`,
      apiKey: reserved.apiKey,
      init: {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tracking_number: input.trackingNumber,
          carrier_code: input.carrierCode,
          description: input.description.slice(0, 200),
          send_push_confirmation: false,
        }),
      },
      entity,
    });
    if (!sent.ok)
      return { kind: "failed", httpStatus: null, detail: sent.detail };
    const { response, body, startedAt } = sent;
    const status = response.status;
    const message = redactCredentialText(
      parcelReply.safeParse(body).data?.error_message?.trim() ?? "",
      [reserved.apiKey],
    );
    // Only HTTP 200 with `success: true` proves the add: a 202/204 or a missing
    // envelope leaves its outcome unknown.
    const succeeded = status === 200 && isSuccessEnvelope(body);
    const refused = isRecord(body) && body.success === false;
    const protocolError = response.ok && !succeeded && !refused;
    const detail =
      message ||
      (protocolError
        ? `Parcel answered HTTP ${status} without a success envelope.`
        : `Parcel answered HTTP ${status}.`);
    await this.record({
      url: ADD_DELIVERY_URL,
      title: `Parcel add ${input.carrierCode}`,
      status,
      contentType: response.headers.get("Content-Type"),
      startedAt,
      preview: succeeded ? "added" : null,
      error: succeeded ? null : detail,
      protocolError,
      entity,
    });
    // Auth and rate refusals take precedence over a message about capacity.
    const authOrRate = isAuthOrRate(status);
    const capReached = !authOrRate && !!message && isParcelCapMessage(message);
    const current = await this.applyResponse(async () => {
      if (succeeded) {
        await this.account.reportGateOutcome({ kind: "ok" });
        await patchParcelMeta(this.account, { capReachedAtMs: null });
      } else if (authOrRate) {
        await this.settle(status, response, detail);
      } else if (capReached) {
        await patchParcelMeta(this.account, { capReachedAtMs: Date.now() });
      }
    });
    if (!current)
      return { kind: "deferred", reason: "disconnected", retryAfterMs: null };
    if (succeeded) return { kind: "registered" };
    if (authOrRate) return { kind: "failed", httpStatus: status, detail };
    if (capReached) return { kind: "cap_reached", detail };
    if (status === 400 || (status === 200 && refused))
      return { kind: "rejected", detail };
    return { kind: "failed", httpStatus: status, detail };
  }
}
