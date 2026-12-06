import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

interface BridgeModule {
  APPROVED_READ_EXTRACTORS: Readonly<Record<string, string>>;
  assertApprovedOrigin: (url: string, allowedOrigins?: string[]) => string;
  callSocket: (
    socketPath: string,
    payload: Record<string, unknown>,
    timeoutMs?: number,
  ) => Promise<unknown>;
  createBridgeServer: (options: {
    socketPath: string;
    cdpUrl?: string;
    commandTimeoutMs?: number;
    allowedOrigins?: string[];
    logger?: { log?: (...args: unknown[]) => void };
    createWebSocket?: (url: string) => FakeCdpWebSocket;
  }) => Promise<{
    socketPath: string;
    ownedTargets: Set<string>;
    shutdown: () => Promise<{
      ok: boolean;
      closedOwnedTargets: string[];
      failedOwnedTargets?: unknown[];
    }>;
  }>;
  ensurePrivateSocketDir: (socketPath: string) => string;
}

const bridgeScriptUrl = pathToFileURL(
  path.resolve(
    import.meta.dirname,
    "..",
    "..",
    "..",
    "..",
    "..",
    ".agents",
    "skills",
    "record-work",
    "scripts",
    "chrome-cdp-bridge.mjs",
  ),
).href;

const {
  APPROVED_READ_EXTRACTORS,
  assertApprovedOrigin,
  callSocket,
  createBridgeServer,
  ensurePrivateSocketDir,
} = (await import(bridgeScriptUrl)) as BridgeModule;

type FakeCdpHandler = (msg: {
  id: number;
  method: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}) => unknown | Promise<unknown>;

class FakeCdpWebSocket {
  readyState = 0;
  readonly listeners = new Map<string, Set<(event: unknown) => void>>();
  readonly sent: Array<{
    id: number;
    method: string;
    params?: Record<string, unknown>;
    sessionId?: string;
  }> = [];

  constructor(private readonly handler: FakeCdpHandler) {
    queueMicrotask(() => {
      this.readyState = 1;
      this.emit("open", {});
    });
  }

  addEventListener(type: string, listener: (event: unknown) => void) {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  emit(type: string, event: unknown) {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }

  send(raw: string) {
    const msg = JSON.parse(raw) as {
      id: number;
      method: string;
      params?: Record<string, unknown>;
      sessionId?: string;
    };
    this.sent.push(msg);
    void Promise.resolve(this.handler(msg)).then((result) => {
      if (result === "__HANG__") return;
      if (result && typeof result === "object" && "__cdpError" in result) {
        this.emit("message", {
          data: JSON.stringify({
            id: msg.id,
            error: (result as { __cdpError: { code: number; message: string } })
              .__cdpError,
          }),
        });
        return;
      }
      this.emit("message", {
        data: JSON.stringify({ id: msg.id, result }),
      });
    });
  }

  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close", {});
  }
}

const tempDirs: string[] = [];

function makeTempSocketPath(name = "bridge.sock"): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cubby-cdp-test-"));
  tempDirs.push(root);
  return path.join(root, "private-dir", name);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("chrome-cdp-bridge hardening", () => {
  it("enforces 0700 private socket dir, 0600 socket permissions, and rejects symlinks or loose modes", async () => {
    const socketPath = makeTempSocketPath();
    const bridge = await createBridgeServer({
      socketPath,
      cdpUrl: "ws://127.0.0.1:9222/devtools/browser",
      commandTimeoutMs: 500,
      logger: { log: () => {} },
      createWebSocket: () => new FakeCdpWebSocket(() => ({})),
    });

    try {
      const dirMode = fs.statSync(path.dirname(socketPath)).mode & 0o777;
      const sockMode = fs.statSync(socketPath).mode & 0o777;
      expect(dirMode).toBe(0o700);
      expect(sockMode).toBe(0o600);

      // A second daemon must refuse to clobber a healthy live listener.
      await expect(
        createBridgeServer({
          socketPath,
          logger: { log: () => {} },
          createWebSocket: () => new FakeCdpWebSocket(() => ({})),
        }),
      ).rejects.toThrow(/already running/u);
    } finally {
      await bridge.shutdown();
    }

    expect(fs.existsSync(socketPath)).toBe(false);

    // Reject group/world-accessible directories and symlinks.
    const looseRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "cubby-cdp-loose-"),
    );
    tempDirs.push(looseRoot);
    const looseDir = path.join(looseRoot, "open-dir");
    fs.mkdirSync(looseDir, { mode: 0o755 });
    fs.chmodSync(looseDir, 0o755);
    expect(() =>
      ensurePrivateSocketDir(path.join(looseDir, "bridge.sock")),
    ).toThrow(/insecure permissions/u);

    const linkDir = path.join(looseRoot, "symlink-dir");
    fs.symlinkSync(looseDir, linkDir);
    expect(() =>
      ensurePrivateSocketDir(path.join(linkDir, "bridge.sock")),
    ).toThrow(/symlink/u);
  });

  it("enforces bounded CDP command timeouts without leaking pending requests", async () => {
    const socketPath = makeTempSocketPath("timeout.sock");
    const bridge = await createBridgeServer({
      socketPath,
      commandTimeoutMs: 60,
      logger: { log: () => {} },
      createWebSocket: () =>
        new FakeCdpWebSocket((msg) => {
          if (msg.method === "Target.getTargets") return "__HANG__";
          return {};
        }),
    });

    try {
      const response = (await callSocket(
        socketPath,
        { action: "targets", timeoutMs: 60 },
        500,
      )) as { ok: boolean; error?: string };
      expect(response.ok).toBe(false);
      expect(response.error).toMatch(
        /timed out after 60ms: Target\.getTargets/u,
      );
    } finally {
      await bridge.shutdown();
    }
  });

  it("tracks owned tabs, guards pre-existing tabs on close, waits for readiness, and cleans up owned tabs on shutdown", async () => {
    const socketPath = makeTempSocketPath("owned.sock");
    const closedTargets: string[] = [];
    const tabs = new Map<
      string,
      { url: string; title: string; readyPolls: number }
    >([
      [
        "preexisting-tab",
        { url: "https://mail.example.test/", title: "Mail", readyPolls: 2 },
      ],
    ]);
    let createdCounter = 0;

    const bridge = await createBridgeServer({
      socketPath,
      commandTimeoutMs: 1_000,
      allowedOrigins: ["https://orders.example.test"],
      logger: { log: () => {} },
      createWebSocket: () =>
        new FakeCdpWebSocket((msg) => {
          if (msg.method === "Target.getTargets") {
            return {
              targetInfos: [...tabs.entries()].map(([targetId, tab]) => ({
                targetId,
                type: "page",
                title: tab.title,
                url: tab.url,
              })),
            };
          }
          if (msg.method === "Target.createTarget") {
            const targetId = `owned-tab-${++createdCounter}`;
            tabs.set(targetId, {
              url: String(msg.params?.url),
              title: "Synthetic Orders",
              readyPolls: 0,
            });
            return { targetId };
          }
          if (msg.method === "Target.attachToTarget") {
            return { sessionId: `sid:${String(msg.params?.targetId)}` };
          }
          if (msg.method === "Page.enable") {
            return {};
          }
          if (msg.method === "Page.navigate") {
            const targetId = msg.sessionId?.replace(/^sid:/u, "") ?? "";
            const url = String(msg.params?.url);
            if (url.includes("broken")) {
              return {
                frameId: "frame-1",
                errorText: "net::ERR_NAME_NOT_RESOLVED",
              };
            }
            const existing = tabs.get(targetId);
            if (existing) {
              existing.url = url;
              existing.readyPolls = 0;
            }
            return { frameId: "frame-1" };
          }
          if (msg.method === "Runtime.evaluate") {
            const targetId = msg.sessionId?.replace(/^sid:/u, "") ?? "";
            const tab = tabs.get(targetId);
            if (msg.params?.expression === "document.readyState") {
              if (tab) tab.readyPolls += 1;
              return {
                result: {
                  value: (tab?.readyPolls ?? 0) >= 2 ? "complete" : "loading",
                },
              };
            }
            if (msg.params?.expression === APPROVED_READ_EXTRACTORS.page_meta) {
              return {
                result: {
                  value: {
                    url: tab?.url,
                    origin: tab ? new URL(tab.url).origin : null,
                    title: tab?.title ?? null,
                    readyState: "complete",
                    canonicalUrl: null,
                  },
                },
              };
            }
            return { result: { value: tab?.title ?? null } };
          }
          if (msg.method === "Target.closeTarget") {
            const targetId = String(msg.params?.targetId);
            closedTargets.push(targetId);
            tabs.delete(targetId);
            return { success: true };
          }
          return {};
        }),
    });

    try {
      // Open two owned tabs; readiness polling waits until document.readyState === "complete".
      const first = (await callSocket(socketPath, {
        action: "open",
        url: "https://orders.example.test/history",
      })) as { ok: boolean; result: { targetId: string; readyState: string } };
      expect(first.ok).toBe(true);
      expect(first.result).toMatchObject({
        targetId: "owned-tab-1",
        readyState: "complete",
      });

      const second = (await callSocket(socketPath, {
        action: "open",
        url: "https://orders.example.test/order/42",
      })) as { ok: boolean; result: { targetId: string } };
      expect(second.ok).toBe(true);
      expect(bridge.ownedTargets.size).toBe(2);

      // Approved-origin extractor succeeds on allowed origin.
      const extracted = (await callSocket(socketPath, {
        action: "extract",
        targetId: "owned-tab-1",
        extractor: "page_meta",
      })) as {
        ok: boolean;
        result: { origin: string; value: { url: string; readyState: string } };
      };
      expect(extracted.ok).toBe(true);
      expect(extracted.result.origin).toBe("https://orders.example.test");
      expect(extracted.result.value.readyState).toBe("complete");

      // Unapproved origin is refused on both open and extract.
      const unapprovedOpen = (await callSocket(socketPath, {
        action: "open",
        url: "https://untrusted.example.test/secret",
      })) as { ok: boolean; error?: string };
      expect(unapprovedOpen.ok).toBe(false);
      expect(unapprovedOpen.error).toMatch(/not in allowedOrigins/u);

      const unapprovedExtract = (await callSocket(socketPath, {
        action: "extract",
        targetId: "preexisting-tab",
        extractor: "page_meta",
      })) as { ok: boolean; error?: string };
      expect(unapprovedExtract.ok).toBe(false);
      expect(unapprovedExtract.error).toMatch(/not in allowedOrigins/u);

      // Navigation errorText is surfaced rather than silently discarded.
      const badNav = (await callSocket(socketPath, {
        action: "navigate",
        targetId: "owned-tab-1",
        url: "https://orders.example.test/broken",
      })) as { ok: boolean; error?: string };
      expect(badNav.ok).toBe(false);
      expect(badNav.error).toMatch(/ERR_NAME_NOT_RESOLVED/u);

      // Closing a pre-existing (non-owned) tab without force is refused.
      const refusePreexisting = (await callSocket(socketPath, {
        action: "close",
        targetId: "preexisting-tab",
      })) as { ok: boolean; error?: string };
      expect(refusePreexisting.ok).toBe(false);
      expect(refusePreexisting.error).toMatch(
        /Refusing to close non-owned tab/u,
      );
    } finally {
      const summary = await bridge.shutdown();
      expect(summary.closedOwnedTargets.sort()).toEqual([
        "owned-tab-1",
        "owned-tab-2",
      ]);
    }

    // Only bridge-owned tabs were closed; the member's pre-existing tab stayed untouched.
    expect(closedTargets.sort()).toEqual(["owned-tab-1", "owned-tab-2"]);
    expect(tabs.has("preexisting-tab")).toBe(true);
  });

  it("refuses privileged schemes in assertApprovedOrigin", () => {
    expect(assertApprovedOrigin("https://retailer.example.test/orders")).toBe(
      "https://retailer.example.test",
    );
    for (const url of [
      "chrome://settings",
      "file:///etc/passwd",
      "chrome-extension://abcdef/popup.html",
      "http://retailer.example.test/orders",
    ]) {
      expect(() => assertApprovedOrigin(url)).toThrow(
        /Refused unapproved protocol/u,
      );
    }
  });
});
