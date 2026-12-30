/** One JSON-RPC `result`, split where the running deploy's version belongs. */
interface StaticMcpResult {
  /** Null when the text is large enough to live packed in `tool-list-data`. */
  readonly head: string | null;
  readonly tail: string;
}

export interface StaticMcpResults {
  readonly protocolVersion: string;
  readonly surfaces: Readonly<
    Record<"full" | "apps", Readonly<Partial<Record<string, StaticMcpResult>>>>
  >;
}

// The Worker build replaces this module with the answers the real server gave.
// In development every request reaches the live registrations.
export const staticMcpResults: StaticMcpResults | undefined = undefined;
