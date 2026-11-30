import type {
  WorkSchedule,
  EditWorkSchedule,
  OpenWorkWindowInput,
  WorkWindow,
} from "@cubby/schemas/kernel/work-windows";

import type { DatabaseChanges } from "~/lib/doorbell";
// Types only, with the shared doorbell payload: the global
// worker-environment.d.ts reaches this file through worker-bindings.ts, and
// tsc re-checks the whole program after an edit to anything it reaches
// (`git show 18f8bd430:docs/reports/local-check-performance.md`).

/** What callers reach through the `DB_FRESHNESS` stub; the Durable Object implements it. */
export type ScheduleEditResult =
  | { kind: "saved"; schedule: WorkSchedule }
  | { kind: "conflict" };

/** `open`: a window already admitted routine work, so none was added. */
export type OneOffWindowResult =
  | { kind: "opened" | "open"; window: WorkWindow; schedule: WorkSchedule }
  | { kind: "too_close"; next: WorkWindow };

export interface DatabaseFreshnessRpc {
  readWorkSchedule(): Promise<WorkSchedule>;
  acknowledgeOpening(occurrence: string, version: number): Promise<void>;
  scheduledOpening(
    tick: number,
  ): Promise<{ schedule: WorkSchedule; window: WorkWindow } | null>;
  editWorkSchedule(input: EditWorkSchedule): Promise<ScheduleEditResult>;
  addOneOffWindow(input: OpenWorkWindowInput): Promise<OneOffWindowResult>;
  publishChanges(changes: DatabaseChanges): Promise<void>;
  armWakeRecovery(input: {
    token: string;
    at: string | null;
    ring?: true;
  }): Promise<void>;
  /** True when an existing replay owns the legacy message or its token is settled. */
  hasPendingWakeRecovery(token: string): Promise<boolean>;
  claimWakeRecoveryBatch(
    id: string,
    tokens: readonly string[],
  ): Promise<string[]>;
  ackWakeRecovery(tokens: readonly string[], batchId?: string): Promise<void>;
  fetch(request: Request): Promise<Response>;
}
