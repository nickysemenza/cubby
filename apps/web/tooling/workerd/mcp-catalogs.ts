import { gzipSync } from "node:zlib";
import { createServer, type Plugin } from "vite-plus";
import wasm from "vite-plugin-wasm";

/**
 * Evaluate the real catalogs once in an isolated Vite module graph. MCP
 * handlers use import.meta.glob, TS paths and WASM, so a bare Node import
 * cannot load them. No HTTP listener, credentials or database are needed.
 */
async function catalogs() {
  const runner = await createServer({
    configFile: false,
    envDir: false,
    resolve: { tsconfigPaths: true },
    plugins: [wasm()],
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    define: {
      __CF_WORKERS__: "true",
      "process.env.R2_BUCKET_NAME": JSON.stringify("build"),
      "process.env.R2_PUBLIC_URL": JSON.stringify("https://example.invalid"),
      "process.env.BETTER_AUTH_SECRET": JSON.stringify(
        "catalog-build-only-no-real-identity",
      ),
    },
  });
  try {
    const entry = await runner.ssrLoadModule(
      "/tooling/workerd/catalog-input.ts",
    );
    const { listing, agent } = await entry.catalogInput();
    return { listing: gzipSync(listing).toString("base64"), agent };
  } finally {
    await runner.close();
  }
}

/** Development and tests compile live data. The Worker ships only the results. */
export function precomputeMcpCatalogs(): Plugin {
  let data: ReturnType<typeof catalogs> | undefined;
  return {
    name: "cubby-mcp-catalogs",
    apply: "build",
    enforce: "pre",
    async load(id) {
      if (this.environment.name !== "ssr") return;
      if (id.endsWith("/src/server/mcp/agent-tool-catalog.compile.ts")) {
        const { agent } = await (data ??= catalogs());
        return `export function compileAgentToolCatalog(){return JSON.parse(${JSON.stringify(agent)})}`;
      }
      if (id.endsWith("/src/server/mcp/tools/tool-list-data.ts")) {
        const { listing } = await (data ??= catalogs());
        return `export const packedToolList = ${JSON.stringify(listing)};`;
      }
    },
  };
}
