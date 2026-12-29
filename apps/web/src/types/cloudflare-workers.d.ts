// Native configuration owns Env through worker-environment.d.ts. The
// full Workers library cannot share this app's DOM type graph because both
// runtimes define Element; these imported platform types keep the module
// boundary aligned with the current Workers release without merging globals.
declare module "cloudflare:workers" {
  import type {
    DurableObjectState,
    ExecutionContext,
    Rpc,
    Tracing,
    WorkflowEvent,
    WorkflowStep,
  } from "@cloudflare/workers-types";

  export type { WorkflowEvent, WorkflowStep };

  export abstract class RpcTarget implements Rpc.RpcTargetBranded {
    [Rpc.__RPC_TARGET_BRAND]: never;
  }

  export abstract class DurableObject<Environment> {
    protected readonly ctx: DurableObjectState;
    protected readonly env: Environment;
    constructor(ctx: DurableObjectState, env: Environment);
  }

  export abstract class WorkflowEntrypoint<Environment, Params> {
    protected readonly ctx: ExecutionContext;
    protected readonly env: Environment;
    constructor(ctx: ExecutionContext, env: Environment);
    abstract run(
      event: Readonly<WorkflowEvent<Params>>,
      step: WorkflowStep,
    ): Promise<object>;
  }

  export abstract class WorkerEntrypoint<Environment> {
    protected readonly ctx: ExecutionContext;
    protected readonly env: Environment;
    constructor(ctx: ExecutionContext, env: Environment);
  }

  export const env: Env;
  export const tracing: Tracing;
}

interface Env {
  /** Filled from Secrets Store by `store-secrets.ts`; plain values locally. */
  AI_GATEWAY_API_KEY: string;
  /** The retired auth secret, present only while its sessions can be live. */
  BETTER_AUTH_LEGACY_SECRET?: string;
  PUBLIC_MANUAL_RUNNER_TOKEN?: string;
  PUBLIC_MANUAL_CATALOG_BASE?: string;
  PUBLIC_MANUAL_CATALOG_KEY?: string;
  HYPERDRIVE_STRONG_STATEMENT_TIMEOUT_MS: string;
  /** Local development and provider harness overrides. */
  DATABASE_URL?: string;
  UPC_UPSTREAM_DISABLED?: string;
  E2E_GOOGLE_PROVIDER_URL?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** Workerd harness only; see `RequestDbConnections.poolIdleTimeoutMs`. */
  CUBBY_TEST_POOL_IDLE_TIMEOUT_MS?: string;
  /** Workerd harness only; requires a strong login with this verified default. */
  CUBBY_TEST_STRONG_STATEMENT_TIMEOUT_MS?: string;
  /** Workerd harness only; see `PurchaseAgentEnvironment.settlementPollMs`. */
  CUBBY_TEST_SETTLEMENT_POLL_MS?: string;
}
