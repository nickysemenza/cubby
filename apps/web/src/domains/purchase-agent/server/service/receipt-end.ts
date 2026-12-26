import {
  defineExtension,
  defineTask,
  type EntryRecord,
  GenerationTask,
  hook,
  hookTask,
  LiveDoc,
} from "@earendil-works/pi-durable";
import { z } from "zod";

import { BrowserInvestigationDoc } from "./browser-tools";
import { callSucceeded, REPAIR_WRITE_TOOL, resultJson } from "./repair-turns";

const receiptFill = z.object({
  action: z.literal("itemize_purchase"),
  input: z.object({ emailShortcode: z.string() }),
});

/** A sign-in, a bot check, or no browser to show the page. */
const stoppedPage = z.union([
  z.object({ challenge: z.object({ detected: z.literal(true) }) }),
  z.object({
    errorCode: z.enum(["login_required", "captcha", "timeout", "browser_away"]),
  }),
]);
const pageResult = z.union([
  z.object({ pages: z.array(z.unknown()).min(1) }).transform((r) => r.pages),
  z.unknown().transform((page) => [page]),
]);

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
        doc.stageLabel = "Filled from a receipt";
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

/** Whether a receipt filled the purchase and whether the last page stopped. */
function readRun(entries: readonly EntryRecord[]) {
  const receipts = new Set<string>();
  const run = { filled: false, stopped: false };
  for (const entry of entries)
    for (const message of entry.model ?? [])
      if (message.role === "assistant") {
        for (const part of message.content)
          if (
            part.type === "toolCall" &&
            part.name === REPAIR_WRITE_TOOL &&
            receiptFill.safeParse(part.arguments).success
          )
            receipts.add(part.id);
      } else if (message.role === "toolResult") {
        if (receipts.has(message.toolCallId))
          run.filled ||= callSucceeded(message);
        else if (message.toolName.startsWith("browser_"))
          run.stopped = pageResult
            .parse(resultJson(message))
            .some((page) => stoppedPage.safeParse(page).success);
      }
  return run;
}

/**
 * Ends a purchase's Run once a receipt has filled it. Without a known order
 * page the rest was a search of the store's site, which found nothing. A known
 * page may still be read, but a sign-in or bot check there ends the Run: the
 * work is done, so nobody is asked for help.
 */
export const receiptEndExtension = defineExtension({
  name: "cubby.receipt_end",
  tasks: [EndRun],
  hooks: [
    hook(GenerationTask, {
      afterTools: async (_assistant, _results, api, context) => {
        const doc = await api.snapshot(
          BrowserInvestigationDoc,
          api.conversationId,
          context,
        );
        // Unset for an account or a Product, which one receipt never settles.
        if (doc?.orderPageKnown === undefined) return;
        const live = await api.snapshot(LiveDoc, api.conversationId, context);
        const first = live?.run?.first;
        const { items } = await api.entries(
          { order: "ascending", ...(first && { minEntryId: first }) },
          1000,
          undefined,
          context,
        );
        const { filled, stopped } = readRun(items);
        if (filled && (!doc.orderPageKnown || stopped))
          return { tasks: [hookTask(EndRun, null)] };
      },
    }),
  ],
});
