import type { SqlStorage } from "@cloudflare/workers-types";
import {
  agentConversationSchema,
  agentConversationSettlementSchema,
} from "@cubby/schemas/agent-conversation";
import {
  contextBreakdownSchema,
  type ContextBreakdown,
} from "@cubby/schemas/context-breakdown";
import {
  ROOT_CONVERSATION_ID,
  type EntryRecord,
} from "@earendil-works/pi-durable";
import { z } from "zod";

import { projectConversation } from "~/server/domains/purchase-agent/service/conversation";
import { readPiModelUsage } from "~/server/domains/purchase-agent/service/model-usage";
import { assertReadablePiSqliteSchema } from "~/server/domains/purchase-agent/service/pi-sqlite-read";

// The installed Agents adapter prefixes pi's portable SQLite tables with pi_.
// Keep this read adapter version-fenced; never open/migrate storage or construct
// the execution Agent to inspect it. PiHarness.open resumes pending tasks.
const storedEntryFields = z.object({
  id: z.number().int().positive(),
  conversationId: z.number().int().positive(),
  kind: z.string(),
  model: z
    .array(
      z.looseObject({
        role: z.enum(["user", "assistant", "toolResult", "system"]),
        content: z.union([z.string(), z.array(z.json())]),
      }),
    )
    .optional(),
});
const storedEntry = z.custom<EntryRecord>(
  (value) => storedEntryFields.safeParse(value).success,
);

/** Committed transcript only; live generation partials stay on the live UI. */
export function readStoredAgentConversation(
  sql: SqlStorage,
  page?: {
    messages: number;
    settlements: number;
    limit: number;
  },
) {
  const tables = new Set(
    sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table'",
      )
      .toArray()
      .map((row) => row.name),
  );
  if (!tables.has("pi_durable_schema") && !tables.has("pi_conversations"))
    return agentConversationSchema.parse({
      status: "absent",
      messages: [],
      settlements: [],
    });
  const [schema] = sql
    .exec<{ version: number }>(
      "SELECT version FROM pi_durable_schema WHERE singleton = 1",
    )
    .toArray();
  assertReadablePiSqliteSchema(schema?.version);
  const present =
    sql
      .exec("SELECT 1 FROM pi_conversations WHERE id = ?", ROOT_CONVERSATION_ID)
      .toArray().length > 0;
  if (!present)
    return agentConversationSchema.parse({
      status: "absent",
      messages: [],
      settlements: [],
    });
  const sourceRows = page
    ? sql
        .exec<{ id: number; record: string }>(
          "SELECT id, record FROM pi_entries WHERE conversation_id = ? AND id > ? AND json_extract(record, '$.model[0].role') IN ('user','assistant') ORDER BY id LIMIT ?",
          ROOT_CONVERSATION_ID,
          page.messages,
          page.limit + 1,
        )
        .toArray()
    : sql
        .exec<{ id: number; record: string }>(
          "SELECT id, record FROM pi_entries WHERE conversation_id = ? ORDER BY id",
          ROOT_CONVERSATION_ID,
        )
        .toArray();
  const moreMessages = page && sourceRows.length > page.limit;
  if (moreMessages) sourceRows.pop();
  const entries = sourceRows.map((row) =>
    storedEntry.parse(JSON.parse(row.record)),
  );
  const calls = entries.flatMap(
    (entry) =>
      entry.model?.flatMap((message) =>
        message.role === "assistant"
          ? message.content.flatMap((block) =>
              block.type === "toolCall" ? [block.id] : [],
            )
          : [],
      ) ?? [],
  );
  if (page && calls.length) {
    const results = sql.exec<{ record: string }>(
      "SELECT record FROM pi_entries WHERE conversation_id = ? AND json_extract(record,'$.model[0].role') = 'toolResult' AND json_extract(record,'$.model[0].toolCallId') IN (SELECT value FROM json_each(?)) ORDER BY id",
      ROOT_CONVERSATION_ID,
      JSON.stringify(calls),
    );
    entries.push(
      ...results
        .toArray()
        .map((row) => storedEntry.parse(JSON.parse(row.record))),
    );
  }
  const running =
    sql
      .exec(
        "SELECT 1 FROM pi_tasks WHERE conversation_id = ? AND status <> 'terminal' LIMIT 1",
        ROOT_CONVERSATION_ID,
      )
      .toArray().length > 0;
  const contextCalls = new Map<string, ContextBreakdown>();
  if (tables.has("cubby_context_calls")) {
    for (const row of sql
      .exec<{ response_id: string; breakdown: string }>(
        "SELECT response_id, breakdown FROM cubby_context_calls" +
          (page
            ? " WHERE response_id IN (SELECT value FROM json_each(?))"
            : ""),
        ...(page
          ? [
              JSON.stringify(
                entries.flatMap(
                  (entry) =>
                    entry.model?.flatMap((message) =>
                      message.role === "assistant" && message.responseId
                        ? [message.responseId]
                        : [],
                    ) ?? [],
                ),
              ),
            ]
          : []),
      )
      .toArray()) {
      contextCalls.set(
        row.response_id,
        contextBreakdownSchema.parse(JSON.parse(row.breakdown)),
      );
    }
  }
  const settlementRows = tables.has("cubby_settlements")
    ? sql
        .exec<{
          id: number;
          operation_id: string;
          outcome: string;
          reason: string | null;
        }>(
          "SELECT rowid AS id, operation_id, outcome, reason FROM cubby_settlements" +
            (page
              ? " WHERE rowid > ? ORDER BY rowid LIMIT ?"
              : " ORDER BY rowid"),
          ...(page ? [page.settlements, page.limit + 1] : []),
        )
        .toArray()
    : [];
  const moreSettlements = page && settlementRows.length > page.limit;
  if (moreSettlements) settlementRows.pop();
  const settlements = settlementRows.map((row) =>
    agentConversationSettlementSchema.parse({
      operationId: row.operation_id,
      outcome: row.outcome,
      reason: row.reason ?? undefined,
    }),
  );
  const conversation = agentConversationSchema.parse({
    ...projectConversation({ entries, running, settlements, contextCalls }),
    ...(!page && { modelUsage: readPiModelUsage(sql) }),
  });
  return {
    ...conversation,
    ...(page && {
      next:
        moreMessages || moreSettlements
          ? {
              messages: sourceRows.at(-1)?.id ?? page.messages,
              settlements: settlementRows.at(-1)?.id ?? page.settlements,
            }
          : null,
    }),
  };
}
