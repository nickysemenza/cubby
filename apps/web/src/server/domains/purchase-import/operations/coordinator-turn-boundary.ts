import type { CoordinatorPage } from "~/server/domains/purchase-agent/service/environment";
import { WorkDeferredError } from "~/server/kernel/work-errors";

export class TurnBoundaryReached extends WorkDeferredError {
  constructor() {
    super(
      "Coordinator page ended before sending the model turn",
      new Date(),
      "provider_capacity",
    );
  }
}

type Pause = Exclude<CoordinatorPage, { state: "idle" }>;

export class CoordinatorTurnBoundary {
  private page?: AbortController;
  private pending?: { pause: Pause; resume: () => void };
  private checkpointAt = Infinity;

  get checkpointRequested() {
    return Date.now() >= this.checkpointAt;
  }

  get parked(): Pause | undefined {
    return this.pending?.pause;
  }

  startPage(): AbortController {
    return (this.page = new AbortController());
  }

  stopSendingAt(at: number) {
    this.checkpointAt = at;
  }

  async beforeTurn(signal: AbortSignal, daylight: boolean, until?: Date) {
    if (until && until.getTime() > Date.now()) {
      await this.park({ state: "waiting", at: until.getTime() }, signal);
    } else if (daylight) {
      await this.park({ state: "daylight" }, signal);
    } else if (this.checkpointRequested) {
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
