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
    load(id) {
      // Let pg fall back to JavaScript. Cloudflare rejects the unresolved optional import.
      if (id === "\0pg-native-stub") return "export default null;";
      if (id === "\0agents-email-stub")
        return `export function createMimeMessage() { throw new Error("agents email replies are not bundled in the Worker"); }`;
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

/**
 * Each Phosphor icon module defines all six weights, but the app renders only
 * these. Dropping the rest removes ~half of every icon's paths from both
 * bundles. Using another weight renders an empty icon — add it here first.
 */
const PHOSPHOR_WEIGHTS = new Set(["regular", "bold", "fill"]);

export function phosphorWeights(): Plugin {
  const iconDefinition = /@phosphor-icons\/react\/dist\/defs\/[^/]+\.es\.js$/;
  // Entries are `[ "weight", element ]` pairs at two-space indent in the
  // package's unminified ESM output; element bodies are indented deeper.
  const entry = /\n {2}\[\n {4}"([a-z]+)",[\s\S]*?\n {2}\],?/g;
  return {
    name: "phosphor-weights",
    transform: {
      filter: { id: iconDefinition },
      handler(code) {
        // Blank dropped entries but keep their newlines: every surviving line
        // stays on its original line, so the identity map (`map: null`) is
        // exact. Deleting lines breaks the Sentry maps and warns per icon.
        return {
          code: code.replace(entry, (whole, weight: string) =>
            PHOSPHOR_WEIGHTS.has(weight) ? whole : whole.replace(/[^\n]/g, ""),
          ),
          map: null,
        };
      },
    },
  };
}
