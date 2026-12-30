import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { checkClientBundle } from "./check-client-bundle";
import { checkServerClosure } from "./check-server-closure";

// Minimal module with one empty function and one named function export.
function wasmExport(name: string): Buffer {
  const bytes = Buffer.from(name, "ascii");
  return Buffer.from([
    0,
    97,
    115,
    109,
    1,
    0,
    0,
    0,
    1,
    4,
    1,
    96,
    0,
    0,
    3,
    2,
    1,
    0,
    7,
    bytes.length + 4,
    1,
    bytes.length,
    ...bytes,
    0,
    0,
    10,
    4,
    1,
    2,
    0,
    11,
  ]);
}

describe("client bundle boundary", () => {
  it("checks the build output for sourcemaps, server markers, dev routes, and misplaced wasm", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "cubby-check-client-pass-"));
    const assetsDir = path.join(
      root,
      ".cloudflare/output/v1/workers/default/assets",
    );
    const bundleDir = path.join(
      root,
      ".cloudflare/output/v1/workers/default/bundle",
    );
    try {
      await mkdir(assetsDir, { recursive: true });
      await mkdir(bundleDir, { recursive: true });
      await writeFile(path.join(assetsDir, "app.js"), "export const ok = 1;\n");
      await writeFile(path.join(bundleDir, "index.js"), "export default {};\n");
      for (const [directory, file, symbol] of [
        [assetsDir, "recipebridge_bg-b.wasm", "parse_ingredient"],
        [assetsDir, "recipebridge_cookbook_bg-c.wasm", "open_book"],
        [bundleDir, "recipebridge_bg-a.wasm", "parse_ingredient"],
        [bundleDir, "cubby_html_bg-a.wasm", "compact_email_html"],
        [bundleDir, "cubby_media_bg-a.wasm", "prepare_model_image"],
      ] as const) {
        await writeFile(path.join(directory, file), wasmExport(symbol));
      }

      await expect(checkClientBundle(root, false)).resolves.toBeUndefined();

      // A forbidden string in a custom section is metadata, not an export.
      const name = Buffer.from("open_book", "ascii");
      const custom = Buffer.from([0, name.length + 1, name.length, ...name]);
      const workerWasm = path.join(bundleDir, "recipebridge_bg-a.wasm");
      await writeFile(
        workerWasm,
        Buffer.concat([wasmExport("parse_ingredient"), custom]),
      );
      await expect(checkClientBundle(root, false)).resolves.toBeUndefined();

      // Client sourcemap leak fails closed.
      await writeFile(path.join(assetsDir, "app.js.map"), "{}");
      await expect(checkClientBundle(root, false)).rejects.toThrow(
        /source maps leaked/i,
      );
      await rm(path.join(assetsDir, "app.js.map"));

      for (const route of [
        "/__dev/login",
        "/__local-storage/s3/",
        "/cdn-cgi/local/explorer",
      ]) {
        const clientLeak = path.join(assetsDir, "dev-leak.js");
        await writeFile(clientLeak, `const url = "${route}";\n`);
        await expect(checkClientBundle(root, false)).rejects.toThrow(
          /Local development route.*dev-leak\.js/,
        );
        await rm(clientLeak);

        const workerRoute = path.join(bundleDir, "worker-dev.js");
        await writeFile(workerRoute, `const url = "${route}";\n`);
        await expect(checkClientBundle(root, true)).resolves.toBeUndefined();
        await expect(checkClientBundle(root, false)).rejects.toThrow(
          /Local development route.*worker-dev\.js/,
        );
        await rm(workerRoute);
      }

      const serverLeak = path.join(assetsDir, "db-leak.js");
      for (const marker of ["drizzle-orm", "HYPERDRIVE"]) {
        await writeFile(serverLeak, `const marker = "${marker}";\n`);
        await expect(checkClientBundle(root, false)).rejects.toThrow(marker);
      }
      await rm(serverLeak);

      for (const [directory, file, symbol] of [
        [bundleDir, "recipebridge_cookbook_bg-c.wasm", "open_book"],
        [assetsDir, "cubby_html_bg-d.wasm", "compact_email_html"],
        [assetsDir, "cubby_media_bg-e.wasm", "prepare_model_image"],
      ] as const) {
        const misplaced = path.join(directory, file);
        await writeFile(misplaced, wasmExport(symbol));
        await expect(checkClientBundle(root, false)).rejects.toThrow(symbol);
        await rm(misplaced);
      }
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it("checkServerClosure handles early mapSourcesPromise rejection without unhandledRejection", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "cubby-closure-reject-"));
    const bundleDir = path.join(
      root,
      ".cloudflare/output/v1/workers/default/bundle",
    );
    const mcpCatalogChunks = [
      "assets/server/mcp/http-handler.js",
      "assets/server/mcp/auth.js",
      "assets/server/mcp/authenticate.js",
      "assets/server/http/authenticate.js",
    ];
    const mcpCatalog = mcpCatalogChunks
      .map((file) => `import("./${file}")`)
      .join(", ");
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      await mkdir(bundleDir, { recursive: true });
      await writeFile(path.join(bundleDir, "index.js"), "export default {};\n");
      // Case 1: verifyServerChunks throws before awaiting mapSourcesPromise.
      const failingWhileMissing = Promise.reject(
        new Error("boom rewriting maps (early)"),
      );
      await expect(
        checkServerClosure(root, false, {
          mapSourcesPromise: failingWhileMissing,
        }),
      ).rejects.toThrow(/missing/i);

      // Case 2: all rooted closures + request/browser-dispatch chunks exist,
      // so checkServerClosure finishes chunk verification, awaits the
      // already-rejected mapSourcesPromise, and propagates its error cleanly.
      await writeFile(
        path.join(bundleDir, "index.js"),
        `export const load = () => [import("./assets/server/operation-runtime/browser-operation-dispatch.js"), import("./assets/router.js"), ${mcpCatalog}];\n`,
      );
      for (const rel of [
        ...mcpCatalogChunks,
        "assets/server/operation-runtime/browser-operation-dispatch.js",
        "assets/router.js",
        "assets/domains/purchase-import/server/operations/agent-services.js",
        "assets/server/workflows/background-tasks/dispatch-v4.js",
        "assets/server/mcp/server.js",
        "assets/server/generic/search/operations/lexical-search.server.js",
      ]) {
        const abs = path.join(bundleDir, rel);
        await mkdir(path.dirname(abs), { recursive: true });
        await writeFile(abs, "export {};\n");
      }
      const failingMaps = Promise.reject(new Error("boom rewriting maps"));
      await expect(
        checkServerClosure(root, false, { mapSourcesPromise: failingMaps }),
      ).rejects.toThrow(/boom rewriting maps/);
      // Give Node an event-loop turn to report an unhandled rejection.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);

      // The same adapter reached statically belongs to both closures.
      await writeFile(
        path.join(bundleDir, "index.js"),
        `import "./assets/server/operation-runtime/browser-operation-dispatch.js"; export const load = () => [${mcpCatalog}];\n`,
      );
      await expect(
        checkServerClosure(root, false, {
          mapSourcesPromise: Promise.resolve(new Map()),
        }),
      ).rejects.toThrow("Missing source map");
      await writeFile(path.join(bundleDir, "index.js.map"), '{"sources":[42]}');
      await expect(checkServerClosure(root, false)).rejects.toThrow(
        "Malformed source map",
      );

      await writeFile(
        path.join(bundleDir, "index.js"),
        'import "./missing.js";\n',
      );
      await expect(checkServerClosure(root, false)).rejects.toThrow(
        "references missing local chunk missing.js",
      );
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});
