import { mcpSpan } from "@cubby/schemas/agent-conversation";
import { z } from "zod";

export { mcpSpan };

/** Union of actual transport intervals. Exclude coordinator time between reads. */
export function mcpReadTiming(calls: readonly unknown[]) {
  const parsed = z.array(mcpSpan).safeParse(calls);
  if (!parsed.success || !parsed.data.length) return undefined;
  const spans = parsed.data.sort((a, b) => a.mcpStartMs - b.mcpStartMs);
  let until = -Infinity;
  let busyMs = 0;
  let concurrent = false;
  for (const { mcpStartMs: start, mcpEndMs: end } of spans) {
    if (end < start) return undefined;
    if (start < until && start < end) concurrent = true;
    busyMs += Math.max(0, end - Math.max(start, until));
    until = Math.max(until, end);
  }
  return { busyMs, concurrent, reads: spans.length };
}
