import { fileURLToPath } from "node:url";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  assertNoServerCodeInClient,
  assertNoDevRoutes,
  assertWasmSplit,
  checkClientBundle,
} from "./check-client-bundle";
import { checkServerClosure } from "./check-server-closure";

const fixturePath = (name: string) =>
  fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

describe("client bundle boundary", () => {
  it("rejects local development routes in production output", async () => {
    const directory = await mkdtemp(
      path.join(tmpdir(), "cubby-worker-boundary-"),
    );
    try {
      for (const route of [
        "/__dev/login",
        "/__local-storage/s3/",
        "/cdn-cgi/local/explorer",
      ]) {
        await writeFile(
          path.join(directory, "worker.js"),
          `const route = '${route}';`,
        );
        await expect(assertNoDevRoutes(directory)).rejects.toThrow(/local/i);
      }
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  it("rejects server-only markers in every client asset", async () => {
    await expect(
      assertNoServerCodeInClient(fixturePath("clean-assets")),
    ).resolves.toBeUndefined();
    await expect(
      assertNoServerCodeInClient(fixturePath("leaky-assets")),
    ).rejects.toThrow(/drizzle-orm/);
  });
  it("keeps the EPUB module out of the Worker and HTML/media modules out of the browser", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "cubby-wasm-split-"));
    const client = path.join(root, "client");
    const server = path.join(root, "server");
    const write = (directory: string, name: string, exports: string) =>
      writeFile(path.join(directory, name), `\0asm${exports}`);
    try {
      await mkdir(client);
      await mkdir(server);
      await write(server, "recipebridge_bg-a.wasm", "parse_ingredient");
      await write(server, "cubby_html_bg-a.wasm", "compact_email_html");
      await write(server, "cubby_media_bg-a.wasm", "prepare_model_image");
      await write(client, "recipebridge_bg-b.wasm", "parse_ingredient");
      await write(client, "recipebridge_cookbook_bg-c.wasm", "open_book");
      await expect(assertWasmSplit(client, server)).resolves.toBeUndefined();

      await write(server, "recipebridge_cookbook_bg-c.wasm", "open_book");
      await expect(assertWasmSplit(client, server)).rejects.toThrow(
        /open_book/,
      );
      await rm(path.join(server, "recipebridge_cookbook_bg-c.wasm"));

      await write(client, "cubby_html_bg-d.wasm", "compact_email_html");
      await expect(assertWasmSplit(client, server)).rejects.toThrow(
        /compact_email_html/,
      );
      await rm(path.join(client, "cubby_html_bg-d.wasm"));

      await write(client, "cubby_media_bg-e.wasm", "prepare_model_image");
      await expect(assertWasmSplit(client, server)).rejects.toThrow(
        /prepare_model_image/,
      );
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it("single-pass checkClientBundle enforces sourcemaps, server markers, dev routes, and wasm split", async () => {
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
      await writeFile(
        path.join(assetsDir, "recipebridge_cookbook.wasm"),
        "\0asmopen_book",
      );
      await writeFile(
        path.join(bundleDir, "cubby_html.wasm"),
        "\0asmcompact_email_html",
      );

      await expect(checkClientBundle(root, false)).resolves.toBeUndefined();

      // Client sourcemap leak fails closed.
      await writeFile(path.join(assetsDir, "app.js.map"), "{}");
      await expect(checkClientBundle(root, false)).rejects.toThrow(
        /source maps leaked/i,
      );
      await rm(path.join(assetsDir, "app.js.map"));

      // Client dev route leak fails closed.
      await writeFile(
        path.join(assetsDir, "dev-leak.js"),
        'const u = "/__dev/login";\n',
      );
      await expect(checkClientBundle(root, false)).rejects.toThrow(/local/i);
      await rm(path.join(assetsDir, "dev-leak.js"));

      // Worker dev route leak fails in prod but is permitted in preview builds.
      await writeFile(
        path.join(bundleDir, "worker-dev.js"),
        'const u = "/__dev/login";\n',
      );
      await expect(checkClientBundle(root, true)).resolves.toBeUndefined();
      await expect(checkClientBundle(root, false)).rejects.toThrow(/local/i);
      await rm(path.join(bundleDir, "worker-dev.js"));

      // Server-only marker in client JS fails closed.
      await writeFile(
        path.join(assetsDir, "db-leak.js"),
        'const x = "HYPERDRIVE";\n',
      );
      await expect(checkClientBundle(root, false)).rejects.toThrow(
        /HYPERDRIVE/,
      );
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
