import { PURCHASE_REPAIR_WRITE_TOOL } from "@cubby/schemas/import-run-agent";
import {
  AssistantEntry,
  defineExtension,
  defineTask,
  GenerationTask,
  hook,
  hookTask,
  ToolResultEntry,
} from "@earendil-works/pi-durable";
import { z } from "zod";

import { parseJsonAs } from "~/lib/parse-json-as";

import { BrowserInvestigationDoc } from "./browser-tools";
import { CUBBY_MCP_TOOL_PREFIX } from "./tool-protocol";

const receiptFill = z.object({
  type: z.literal("toolCall"),
  id: z.string(),
  name: z.literal(CUBBY_MCP_TOOL_PREFIX + PURCHASE_REPAIR_WRITE_TOOL),
  arguments: z.object({
    action: z.literal("itemize_purchase"),
    input: z.union([
      z.object({ emailShortcode: z.string() }),
      z.object({ emailShortcodes: z.array(z.string()).min(2) }),
    ]),
  }),
});

const newFill = z.object({
  status: z.literal("applied"),
  replayed: z.literal(false),
  undone: z.literal(false),
  purchaseShortcode: z.string(),
});

const EndRun = defineTask<null, { phase: "end" }, { terminate: true }>({
  name: "cubby.receipt_end",
  version: 1,
  initial: () => ({ phase: "end" }),
  phases: {
    end: (_task, runtime, context) =>
      runtime.commit(async (tx) => {
        const doc = await tx.doc(
          BrowserInvestigationDoc,
          runtime.conversationId,
        );
        doc.stage = "completed";
        // The Run's own status and writes say how it ended.
        doc.stageLabel = "";
        return {
          status: "terminal",
          outcome: { status: "completed", result: { terminate: true } },
        };
      }, context),
  },
  abort: (_task, runtime, context) =>
    runtime.commit(
      () => ({ status: "terminal", outcome: { status: "aborted" } }),
      context,
    ),
});

/**
 * Ends a purchase's Run in the turn a receipt fills it. Pi uses a receipt only
 * without an order page, so what followed was a search of the store's site,
 * which found nothing. A replayed fill is an earlier dispatch's work, and this
 * one still owes a report.
 */
export const receiptEndExtension = defineExtension({
  name: "cubby.receipt_end",
  tasks: [EndRun],
  hooks: [
    hook(GenerationTask, {
      afterTools: async (assistant, results, api, context) => {
        const turn = await api.entry(AssistantEntry, assistant, context);
        const receipts = (turn?.model ?? [])
          .flatMap((part) => (part.role === "assistant" ? part.content : []))
          .flatMap((part) => receiptFill.safeParse(part).data?.id ?? []);
        if (!receipts.length) return;
        const doc = await api.snapshot(
          BrowserInvestigationDoc,
          api.conversationId,
          context,
        );
        for (const id of results) {
          const result = (await api.entry(ToolResultEntry, id, context))
            ?.model?.[0];
          if (
            result?.role !== "toolResult" ||
            !receipts.includes(result.toolCallId)
          )
            continue;
          const [text] = result.content;
          const saved = parseJsonAs(
            newFill,
            text?.type === "text" ? text.text : "",
          );
          // An account or Product Run has no purchase of its own.
          if (saved && saved.purchaseShortcode === doc?.purchaseShortcode)
            return { tasks: [hookTask(EndRun, null)] };
        }
      },
    }),
  ],
});
