import type { CoordinatorPage } from "~/server/domains/purchase-agent/service/environment";
import { WorkDeferredError } from "~/server/errors/work-errors";

export class TurnBoundaryReached extends WorkDeferredError {
  constructor() {
    super(
      "Coordinator page ended before sending the model turn",
      new Date(),
      "provider_capacity",
    );
  }
}

type Pause = Exclude<CoordinatorPage, { state: "idle" | "busy" }>;

/**
 * Cap consecutive model turns inside one Durable Object `work` RPC so fast
 * models checkpoint cleanly, resetting the per-RPC CPU budget and letting V8
 * collect heap between pages.
 */
const MAX_TURNS_PER_PAGE = 6;

export class CoordinatorTurnBoundary {
  private page?: AbortController;
  private pending?: { pause: Pause; resume: () => void };
  private checkpointAt = Infinity;
  private pageTurns = 0;

  constructor(private readonly maxTurnsPerPage = MAX_TURNS_PER_PAGE) {}

  get checkpointRequested() {
    return (
      Date.now() >= this.checkpointAt || this.pageTurns > this.maxTurnsPerPage
    );
  }

  get parked(): Pause | undefined {
    return this.pending?.pause;
  }

  startPage(): AbortController {
    this.pageTurns = 0;
    return (this.page = new AbortController());
  }

  stopSendingAt(at: number) {
    this.checkpointAt = at;
  }

  async beforeTurn(signal: AbortSignal, daylight: boolean, until?: Date) {
    if (until !== undefined) {
      if (until.getTime() > Date.now())
        await this.park({ state: "waiting", at: until.getTime() }, signal);
      return;
    }
    if (daylight) {
      await this.park({ state: "daylight" }, signal);
    } else if (
      this.checkpointRequested ||
      this.pageTurns >= this.maxTurnsPerPage
    ) {
      await this.park({ state: "checkpoint" }, signal);
    }
    this.pageTurns++;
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
