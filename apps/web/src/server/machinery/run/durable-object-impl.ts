import type { DurableObjectState } from "@cloudflare/workers-types";
import {
  kernelWaitCause,
  type KernelWaitCause,
} from "@cubby/schemas/kernel/machinery";
import type { ActiveRunSummary } from "@cubby/schemas/provider-gate";
import { createLogger } from "@cubby/worker-tracing";
import { and, asc, desc, eq, lt, lte } from "drizzle-orm";
import {
  drizzle,
  type DrizzleSqliteDODatabase,
} from "drizzle-orm/durable-sqlite";
import { z } from "zod";

import { runWithExecutionCtx, withCfEnv } from "~/server/cf-env";
import type { Database } from "~/server/db";
import { retryDoCall } from "~/server/lib/do-retry";

import type {
  PendingCommitRecord,
  RunActorHost,
  RunMetaSnapshot,
  RunTurnOutcome,
} from "./host";
import { initializeRunActor } from "./initialization";
import type {
  HostedRunPurpose,
  RunActorRpc,
  RunActorState,
  RunActorStatus,
  RunCancelInput,
  RunEnqueueEventOptions,
  RunResumeInput,
  RunStartInput,
  RunWakeOptions,
} from "./rpc";
import {
  cursorState,
  fetchBuffer,
  pendingCommit,
  runMeta,
  stepLog,
} from "./sql-schema";

const log = createLogger("machinery.run");
const SINGLETON_ROW_ID = 1;
const DRAIN_ADMITTED_STEP_KEY = "_drain_admitted";
const MAX_STEP_LOG_ROWS = 200;
const MAX_UNCAUGHT_ATTEMPTS = 8;
const DEFAULT_CONFIRM_WINDOW_MS = 60_000;
const IMMEDIATE_ALARM_DELAY_MS = 50;
const MACHINERY_LOCATION_HINT = "wnam" as const;

type RunDb = DrizzleSqliteDODatabase;

const hostedRunPurposeSchema = z.enum([
  "shop_sync",
  "mail_discovery",
  "mail_import",
  "photo_inventory",
  "sweep",
  "maintenance",
  "mail_reclassify",
]);
const runActorStatusSchema = z.enum([
  "starting",
  "confirmed",
  "running",
  "parked",
  "flushing",
  "finishing",
  "completed",
  "failed",
  "cancelled",
]);
const terminalStatusSchema = z.enum(["completed", "failed", "cancelled"]);
const pendingCommitStateSchema = z.enum(["pending", "committed", "fenced_out"]);

function isTerminalStatus(
  status: string,
): status is "completed" | "failed" | "cancelled" {
  return (
    status === "completed" || status === "failed" || status === "cancelled"
  );
}

function parsePurpose(value: string): HostedRunPurpose {
  return hostedRunPurposeSchema.parse(value);
}

function parseStatus(value: string): RunActorStatus {
  const parsed = runActorStatusSchema.safeParse(value);
  return parsed.success ? parsed.data : "failed";
}

function parseTerminalStatus(
  value: string | null,
): "completed" | "failed" | "cancelled" {
  const parsed = terminalStatusSchema.safeParse(value);
  return parsed.success ? parsed.data : "failed";
}

function parseWaitCause(value: string | null): KernelWaitCause | null {
  if (!value) return null;
  const parsed = kernelWaitCause.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function parseCommitState(value: string): PendingCommitRecord["state"] {
  const parsed = pendingCommitStateSchema.safeParse(value);
  return parsed.success ? parsed.data : "pending";
}

function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed = z.record(z.string(), z.unknown()).safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

function parseJsonUnknown(raw: string | null): unknown {
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** Transient database/network connectivity failures should not burn Run attempts. */
function isTransientDatabaseError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? `${error.name} ${error.message}`
      : String(error ?? "");
  return /DATABASE_CONNECTION_TIMEOUT|timeout exceeded when trying to connect|ECONNREFUSED|ECONNRESET|ETIMEDOUT|connection terminated|57P01|53300|08006|08001|fetch failed|network connection lost/iu.test(
    message,
  );
}

function emptyPublicState(): RunActorState {
  return {
    runId: "",
    purpose: null,
    generation: 0,
    trigger: null,
    memberRequested: false,
    status: "empty",
    waitCause: null,
    gateKey: null,
    retryAt: null,
    attempts: 0,
    lastError: null,
    commitSeqLanded: 0,
    commitSeqNext: 1,
    cancelRequestedAt: null,
    updatedAt: null,
  };
}

export interface RunDurableObjectLoaders {
  loadDb: () => Promise<typeof import("~/server/db")>;
  loadFence: () => Promise<typeof import("./fence")>;
  loadShopSync: () => Promise<
    typeof import("~/server/workflows/runs/hosted-shop-sync")
  >;
  loadMailDiscovery: () => Promise<typeof import("./mail-discovery-runner")>;
  loadCoordinator: () => Promise<typeof import("./coordinator-runner")>;
  loadStepRun: () => Promise<typeof import("./step-run-runner")>;
  loadMailReclassify: () => Promise<typeof import("./mail-reclassify-runner")>;
}

export class RunDurableObjectImpl implements RunActorRpc {
  private readonly db: RunDb;
  private schemaReady = false;
  private transientErrorStreak = 0;

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly getEnv: () => Env,
    private readonly loaders: RunDurableObjectLoaders,
  ) {
    this.db = drizzle(ctx.storage, { paramsInErrors: true });
    // Keep read-only state() calls on torn-down/unused actors at zero bytes by
    // deferring initializeRunActor until the actor actually writes or already has tables.
    this.schemaReady = this.hasMetaTable();
  }

  private get env(): Env {
    return this.getEnv();
  }

  private hasMetaTable(): boolean {
    try {
      const rows = this.ctx.storage.sql
        .exec(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'run_meta' LIMIT 1",
        )
        .toArray();
      return rows.length > 0;
    } catch {
      return false;
    }
  }

  private async ensureSchema(): Promise<void> {
    if (this.schemaReady && this.hasMetaTable()) return;
    await initializeRunActor(this.ctx.storage);
    this.schemaReady = true;
  }

  private readMetaRow() {
    if (!this.schemaReady && !this.hasMetaTable()) return null;
    this.schemaReady = true;
    const [row] = this.db
      .select()
      .from(runMeta)
      .where(eq(runMeta.id, SINGLETON_ROW_ID))
      .all();
    return row ?? null;
  }

  private toSnapshot(row: typeof runMeta.$inferSelect): RunMetaSnapshot {
    return {
      runId: row.runId,
      purpose: parsePurpose(row.purpose),
      generation: row.generation,
      trigger: row.trigger,
      memberRequested: row.memberRequested === 1,
      status: parseStatus(row.status),
      waitCause: parseWaitCause(row.waitCause),
      gateKey: row.gateKey,
      retryAtMs: row.retryAtMs,
      attempts: row.attempts,
      lastError: row.lastError,
      commitSeqLanded: row.commitSeqLanded,
      commitSeqNext: row.commitSeqNext,
      cancelRequestedAtMs: row.cancelRequestedAtMs,
      confirmDeadlineMs: row.confirmDeadlineMs,
      input: parseJsonObject(row.inputJson),
      createdAtMs: row.createdAtMs,
      updatedAtMs: row.updatedAtMs,
    };
  }

  private toPublicState(
    row: typeof runMeta.$inferSelect | null,
  ): RunActorState {
    if (!row) return emptyPublicState();
    return {
      runId: row.runId,
      purpose: parsePurpose(row.purpose),
      generation: row.generation,
      trigger: row.trigger,
      memberRequested: row.memberRequested === 1,
      status: parseStatus(row.status),
      waitCause: parseWaitCause(row.waitCause),
      gateKey: row.gateKey,
      retryAt:
        row.retryAtMs !== null ? new Date(row.retryAtMs).toISOString() : null,
      attempts: row.attempts,
      lastError: row.lastError,
      commitSeqLanded: row.commitSeqLanded,
      commitSeqNext: row.commitSeqNext,
      cancelRequestedAt:
        row.cancelRequestedAtMs !== null
          ? new Date(row.cancelRequestedAtMs).toISOString()
          : null,
      updatedAt: new Date(row.updatedAtMs).toISOString(),
    };
  }

  private async syncMachinery(
    row: typeof runMeta.$inferSelect,
    statusOverride?:
      | "running"
      | "parked"
      | "cancelling"
      | "completed"
      | "failed"
      | "cancelled",
  ) {
    const machineryNs = this.env.HOUSEHOLD_MACHINERY;
    if (!machineryNs) return;
    const status =
      statusOverride ??
      (isTerminalStatus(row.status)
        ? row.status
        : row.status === "parked"
          ? "parked"
          : row.status === "finishing" ||
              (row.status === "flushing" &&
                (row.terminalStatus === "cancelled" ||
                  row.cancelRequestedAtMs !== null))
            ? "cancelling"
            : "running");
    const stub = machineryNs.get(machineryNs.idFromName("household"), {
      locationHint: MACHINERY_LOCATION_HINT,
    });
    const isTerminal = isTerminalStatus(status);
    const waitCause = isTerminal ? null : parseWaitCause(row.waitCause);
    const summaryStatus: ActiveRunSummary["status"] =
      status === "parked" ? (waitCause !== null ? "waiting" : "held") : status;
    const summary: ActiveRunSummary = {
      runId: row.runId,
      shortcode: null,
      purpose: row.purpose,
      status: summaryStatus,
      waitingCause: waitCause,
      waitingGateKey: isTerminal ? null : row.gateKey,
      waitingDetail: isTerminal ? null : row.lastError,
      retryAt:
        !isTerminal && row.retryAtMs !== null
          ? new Date(row.retryAtMs).toISOString()
          : null,
      yieldedToDaylight: !isTerminal && waitCause === "quiet_hours",
      updatedAt: new Date(row.updatedAtMs).toISOString(),
      finishedAt: isTerminal ? new Date(row.updatedAtMs).toISOString() : null,
    };
    try {
      await retryDoCall(
        () => (isTerminal ? stub.finishRun(summary) : stub.upsertRun(summary)),
        { maxAttempts: 2 },
      );
    } catch (error) {
      log.warn("run_actor_machinery_sync_failed", {
        runId: row.runId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async publishChange() {
    const freshness = this.env.DB_FRESHNESS;
    if (!freshness) return;
    try {
      await freshness.getByName("household").publishChanges({
        machinery: null,
        run: null,
      });
    } catch {
      // SILENT: Doorbell notification is best-effort; reads converge on next query.
    }
  }

  private async cancelGateWaiter(row: typeof runMeta.$inferSelect) {
    if (!row.gateKey) return;
    try {
      if (row.gateKey.startsWith("gmail:") && this.env.PROVIDER_GATE) {
        const stub = this.env.PROVIDER_GATE.get(
          this.env.PROVIDER_GATE.idFromName(row.gateKey),
          { locationHint: MACHINERY_LOCATION_HINT },
        );
        await stub.cancelWaiter(row.runId);
      } else if (row.gateKey.startsWith("shop:") && this.env.SHOP_ACCOUNT) {
        const partyId = row.gateKey.slice("shop:".length);
        if (partyId) {
          const stub = this.env.SHOP_ACCOUNT.get(
            this.env.SHOP_ACCOUNT.idFromName(partyId),
          );
          await stub.cancelPendingFetch(row.runId);
        }
      }
    } catch {
      // SILENT: Gate waiter cleanup is best-effort on cancel/teardown.
    }
  }

  private async armAlarm(atMs: number | null) {
    if (atMs === null) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const clamped = Math.max(Date.now() + IMMEDIATE_ALARM_DELAY_MS, atMs);
    await this.ctx.storage.setAlarm(clamped);
  }

  private appendStepLogRow(
    step: string,
    kind: string,
    detail?: unknown,
    now = Date.now(),
  ) {
    this.db
      .insert(stepLog)
      .values({
        atMs: now,
        step,
        kind,
        detailJson: detail === undefined ? null : JSON.stringify(detail),
      })
      .run();
    const oldestToKeep = this.db
      .select({ id: stepLog.id })
      .from(stepLog)
      .orderBy(desc(stepLog.id))
      .offset(MAX_STEP_LOG_ROWS)
      .limit(1)
      .all();
    if (oldestToKeep[0]) {
      this.db.delete(stepLog).where(lte(stepLog.id, oldestToKeep[0].id)).run();
    }
  }

  private async withDatabase<T>(
    work: (db: Database) => Promise<T>,
  ): Promise<T> {
    const connectionString =
      this.env.HYPERDRIVE_BACKGROUND?.connectionString ??
      this.env.HYPERDRIVE?.connectionString;
    if (!connectionString) {
      throw new Error("RunDurableObject PostgreSQL binding unavailable");
    }
    const { db, withInvocationDb } = await this.loaders.loadDb();
    return withCfEnv(this.env, () =>
      runWithExecutionCtx(
        { waitUntil: (task) => this.ctx.waitUntil(task) },
        () => withInvocationDb(connectionString, () => work(db)),
        this.env.APP_ORIGIN ?? "https://cubby.local",
      ),
    );
  }

  async onOperatorWrite(): Promise<void> {
    const row = this.readMetaRow();
    if (!row || isTerminalStatus(row.status)) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    if (row.status === "parked" && row.retryAtMs === null) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const target =
      row.status === "starting"
        ? (row.confirmDeadlineMs ?? Date.now() + DEFAULT_CONFIRM_WINDOW_MS)
        : (row.retryAtMs ?? Date.now() + IMMEDIATE_ALARM_DELAY_MS);
    await this.armAlarm(target);
  }

  async state(): Promise<RunActorState> {
    if (!this.hasMetaTable()) return emptyPublicState();
    return this.toPublicState(this.readMetaRow());
  }

  async start(input: RunStartInput): Promise<RunActorState> {
    await this.ensureSchema();
    const now = Date.now();
    const existing = this.readMetaRow();
    if (existing && existing.generation > input.generation) {
      return this.toPublicState(existing);
    }
    if (
      existing &&
      existing.generation === input.generation &&
      existing.runId === input.runId &&
      !isTerminalStatus(existing.status) &&
      existing.status !== "flushing"
    ) {
      return this.toPublicState(existing);
    }

    const confirmed = input.neonRowConfirmed !== false;
    const status: RunActorStatus = confirmed ? "running" : "starting";
    const confirmDeadlineMs = confirmed
      ? null
      : (input.confirmDeadlineMs ?? now + DEFAULT_CONFIRM_WINDOW_MS);
    const retryAtMs = input.runAfterMs ?? null;
    const seqBase = Math.max(0, input.commitSeqBase ?? 0);
    const generationChanged =
      existing !== null && existing.generation < input.generation;
    const nextControlVersion = (existing?.controlVersion ?? 0) + 1;

    this.ctx.storage.transactionSync(() => {
      if (generationChanged) {
        this.db.delete(pendingCommit).run();
        this.db.delete(cursorState).run();
        this.db.delete(fetchBuffer).run();
      }
      this.db
        .insert(runMeta)
        .values({
          id: SINGLETON_ROW_ID,
          runId: input.runId,
          purpose: input.purpose,
          generation: input.generation,
          trigger: input.trigger,
          memberRequested: input.memberRequested ? 1 : 0,
          status,
          waitCause: null,
          gateKey: null,
          retryAtMs,
          attempts: 0,
          lastError: null,
          commitSeqLanded: seqBase,
          commitSeqNext: seqBase + 1,
          controlVersion: nextControlVersion,
          terminalStatus: null,
          cancelRequestedAtMs: null,
          confirmDeadlineMs,
          inputJson: JSON.stringify(input.input),
          createdAtMs: existing?.createdAtMs ?? now,
          updatedAtMs: now,
        })
        .onConflictDoUpdate({
          target: runMeta.id,
          set: {
            runId: input.runId,
            purpose: input.purpose,
            generation: input.generation,
            trigger: input.trigger,
            memberRequested: input.memberRequested ? 1 : 0,
            status,
            waitCause: null,
            gateKey: null,
            retryAtMs,
            attempts: 0,
            lastError: null,
            commitSeqLanded: seqBase,
            commitSeqNext: seqBase + 1,
            controlVersion: nextControlVersion,
            terminalStatus: null,
            cancelRequestedAtMs: null,
            confirmDeadlineMs,
            inputJson: JSON.stringify(input.input),
            updatedAtMs: now,
          },
        })
        .run();

      if (input.initialCursor) {
        this.db
          .insert(cursorState)
          .values({
            stepKey: "main",
            cursorJson: JSON.stringify(input.initialCursor),
            updatedAtMs: now,
          })
          .onConflictDoUpdate({
            target: cursorState.stepKey,
            set: {
              cursorJson: JSON.stringify(input.initialCursor),
              updatedAtMs: now,
            },
          })
          .run();
      }
      this.appendStepLogRow(
        "start",
        status,
        { generation: input.generation, commitSeqBase: seqBase },
        now,
      );
    });

    const row = this.readMetaRow()!;
    await this.armAlarm(
      confirmed
        ? (retryAtMs ?? now + IMMEDIATE_ALARM_DELAY_MS)
        : confirmDeadlineMs,
    );
    await this.syncMachinery(row);
    await this.publishChange();
    return this.toPublicState(row);
  }

  async confirm(generation?: number): Promise<RunActorState> {
    const row = this.readMetaRow();
    if (!row || isTerminalStatus(row.status)) return this.toPublicState(row);
    if (generation !== undefined && generation < row.generation) {
      return this.toPublicState(row);
    }
    const now = Date.now();
    if (row.status === "starting") {
      this.db
        .update(runMeta)
        .set({
          status: "running",
          confirmDeadlineMs: null,
          controlVersion: row.controlVersion + 1,
          updatedAtMs: now,
        })
        .where(eq(runMeta.id, SINGLETON_ROW_ID))
        .run();
      this.appendStepLogRow(
        "confirm",
        "running",
        { generation: row.generation },
        now,
      );
      const updated = this.readMetaRow()!;
      await this.armAlarm(updated.retryAtMs ?? now + IMMEDIATE_ALARM_DELAY_MS);
      await this.syncMachinery(updated);
      return this.toPublicState(updated);
    }
    return this.toPublicState(row);
  }

  private readDrainAdmittedToken(purpose: HostedRunPurpose): number | null {
    if (purpose === "mail_import" || purpose === "photo_inventory") {
      return null;
    }
    const [row] = this.db
      .select()
      .from(cursorState)
      .where(eq(cursorState.stepKey, DRAIN_ADMITTED_STEP_KEY))
      .all();
    if (!row) return null;
    const obj = parseJsonObject(row.cursorJson);
    return typeof obj.admittedAtMs === "number" ? obj.admittedAtMs : null;
  }

  private writeDrainAdmittedToken(
    purpose: HostedRunPurpose,
    now: number,
  ): void {
    if (purpose === "mail_import" || purpose === "photo_inventory") {
      const [mainRow] = this.db
        .select()
        .from(cursorState)
        .where(eq(cursorState.stepKey, "main"))
        .all();
      const mainObj = mainRow ? parseJsonObject(mainRow.cursorJson) : {};
      const nextToken =
        typeof mainObj.drainAdmitted === "number"
          ? Math.max(now, mainObj.drainAdmitted + 1)
          : now;
      this.db
        .insert(cursorState)
        .values({
          stepKey: "main",
          cursorJson: JSON.stringify({ ...mainObj, drainAdmitted: nextToken }),
          updatedAtMs: now,
        })
        .onConflictDoUpdate({
          target: cursorState.stepKey,
          set: {
            cursorJson: JSON.stringify({
              ...mainObj,
              drainAdmitted: nextToken,
            }),
            updatedAtMs: now,
          },
        })
        .run();
      return;
    }
    const existing = this.readDrainAdmittedToken(purpose);
    const nextToken = existing !== null ? Math.max(now, existing + 1) : now;
    this.db
      .insert(cursorState)
      .values({
        stepKey: DRAIN_ADMITTED_STEP_KEY,
        cursorJson: JSON.stringify({ admittedAtMs: nextToken }),
        updatedAtMs: now,
      })
      .onConflictDoUpdate({
        target: cursorState.stepKey,
        set: {
          cursorJson: JSON.stringify({ admittedAtMs: nextToken }),
          updatedAtMs: now,
        },
      })
      .run();
  }

  private clearDrainAdmittedToken(expectedToken: number | null): void {
    if (expectedToken === null) return;
    const [row] = this.db
      .select()
      .from(cursorState)
      .where(eq(cursorState.stepKey, DRAIN_ADMITTED_STEP_KEY))
      .all();
    if (!row) return;
    const obj = parseJsonObject(row.cursorJson);
    if (obj.admittedAtMs !== expectedToken) return;
    this.db
      .delete(cursorState)
      .where(eq(cursorState.stepKey, DRAIN_ADMITTED_STEP_KEY))
      .run();
  }

  async wake(
    reason = "wake",
    runAfterMs?: number,
    options?: RunWakeOptions,
  ): Promise<RunActorState> {
    const row = this.readMetaRow();
    if (
      !row ||
      isTerminalStatus(row.status) ||
      row.status === "starting" ||
      row.status === "flushing" ||
      row.status === "finishing"
    ) {
      return this.toPublicState(row);
    }

    // Fence: drop wakes from an older attempt generation.
    if (
      options?.generation !== undefined &&
      row.generation !== options.generation
    ) {
      return this.toPublicState(row);
    }

    const isDrain = reason === "drain";
    // Drain wakes only admit quiet-hours waits (or already-running turns), never explicit pauses or gate/retry waits.
    if (isDrain && row.status === "parked" && row.waitCause !== "quiet_hours") {
      return this.toPublicState(row);
    }
    // Shop prefetch wakes must never override an explicit manual pause.
    if (
      reason === "shop_prefetch" &&
      row.status === "parked" &&
      row.waitCause === null &&
      row.retryAtMs === null
    ) {
      return this.toPublicState(row);
    }

    const now = Date.now();
    const targetMs = runAfterMs ?? null;
    this.ctx.storage.transactionSync(() => {
      if (isDrain) {
        this.writeDrainAdmittedToken(parsePurpose(row.purpose), now);
      }
      this.db
        .update(runMeta)
        .set({
          status: "running",
          waitCause: null,
          retryAtMs: targetMs,
          controlVersion: row.controlVersion + 1,
          updatedAtMs: now,
        })
        .where(eq(runMeta.id, SINGLETON_ROW_ID))
        .run();
      this.appendStepLogRow("wake", reason, { runAfterMs: targetMs }, now);
    });

    const updated = this.readMetaRow()!;
    await this.armAlarm(targetMs ?? now + IMMEDIATE_ALARM_DELAY_MS);
    await this.syncMachinery(updated, "running");
    return this.toPublicState(updated);
  }

  async pause(reason = "paused"): Promise<RunActorState> {
    const row = this.readMetaRow();
    if (
      !row ||
      isTerminalStatus(row.status) ||
      row.status === "flushing" ||
      row.status === "finishing"
    ) {
      return this.toPublicState(row);
    }

    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      this.db
        .delete(cursorState)
        .where(eq(cursorState.stepKey, DRAIN_ADMITTED_STEP_KEY))
        .run();
      this.db
        .update(runMeta)
        .set({
          status: "parked",
          waitCause: null,
          retryAtMs: null,
          lastError: reason,
          controlVersion: row.controlVersion + 1,
          updatedAtMs: now,
        })
        .where(eq(runMeta.id, SINGLETON_ROW_ID))
        .run();
      this.appendStepLogRow("pause", "parked", { reason }, now);
    });

    const updated = this.readMetaRow()!;
    await this.armAlarm(null);
    await this.cancelGateWaiter(updated);
    await this.syncMachinery(updated, "parked");
    await this.publishChange();
    return this.toPublicState(updated);
  }

  async resume(input: RunResumeInput): Promise<RunActorState> {
    const row = this.readMetaRow();
    if (!row) return emptyPublicState();
    if (input.generation < row.generation) {
      return this.toPublicState(row);
    }

    const now = Date.now();
    const nextGeneration = Math.max(row.generation, input.generation);
    const generationChanged = nextGeneration > row.generation;
    const seqBase = Math.max(
      row.commitSeqLanded,
      input.commitSeqBase ?? row.commitSeqLanded,
    );
    const targetMs = input.runAfterMs ?? null;

    this.ctx.storage.transactionSync(() => {
      if (generationChanged) {
        this.db.delete(pendingCommit).run();
        this.db.delete(cursorState).run();
        this.db.delete(fetchBuffer).run();
      }
      this.db
        .update(runMeta)
        .set({
          generation: nextGeneration,
          memberRequested: input.memberRequested ? 1 : 0,
          status: "running",
          waitCause: null,
          gateKey: null,
          retryAtMs: targetMs,
          attempts: 0,
          lastError: null,
          commitSeqLanded: seqBase,
          commitSeqNext: Math.max(
            generationChanged ? seqBase + 1 : row.commitSeqNext,
            seqBase + 1,
          ),
          controlVersion: row.controlVersion + 1,
          terminalStatus: null,
          cancelRequestedAtMs: null,
          confirmDeadlineMs: null,
          updatedAtMs: now,
        })
        .where(eq(runMeta.id, SINGLETON_ROW_ID))
        .run();
      this.appendStepLogRow(
        "resume",
        "running",
        {
          generation: nextGeneration,
          memberRequested: input.memberRequested,
          commitSeqBase: seqBase,
          reason: input.reason ?? null,
        },
        now,
      );
    });

    const updated = this.readMetaRow()!;
    await this.armAlarm(targetMs ?? now + IMMEDIATE_ALARM_DELAY_MS);
    await this.syncMachinery(updated, "running");
    await this.publishChange();
    return this.toPublicState(updated);
  }

  async cancel(input?: RunCancelInput): Promise<RunActorState> {
    const row = this.readMetaRow();
    if (!row || isTerminalStatus(row.status)) return this.toPublicState(row);
    if (input?.generation !== undefined && input.generation < row.generation) {
      return this.toPublicState(row);
    }

    const now = Date.now();
    const reason = input?.reason ?? "cancelled";
    this.ctx.storage.transactionSync(() => {
      this.db
        .delete(cursorState)
        .where(eq(cursorState.stepKey, DRAIN_ADMITTED_STEP_KEY))
        .run();
      this.db
        .update(runMeta)
        .set({
          status: "finishing",
          terminalStatus: "cancelled",
          cancelRequestedAtMs: row.cancelRequestedAtMs ?? now,
          waitCause: null,
          retryAtMs: null,
          lastError: reason,
          controlVersion: row.controlVersion + 1,
          updatedAtMs: now,
        })
        .where(eq(runMeta.id, SINGLETON_ROW_ID))
        .run();
      this.appendStepLogRow("cancel", "finishing", { reason }, now);
    });

    const updated = this.readMetaRow()!;
    await this.cancelGateWaiter(updated);
    await this.armAlarm(now + IMMEDIATE_ALARM_DELAY_MS);
    await this.syncMachinery(updated, "cancelling");
    await this.publishChange();
    return this.toPublicState(updated);
  }

  async promote(generation?: number): Promise<RunActorState> {
    const row = this.readMetaRow();
    if (
      !row ||
      isTerminalStatus(row.status) ||
      row.status === "flushing" ||
      row.status === "finishing"
    ) {
      return this.toPublicState(row);
    }
    if (generation !== undefined && generation < row.generation) {
      return this.toPublicState(row);
    }

    const now = Date.now();
    // Only un-park quiet-hours waits on promote; explicit pauses/reauth/Ask waits stay parked.
    const clearWait = row.waitCause === "quiet_hours";
    this.db
      .update(runMeta)
      .set({
        memberRequested: 1,
        status: clearWait ? "running" : row.status,
        waitCause: clearWait ? null : row.waitCause,
        retryAtMs: clearWait ? null : row.retryAtMs,
        controlVersion: row.controlVersion + 1,
        updatedAtMs: now,
      })
      .where(eq(runMeta.id, SINGLETON_ROW_ID))
      .run();
    this.appendStepLogRow("promote", "member", { clearWait }, now);

    const updated = this.readMetaRow()!;
    if (clearWait || updated.status === "running") {
      await this.armAlarm(now + IMMEDIATE_ALARM_DELAY_MS);
    }
    await this.syncMachinery(updated);
    return this.toPublicState(updated);
  }

  async retrySlice(generation?: number): Promise<RunActorState> {
    const row = this.readMetaRow();
    if (!row || isTerminalStatus(row.status)) return this.toPublicState(row);
    if (generation !== undefined && generation < row.generation) {
      return this.toPublicState(row);
    }

    const now = Date.now();
    this.db
      .update(runMeta)
      .set({
        status: "running",
        waitCause: null,
        retryAtMs: null,
        attempts: 0,
        lastError: null,
        terminalStatus: null,
        controlVersion: row.controlVersion + 1,
        updatedAtMs: now,
      })
      .where(eq(runMeta.id, SINGLETON_ROW_ID))
      .run();
    this.appendStepLogRow("retry_slice", "running", undefined, now);

    const updated = this.readMetaRow()!;
    await this.armAlarm(now + IMMEDIATE_ALARM_DELAY_MS);
    await this.syncMachinery(updated, "running");
    return this.toPublicState(updated);
  }

  async enqueueEvent(
    event: Record<string, unknown>,
    options?: RunEnqueueEventOptions,
  ): Promise<RunActorState> {
    const row = this.readMetaRow();
    if (
      !row ||
      isTerminalStatus(row.status) ||
      row.status === "flushing" ||
      row.status === "finishing"
    ) {
      return this.toPublicState(row);
    }
    if (
      options?.generation !== undefined &&
      options.generation < row.generation
    ) {
      return this.toPublicState(row);
    }

    const now = Date.now();
    const nextGeneration = Math.max(
      row.generation,
      options?.generation ?? row.generation,
    );
    const targetMs = options?.runAfterMs ?? null;

    this.ctx.storage.transactionSync(() => {
      const [existing] = this.db
        .select()
        .from(cursorState)
        .where(eq(cursorState.stepKey, "events"))
        .all();
      const parsed = existing ? parseJsonUnknown(existing.cursorJson) : [];
      const queue = Array.isArray(parsed) ? [...parsed, event] : [event];
      this.db
        .insert(cursorState)
        .values({
          stepKey: "events",
          cursorJson: JSON.stringify(queue),
          updatedAtMs: now,
        })
        .onConflictDoUpdate({
          target: cursorState.stepKey,
          set: {
            cursorJson: JSON.stringify(queue),
            updatedAtMs: now,
          },
        })
        .run();

      if (options?.drainAdmitted) {
        this.writeDrainAdmittedToken(parsePurpose(row.purpose), now);
      }

      this.db
        .update(runMeta)
        .set({
          generation: nextGeneration,
          memberRequested: options?.memberRequested ? 1 : row.memberRequested,
          status: "running",
          waitCause: null,
          retryAtMs: targetMs,
          cancelRequestedAtMs: null,
          terminalStatus: null,
          controlVersion: row.controlVersion + 1,
          updatedAtMs: now,
        })
        .where(eq(runMeta.id, SINGLETON_ROW_ID))
        .run();
      this.appendStepLogRow(
        "enqueue_event",
        "running",
        { queued: queue.length, generation: nextGeneration },
        now,
      );
    });

    const updated = this.readMetaRow()!;
    await this.armAlarm(targetMs ?? now + IMMEDIATE_ALARM_DELAY_MS);
    await this.syncMachinery(updated, "running");
    return this.toPublicState(updated);
  }

  private createHost(
    initialRow: typeof runMeta.$inferSelect,
    options?: {
      drainAdmitted?: boolean;
      onAdoptGeneration?: (nextGeneration: number) => void;
    },
  ): RunActorHost {
    const drainAdmitted = options?.drainAdmitted === true;
    const toHostSnapshot = (
      row: typeof runMeta.$inferSelect,
    ): RunMetaSnapshot => {
      const base = this.toSnapshot(row);
      return drainAdmitted && !base.memberRequested
        ? { ...base, memberRequested: true }
        : base;
    };
    let turnGeneration = initialRow.generation;
    let snapshot = toHostSnapshot(initialRow);
    const isCurrentGeneration = () =>
      this.readMetaRow()?.generation === turnGeneration;
    const refreshSnapshot = () => {
      const latest = this.readMetaRow();
      if (latest && latest.generation === turnGeneration) {
        snapshot = toHostSnapshot(latest);
      }
    };

    return {
      env: this.env,
      get meta() {
        refreshSnapshot();
        return snapshot;
      },
      readCursor: <T>(stepKey: string): T | null => {
        const [row] = this.db
          .select()
          .from(cursorState)
          .where(eq(cursorState.stepKey, stepKey))
          .all();
        if (!row) return null;
        // SAFETY: Callers validate parsed cursor state with Zod before relying on fields.
        return parseJsonUnknown(row.cursorJson) as T | null;
      },
      writeCursor: (stepKey: string, cursor: unknown): void => {
        if (!isCurrentGeneration()) return;
        const now = Date.now();
        this.db
          .insert(cursorState)
          .values({
            stepKey,
            cursorJson: JSON.stringify(cursor),
            updatedAtMs: now,
          })
          .onConflictDoUpdate({
            target: cursorState.stepKey,
            set: {
              cursorJson: JSON.stringify(cursor),
              updatedAtMs: now,
            },
          })
          .run();
      },
      readFetchBuffer: <T>(
        seq: number,
      ): { requestKey: string; page: T } | null => {
        const [row] = this.db
          .select()
          .from(fetchBuffer)
          .where(eq(fetchBuffer.seq, seq))
          .all();
        if (!row) return null;
        return {
          requestKey: row.requestKey,
          // SAFETY: Callers validate fetched page payloads against their purpose schema.
          page: parseJsonUnknown(row.pageJson) as T,
        };
      },
      writeFetchBuffer: (
        seq: number,
        requestKey: string,
        page: unknown,
      ): void => {
        if (!isCurrentGeneration()) return;
        const now = Date.now();
        this.db
          .insert(fetchBuffer)
          .values({
            seq,
            requestKey,
            pageJson: JSON.stringify(page),
            fetchedAtMs: now,
          })
          .onConflictDoUpdate({
            target: fetchBuffer.seq,
            set: {
              requestKey,
              pageJson: JSON.stringify(page),
              fetchedAtMs: now,
            },
          })
          .run();
      },
      clearFetchBuffer: (seq?: number): void => {
        if (!isCurrentGeneration()) return;
        if (seq === undefined) {
          this.db.delete(fetchBuffer).run();
        } else {
          this.db.delete(fetchBuffer).where(eq(fetchBuffer.seq, seq)).run();
        }
      },
      readPendingCommits: (): PendingCommitRecord[] => {
        return this.db
          .select()
          .from(pendingCommit)
          .where(eq(pendingCommit.state, "pending"))
          .orderBy(asc(pendingCommit.seq))
          .all()
          .map((row) => ({
            seq: row.seq,
            kind: row.kind,
            payload: parseJsonUnknown(row.payloadJson),
            state: parseCommitState(row.state),
            attempts: row.attempts,
            appendedAtMs: row.appendedAtMs,
            committedAtMs: row.committedAtMs,
            result: parseJsonUnknown(row.resultJson),
          }));
      },
      stageCommit: (input): { seq: number; expectedCommitSeq: number } => {
        const now = Date.now();
        let stagedSeq = 1;
        let expectedCommitSeq = 0;
        this.ctx.storage.transactionSync(() => {
          const metaRow = this.readMetaRow();
          if (!metaRow)
            throw new Error("RunActor state missing during stageCommit");
          if (metaRow.generation !== turnGeneration) {
            throw new Error(
              "RunActor generation superseded during stageCommit",
            );
          }
          stagedSeq = metaRow.commitSeqNext;
          expectedCommitSeq = metaRow.commitSeqNext - 1;
          this.db
            .insert(pendingCommit)
            .values({
              seq: stagedSeq,
              kind: input.kind,
              payloadJson: JSON.stringify(input.payload),
              state: "pending",
              attempts: 0,
              appendedAtMs: now,
              committedAtMs: null,
              resultJson: null,
            })
            .run();
          this.db
            .update(runMeta)
            .set({
              commitSeqNext: stagedSeq + 1,
              updatedAtMs: now,
            })
            .where(eq(runMeta.id, SINGLETON_ROW_ID))
            .run();
          if (input.cursorUpdate) {
            this.db
              .insert(cursorState)
              .values({
                stepKey: input.cursorUpdate.stepKey,
                cursorJson: JSON.stringify(input.cursorUpdate.cursor),
                updatedAtMs: now,
              })
              .onConflictDoUpdate({
                target: cursorState.stepKey,
                set: {
                  cursorJson: JSON.stringify(input.cursorUpdate.cursor),
                  updatedAtMs: now,
                },
              })
              .run();
          }
        });
        refreshSnapshot();
        return { seq: stagedSeq, expectedCommitSeq };
      },
      markCommitLanded: (seq: number, result?: unknown): void => {
        if (!isCurrentGeneration()) return;
        const now = Date.now();
        this.ctx.storage.transactionSync(() => {
          this.db
            .update(pendingCommit)
            .set({
              state: "committed",
              committedAtMs: now,
              resultJson: result === undefined ? null : JSON.stringify(result),
            })
            .where(eq(pendingCommit.seq, seq))
            .run();
          // Prune older committed payloads so long backfills stay bounded in SQLite.
          this.db
            .delete(pendingCommit)
            .where(
              and(
                eq(pendingCommit.state, "committed"),
                lt(pendingCommit.seq, seq),
              ),
            )
            .run();
          const metaRow = this.readMetaRow();
          if (metaRow && seq > metaRow.commitSeqLanded) {
            this.db
              .update(runMeta)
              .set({
                commitSeqLanded: seq,
                commitSeqNext: Math.max(metaRow.commitSeqNext, seq + 1),
                updatedAtMs: now,
              })
              .where(eq(runMeta.id, SINGLETON_ROW_ID))
              .run();
          }
        });
        refreshSnapshot();
      },
      markCommitFencedOut: (seq: number): void => {
        if (!isCurrentGeneration()) return;
        const now = Date.now();
        this.db
          .update(pendingCommit)
          .set({
            state: "fenced_out",
            committedAtMs: now,
          })
          .where(eq(pendingCommit.seq, seq))
          .run();
      },
      bumpPendingCommitAttempts: (seq: number): void => {
        if (!isCurrentGeneration()) return;
        const [existing] = this.db
          .select({ attempts: pendingCommit.attempts })
          .from(pendingCommit)
          .where(eq(pendingCommit.seq, seq))
          .all();
        if (!existing) return;
        this.db
          .update(pendingCommit)
          .set({ attempts: existing.attempts + 1 })
          .where(eq(pendingCommit.seq, seq))
          .run();
      },
      recordDirectCommitLanded: (landedSeq: number): void => {
        if (!isCurrentGeneration()) return;
        const now = Date.now();
        const metaRow = this.readMetaRow();
        if (!metaRow) return;
        if (landedSeq > metaRow.commitSeqLanded) {
          this.db
            .update(runMeta)
            .set({
              commitSeqLanded: landedSeq,
              commitSeqNext: Math.max(metaRow.commitSeqNext, landedSeq + 1),
              updatedAtMs: now,
            })
            .where(eq(runMeta.id, SINGLETON_ROW_ID))
            .run();
          refreshSnapshot();
        }
      },
      adoptGeneration: (nextGeneration: number): void => {
        if (!Number.isInteger(nextGeneration)) return;
        const metaRow = this.readMetaRow();
        if (!metaRow || nextGeneration <= metaRow.generation) return;
        const now = Date.now();
        this.db
          .update(runMeta)
          .set({
            generation: nextGeneration,
            updatedAtMs: now,
          })
          .where(eq(runMeta.id, SINGLETON_ROW_ID))
          .run();
        turnGeneration = nextGeneration;
        this.appendStepLogRow(
          "adopt_generation",
          "running",
          { from: metaRow.generation, to: nextGeneration },
          now,
        );
        refreshSnapshot();
        options?.onAdoptGeneration?.(nextGeneration);
      },
      appendStepLog: (step: string, kind: string, detail?: unknown): void => {
        this.appendStepLogRow(step, kind, detail);
      },
      isCancelled: (): boolean => {
        const latest = this.readMetaRow();
        return (
          !latest ||
          latest.cancelRequestedAtMs !== null ||
          latest.generation !== turnGeneration
        );
      },
      withDatabase: <T>(work: (db: Database) => Promise<T>): Promise<T> =>
        this.withDatabase(work),
    };
  }

  private async finishAndCleanup(
    row: typeof runMeta.$inferSelect,
    status: "completed" | "failed" | "cancelled",
    detail: string | null,
  ) {
    const now = Date.now();
    const finalRow: typeof runMeta.$inferSelect = {
      ...row,
      status,
      waitCause: null,
      retryAtMs: null,
      lastError: status === "completed" ? null : detail,
      updatedAtMs: now,
    };
    await this.cancelGateWaiter(finalRow);
    await this.syncMachinery(finalRow, status);
    await this.publishChange();
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.schemaReady = false;
  }

  /**
   * Ensure Neon agrees on a DO-originated terminal status before tearing down
   * local storage. Retries with capped backoff and no attempt ceiling during a
   * Neon outage so Runs are never stranded `running` in Postgres.
   */
  private async enterFlushingOrCleanup(
    row: typeof runMeta.$inferSelect,
    status: "completed" | "failed" | "cancelled",
    detail: string | null,
    neonTerminalConfirmed: boolean,
  ): Promise<void> {
    if (
      neonTerminalConfirmed ||
      (!this.env.HYPERDRIVE_BACKGROUND?.connectionString &&
        !this.env.HYPERDRIVE?.connectionString)
    ) {
      await this.finishAndCleanup(row, status, detail);
      return;
    }
    const now = Date.now();
    this.db
      .update(runMeta)
      .set({
        status: "flushing",
        terminalStatus: status,
        waitCause: null,
        retryAtMs: null,
        lastError: detail,
        updatedAtMs: now,
      })
      .where(eq(runMeta.id, SINGLETON_ROW_ID))
      .run();
    await this.flushTerminalToNeon(this.readMetaRow()!);
  }

  private async flushTerminalToNeon(
    row: typeof runMeta.$inferSelect,
  ): Promise<void> {
    const targetStatus = parseTerminalStatus(row.terminalStatus);
    const turnGeneration = row.generation;
    try {
      const { flushHostedRunTerminalToNeon } = await this.loaders.loadFence();
      const result = await this.withDatabase((db) =>
        flushHostedRunTerminalToNeon(db, {
          runId: row.runId,
          purpose: parsePurpose(row.purpose),
          generation: turnGeneration,
          status: targetStatus,
          detail: row.lastError,
        }),
      );
      const latest = this.readMetaRow();
      if (!latest) return;
      // If resume() bumped generation while flushing, do not delete the new generation.
      if (latest.generation !== turnGeneration) {
        if (latest.status === "running") {
          await this.armAlarm(Date.now() + IMMEDIATE_ALARM_DELAY_MS);
        }
        return;
      }
      if (result === "superseded") {
        // Neon moved to a newer attempt; tear down stale local state only if generation still matches.
        await this.finishAndCleanup(latest, "cancelled", "superseded");
        return;
      }
      await this.finishAndCleanup(latest, targetStatus, latest.lastError);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const latest = this.readMetaRow();
      if (!latest || latest.generation !== turnGeneration) return;
      const now = Date.now();
      const nextAttempts = latest.attempts + 1;
      const backoffMs = Math.min(
        300_000,
        5_000 * 2 ** Math.min(nextAttempts - 1, 6),
      );
      const retryAtMs = now + backoffMs;
      log.warn("run_actor_terminal_flush_retry", {
        runId: latest.runId,
        targetStatus,
        attempts: nextAttempts,
        retryAtMs,
        error: message,
      });
      this.db
        .update(runMeta)
        .set({
          status: "flushing",
          retryAtMs,
          attempts: nextAttempts,
          updatedAtMs: now,
        })
        .where(eq(runMeta.id, SINGLETON_ROW_ID))
        .run();
      await this.armAlarm(retryAtMs);
    }
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    await this.ctx.storage.deleteAlarm();
    const row = this.readMetaRow();
    if (!row) return;

    if (row.status === "flushing") {
      if (row.retryAtMs !== null && row.retryAtMs > now) {
        await this.armAlarm(row.retryAtMs);
        return;
      }
      await this.flushTerminalToNeon(row);
      return;
    }

    if (isTerminalStatus(row.status)) {
      await this.enterFlushingOrCleanup(row, row.status, row.lastError, false);
      return;
    }

    if (row.status === "starting") {
      const deadline =
        row.confirmDeadlineMs ?? row.createdAtMs + DEFAULT_CONFIRM_WINDOW_MS;
      if (now >= deadline) {
        log.warn("run_actor_unconfirmed_start_expired", { runId: row.runId });
        await this.enterFlushingOrCleanup(
          row,
          "cancelled",
          "unconfirmed_start_expired",
          false,
        );
        return;
      }
      await this.armAlarm(deadline);
      return;
    }

    if (row.cancelRequestedAtMs !== null || row.status === "finishing") {
      await this.enterFlushingOrCleanup(
        row,
        "cancelled",
        row.lastError ?? "cancelled",
        false,
      );
      return;
    }

    if (
      row.status === "parked" &&
      row.waitCause === null &&
      row.retryAtMs === null
    ) {
      return;
    }

    if (row.retryAtMs !== null && row.retryAtMs > now) {
      await this.armAlarm(row.retryAtMs);
      return;
    }

    this.db
      .update(runMeta)
      .set({
        status: "running",
        waitCause: null,
        retryAtMs: null,
        updatedAtMs: now,
      })
      .where(eq(runMeta.id, SINGLETON_ROW_ID))
      .run();

    const activeRow = this.readMetaRow()!;
    const activePurpose = parsePurpose(activeRow.purpose);
    let turnGeneration = activeRow.generation;
    const turnControlVersion = activeRow.controlVersion;
    const turnDrainToken = this.readDrainAdmittedToken(activePurpose);
    const host = this.createHost(activeRow, {
      drainAdmitted: turnDrainToken !== null,
      onAdoptGeneration: (nextGeneration) => {
        turnGeneration = nextGeneration;
      },
    });

    let outcome: RunTurnOutcome;
    try {
      outcome = await this.dispatchTurn(activePurpose, host);
    } catch (error) {
      this.clearDrainAdmittedToken(turnDrainToken);
      await this.handleTurnError(error, turnGeneration, turnControlVersion);
      return;
    }

    this.transientErrorStreak = 0;
    if (outcome.kind !== "continue") {
      this.clearDrainAdmittedToken(turnDrainToken);
    }
    await this.applyTurnOutcome(outcome, turnGeneration, turnControlVersion);
  }

  private async handleTurnError(
    error: unknown,
    turnGeneration: number,
    turnControlVersion: number,
  ): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    const latest = this.readMetaRow();
    if (!latest) return;
    // Discard error from an older generation superseded mid-turn.
    if (latest.generation !== turnGeneration) {
      this.transientErrorStreak = 0;
      if (latest.status === "running") {
        await this.armAlarm(Date.now() + IMMEDIATE_ALARM_DELAY_MS);
      }
      return;
    }
    if (latest.cancelRequestedAtMs !== null) {
      await this.enterFlushingOrCleanup(
        latest,
        "cancelled",
        latest.lastError ?? "cancelled",
        false,
      );
      return;
    }
    // Preserve an explicit manual pause that raced with this turn's throw.
    if (
      latest.controlVersion !== turnControlVersion &&
      latest.status === "parked" &&
      latest.retryAtMs === null
    ) {
      return;
    }
    const failNow = Date.now();
    const transient = isTransientDatabaseError(error);
    const nextAttempts = transient ? latest.attempts : latest.attempts + 1;
    if (transient) {
      this.transientErrorStreak += 1;
    } else {
      this.transientErrorStreak = 0;
    }
    this.appendStepLogRow(
      "alarm_error",
      transient ? "transient_db_error" : "error",
      {
        attempts: nextAttempts,
        transient,
        transientStreak: this.transientErrorStreak,
        message,
      },
      failNow,
    );
    if (!transient && nextAttempts >= MAX_UNCAUGHT_ATTEMPTS) {
      log.error("run_actor_exhausted_attempts", {
        runId: latest.runId,
        purpose: latest.purpose,
        attempts: nextAttempts,
        error: message,
      });
      await this.enterFlushingOrCleanup(latest, "failed", message, false);
      return;
    }
    const exponent = Math.min(Math.max(0, nextAttempts), 7);
    const transientExponent = Math.min(
      Math.max(0, this.transientErrorStreak - 1),
      5,
    );
    const backoffMs = transient
      ? Math.min(300_000, 10_000 * 2 ** transientExponent)
      : Math.min(300_000, 2_000 * 2 ** Math.max(0, exponent - 1));
    const retryAtMs = failNow + backoffMs;
    this.db
      .update(runMeta)
      .set({
        status: "parked",
        waitCause: "retry",
        retryAtMs,
        attempts: nextAttempts,
        lastError: message,
        updatedAtMs: failNow,
      })
      .where(eq(runMeta.id, SINGLETON_ROW_ID))
      .run();
    const parked = this.readMetaRow()!;
    await this.armAlarm(retryAtMs);
    await this.syncMachinery(parked, "parked");
    await this.publishChange();
  }

  private async applyTurnOutcome(
    outcome: RunTurnOutcome,
    turnGeneration: number,
    turnControlVersion: number,
  ): Promise<void> {
    const latest = this.readMetaRow();
    if (!latest) return;

    // P1-2: Never apply an older generation's outcome over a newer generation.
    if (latest.generation !== turnGeneration) {
      if (latest.status === "running") {
        await this.armAlarm(Date.now() + IMMEDIATE_ALARM_DELAY_MS);
      }
      return;
    }

    if (latest.cancelRequestedAtMs !== null || latest.status === "finishing") {
      await this.enterFlushingOrCleanup(
        latest,
        "cancelled",
        latest.lastError ?? "cancelled",
        outcome.kind === "terminal" && outcome.neonTerminalConfirmed === true,
      );
      return;
    }

    // P1-2: A control RPC (wake/pause/promote/retrySlice) raced with this turn.
    const controlRaced = latest.controlVersion !== turnControlVersion;
    if (controlRaced && outcome.kind !== "terminal") {
      if (latest.status === "parked" && latest.retryAtMs === null) {
        return;
      }
      if (
        latest.status === "running" &&
        (outcome.kind === "wait" || outcome.kind === "paused")
      ) {
        await this.armAlarm(Date.now() + IMMEDIATE_ALARM_DELAY_MS);
        return;
      }
    }

    const afterNow = Date.now();
    switch (outcome.kind) {
      case "continue": {
        this.db
          .update(runMeta)
          .set({
            status: "running",
            waitCause: null,
            retryAtMs: null,
            attempts: 0,
            lastError: null,
            updatedAtMs: afterNow,
          })
          .where(eq(runMeta.id, SINGLETON_ROW_ID))
          .run();
        if (outcome.detail) {
          this.appendStepLogRow(
            "turn",
            "continue",
            { detail: outcome.detail },
            afterNow,
          );
        }
        const updated = this.readMetaRow()!;
        await this.armAlarm(
          afterNow + (outcome.delayMs ?? IMMEDIATE_ALARM_DELAY_MS),
        );
        await this.syncMachinery(updated, "running");
        return;
      }
      case "wait": {
        this.db
          .update(runMeta)
          .set({
            status: "parked",
            waitCause: outcome.cause,
            gateKey: outcome.gateKey ?? latest.gateKey,
            retryAtMs: outcome.retryAtMs,
            attempts: 0,
            lastError: outcome.detail ?? null,
            updatedAtMs: afterNow,
          })
          .where(eq(runMeta.id, SINGLETON_ROW_ID))
          .run();
        this.appendStepLogRow(
          "turn",
          "wait",
          {
            cause: outcome.cause,
            gateKey: outcome.gateKey ?? null,
            retryAtMs: outcome.retryAtMs,
            detail: outcome.detail ?? null,
          },
          afterNow,
        );
        const updated = this.readMetaRow()!;
        await this.armAlarm(outcome.retryAtMs);
        await this.syncMachinery(updated, "parked");
        await this.publishChange();
        return;
      }
      case "paused": {
        this.db
          .update(runMeta)
          .set({
            status: "parked",
            waitCause: null,
            retryAtMs: outcome.retryAtMs ?? null,
            attempts: 0,
            lastError: outcome.detail ?? null,
            updatedAtMs: afterNow,
          })
          .where(eq(runMeta.id, SINGLETON_ROW_ID))
          .run();
        this.appendStepLogRow(
          "turn",
          "paused",
          { detail: outcome.detail ?? null },
          afterNow,
        );
        const updated = this.readMetaRow()!;
        await this.armAlarm(outcome.retryAtMs ?? null);
        await this.syncMachinery(updated, "parked");
        await this.publishChange();
        return;
      }
      case "terminal": {
        await this.enterFlushingOrCleanup(
          latest,
          outcome.status,
          outcome.error ?? outcome.detail ?? null,
          outcome.neonTerminalConfirmed === true,
        );
        return;
      }
    }
  }

  private async dispatchTurn(
    purpose: HostedRunPurpose,
    host: RunActorHost,
  ): Promise<RunTurnOutcome> {
    switch (purpose) {
      case "shop_sync": {
        const { executeHostedShopSyncTurn } = await this.loaders.loadShopSync();
        return executeHostedShopSyncTurn(host);
      }
      case "mail_discovery": {
        const { executeMailDiscoveryTurn } =
          await this.loaders.loadMailDiscovery();
        return executeMailDiscoveryTurn(host);
      }
      case "mail_import":
      case "photo_inventory": {
        const { executeCoordinatorTurn } = await this.loaders.loadCoordinator();
        return executeCoordinatorTurn(host);
      }
      case "sweep":
      case "maintenance": {
        const { executeStepRunTurn } = await this.loaders.loadStepRun();
        return executeStepRunTurn(host);
      }
      case "mail_reclassify": {
        const { executeMailReclassifyTurn } =
          await this.loaders.loadMailReclassify();
        return executeMailReclassifyTurn(host);
      }
    }
  }
}
