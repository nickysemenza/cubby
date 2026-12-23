import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { checkClientBundle } from "./check-client-bundle";
import { checkServerClosure } from "./check-server-closure";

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
        await writeFile(path.join(directory, file), `\0asm${symbol}`);
      }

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
        await writeFile(misplaced, `\0asm${symbol}`);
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
        'export const load = () => [import("./assets/server/operation-runtime/browser-operation-dispatch.js"), import("./assets/router.js")];\n',
      );
      for (const rel of [
        "assets/server/operation-runtime/browser-operation-dispatch.js",
        "assets/router.js",
        "assets/domains/purchase-import/server/operations/agent-services.js",
        "assets/server/workflows/background-tasks/dispatch-v4.js",
        "assets/server/mcp/server.js",
      ]) {
        const abs = path.join(bundleDir, rel);
        await mkdir(path.dirname(abs), { recursive: true });
        await writeFile(abs, "export {};\n");
      }
      const failingMaps = Promise.reject(new Error("boom rewriting maps"));
      await expect(
        checkServerClosure(root, false, { mapSourcesPromise: failingMaps }),
      ).rejects.toThrow(/boom rewriting maps/);
      // Flush microtask/timer queue so any unhandledRejection would surface.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});
