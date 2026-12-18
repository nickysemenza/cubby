import path from "node:path";
import { fileURLToPath } from "node:url";
import type { BuildEnvironmentOptions, Plugin } from "vite-plus";

const ZOD_ENGLISH_SUFFIX = "?en-only";

const WORKER_STUBS = [
  {
    // Vite's unresolved optional dependency stub fails Cloudflare validation.
    // Returning null lets pg fall through to its JavaScript implementation.
    source: "pg-native",
    id: "\0pg-native-stub",
    code: "export default null;",
  },
  {
    // The SSR shim avoids loading the Node Sentry SDK and OpenTelemetry in workerd.
    // The browser build uses the original package for tracing.
    source: "@sentry/tanstackstart-react",
    id: fileURLToPath(
      new URL("../../src/lib/sentry-cf-shim.ts", import.meta.url),
    ),
  },
  {
    // Better Auth reads the Zod locale namespace by computed key. Bundle English only.
    source: "../locales/index.js",
    importer: /\/zod\/v4\/(classic|core|mini)\//,
    id: (importer: string) =>
      `${path.join(path.dirname(importer), "../locales/en.js")}${ZOD_ENGLISH_SUFFIX}`,
  },
  // Cubby sends no agent email, passes Better Auth a Drizzle adapter function,
  // and migrates with Drizzle. These stubs keep unrelated dependencies out.
  {
    importer: /\/agents\/dist\//,
    source: "mimetext",
    id: "\0cf-unused-dependency-stub:0",
    code: `export function createMimeMessage() { throw new Error("agents email replies are not bundled in the Worker"); }`,
  },
  {
    importer: /\/better-auth\/dist\/context\/init\.mjs$/,
    source: "../db/get-migration.mjs",
    id: "\0cf-unused-dependency-stub:1",
    code: `export async function getMigrations() { throw new Error("better-auth migrations are not bundled; Cubby migrates with Drizzle"); }`,
  },
  {
    importer: /\/better-auth\/dist\/context\/init\.mjs$/,
    source: "@better-auth/kysely-adapter",
    id: "\0cf-unused-dependency-stub:2",
    // Only consulted for a direct database instance, never for an adapter function.
    code: `export const getKyselyDatabaseType = () => null;`,
  },
  {
    importer: /\/better-auth\/dist\/db\/adapter-kysely\.mjs$/,
    source: "../adapters/kysely-adapter/index.mjs",
    id: "\0cf-unused-dependency-stub:3",
    code: `const unavailable = () => { throw new Error("better-auth's Kysely adapter is not bundled; Cubby passes a Drizzle adapter"); };
export { unavailable as createKyselyAdapter, unavailable as kyselyAdapter };`,
  },
] as const;

export function cfWorkerStubs(): Plugin {
  const codeById = new Map<string, string>(
    WORKER_STUBS.flatMap((stub) =>
      "code" in stub ? [[stub.id, stub.code] as const] : [],
    ),
  );
  return {
    name: "cf-worker-stubs",
    enforce: "pre",
    applyToEnvironment: (environment) => environment.name === "ssr",
    resolveId(source, importer) {
      const stub = WORKER_STUBS.find(
        (stub) =>
          stub.source === source &&
          (!("importer" in stub) ||
            (importer && stub.importer.test(importer.replaceAll("\\", "/")))),
      );
      if (!stub) return;
      if (typeof stub.id === "string") return stub.id;
      if (importer) return stub.id(importer);
    },
    load(id) {
      if (id.endsWith(ZOD_ENGLISH_SUFFIX)) {
        const english = id.slice(0, -ZOD_ENGLISH_SUFFIX.length);
        return `export { default as en } from ${JSON.stringify(english)};`;
      }
      return codeById.get(id);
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
    transform(code, id) {
      if (!iconDefinition.test(id.replaceAll("\\", "/"))) return null;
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
  };
}
