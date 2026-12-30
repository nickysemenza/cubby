import type * as Sentry from "@sentry/cloudflare";

import { createLogger } from "~/server/observability/log";

const log = createLogger("sentry-debug-ids");

type Integration = Parameters<typeof Sentry.addIntegration>[0];
type DebugIds = ReadonlyMap<string, string>;

export const parseDebugIds = (packed: string): DebugIds =>
  new Map(
    packed.split(",").flatMap((entry) => {
      const [file, id] = entry.split(" ");
      return file && id ? [[file, id] as const] : [];
    }),
  );

/** The runtime serves modules under a prefix, such as `file:///bundle/`. */
function debugIdFor(ids: DebugIds, filename: string): string | undefined {
  if (filename.startsWith("node:")) return undefined;
  for (let file = filename; file;) {
    const id = ids.get(file);
    if (id) return id;
    const slash = file.indexOf("/");
    file = slash < 0 ? "" : file.slice(slash + 1);
  }
  return undefined;
}

let loaded: Promise<DebugIds> | undefined;
const loadDebugIds = () =>
  // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- the IDs load only when an error is reported.
  (loaded ??= import("./sentry-debug-ids").then(({ packedDebugIds }) =>
    parseDebugIds(packedDebugIds),
  ));

/**
 * Names the source map of each stack frame. Sentry's own way runs a snippet in
 * every module at import, on every isolate's first request; this one reads the
 * same IDs from one module that loads only when an error is reported. The SDK
 * turns `frame.debug_id` into the event's `debug_meta` after this runs.
 */
export const debugIdIntegration = (load = loadDebugIds): Integration => ({
  name: "CubbyDebugIds",
  async processEvent(event) {
    const frames = (event.exception?.values ?? []).flatMap(
      ({ stacktrace }) => stacktrace?.frames ?? [],
    );
    if (frames.length === 0) return event;
    try {
      const ids = await load();
      for (const frame of frames) {
        const filename = frame.abs_path ?? frame.filename;
        const id = filename && debugIdFor(ids, filename);
        if (id) frame.debug_id = id;
      }
    } catch (error) {
      // An unmapped event is still worth sending.
      log.info("debug_ids_unavailable", { error });
    }
    return event;
  },
});
