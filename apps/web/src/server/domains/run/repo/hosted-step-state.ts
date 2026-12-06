import { AsyncLocalStorage } from "node:async_hooks";

import type { ExecutionWaitReason } from "@cubby/schemas/execution";

export interface HostedStepPauseState {
  stepKey: string;
  reason: string;
  untilMs: number | null;
  waitReason?: ExecutionWaitReason;
}

export interface HostedStepCursorEntry {
  cursor: unknown;
  pendingPages: number;
  dirty: boolean;
}

/**
 * Pure domain port backed by `RunDurableObject.cursor_state` when a step Run
 * executes inside `RunDO`. Keeps intermediate per-page cursors, pending empty
 * page counts, and active step pause deadlines in DO SQLite to avoid redundant
 * Neon `"RunStep"` reads and writes during multi-page sweeps and maintenance.
 */
export interface HostedStepStatePort {
  readStepCursor(stepKey: string): HostedStepCursorEntry | null;
  writeStepCursor(stepKey: string, entry: HostedStepCursorEntry): void;
  clearStepCursor(stepKey: string): void;
  listDirtyCursors(): Array<{ stepKey: string; entry: HostedStepCursorEntry }>;
  readPause(): HostedStepPauseState | null;
  writePause(pause: HostedStepPauseState | null): void;
}

const hostedStepStateStorage = new AsyncLocalStorage<HostedStepStatePort>();

export function withHostedStepState<T>(
  port: HostedStepStatePort,
  work: () => Promise<T>,
): Promise<T> {
  return hostedStepStateStorage.run(port, work);
}

export function currentHostedStepState(): HostedStepStatePort | undefined {
  return hostedStepStateStorage.getStore();
}
