import { fileURLToPath } from "node:url";
import type { BuildEnvironmentOptions, Plugin } from "vite-plus";

const sentryShim = fileURLToPath(
  new URL("../../src/lib/sentry-cf-shim.ts", import.meta.url),
);

export function cfWorkerStubs(): Plugin {
  return {
    name: "cf-worker-stubs",
    enforce: "pre",
    applyToEnvironment: (environment) => environment.name === "ssr",
    resolveId: {
      filter: {
        id: /^(pg-native|@sentry\/tanstackstart-react|mimetext)$/,
      },
      handler(source, importer) {
        if (source === "pg-native") return "\0pg-native-stub";
        if (source === "@sentry/tanstackstart-react") return sentryShim;
        if (source === "mimetext" && importer?.includes("/agents/dist/"))
          return "\0agents-email-stub";
      },
    },
    load: {
      filter: {
        id: /^\0(?:pg-native-stub|agents-email-stub)$/,
      },
      handler(id) {
        // Let pg fall back to JavaScript. Cloudflare rejects the unresolved optional import.
        if (id === "\0pg-native-stub") return "export default null;";
        if (id === "\0agents-email-stub")
          return `export function createMimeMessage() { throw new Error("agents email replies are not bundled in the Worker"); }`;
      },
    },
  };
}

/**
 * A shimmed or stubbed module missing a named export (e.g. a `Sentry.*` call
 * absent from sentry-cf-shim.ts) is `undefined` at runtime and only throws on
 * the error path. Fail the SSR build instead. Vite's own handler only logs an
 * "error"-level log, so this has to throw.
 */
export const failOnUndefinedImport: NonNullable<
  BuildEnvironmentOptions["rolldownOptions"]
>["onLog"] = (level, log, handler) => {
  if (log.code === "IMPORT_IS_UNDEFINED") throw new Error(log.message);
  handler(level, log);
};
