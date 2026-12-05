import type { KernelWaitCause } from "@cubby/schemas/kernel/machinery";
import type {
  ProviderGateProvider,
  ProviderGateState,
} from "@cubby/schemas/provider-gate";

export interface ProviderGateConfigureInput {
  gateKey: string;
  provider: ProviderGateProvider;
  label: string;
  connected: boolean;
}

export interface ProviderGateAcquireInput {
  runId: string;
  /** Higher runs first: e.g. member = 100, incremental = 50, backfill = 10. */
  priority: number;
  respectQuietHours?: boolean;
  readyAtMs?: number;
  /** Where to deliver the wake: RunDO ("run") or legacy Pass queue ("pass"). */
  host?: "pass" | "run";
  now?: number;
}

export type ProviderGateAcquireResult =
  | { ok: true; leaseId: string }
  | {
      ok: false;
      cause: KernelWaitCause;
      retryAt: string | null;
      detail: string | null;
    };

export interface ProviderGateOutcomeInput {
  outcome: "ok" | "rate_limited" | "provider_capacity" | "funding";
  retryAfterMs?: number;
  detail?: string | null;
  now?: number;
}

export interface ProviderGateRpc {
  gateState(now?: number): Promise<ProviderGateState>;
  /** Raw upstream rate-limit/funding deadline without quiet-hours stretching. */
  enforcedRetryAt(now?: number): Promise<string | null>;
  configure(input: ProviderGateConfigureInput): Promise<ProviderGateState>;
  acquireOrPark(
    input: ProviderGateAcquireInput,
  ): Promise<ProviderGateAcquireResult>;
  reportOutcome(
    input: ProviderGateOutcomeInput,
  ): Promise<{ blockedUntil: string | null; state: ProviderGateState }>;
  cancelWaiter(runId: string): Promise<void>;
  clearGate(now?: number): Promise<ProviderGateState>;
}
