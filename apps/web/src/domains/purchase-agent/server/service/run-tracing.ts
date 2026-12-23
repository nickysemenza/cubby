import type { SqlStorage } from "@cloudflare/workers-types";
import type { AgentConversation } from "@cubby/schemas/agent-conversation";
import type { PiToolCall, PiToolIdentity } from "agents/observability/pi";

import { CUBBY_MCP_TOOL_PREFIX } from "./tool-protocol";

/**
 * Most Cubby tools run one of several actions, so a trace that names only the
 * tool can't tell a claim from a settlement. Names only: an action that isn't a
 * plain identifier is left out.
 */
export function identifyCubbyTool(call: PiToolCall) {
  if (!call.name.startsWith(CUBBY_MCP_TOOL_PREFIX)) return undefined;
  const tool = call.name.slice(CUBBY_MCP_TOOL_PREFIX.length);
  const { action } = call.arguments;
  const named =
    typeof action === "string" && /^[a-z][a-z_]{0,63}$/u.test(action);
  return {
    name: named ? `${tool}.${action}` : tool,
    type: "extension",
    attributes: {
      "cubby.tool.name": tool,
      "cubby.tool.action": named ? action : undefined,
    },
  } satisfies PiToolIdentity;
}

const hexId = /^(?!0+$)[0-9a-f]{32}$/u;

/** A wake has its own Workers trace, even when Pi resumes an older Agent trace. */
export function recordWorkerTrace(
  sql: SqlStorage,
  stage: "dispatch" | "coordinator",
  activeWorkerTrace?: () => { traceId: string } | undefined,
  previous?: string,
) {
  try {
    const trace = activeWorkerTrace?.();
    if (!trace || !hexId.test(trace.traceId) || trace.traceId === previous)
      return previous;
    const id = trace.traceId;
    sql.exec(
      "INSERT OR IGNORE INTO cubby_state (key,value) VALUES (?,?)",
      "worker_trace:" + id,
      stage,
    );
    return id;
  } catch {
    // SILENT: instrumentation must never interrupt a dispatch or a wake.
  }
}

// Both readers have checked Pi's SQLite schema. Project only the carrier,
// never the task arguments, model context or a carrier supplied in a message.
export function readRunTracing(sql: SqlStorage): AgentConversation["tracing"] {
  const traces = new Map<
    string,
    NonNullable<AgentConversation["tracing"]>["agents"][number]
  >();
  for (const row of sql
    .exec<{ parent: string; conversation: string | null; pi: string | null }>(`
    WITH carriers AS (
      SELECT json_extract(record,'$.trace') AS carrier FROM pi_submissions WHERE json_type(record,'$.trace')='object'
      UNION ALL
      SELECT json_extract(record,'$.trace') FROM pi_tasks WHERE json_type(record,'$.trace')='object'
    )
    SELECT DISTINCT json_extract(carrier,'$.traceparent') AS parent,
      json_extract(carrier,'$."agents.tracing.conversation"') AS conversation,
      json_extract(carrier,'$."agents.tracing.pi-conversation"') AS pi
    FROM carriers WHERE json_extract(carrier,'$."agents.tracing.start"') IS NOT NULL
  `)
    .toArray()) {
    const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/u.exec(
      row.parent,
    );
    const [, traceId, spanId] = match ?? [];
    if (!traceId || !spanId || !hexId.test(traceId) || /^0+$/u.test(spanId))
      continue;
    const key = traceId + spanId;
    const prev = traces.get(key);
    traces.set(key, {
      traceId,
      spanId,
      conversationId:
        row.conversation &&
        /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(row.conversation)
          ? row.conversation
          : prev?.conversationId,
      piConversationId:
        row.pi && /^\d+$/u.test(row.pi) ? row.pi : prev?.piConversationId,
    });
  }
  const workers: NonNullable<AgentConversation["tracing"]>["workers"] = sql
    .exec("SELECT 1 FROM sqlite_master WHERE name='cubby_state'")
    .toArray().length
    ? sql
        .exec<{ key: string; value: string }>(
          "SELECT key,value FROM cubby_state WHERE key GLOB 'worker_trace:*' ORDER BY rowid",
        )
        .toArray()
        .flatMap(({ key, value }) => {
          // Early entries used the runtime recording flag as a sampling hint.
          const stage = value.startsWith("sampled:") ? value.slice(8) : value;
          const traceId = key.slice("worker_trace:".length);
          if (
            !hexId.test(traceId) ||
            (stage !== "coordinator" && stage !== "dispatch")
          )
            return [];
          return [{ traceId, stage }];
        })
    : [];
  return traces.size || workers.length
    ? { agents: [...traces.values()], workers }
    : undefined;
}
