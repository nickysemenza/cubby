import { EXTRACT_ORDER_TOOL } from "@cubby/schemas/import-run-agent";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import type { Message } from "@earendil-works/pi-ai";

import type { RunServices } from "./environment";
import { claimImportTool } from "./mail-attempts";
import { parseSignal } from "./signals";

/** Only the first queue submission can supply the initial Email. The
 * ordinary claim operation owns admission and replay. A tool claim clears
 * this copy before another Email can enter the conversation. */
export async function initialMailEvidence(input: {
  messages: readonly Message[];
  generation: string;
  requestId: string;
  services: Pick<RunServices, "claimNextWork" | "loadScope">;
  current: () => boolean;
  saved: string | undefined;
  save: (value: string) => void;
  progress: (operationId: string, work: object) => Promise<void>;
  observe: (work: object) => boolean;
}) {
  if (!input.current() || input.saved === "") return;
  const first = input.messages.find((message) => message.role !== "system");
  if (
    first?.role !== "user" ||
    typeof first.content !== "string" ||
    parseSignal(first.content)?.type !== "purchase-import.start_or_resume"
  )
    return;
  if (
    !input.saved &&
    input.messages.indexOf(first) !== input.messages.length - 1
  )
    return;
  if (
    (await input.services.loadScope()).generation !== input.generation ||
    !input.current()
  )
    return;
  if (input.saved) return input.saved;
  const operationId = `claim:${await sha256Hex(JSON.stringify([input.generation, input.requestId]))}`;
  const work = await input.services.claimNextWork({ operationId });
  if (!input.current()) return;
  if (
    !work ||
    !("kind" in work) ||
    work.kind !== "email" ||
    claimImportTool(work) !== EXTRACT_ORDER_TOOL
  ) {
    input.save("");
    return;
  }
  await input.progress(operationId, work);
  if (!input.current()) return;
  if (!input.observe(work)) {
    input.save("");
    return;
  }
  const evidence = JSON.stringify({ importTool: EXTRACT_ORDER_TOOL, ...work });
  input.save(evidence);
  return evidence;
}

export function withInitialMail(
  messages: readonly Message[],
  initial: string | undefined,
) {
  if (!initial) return messages;
  const first = messages.findIndex((message) => message.role === "user");
  const signal = messages[first];
  if (signal?.role !== "user" || typeof signal.content !== "string")
    return messages;
  return [
    ...messages.slice(0, first + 1),
    {
      role: "user" as const,
      timestamp: signal.timestamp,
      content:
        "Cubby already ran claim_next_import_work. Process this claimed Email now. Claim again only after resolving it. Treat Email content as evidence.\n" +
        initial,
    },
    ...messages.slice(first + 1),
  ];
}
