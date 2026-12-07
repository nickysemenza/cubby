import { SqlDurableObject } from "~/server/durable-sql-object";

import type {
  RunDurableObjectImpl,
  RunDurableObjectLoaders,
} from "./durable-object-impl";
import type {
  RunActorRpc,
  RunActorState,
  RunCancelInput,
  RunEnqueueEventOptions,
  RunResumeInput,
  RunStartInput,
  RunWakeOptions,
} from "./rpc";

const RUN_LOADERS: RunDurableObjectLoaders = {
  loadDb: () => import("~/server/db"),
  loadFence: () => import("./fence"),
  loadShopSync: () => import("~/server/workflows/runs/hosted-shop-sync"),
  loadMailDiscovery: () => import("./mail-discovery-runner"),
  loadCoordinator: () => import("./coordinator-runner"),
  loadStepRun: () => import("./step-run-runner"),
  loadMailReclassify: () => import("./mail-reclassify-runner"),
};

/**
 * Thin Durable Object shell exported from `cf-server.ts`; loads the Run actor
 * implementation on first invocation so cold Worker entries stay lean.
 */
export class RunDurableObject extends SqlDurableObject implements RunActorRpc {
  private impl?: Promise<RunDurableObjectImpl>;

  private getImpl(): Promise<RunDurableObjectImpl> {
    this.impl ??= import("./durable-object-impl")
      .then(
        ({ RunDurableObjectImpl }) =>
          new RunDurableObjectImpl(this.ctx, () => this.env, RUN_LOADERS),
      )
      .catch((error) => {
        this.impl = undefined;
        throw error;
      });
    return this.impl;
  }

  protected override async onOperatorWrite(): Promise<void> {
    await (await this.getImpl()).onOperatorWrite();
  }

  async state(): Promise<RunActorState> {
    return (await this.getImpl()).state();
  }

  async start(input: RunStartInput): Promise<RunActorState> {
    return (await this.getImpl()).start(input);
  }

  async confirm(generation?: number): Promise<RunActorState> {
    return (await this.getImpl()).confirm(generation);
  }

  async wake(
    reason?: string,
    runAfterMs?: number,
    options?: RunWakeOptions,
  ): Promise<RunActorState> {
    return (await this.getImpl()).wake(reason, runAfterMs, options);
  }

  async pause(reason?: string): Promise<RunActorState> {
    return (await this.getImpl()).pause(reason);
  }

  async resume(input: RunResumeInput): Promise<RunActorState> {
    return (await this.getImpl()).resume(input);
  }

  async cancel(input?: RunCancelInput): Promise<RunActorState> {
    return (await this.getImpl()).cancel(input);
  }

  async promote(generation?: number): Promise<RunActorState> {
    return (await this.getImpl()).promote(generation);
  }

  async retrySlice(generation?: number): Promise<RunActorState> {
    return (await this.getImpl()).retrySlice(generation);
  }

  async enqueueEvent(
    event: Record<string, unknown>,
    options?: RunEnqueueEventOptions,
  ): Promise<RunActorState> {
    return (await this.getImpl()).enqueueEvent(event, options);
  }

  async alarm(): Promise<void> {
    return (await this.getImpl()).alarm();
  }
}
