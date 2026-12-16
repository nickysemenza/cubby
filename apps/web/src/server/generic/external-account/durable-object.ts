import type { DurableObjectState } from "@cloudflare/workers-types";
import type { ProviderGateState } from "@cubby/schemas/provider-gate";
import { z } from "zod";

import { SqlDurableObject } from "~/server/durable-sql-object";
import type {
  DurableSqlOperation,
  DurableSqlResult,
} from "~/server/durable-sql-rpc";
import {
  gateStatus,
  quietHoursEndAt,
} from "~/server/machinery/cron-gate/policy";
import { createLogger } from "~/server/observability/log";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  type BackgroundJobMessage,
} from "~/server/worker/background-jobs";

import { initializeExternalAccount } from "./repo/external-account-initialization";
import { ExternalAccountStore } from "./repo/store";
import type {
  ExternalAccountBurst,
  ExternalAccountCoreRpc,
  ExternalAccountGateOutcome,
  ExternalAccountJson,
  ExternalAccountJsonObject,
  ExternalAccountMetaPatch,
  ExternalAccountProvider,
  ExternalAccountQuotaPolicy,
  ExternalAccountReserveOptions,
  ExternalAccountStatePatch,
} from "./rpc";

const log = createLogger("external-account.do");

/** Daytime burst polling cadence while a delivery is out or due today. */
const EXTERNAL_ACCOUNT_BURST_INTERVAL_MS = 15 * 60_000;
/** A burst nobody renews stops on its own after this long. */
const BURST_MAX_MS = 24 * 60 * 60_000;
const BURST_KEY = "external:burst";

const burstEntry = z.object({
  ledgerPartyId: z.string().min(1),
  intervalMs: z.number().int().positive(),
  nextAt: z.number(),
  expiresAt: z.number(),
});
type BurstEntry = z.infer<typeof burstEntry>;

const burstView = (entry: BurstEntry): ExternalAccountBurst => ({
  ledgerPartyId: entry.ledgerPartyId,
  intervalMs: entry.intervalMs,
  nextAt: new Date(entry.nextAt).toISOString(),
  expiresAt: new Date(entry.expiresAt).toISOString(),
});

/**
 * One provider account per `${provider}:${ledgerPartyId}` (ADR 0034): its
 * credentials, the provider gate, exact quota windows and provider buffers in
 * one SQLite transaction. Provider-specific RPC (Shop's OAuth and paced MCP
 * reads) layers on through the protected hooks; the alarm also drives Parcel's
 * daytime burst polling, never during household quiet hours.
 */
export class ExternalAccountDurableObjectCore
  extends SqlDurableObject
  implements ExternalAccountCoreRpc
{
  protected readonly store: ExternalAccountStore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new ExternalAccountStore(ctx.storage);
    void ctx.blockConcurrencyWhile(() =>
      initializeExternalAccount(ctx.storage),
    );
  }

  /** Provider work for a daytime alarm, such as Shop's paced prefetch. */
  protected async onProviderAlarm(_now: number): Promise<void> {}
  /** Provider deadlines the alarm must wake for. */
  protected providerAlarmCandidates(_now: number): number[] {
    return [];
  }
  /** Runs inside the transaction that clears the gate. */
  protected onRateLimitCleared(_now: number): void {}
  /** Provider teardown (Shop revokes its grant) before credentials clear. */
  protected async beforeDisconnect(): Promise<void> {}
  /** Whether the provider's credentials still work now (Shop: token expiry). */
  protected providerConnected(_now: number): boolean {
    return this.store.connected();
  }
  /** Callers waiting on this account, which turn quiet hours into a gate status. */
  protected waitingRunCount(): number {
    return 0;
  }

  /**
   * Operator SQL sees the schema only: `account_state.credentials_json` holds
   * provider API keys and OAuth tokens, so no query or write is ever admitted.
   */
  override operatorSql(input: DurableSqlOperation): DurableSqlResult {
    if (input?.kind === "schema") return super.operatorSql(input);
    return {
      ok: false,
      error:
        "External account storage holds credentials; only its schema is inspectable.",
    };
  }

  protected async publishGateChange() {
    try {
      await this.env.DB_FRESHNESS?.getByName("household").publishChanges({
        providerGate: null,
        machinery: null,
      });
    } catch {
      // SILENT: Best-effort UI refresh doorbell; clients resync on reconnect or next read.
    }
  }

  async getAccountState() {
    return this.store.accountState();
  }

  async setAccountState(patch: ExternalAccountStatePatch) {
    this.store.writeAccount(patch);
    await this.publishGateChange();
    return this.store.accountState();
  }

  async patchAccountMeta(input: {
    provider: ExternalAccountProvider;
    patch: ExternalAccountMetaPatch;
  }) {
    this.store.patchMeta(input.provider, input.patch);
    await this.publishGateChange();
    return this.store.accountState();
  }

  async setCredentials(input: {
    provider: ExternalAccountProvider;
    credentials: ExternalAccountJsonObject | null;
    accountLabel?: string | null;
  }) {
    this.store.transaction(() => {
      this.store.writeAccount({
        provider: input.provider,
        credentials: input.credentials,
        connected: input.credentials !== null,
        ...(input.accountLabel !== undefined && {
          accountLabel: input.accountLabel,
        }),
      });
      this.store.bumpConnectionGenerationInTransaction(input.provider);
    });
    await this.publishGateChange();
    return this.store.accountState();
  }

  async disconnect() {
    await this.beforeDisconnect();
    const provider = this.store.provider();
    this.store.transaction(() => {
      if (provider) {
        this.store.writeAccount({
          provider,
          connected: false,
          credentials: null,
        });
        this.store.bumpConnectionGenerationInTransaction(provider);
      }
      // Provider quotas stay: a reconnected key still owes its daily usage.
      this.store.clearKv();
    });
    await this.ctx.storage.deleteAlarm();
    await this.publishGateChange();
    return this.store.accountState();
  }

  async gateState() {
    const now = Date.now();
    return this.store.gate(now, this.providerConnected(now));
  }

  async providerGateState(input: {
    provider: ProviderGateState["provider"];
    gateKey: string;
    label: string;
  }): Promise<ProviderGateState> {
    const now = Date.now();
    const gate = this.store.gate(now, this.providerConnected(now));
    const waitingRunCount = this.waitingRunCount();
    const { status, blockedUntil } = gateStatus({
      now,
      connected: gate.connected,
      blockedUntilMs: this.store.blockedUntilMs(),
      blockedStatus: gate.status === "funding" ? "funding" : "rate_limited",
      waitingRunCount,
    });
    return {
      gateKey: input.gateKey,
      provider: input.provider,
      label: input.label,
      connected: gate.connected,
      status,
      blockedUntil,
      streak: gate.streak,
      upstream429Count: gate.upstream429Count,
      localDeferralCount: gate.localDeferralCount,
      lastErrorDetail: gate.lastErrorDetail,
      waitingRunCount,
      updatedAt: gate.updatedAt,
    };
  }

  async reportGateOutcome(outcome: ExternalAccountGateOutcome) {
    this.store.settle(outcome);
    if (outcome.kind !== "ok") {
      await this.rearmAlarm();
      await this.publishGateChange();
    }
    return this.gateState();
  }

  async clearRateLimit() {
    const now = Date.now();
    this.store.transaction(() => {
      this.store.clearRateLimit(now);
      this.onRateLimitCleared(now);
    });
    await this.rearmAlarm(now);
    await this.publishGateChange();
    return this.store.gate(now, this.providerConnected(now));
  }

  async reserveQuota(
    input: {
      quotas: readonly ExternalAccountQuotaPolicy[];
    } & ExternalAccountReserveOptions,
  ) {
    const reservation = this.store.reserve(input.quotas, Date.now(), input);
    if (
      !reservation.ok &&
      reservation.reason !== "disconnected" &&
      reservation.reason !== "cap_paused"
    )
      await this.publishGateChange();
    return reservation;
  }

  async getQuotaStatus(quotas: readonly ExternalAccountQuotaPolicy[]) {
    return this.store.quotaStatus(quotas);
  }

  async getKv(key: string): Promise<ExternalAccountJson | null> {
    return z.json().safeParse(this.store.getKv(key)).data ?? null;
  }

  async setKv(key: string, value: ExternalAccountJson) {
    this.store.setKv(key, value);
  }

  async deleteKv(key: string) {
    return this.store.deleteKv(key);
  }

  private burst(): BurstEntry | null {
    return burstEntry.safeParse(this.store.getKv(BURST_KEY)).data ?? null;
  }

  async scheduleBurstAlarm(input: {
    ledgerPartyId: string;
    intervalMs?: number;
    untilMs?: number;
  }) {
    const now = Date.now();
    const intervalMs = input.intervalMs ?? EXTERNAL_ACCOUNT_BURST_INTERVAL_MS;
    const existing = this.burst();
    const entry: BurstEntry = {
      ledgerPartyId: input.ledgerPartyId,
      intervalMs,
      // Re-arming from each sync keeps the running cadence instead of pushing it out.
      nextAt:
        existing?.ledgerPartyId === input.ledgerPartyId
          ? Math.min(existing.nextAt, now + intervalMs)
          : now + intervalMs,
      expiresAt: Math.min(
        input.untilMs ?? now + BURST_MAX_MS,
        now + BURST_MAX_MS,
      ),
    };
    this.store.setKv(BURST_KEY, entry, now);
    await this.rearmAlarm(now);
    return burstView(entry);
  }

  async burstState(): Promise<ExternalAccountBurst | null> {
    const burst = this.burst();
    return burst ? burstView(burst) : null;
  }

  async clearBurstAlarm() {
    this.store.deleteKv(BURST_KEY);
    await this.rearmAlarm();
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    // Quiet hours run nothing; the rearm below parks the alarm until morning.
    if (quietHoursEndAt(now) === null) {
      await this.onProviderAlarm(now);
      await this.runBurst(Date.now());
    }
    await this.rearmAlarm();
  }

  private async runBurst(now: number) {
    const burst = this.burst();
    if (!burst || burst.nextAt > now) return;
    if (burst.expiresAt <= now || this.store.provider() !== "parcel") {
      this.store.deleteKv(BURST_KEY);
      return;
    }
    await this.enqueue({
      version: BACKGROUND_JOB_MESSAGE_VERSION,
      kind: "parcel_burst_sync",
      ledgerPartyId: burst.ledgerPartyId,
    });
    const next = now + burst.intervalMs;
    // A poll that would land after 23:00 waits for the 07:00 morning instead.
    const nextAt = quietHoursEndAt(next) ?? next;
    // The enqueue yielded: a `clearBurstAlarm`, `disconnect` or newer schedule
    // may have run meanwhile. Re-read in one transaction and advance only the
    // burst this alarm fired, still due; a cleared burst stays cleared.
    this.store.transaction(() => {
      const current = this.burst();
      if (
        current &&
        current.ledgerPartyId === burst.ledgerPartyId &&
        current.nextAt <= now &&
        this.store.connected()
      )
        this.store.setKv(BURST_KEY, { ...current, nextAt });
    });
  }

  protected async enqueue(message: BackgroundJobMessage): Promise<boolean> {
    const queue = this.env.BACKGROUND_QUEUE;
    if (!queue) return false;
    try {
      await queue.send(message);
      return true;
    } catch (error) {
      log.error("external_account_enqueue_failed", {
        kind: message.kind,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  protected async rearmAlarm(now = Date.now()) {
    const candidates = this.providerAlarmCandidates(now);
    const burst = this.burst();
    if (burst) candidates.push(burst.nextAt);
    if (!candidates.length) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    let nextAt = Math.max(now + 1_000, Math.min(...candidates));
    const morning = quietHoursEndAt(nextAt);
    if (morning) nextAt = Math.max(nextAt, morning);
    await this.ctx.storage.setAlarm(nextAt);
  }
}
