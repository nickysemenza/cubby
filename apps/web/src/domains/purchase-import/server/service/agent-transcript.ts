import type { SqlStorage } from "@cloudflare/workers-types";
import {
  agentConversationSchema,
  agentConversationSettlementSchema,
} from "@cubby/schemas/agent-conversation";
import {
  contextBreakdownSchema,
  type ContextBreakdown,
} from "@cubby/schemas/context-breakdown";
import { apply, type Op } from "@earendil-works/chord/delta";
import type { JsonObject } from "@earendil-works/pi-durable";
import {
  ROOT_CONVERSATION_ID,
  type EntryRecord,
} from "@earendil-works/pi-durable";
import { z } from "zod";

import {
  BROWSER_INVESTIGATION_DOC_KIND,
  BROWSER_INVESTIGATION_DOC_VERSION,
  projectBrowserLiveState,
  projectSavedOrders,
  type BrowserInvestigationDocState,
} from "~/domains/purchase-agent/server/service/browser-tools";
import { projectConversation } from "~/domains/purchase-agent/server/service/conversation";
import { readPiModelUsage } from "~/domains/purchase-agent/server/service/model-usage";
import { assertReadablePiSqliteSchema } from "~/domains/purchase-agent/server/service/pi-sqlite-read";
import { readRunTracing } from "~/domains/purchase-agent/server/service/run-tracing";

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

/**
 * Read the persisted `BrowserInvestigationDoc` directly from the version-fenced
 * Pi SQLite tables without opening `PiHarness` (which would resume tasks).
 */
export function readStoredBrowserProgress(sql: SqlStorage) {
  const doc = readStoredBrowserInvestigationDoc(sql);
  return {
    pendingIntervention: doc?.pendingIntervention ?? null,
    savedOrders: projectSavedOrders(doc),
  };
}

export function readStoredBrowserInvestigationDoc(
  sql: SqlStorage,
  existingTables?: ReadonlySet<string>,
): BrowserInvestigationDocState | undefined {
  const tables =
    existingTables ??
    new Set(
      sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table'",
        )
        .toArray()
        .map((row) => row.name),
    );
  if (
    !tables.has("pi_durable_schema") ||
    !tables.has("pi_documents") ||
    !tables.has("pi_document_revisions")
  )
    return undefined;
  const [schema] = sql
    .exec<{ version: number }>(
      "SELECT version FROM pi_durable_schema WHERE singleton = 1",
    )
    .toArray();
  assertReadablePiSqliteSchema(schema?.version);
  const [docRow] = sql
    .exec<{ id: number }>(
      "SELECT id FROM pi_documents WHERE kind = ? AND scope_kind = 'conversation' AND owner_id = ? AND retired_at IS NULL ORDER BY created_at DESC, id DESC LIMIT 1",
      BROWSER_INVESTIGATION_DOC_KIND,
      ROOT_CONVERSATION_ID,
    )
    .toArray();
  if (!docRow) return undefined;
  const [base] = sql
    .exec<{ seq: number; version: number; content: string }>(
      "SELECT seq, version, content FROM pi_document_revisions WHERE document_id = ? AND kind = 'base' ORDER BY seq DESC LIMIT 1",
      docRow.id,
    )
    .toArray();
  if (!base || base.version !== BROWSER_INVESTIGATION_DOC_VERSION)
    return undefined;
  let value = JSON.parse(base.content) as JsonObject;
  const deltas = sql
    .exec<{ version: number; content: string }>(
      "SELECT version, content FROM pi_document_revisions WHERE document_id = ? AND kind = 'delta' AND seq > ? ORDER BY seq ASC",
      docRow.id,
      base.seq,
    )
    .toArray();
  for (const delta of deltas) {
    if (delta.version !== base.version) return undefined;
    value = apply<JsonObject>(
      value,
      JSON.parse(delta.content) as readonly Op[],
    );
  }
  return value as unknown as BrowserInvestigationDocState;
}

/** Committed transcript only; live generation partials stay on the live UI. */
export function readStoredAgentConversation(sql: SqlStorage) {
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
  const entries = sql
    .exec<{ record: string }>(
      "SELECT record FROM pi_entries WHERE conversation_id = ? ORDER BY id",
      ROOT_CONVERSATION_ID,
    )
    .toArray()
    .map((row) => storedEntry.parse(JSON.parse(row.record)));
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
        "SELECT response_id, breakdown FROM cubby_context_calls",
      )
      .toArray()) {
      contextCalls.set(
        row.response_id,
        contextBreakdownSchema.parse(JSON.parse(row.breakdown)),
      );
    }
  }
  const settlements = tables.has("cubby_settlements")
    ? sql
        .exec<{ operation_id: string; outcome: string; reason: string | null }>(
          "SELECT operation_id, outcome, reason FROM cubby_settlements ORDER BY rowid",
        )
        .toArray()
        .map((row) =>
          agentConversationSettlementSchema.parse({
            operationId: row.operation_id,
            outcome: row.outcome,
            reason: row.reason ?? undefined,
          }),
        )
    : [];
  const browserDoc = readStoredBrowserInvestigationDoc(sql, tables);
  const browserState = projectBrowserLiveState(browserDoc);
  return agentConversationSchema.parse({
    ...projectConversation({ entries, running, settlements, contextCalls }),
    tracing: readRunTracing(sql),
    modelUsage: readPiModelUsage(sql),
    ...(browserState ? { browserState } : {}),
  });
}
