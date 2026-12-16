// Deploy-stable stack frame names, shared by the browser (router.tsx) and
// Worker (worker-sentry.ts) Sentry inits.
//
// Vite names each bundled chunk `<name>-<8-char content hash>`, and the
// Workers SDK sets `frame.module` to that chunk basename, so every deploy
// that changes a chunk used to fork its issues (`gate-DzNbceyu` →
// `gate-BnmmjV0S`). Only `module` is rewritten: `filename` and `abs_path`
// are what Sentry matches against the uploaded debug-ID source maps.

/**
 * Rollup's base64url hash characters. A real hash carries an uppercase
 * letter, digit, `_` or `-`; an ordinary word suffix (`mail-attempts`) does not.
 */
const CHUNK_HASH = /-(?=[a-z]*[A-Z0-9_-])[A-Za-z0-9_-]{8}(?=\.m?js$|$)/u;

/** `gate-DzNbceyu` → `gate`; names without a chunk hash are unchanged. */
export const stripChunkHash = (name: string): string =>
  name.replace(CHUNK_HASH, "");

type SentryFrame = {
  module?: string;
  filename?: string;
  abs_path?: string;
  function?: string;
  in_app?: boolean;
};

const isTracingWrapperFrame = (frame: SentryFrame): boolean => {
  if (frame.function === "runInTraceSpan") return true;
  const path = `${frame.filename ?? ""} ${frame.abs_path ?? ""}`;
  return (
    path.includes("server/observability/span") ||
    path.includes("server/observability/tracing")
  );
};

/**
 * Strip chunk hashes from every exception frame's module and mark tracing
 * wrapper frames non-app so Sentry titles pick the real caller instead of
 * `<anonymous>` inside `enterSpan`.
 */
export function normalizeSentryFrames<
  T extends {
    exception?: { values?: { stacktrace?: { frames?: SentryFrame[] } }[] };
  },
>(event: T): T {
  for (const exception of event.exception?.values ?? [])
    for (const frame of exception.stacktrace?.frames ?? []) {
      if (frame.module !== undefined)
        frame.module = stripChunkHash(frame.module);
      if (isTracingWrapperFrame(frame)) frame.in_app = false;
    }
  return event;
}
