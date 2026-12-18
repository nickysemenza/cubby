import {
  BAGGAGE_META_KEY,
  TRACEPARENT_META_KEY,
  TRACESTATE_META_KEY,
} from "@modelcontextprotocol/server";

const W3C_TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/u;
const ALL_ZERO_TRACE_ID = "00000000000000000000000000000000";
const ALL_ZERO_SPAN_ID = "0000000000000000";
const MAX_PROPAGATED_HEADER_LEN = 512;

export interface ParsedMcpTraceContext {
  readonly traceparent: string;
  readonly traceId: string;
  readonly spanId: string;
  readonly traceFlags: number;
  readonly sampled: boolean;
  /** Sentry `sentry-trace` header equivalent (`<traceId>-<spanId>-<0|1>`). */
  readonly sentryTrace: string;
  readonly tracestate?: string;
  readonly baggage?: string;
}

function sanitizeHeaderValue(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  let cleaned = "";
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) continue;
    cleaned += ch;
  }
  const trimmed = cleaned.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, MAX_PROPAGATED_HEADER_LEN);
}

/**
 * Extract and validate W3C Trace Context from MCP request `params._meta` (SEP-414).
 * Returns `undefined` when absent or malformed; untrusted client metadata must
 * never disrupt dispatch.
 */
export function parseMcpTraceContext(
  meta: Readonly<Record<string, unknown>> | undefined,
): ParsedMcpTraceContext | undefined {
  if (!meta) return undefined;
  const rawTraceparent = meta[TRACEPARENT_META_KEY];
  if (typeof rawTraceparent !== "string") return undefined;
  const trimmed = rawTraceparent.trim().toLowerCase();
  const match = W3C_TRACEPARENT.exec(trimmed);
  if (!match) return undefined;
  const [, traceId, spanId, flagsHex] = match;
  if (
    !traceId ||
    !spanId ||
    !flagsHex ||
    traceId === ALL_ZERO_TRACE_ID ||
    spanId === ALL_ZERO_SPAN_ID
  ) {
    return undefined;
  }
  const traceFlags = Number.parseInt(flagsHex, 16);
  const sampled = (traceFlags & 0x01) === 0x01;
  const tracestate = sanitizeHeaderValue(meta[TRACESTATE_META_KEY]);
  const baggage = sanitizeHeaderValue(meta[BAGGAGE_META_KEY]);
  return {
    traceparent: trimmed,
    traceId,
    spanId,
    traceFlags,
    sampled,
    sentryTrace: `${traceId}-${spanId}-${sampled ? "1" : "0"}`,
    ...(tracestate ? { tracestate } : {}),
    ...(baggage ? { baggage } : {}),
  };
}
