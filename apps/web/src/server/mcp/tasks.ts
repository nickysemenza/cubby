import { runShortcode } from "@cubby/schemas/purchase-import";
import { runCommand } from "@cubby/schemas/run-commands";
import {
  ProtocolError,
  ProtocolErrorCode,
  type CallToolResult,
} from "@modelcontextprotocol/server";
import {
  TasksExtension,
  type CreateTaskParams,
  type DetailedTask,
  type InputResponses,
  type Task,
  type TaskAccess,
  type TaskStore,
} from "@modelcontextprotocol/server/ext/tasks";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";

import { getDb } from "~/server/db/helpers/core";
import { run as runTable } from "~/server/db/schema";
import { dispatchOperation } from "~/server/operation-runtime/operation-dispatch.server";

import { readDirectMemberPrincipal } from "./principal-context";

/** What `run.work` says this member can do to the Run. */
const offeredCommands = z.object({ availableCommands: z.array(runCommand) });

const DEFAULT_TASK_POLL_INTERVAL_MS = 5_000;
const DEFAULT_TASK_TTL_MS = 86_400_000;

const TERMINAL_RUN_STATUSES = new Set([
  "completed",
  "cancelled",
  "failed",
  "dispatch_failed",
]);

function mapRunStatusMessage(row: {
  status: string;
  purpose: string;
  failureCode: string | null;
  dispatchError: string | null;
}): string {
  switch (row.status) {
    case "running":
      return `Run (${row.purpose}) is in progress.`;
    case "paused":
      return `Run (${row.purpose}) is paused.`;
    case "paused_auth":
      return `Run (${row.purpose}) is paused awaiting authorization.`;
    case "paused_offline":
      return `Run (${row.purpose}) is paused while offline.`;
    case "needs_review":
      return `Run (${row.purpose}) needs member review.`;
    case "completed":
      return `Run (${row.purpose}) completed.`;
    case "cancelled":
      return `Run (${row.purpose}) was cancelled.`;
    case "failed":
    case "dispatch_failed":
      return (
        row.failureCode ?? row.dispatchError ?? `Run (${row.purpose}) failed.`
      );
    default:
      return `Run (${row.purpose}) is ${row.status}.`;
  }
}

function buildRunCompletedResult(row: {
  shortcode: string;
  purpose: string;
  status: string;
  startedAt: Date;
  endedAt: Date | null;
  ordersSeen: number;
  imported: number;
  updated: number;
  skipped: number;
}): CallToolResult {
  const summary = {
    runId: row.shortcode,
    purpose: row.purpose,
    status: row.status,
    startedAt: row.startedAt.toISOString(),
    endedAt: row.endedAt?.toISOString() ?? null,
    ordersSeen: row.ordersSeen,
    imported: row.imported,
    updated: row.updated,
    skipped: row.skipped,
  };
  return {
    structuredContent: summary,
    content: [
      { type: "text", text: JSON.stringify(summary) },
      {
        type: "resource_link",
        uri: `cubby://run/${row.shortcode}`,
        name: `Run ${row.shortcode}`,
        description: `Completed ${row.purpose} Run summary`,
        mimeType: "application/json",
      },
    ],
  };
}

/**
 * SEP-2663 `TaskStore` backed by Cubby's existing `Run` table.
 *
 * - Task IDs are `RUN-...` shortcodes (zero raw UUIDs cross the wire).
 * - Every read/cancel/update is fail-closed to the creating direct member's
 *   `actorUserId` (refuses delegated run tokens and foreign users with no
 *   existence leak).
 * - `cancel` sends the Run's own `cancel` command through `run.command`
 *   so coordinator retirement and audit logging stay consistent.
 */
export class RunTaskStore implements TaskStore {
  async create(params: CreateTaskParams): Promise<Task> {
    const principal = readDirectMemberPrincipal();
    if (!principal) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        "Tasks require a direct authenticated member session.",
      );
    }
    const userId = principal.context.actorContext.userId;
    if (params.principal && params.principal !== userId) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        "Task principal mismatch.",
      );
    }
    const parsedRunId = runShortcode.safeParse(params.context?.runId);
    if (!parsedRunId.success) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        "RunTaskStore.create requires context.runId naming a RUN- shortcode.",
      );
    }
    const db = getDb(principal.context.db);
    const [row] = await db
      .select({
        shortcode: runTable.shortcode,
        purpose: runTable.purpose,
        status: runTable.status,
        failureCode: runTable.failureCode,
        dispatchError: runTable.dispatchError,
        startedAt: runTable.startedAt,
        updatedAt: runTable.updatedAt,
      })
      .from(runTable)
      .where(
        and(
          eq(runTable.shortcode, parsedRunId.data),
          eq(runTable.actorUserId, userId),
          isNull(runTable.deletedAt),
        ),
      )
      .limit(1);
    if (!row) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        "Run not found for task creation.",
      );
    }
    const status: Task["status"] =
      row.status === "completed"
        ? "completed"
        : row.status === "cancelled"
          ? "cancelled"
          : row.status === "failed" || row.status === "dispatch_failed"
            ? "failed"
            : "working";
    return {
      taskId: row.shortcode,
      status,
      statusMessage: mapRunStatusMessage(row),
      createdAt: row.startedAt.toISOString(),
      lastUpdatedAt: row.updatedAt.toISOString(),
      ttlMs: params.ttlMs,
      ...(params.pollIntervalMs !== undefined
        ? { pollIntervalMs: params.pollIntervalMs }
        : { pollIntervalMs: DEFAULT_TASK_POLL_INTERVAL_MS }),
    };
  }

  async get(
    taskId: string,
    access?: TaskAccess,
  ): Promise<DetailedTask | undefined> {
    const principal = readDirectMemberPrincipal();
    if (!principal) return undefined;
    const userId = principal.context.actorContext.userId;
    if (access?.principal && access.principal !== userId) return undefined;
    const parsedRunId = runShortcode.safeParse(taskId);
    if (!parsedRunId.success) return undefined;

    const db = getDb(principal.context.db);
    const [row] = await db
      .select({
        shortcode: runTable.shortcode,
        purpose: runTable.purpose,
        status: runTable.status,
        failureCode: runTable.failureCode,
        dispatchError: runTable.dispatchError,
        startedAt: runTable.startedAt,
        endedAt: runTable.endedAt,
        updatedAt: runTable.updatedAt,
        ordersSeen: runTable.ordersSeen,
        imported: runTable.imported,
        updated: runTable.updated,
        skipped: runTable.skipped,
      })
      .from(runTable)
      .where(
        and(
          eq(runTable.shortcode, parsedRunId.data),
          eq(runTable.actorUserId, userId),
          isNull(runTable.deletedAt),
        ),
      )
      .limit(1);
    if (!row) return undefined;

    const base = {
      taskId: row.shortcode,
      statusMessage: mapRunStatusMessage(row),
      createdAt: row.startedAt.toISOString(),
      lastUpdatedAt: row.updatedAt.toISOString(),
      ttlMs: DEFAULT_TASK_TTL_MS,
      pollIntervalMs: DEFAULT_TASK_POLL_INTERVAL_MS,
    };

    if (row.status === "completed") {
      return {
        ...base,
        status: "completed",
        result: buildRunCompletedResult(row),
      };
    }
    if (row.status === "cancelled") {
      return {
        ...base,
        status: "cancelled",
      };
    }
    if (row.status === "failed" || row.status === "dispatch_failed") {
      return {
        ...base,
        status: "failed",
        error: {
          code: ProtocolErrorCode.InternalError,
          message:
            row.failureCode ??
            row.dispatchError ??
            `Run ${row.shortcode} failed.`,
        },
      };
    }
    return {
      ...base,
      status: "working",
    };
  }

  async update(
    taskId: string,
    _inputResponses: InputResponses,
    access?: TaskAccess,
  ): Promise<boolean> {
    const existing = await this.get(taskId, access);
    if (!existing) return false;
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      "This Run task does not have pending input requests.",
    );
  }

  async cancel(taskId: string, access?: TaskAccess): Promise<boolean> {
    const principal = readDirectMemberPrincipal();
    if (!principal) return false;
    const userId = principal.context.actorContext.userId;
    if (access?.principal && access.principal !== userId) return false;
    const parsedRunId = runShortcode.safeParse(taskId);
    if (!parsedRunId.success) return false;

    const db = getDb(principal.context.db);
    const [row] = await db
      .select({
        shortcode: runTable.shortcode,
        status: runTable.status,
      })
      .from(runTable)
      .where(
        and(
          eq(runTable.shortcode, parsedRunId.data),
          eq(runTable.actorUserId, userId),
          isNull(runTable.deletedAt),
        ),
      )
      .limit(1);
    if (!row) return false;
    if (TERMINAL_RUN_STATUSES.has(row.status)) return true;

    const dispatch = (
      operation: string,
      input: Record<string, string>,
      kind: "query" | "mutation",
    ) =>
      dispatchOperation(
        principal,
        {
          operation,
          input,
          headers: new Headers(),
          signal: new AbortController().signal,
        },
        [kind],
      );
    const read = await dispatch(
      "run.work",
      { runId: parsedRunId.data },
      "query",
    );
    const cancel =
      "result" in read && read.result.ok
        ? offeredCommands
            .parse(read.result.data)
            .availableCommands.find((command) => command.id === "cancel")
        : undefined;
    if (!cancel)
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        "This Run cannot be cancelled now.",
      );
    const dispatched = await dispatch(
      "run.command",
      {
        runId: parsedRunId.data,
        command: cancel.id,
        revision: cancel.revision,
      },
      "mutation",
    );
    if (!("result" in dispatched) || !dispatched.result.ok) {
      const message =
        "result" in dispatched && !dispatched.result.ok
          ? dispatched.result.error.message
          : "Run cancellation failed.";
      throw new ProtocolError(ProtocolErrorCode.InternalError, message);
    }
    return true;
  }
}

export function createCubbyTasksExtension(
  store: TaskStore = new RunTaskStore(),
): TasksExtension {
  return new TasksExtension(store, {
    defaultTtlMs: DEFAULT_TASK_TTL_MS,
    defaultPollIntervalMs: DEFAULT_TASK_POLL_INTERVAL_MS,
    principal: (ctx) =>
      readDirectMemberPrincipal(ctx)?.context.actorContext.userId,
  });
}

/** Module-singleton SEP-2663 Tasks extension backed by Cubby Runs. */
export const cubbyTasksExtension = createCubbyTasksExtension();
