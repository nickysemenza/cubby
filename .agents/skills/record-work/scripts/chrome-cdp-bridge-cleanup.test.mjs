import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { callSocket, createBridgeServer } from "./chrome-cdp-bridge.mjs";

class FakeCdpSocket extends EventTarget {
  readyState = 0;

  constructor(respond) {
    super();
    this.respond = respond;
    queueMicrotask(() => {
      this.readyState = 1;
      this.dispatchEvent(new Event("open"));
    });
  }

  send(raw) {
    const { id, method, params } = JSON.parse(raw);
    const result = this.respond(method, params);
    if (result === undefined) return;
    queueMicrotask(() => {
      this.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({ id, result }),
        }),
      );
    });
  }

  close() {
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  }
}

for (const { failure, firstResult, retryAction } of [
  { failure: "timeout", firstResult: undefined, retryAction: "shutdown" },
  {
    failure: "unsuccessful CDP reply",
    firstResult: { success: false },
    retryAction: "close",
  },
]) {
  test(`owned cleanup retains a tab after ${failure} for ${retryAction}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "cubby-cdp-cleanup-"));
    const socketPath = join(root, "private", "bridge.sock");
    const closeCalls = [];
    let bridge;
    try {
      bridge = await createBridgeServer({
        socketPath,
        cdpUrl: "ws://127.0.0.1:9222/devtools/browser",
        allowedOrigins: ["https://orders.example.test"],
        logger: {},
        createWebSocket: () =>
          new FakeCdpSocket((method, params) => {
            if (method === "Target.createTarget") return { targetId: "owned" };
            assert.equal(method, "Target.closeTarget");
            closeCalls.push(params.targetId);
            return closeCalls.length === 1 ? firstResult : { success: true };
          }),
      });
      const opened = await callSocket(socketPath, {
        action: "open",
        url: "https://orders.example.test/",
        waitReady: false,
      });
      assert.equal(opened.result.targetId, "owned");

      const cleanup = await callSocket(socketPath, {
        action: "cleanup_owned",
        timeoutMs: 50,
      });
      assert.deepEqual(cleanup.result.closed, []);
      assert.equal(cleanup.result.failed[0].targetId, "owned");
      const ping = await callSocket(socketPath, { action: "ping" });
      assert.deepEqual(ping.result.ownedTargets, ["owned"]);

      const retry = await callSocket(socketPath, {
        action: retryAction,
        targetId: "owned",
      });
      assert.equal(retry.ok, true);
      if (retryAction === "shutdown") {
        assert.deepEqual(retry.result.closedOwnedTargets, ["owned"]);
      } else {
        assert.equal(retry.result.targetId, "owned");
      }
      assert.deepEqual(closeCalls, ["owned", "owned"]);
      assert.equal(bridge.ownedTargets.size, 0);
    } finally {
      await bridge?.shutdown();
      await rm(root, { recursive: true, force: true });
    }
  });
}
