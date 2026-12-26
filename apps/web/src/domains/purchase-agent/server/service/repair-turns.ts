import {
  PURCHASE_REPAIR_READ_TOOL,
  PURCHASE_REPAIR_WRITE_TOOL,
} from "@cubby/schemas/import-run-agent";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import {
  hook,
  LiveDoc,
  ToolResultEntry,
  ToolTask,
} from "@earendil-works/pi-durable";
import { z } from "zod";

import { CUBBY_MCP_TOOL_PREFIX } from "./tool-protocol";

export const REPAIR_WRITE_TOOL =
  CUBBY_MCP_TOOL_PREFIX + PURCHASE_REPAIR_WRITE_TOOL;
const READ_TOOL = CUBBY_MCP_TOOL_PREFIX + PURCHASE_REPAIR_READ_TOOL;

/** Each needs the results of everything before it, so it never shares a turn. */
const ALONE = new Set(["propose_purchase_repair", "ask_member"]);

const saved = z.object({
  status: z.literal("applied"),
  undone: z.literal(false),
});
const savedWrite = z.union([
  saved,
  z.object({
    lines: z.array(
      z.union([
        saved,
        z.object({
          status: z.literal("refused"),
          reason: z.literal("already_linked"),
        }),
      ]),
    ),
  }),
  // `describe` changes nothing.
  z.object({ actions: z.array(z.unknown()) }),
]);
const unreadPage = z.union([
  z.object({ ok: z.literal(false) }),
  z.object({ error: z.string() }),
  z.object({ stoppedAt: z.number() }),
  z.object({ challenge: z.object({ detected: z.literal(true) }) }),
]);

/** What a call answered, or nothing when it is no whole JSON. */
export function resultJson({ content }: ToolResultMessage): unknown {
  const part = content.find((item) => item.type === "text");
  try {
    return JSON.parse(part?.type === "text" ? part.text : "");
  } catch {
    // SILENT: a shortened read still ran. An unreadable write proves nothing.
    return undefined;
  }
}

/** Whether a call did what it was for, so that the next one may rely on it. */
export function callSucceeded(result: ToolResultMessage): boolean {
  if (result.isError) return false;
  const name = result.toolName;
  const value = resultJson(result);
  if (name === REPAIR_WRITE_TOOL) return savedWrite.safeParse(value).success;
  return name === READ_TOOL || !unreadPage.safeParse(value).success;
}

/**
 * A repair turn may hold several calls. Pi runs them in order, each after the
 * one before it has settled. The model wrote them all before it saw a result,
 * so nothing runs after a call that was refused or failed: a blocked call is
 * itself a failed one, which stops the rest of the turn.
 */
export function repairTurnHook() {
  return hook(ToolTask, {
    beforeTool: async (call, api, context) => {
      // A script or a group of pages stops itself.
      if (call.parent) return;
      const turn =
        (await api.snapshot(LiveDoc, api.conversationId, context))?.tools ?? [];
      const index = turn.findIndex((slot) => slot.callId === call.id);
      if (index === -1) return { block: "Not run: its turn is over." };
      if (turn.length > 1 && ALONE.has(call.name))
        return {
          block: `Not run: call ${call.name} alone, after you have read the results of the other calls.`,
        };
      const before = turn[index - 1];
      if (!before) return;
      const result = before.entry
        ? await api.entry(ToolResultEntry, before.entry, context)
        : undefined;
      const message = result?.model?.find((part) => part.role === "toolResult");
      if (message?.role === "toolResult" && callSucceeded(message)) return;
      return {
        block: `Not run: ${before.name} before it in this turn was refused, failed or not run. Read that result first, then send only what still applies.`,
      };
    },
  });
}
