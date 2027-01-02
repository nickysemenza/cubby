// Contract only, importing nothing: the global worker-environment.d.ts reaches
// this file through worker-bindings.ts, and tsc re-checks the whole program
// after an edit to anything it reaches.

/** The `RunServices` methods that execute in `PurchaseRunServices`. */
export const REMOTE_RUN_SERVICES = [
  "authorize",
  "loadScope",
  "readRepair",
  "writeRepair",
  "productResearchReserve",
  "productResearchVerify",
  "receiptWork",
  "mcpFetch",
  "claimNextWork",
  "stopForReview",
  "reconcileSettledRun",
  "enqueueBrowserCommand",
  "readBrowserCommand",
  "saveBrowserRepairProposal",
  "settledRepairSignals",
] as const;
export type RemoteRunService = (typeof REMOTE_RUN_SERVICES)[number];

/** The Run and live turn a call acts under. The callee checks both in Postgres. */
export type RunServiceTurn = {
  runId: string;
  token: string;
  generation: string;
  /** Telemetry only: whether the call really left the coordinator's isolate. */
  callerIsolateId: string;
};

/** An error as plain fields: RPC keeps no class, and may drop what it cannot copy. */
export type RunServiceFailure = {
  name: string;
  message: string;
  code?: string;
  reason?: string;
  retryable: boolean;
};
/** The callee answers its own errors, so a rejected call only means a lost answer. */
export type RunServiceAnswer =
  | { ok: true; value: unknown }
  | { ok: false; error: RunServiceFailure };

/** Questions the callee asks back while the call runs. */
export type RunServiceCaller = {
  /** Whether the coordinator still holds the exact claim that sent this call. */
  holds: () => Promise<boolean>;
  /** Settles when the call ends, with the abort's reason if it was canceled. */
  canceled: () => Promise<{ name: string; message: string } | null>;
};

export interface RunServiceRpc {
  call(
    turn: RunServiceTurn,
    method: RemoteRunService,
    args: unknown[],
    caller: RunServiceCaller,
  ): Promise<RunServiceAnswer>;
}

/** A placed step's route to the same entrypoint. Null means it never started the call. */
export type RunServiceCall = (
  ...args: Parameters<RunServiceRpc["call"]>
) => Promise<RunServiceAnswer | null>;
