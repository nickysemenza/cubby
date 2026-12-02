import type { CoordinatorPage } from "~/server/domains/purchase-agent/service/environment";

type Pause = Exclude<CoordinatorPage, { state: "idle" }>;

export class CoordinatorTurnBoundary {
  private page?: AbortController;
  private pending?: { pause: Pause; resume: () => void };
  private checkpoint = false;

  get checkpointRequested() {
    return this.checkpoint;
  }

  get parked(): Pause | undefined {
    return this.pending?.pause;
  }

  startPage(): AbortController {
    this.checkpoint = false;
    return (this.page = new AbortController());
  }

  requestCheckpoint(page: AbortController) {
    if (this.page === page) this.checkpoint = true;
  }

  async beforeTurn(signal: AbortSignal, daylight: boolean, until?: Date) {
    if (until && until.getTime() > Date.now()) {
      await this.park({ state: "waiting", at: until.getTime() }, signal);
    } else if (daylight) {
      await this.park({ state: "daylight" }, signal);
    } else if (this.checkpoint) {
      await this.park({ state: "checkpoint" }, signal);
    }
  }

  finishPage(page: AbortController) {
    if (this.page === page) this.page = undefined;
  }

  resume() {
    this.pending?.resume();
  }

  private async park(pause: Pause, signal: AbortSignal) {
    signal.throwIfAborted();
    const resumed = Promise.withResolvers<void>();
    const pending = { pause, resume: resumed.resolve };
    const abort = () => resumed.reject(signal.reason);
    this.pending = pending;
    signal.addEventListener("abort", abort, { once: true });
    this.page?.abort();
    try {
      await resumed.promise;
    } finally {
      signal.removeEventListener("abort", abort);
      if (this.pending === pending) this.pending = undefined;
    }
  }
}
