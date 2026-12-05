import type { KernelWaitCause } from "@cubby/schemas/kernel/machinery";

import type { Database } from "~/server/db";

import type { HostedRunPurpose, RunActorStatus } from "./rpc";

export interface RunMetaSnapshot {
  runId: string;
  purpose: HostedRunPurpose;
  generation: number;
  trigger: string;
  memberRequested: boolean;
  status: RunActorStatus;
  waitCause: KernelWaitCause | null;
  gateKey: string | null;
  retryAtMs: number | null;
  attempts: number;
  lastError: string | null;
  commitSeqLanded: number;
  commitSeqNext: number;
  cancelRequestedAtMs: number | null;
  confirmDeadlineMs: number | null;
  input: Record<string, unknown>;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface PendingCommitRecord {
  seq: number;
  kind: string;
  payload: unknown;
  state: "pending" | "committed" | "fenced_out";
  attempts: number;
  appendedAtMs: number;
  committedAtMs: number | null;
  result: unknown;
}

export type RunTurnOutcome =
  | {
      kind: "continue";
      delayMs?: number;
      detail?: string | null;
    }
  | {
      kind: "wait";
      cause: KernelWaitCause;
      retryAtMs: number | null;
      gateKey?: string | null;
      detail?: string | null;
    }
  | {
      kind: "paused";
      retryAtMs?: number | null;
      detail?: string | null;
    }
  | {
      kind: "terminal";
      status: "completed" | "failed" | "cancelled";
      detail?: string | null;
      error?: string | null;
      /**
       * True when the runner already persisted or observed the terminal status
       * in Neon (so the DO can immediately deleteAll without a flush loop).
       */
      neonTerminalConfirmed?: boolean;
    };

export interface RunActorHost {
  readonly env: Env;
  readonly meta: RunMetaSnapshot;
  readCursor<T>(stepKey: string): T | null;
  writeCursor(stepKey: string, cursor: unknown): void;
  readFetchBuffer<T>(seq: number): { requestKey: string; page: T } | null;
  writeFetchBuffer(seq: number, requestKey: string, page: unknown): void;
  clearFetchBuffer(seq?: number): void;
  readPendingCommits(): PendingCommitRecord[];
  /** Atomically append a pending commit and optionally advance cursor_state in one SQLite TX. */
  stageCommit(input: {
    kind: string;
    payload: unknown;
    cursorUpdate?: { stepKey: string; cursor: unknown };
  }): { seq: number; expectedCommitSeq: number };
  markCommitLanded(seq: number, result?: unknown): void;
  markCommitFencedOut(seq: number): void;
  bumpPendingCommitAttempts(seq: number): void;
  /** Advance local landed seq after a direct fenced Neon write (used by multi-tx mail_discovery). */
  recordDirectCommitLanded(landedSeq: number): void;
  /** Adopt a newer Neon attempt generation in place instead of tearing down an active RunDO. */
  adoptGeneration(generation: number): void;
  appendStepLog(step: string, kind: string, detail?: unknown): void;
  isCancelled(): boolean;
  /** Opens a scoped Neon connection only when the turn actually needs Postgres. */
  withDatabase<T>(work: (db: Database) => Promise<T>): Promise<T>;
}
