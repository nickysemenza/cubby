import type { DatabaseChanges } from "~/lib/doorbell";
// Types only, with the shared doorbell payload: the global
// worker-environment.d.ts reaches this file through worker-bindings.ts, and
// tsc re-checks the whole program after an edit to anything it reaches
// (`git show 18f8bd430:docs/reports/local-check-performance.md`).

/** What callers reach through the `DB_FRESHNESS` stub; the Durable Object implements it. */
export interface DatabaseFreshnessRpc {
  publishChanges(changes: DatabaseChanges): Promise<void>;
  armWakeRecovery(input: {
    token: string;
    at: string | null;
    ring?: true;
  }): Promise<void>;
  ackWakeRecovery(tokens: readonly string[]): Promise<void>;
  fetch(request: Request): Promise<Response>;
}
