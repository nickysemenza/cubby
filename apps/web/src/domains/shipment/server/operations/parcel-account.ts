import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import {
  PARCEL_CAP_WARNING_AT,
  type ParcelConnectInput,
  type ParcelQuotaBucketStatus,
  type ParcelStatusOut,
  type ParcelSyncSummaryOut,
} from "@cubby/schemas/parcel";
import type { SyncActivityDay } from "@cubby/schemas/sync-activity";
import { sql } from "drizzle-orm";

import { resolveTargetMemberParty } from "~/domains/ledger-party/server/repo/target-member";
import { requireMemberControl } from "~/domains/run/server/repo/agent-capabilities";
import {
  readParcelSyncDays,
  releaseTrackingRegistrationsForAccount,
} from "~/domains/shipment/server/repo/tracking-registrations";
import {
  PARCEL_ADD_QUOTA,
  PARCEL_QUOTAS,
  PARCEL_READ_QUOTA,
  ParcelClient,
  patchParcelMeta,
  readParcelMeta,
} from "~/domains/shipment/server/service/parcel/client";
import type { Database } from "~/server/db";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { createAppError } from "~/server/errors/app-error";
import { externalAccountStub } from "~/server/generic/external-account/client";
import type {
  ExternalAccountCoreRpc,
  ExternalAccountQuotaStatus,
} from "~/server/generic/external-account/rpc";
import type { AuthenticatedRequestContext } from "~/server/http/request-context";

import {
  cronGateParcelHouseholdDefault,
  type ParcelHouseholdDefault,
} from "./parcel-household-default";
import type { ParcelSyncSummary } from "./parcel-sync";

/** The account object calls Settings makes on a member's Parcel account. */
export type ParcelAccountHandle = Pick<
  ExternalAccountCoreRpc,
  | "getAccountState"
  | "patchAccountMeta"
  | "setCredentials"
  | "disconnect"
  | "gateState"
  | "reportGateOutcome"
  | "clearRateLimit"
  | "reserveQuota"
  | "getQuotaStatus"
  | "burstState"
>;

export function parcelAccount(ledgerPartyId: string) {
  // SAFETY: the stub's RPC methods return the ExternalAccountCoreRpc shapes;
  // every argument and result is structured-cloneable plain data.
  return externalAccountStub("parcel", ledgerPartyId);
}

/** A household member (default: caller) and their Parcel account object. */
export async function memberParcelAccount(
  context: AuthenticatedRequestContext,
  targetMember?: LedgerPartyShortcode,
) {
  requireMemberControl(context.actorContext);
  const { party } = await resolveTargetMemberParty(context, targetMember);
  const account = parcelAccount(party.id);
  if (!account)
    throw createAppError(
      "PARCEL_STORAGE_UNAVAILABLE",
      "Parcel account storage is unavailable.",
    );
  return { party, account };
}

function quotaOut(
  policy: typeof PARCEL_READ_QUOTA | typeof PARCEL_ADD_QUOTA,
  quotas: readonly ExternalAccountQuotaStatus[],
): ParcelQuotaBucketStatus {
  const found = quotas.find((quota) => quota.bucketKey === policy.bucketKey);
  return {
    bucketKey: policy.bucketKey,
    limit: policy.limit,
    used: found?.used ?? 0,
    remaining: found?.remaining ?? policy.limit,
    windowMs: policy.windowMs,
    alignment: policy.alignment,
    resetAt: found?.resetAt ?? null,
  };
}

const iso = (ms: number | null | undefined) =>
  ms == null ? null : new Date(ms).toISOString();

/**
 * A member's Parcel connection, everything but the API key. It is the
 * household default when the household's one stored default names this member.
 */
async function parcelStatus(
  account: ParcelAccountHandle,
  input: {
    ledgerPartyId: string;
    defaultPartyId: string | null;
    syncDays: SyncActivityDay[];
  },
): Promise<ParcelStatusOut> {
  const now = Date.now();
  const [state, gate, quotas, burst] = await Promise.all([
    account.getAccountState(),
    account.gateState(),
    account.getQuotaStatus(PARCEL_QUOTAS),
    account.burstState(),
  ]);
  const connected = state.provider === "parcel" && state.connected;
  const meta = readParcelMeta(state);
  const retryAfterMs = gate.retryAt
    ? Math.max(0, Date.parse(gate.retryAt) - now)
    : 0;
  const capReachedAt = iso(meta.capReachedAtMs);
  const recentDeliveryCount = meta.recentDeliveryCount ?? null;
  const burstActive =
    connected && burst !== null && Date.parse(burst.expiresAt) > now;
  const issue = !connected
    ? null
    : retryAfterMs > 0
      ? `Parcel calls are paused${gate.lastErrorDetail ? `: ${gate.lastErrorDetail}` : "."}`
      : capReachedAt
        ? "Parcel's delivery store is full; clear completed deliveries in Parcel (web.parcelapp.net)."
        : gate.lastErrorDetail;
  return {
    connected,
    accountLabel: state.accountLabel,
    isHouseholdDefault:
      connected && input.defaultPartyId === input.ledgerPartyId,
    recentDeliveryCount,
    capWarning:
      capReachedAt !== null ||
      (recentDeliveryCount ?? 0) >= PARCEL_CAP_WARNING_AT,
    capReachedAt,
    burstActive,
    burstUntil: burstActive ? burst.expiresAt : null,
    burstIntervalMs: burstActive ? burst.intervalMs : null,
    issue,
    retryAfterMs,
    quotas: {
      read: quotaOut(PARCEL_READ_QUOTA, quotas),
      add: quotaOut(PARCEL_ADD_QUOTA, quotas),
    },
    lastSyncedAt: iso(meta.lastSyncedAtMs),
    lastUpstream429At: gate.lastUpstream429At,
    syncDays: connected ? input.syncDays : [],
  };
}

/** The member's status against the household's stored default. */
export async function memberParcelStatus(
  db: Database,
  account: ParcelAccountHandle,
  ledgerPartyId: string,
  householdDefault: ParcelHouseholdDefault = cronGateParcelHouseholdDefault,
) {
  const [defaultPartyId, syncDays] = await Promise.all([
    householdDefault.get(),
    readParcelSyncDays(db, ledgerPartyId),
  ]);
  return parcelStatus(account, { ledgerPartyId, defaultPartyId, syncDays });
}

/**
 * Checks the pasted key with one live read, then stores it. A refused key
 * stores nothing and leaves an existing connection untouched. Storing a key
 * starts a new connection generation (the account object bumps it), resets
 * the cap pause and last sync, and releases every registration made under the
 * previous key, so the new key's store reconciles them afresh and their
 * tracking pages poll meanwhile. A key that reads proves Parcel admits calls
 * now, so any standing gate backoff lifts.
 */
export async function connectParcel(
  db: Database,
  input: {
    ledgerPartyId: string;
    account: ParcelAccountHandle;
    connect: ParcelConnectInput;
  },
  upstream?: typeof fetch,
  householdDefault: ParcelHouseholdDefault = cronGateParcelHouseholdDefault,
): Promise<ParcelStatusOut> {
  const { account, connect } = input;
  const probe = await new ParcelClient(account, upstream).probeKey(
    connect.apiKey,
  );
  if (probe.kind !== "ok")
    throw createAppError(
      "PARCEL_KEY_REFUSED",
      `Parcel didn't accept this API key: ${probe.detail}`,
    );
  await withParcelConnectionLock(db, input.ledgerPartyId, async (tx) => {
    const stored = await account.setCredentials({
      provider: "parcel",
      credentials: { apiKey: connect.apiKey },
      ...(connect.accountLabel !== undefined && {
        accountLabel: connect.accountLabel,
      }),
    });
    await patchParcelMeta(account, {
      recentDeliveryCount: probe.deliveries.length + probe.malformed,
      capReachedAtMs: null,
      lastSyncedAtMs: null,
    });
    await releaseTrackingRegistrationsForAccount(tx, {
      provider: "parcel",
      ledgerPartyId: input.ledgerPartyId,
      at: new Date(),
      beforeGeneration: readParcelMeta(stored).connectionGeneration ?? 0,
      reason: "The Parcel key changed; the new key's account reconciles it.",
    });
    const gate = await account.gateState();
    if (gate.retryAt && Date.parse(gate.retryAt) > Date.now())
      await account.clearRateLimit();
    if (connect.isHouseholdDefault === true)
      await householdDefault.set(input.ledgerPartyId);
    else if (connect.isHouseholdDefault === false)
      await householdDefault.clearIf(input.ledgerPartyId);
  });
  return memberParcelStatus(db, account, input.ledgerPartyId, householdDefault);
}

export async function setParcelHouseholdDefault(
  db: Database,
  input: {
    ledgerPartyId: string;
    account: ParcelAccountHandle;
    isHouseholdDefault: boolean;
  },
  householdDefault: ParcelHouseholdDefault = cronGateParcelHouseholdDefault,
): Promise<ParcelStatusOut> {
  const state = await input.account.getAccountState();
  if (state.provider !== "parcel" || !state.connected)
    throw createAppError(
      "PARCEL_NOT_CONNECTED",
      "Connect Parcel before choosing the household default.",
    );
  if (input.isHouseholdDefault) await householdDefault.set(input.ledgerPartyId);
  else await householdDefault.clearIf(input.ledgerPartyId);
  return memberParcelStatus(
    db,
    input.account,
    input.ledgerPartyId,
    householdDefault,
  );
}

/**
 * Clears the key, buffers and burst alarm (a new connection generation),
 * drops the household default if it was this member, and hands every
 * registration still bound to this account (pending, uncertain, paused,
 * registered or synced) back to tracking-page polling.
 */
export async function disconnectParcel(
  db: Database,
  input: { ledgerPartyId: string; account: ParcelAccountHandle },
  householdDefault: ParcelHouseholdDefault = cronGateParcelHouseholdDefault,
): Promise<ParcelStatusOut> {
  await withParcelConnectionLock(db, input.ledgerPartyId, async (tx) => {
    const disconnected = await input.account.disconnect();
    await householdDefault.clearIf(input.ledgerPartyId);
    await releaseTrackingRegistrationsForAccount(tx, {
      provider: "parcel",
      ledgerPartyId: input.ledgerPartyId,
      beforeGeneration: readParcelMeta(disconnected).connectionGeneration ?? 0,
      at: new Date(),
    });
  });
  return memberParcelStatus(
    db,
    input.account,
    input.ledgerPartyId,
    householdDefault,
  );
}

/**
 * Settings and delayed Parcel responses share this lock. Only hold it around
 * local writes and account RPCs, never during the provider request.
 */
export function withParcelConnectionLock<T>(
  db: Database,
  ledgerPartyId: string,
  write: (tx: Database) => Promise<T>,
): Promise<T> {
  return withTransactionDatabase(db, async (tx) => {
    const lockKey = `parcel-connection:${ledgerPartyId}`;
    await getDb(tx).execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`,
    );
    return write(tx);
  });
}

/** A sync summary named by the member's shortcode instead of storage ids. */
export function parcelSummaryOut(
  summary: ParcelSyncSummary,
  ledgerPartyShortcode: LedgerPartyShortcode,
): ParcelSyncSummaryOut {
  return { ...summary, ledgerPartyId: ledgerPartyShortcode };
}
