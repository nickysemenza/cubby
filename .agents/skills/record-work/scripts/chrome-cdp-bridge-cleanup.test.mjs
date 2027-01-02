import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  MAX_COMMAND_TIMEOUT_MS,
  callSocket,
  clampTimeoutMs,
  createBridgeServer,
} from "./chrome-cdp-bridge.mjs";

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

test("callSocket and bridge HTTP server preserve multi-byte UTF-8 across chunk splits", async () => {
  const root = await mkdtemp(join(tmpdir(), "cubby-cdp-utf8-"));
  const rawSocketPath = join(root, "chunked-res.sock");
  const sampleText = "Café — €42.50 🌿";

  // 1. Verify callSocket decodes a multi-byte UTF-8 JSON response split mid-character.
  const payloadBytes = Buffer.from(
    JSON.stringify({ ok: true, result: { text: sampleText } }),
    "utf8",
  );
  const rawServer = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    let offset = 0;
    const writeNext = () => {
      if (offset >= payloadBytes.length) {
        res.end();
        return;
      }
      // Write 1 byte at a time so every multi-byte UTF-8 sequence is split across chunks.
      res.write(payloadBytes.subarray(offset, offset + 1));
      offset += 1;
      setImmediate(writeNext);
    };
    writeNext();
  });
  await new Promise((resolve) => rawServer.listen(rawSocketPath, resolve));
  try {
    const res = await callSocket(rawSocketPath, { action: "ping" }, 5_000);
    assert.equal(res.ok, true);
    assert.equal(res.result.text, sampleText);
  } finally {
    await new Promise((resolve) => rawServer.close(resolve));
  }

  // 2. Verify bridge HTTP server decodes a multi-byte UTF-8 request body split mid-character.
  const bridgeSocket = join(root, "private", "bridge.sock");
  let seenExpression = null;
  let bridge;
  try {
    bridge = await createBridgeServer({
      socketPath: bridgeSocket,
      cdpUrl: "ws://127.0.0.1:9222/devtools/browser",
      allowedOrigins: ["https://orders.example.test"],
      logger: {},
      createWebSocket: () =>
        new FakeCdpSocket((method, params) => {
          if (method === "Target.getTargets") {
            return {
              targetInfos: [
                {
                  targetId: "t1",
                  type: "page",
                  url: "https://orders.example.test/order/1",
                },
              ],
            };
          }
          if (method === "Target.attachToTarget") return { sessionId: "s1" };
          if (method === "Runtime.evaluate") {
            seenExpression = params.expression;
            return { result: { value: sampleText } };
          }
          return {};
        }),
    });

    const reqBytes = Buffer.from(
      JSON.stringify({
        action: "eval",
        targetId: "t1",
        expression: JSON.stringify(sampleText),
      }),
      "utf8",
    );
    const response = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          socketPath: bridgeSocket,
          path: "/",
          method: "POST",
          agent: false,
          headers: { "Content-Type": "application/json" },
        },
        (res) => {
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () =>
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))),
          );
        },
      );
      req.on("error", reject);
      let offset = 0;
      const writeNext = () => {
        if (offset >= reqBytes.length) {
          req.end();
          return;
        }
        req.write(reqBytes.subarray(offset, offset + 1));
        offset += 1;
        setImmediate(writeNext);
      };
      writeNext();
    });
    assert.equal(response.ok, true);
    assert.equal(seenExpression, JSON.stringify(sampleText));
    assert.equal(response.result.value, sampleText);
  } finally {
    await bridge?.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

test("open and navigate verify post-redirect origin before waitForContent", async () => {
  const root = await mkdtemp(join(tmpdir(), "cubby-cdp-redirect-"));
  const socketPath = join(root, "private", "bridge.sock");
  let waitEvaluated = false;
  let bridge;
  try {
    bridge = await createBridgeServer({
      socketPath,
      cdpUrl: "ws://127.0.0.1:9222/devtools/browser",
      allowedOrigins: ["https://orders.example.test"],
      logger: {},
      createWebSocket: () =>
        new FakeCdpSocket((method, params) => {
          if (method === "Target.createTarget") return { targetId: "t1" };
          if (method === "Target.attachToTarget") return { sessionId: "s1" };
          if (method === "Page.enable") return {};
          if (method === "Page.navigate") return { frameId: "f1" };
          if (method === "Target.getTargets") {
            // Simulate a redirect to an unapproved origin after navigation.
            return {
              targetInfos: [
                {
                  targetId: "t1",
                  type: "page",
                  url: "https://unapproved.example.test/login",
                },
              ],
            };
          }
          if (method === "Runtime.evaluate") {
            if (params.expression === "document.readyState") {
              return { result: { value: "complete" } };
            }
            waitEvaluated = true;
            return { result: { value: { matched: true } } };
          }
          if (method === "Target.closeTarget") return { success: true };
          return {};
        }),
    });

    const openRes = await callSocket(socketPath, {
      action: "open",
      url: "https://orders.example.test/start",
      waitFor: { text: "Order total" },
    });
    assert.equal(openRes.ok, false);
    assert.match(openRes.error, /not in allowedOrigins/);
    assert.equal(waitEvaluated, false);

    const navRes = await callSocket(socketPath, {
      action: "navigate",
      targetId: "t1",
      url: "https://orders.example.test/next",
      waitFor: { selector: ".order-card" },
    });
    assert.equal(navRes.ok, false);
    assert.match(navRes.error, /not in allowedOrigins/);
    assert.equal(waitEvaluated, false);
  } finally {
    await bridge?.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

test("WebSocket closing immediately after open does not throw TDZ ReferenceError", async () => {
  const root = await mkdtemp(join(tmpdir(), "cubby-cdp-tdz-"));
  const socketPath = join(root, "private", "bridge.sock");
  class ImmediateCloseSocket extends EventTarget {
    readyState = 0;
    constructor() {
      super();
      queueMicrotask(() => {
        this.readyState = 1;
        this.dispatchEvent(new Event("open"));
        this.readyState = 3;
        this.dispatchEvent(new Event("close"));
      });
    }
    close() {
      this.readyState = 3;
    }
  }
  try {
    await assert.rejects(
      createBridgeServer({
        socketPath,
        cdpUrl: "ws://127.0.0.1:9222/devtools/browser",
        logger: {},
        createWebSocket: () => new ImmediateCloseSocket(),
      }),
      /CDP WebSocket closed/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("clampTimeoutMs supports client headroom and multi-step commands honor total deadline", async () => {
  assert.equal(
    clampTimeoutMs(
      MAX_COMMAND_TIMEOUT_MS + 2_000,
      17_000,
      MAX_COMMAND_TIMEOUT_MS + 2_000,
    ),
    MAX_COMMAND_TIMEOUT_MS + 2_000,
  );

  const root = await mkdtemp(join(tmpdir(), "cubby-cdp-budget-"));
  const socketPath = join(root, "private", "bridge.sock");
  class SlowCdpSocket extends EventTarget {
    readyState = 0;
    constructor() {
      super();
      queueMicrotask(() => {
        this.readyState = 1;
        this.dispatchEvent(new Event("open"));
      });
    }
    send(raw) {
      const { id, method } = JSON.parse(raw);
      setTimeout(() => {
        if (this.readyState !== 1) return;
        const result =
          method === "Target.getTargets"
            ? {
                targetInfos: [
                  {
                    targetId: "t1",
                    type: "page",
                    url: "https://orders.example.test/item",
                  },
                ],
              }
            : method === "Target.attachToTarget"
              ? { sessionId: "s1" }
              : { result: { value: "ok" } };
        this.dispatchEvent(
          new MessageEvent("message", {
            data: JSON.stringify({ id, result }),
          }),
        );
      }, 45);
    }
    close() {
      this.readyState = 3;
      this.dispatchEvent(new Event("close"));
    }
  }

  let bridge;
  try {
    bridge = await createBridgeServer({
      socketPath,
      cdpUrl: "ws://127.0.0.1:9222/devtools/browser",
      allowedOrigins: ["https://orders.example.test"],
      logger: {},
      createWebSocket: () => new SlowCdpSocket(),
    });
    const res = await callSocket(socketPath, {
      action: "eval",
      targetId: "t1",
      expression: "1+1",
      timeoutMs: 80,
    });
    assert.equal(res.ok, false);
    assert.match(res.error, /timed out/i);
  } finally {
    await bridge?.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});
