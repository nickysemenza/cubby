#!/usr/bin/env node
/**
 * Persistent Chrome DevTools Protocol (CDP) bridge over a local Unix socket.
 *
 * Chrome 136+ (chrome://inspect/#remote-debugging) shows an "Allow remote
 * debugging?" prompt every time a new browser WebSocket connects to
 * ws://127.0.0.1:9222/devtools/browser. Running this daemon once holds a single
 * WebSocket open and serves read-only tab/eval JSON-RPC commands over a local
 * Unix domain socket so the member only approves debugging once per session.
 *
 * Usage:
 *   # Start daemon (in background):
 *   node chrome-cdp-bridge.mjs serve [--socket /tmp/chrome-cdp.sock] [--cdp ws://127.0.0.1:9222/devtools/browser]
 *
 *   # Send commands via CLI (or HTTP POST JSON to the Unix socket):
 *   node chrome-cdp-bridge.mjs ping
 *   node chrome-cdp-bridge.mjs targets
 *   node chrome-cdp-bridge.mjs open "https://example.com/orders"
 *   node chrome-cdp-bridge.mjs navigate <targetId> "https://example.com/orders/123"
 *   node chrome-cdp-bridge.mjs eval <targetId> "document.title"
 *   node chrome-cdp-bridge.mjs close <targetId>
 */

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const DEFAULT_SOCKET =
  process.env.CHROME_CDP_BRIDGE_SOCKET ||
  path.join(os.tmpdir(), "cubby-chrome-cdp.sock");
const DEFAULT_CDP_URL =
  process.env.CHROME_CDP_URL || "ws://127.0.0.1:9222/devtools/browser";

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { flags, positional };
}

function startServer(socketPath, cdpUrl) {
  let ws = null;
  let nextId = 1;
  const pending = new Map();
  const sessions = new Map(); // targetId -> sessionId

  function connect() {
    return new Promise((resolve, reject) => {
      ws = new WebSocket(cdpUrl);
      ws.addEventListener("open", () => {
        console.log(`[chrome-cdp-bridge] connected to ${cdpUrl}`);
        resolve();
      });
      ws.addEventListener("error", (err) => {
        const message = err?.message || String(err);
        console.error(`[chrome-cdp-bridge] ws error: ${message}`);
        reject(new Error(message));
      });
      ws.addEventListener("close", () => {
        console.error("[chrome-cdp-bridge] ws closed");
        for (const { reject: r } of pending.values()) {
          r(new Error("CDP WebSocket closed"));
        }
        pending.clear();
        sessions.clear();
        ws = null;
      });
      ws.addEventListener("message", (evt) => {
        const msg = JSON.parse(String(evt.data));
        if (msg.id && pending.has(msg.id)) {
          const { resolve: res, reject: rej } = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) {
            rej(new Error(`${msg.error.code}: ${msg.error.message}`));
          } else {
            res(msg.result);
          }
        } else if (msg.method === "Target.detachedFromTarget") {
          for (const [tid, sid] of sessions.entries()) {
            if (sid === msg.params?.sessionId) sessions.delete(tid);
          }
        }
      });
    });
  }

  function send(method, params = {}, sessionId = undefined) {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("CDP WebSocket not connected"));
    }
    const id = nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify(payload));
    });
  }

  async function ensureSession(targetId) {
    if (sessions.has(targetId)) return sessions.get(targetId);
    const { sessionId } = await send("Target.attachToTarget", {
      targetId,
      flatten: true,
    });
    sessions.set(targetId, sessionId);
    return sessionId;
  }

  async function handle(reqBody) {
    const { action } = reqBody;
    if (action === "ping") {
      return { connected: Boolean(ws && ws.readyState === WebSocket.OPEN) };
    }
    if (action === "targets") {
      const { targetInfos } = await send("Target.getTargets");
      return targetInfos
        .filter((t) => t.type === "page")
        .map((t) => ({ targetId: t.targetId, title: t.title, url: t.url }));
    }
    if (action === "open") {
      const { targetId } = await send("Target.createTarget", {
        url: reqBody.url,
        background: reqBody.background !== false,
      });
      return { targetId };
    }
    if (action === "close") {
      await send("Target.closeTarget", { targetId: reqBody.targetId });
      sessions.delete(reqBody.targetId);
      return { ok: true };
    }
    if (action === "navigate") {
      const sid = await ensureSession(reqBody.targetId);
      await send("Page.navigate", { url: reqBody.url }, sid);
      return { ok: true };
    }
    if (action === "eval") {
      let targetId = reqBody.targetId;
      if (!targetId && reqBody.urlMatch) {
        const { targetInfos } = await send("Target.getTargets");
        const hit = targetInfos.find(
          (t) => t.type === "page" && t.url.includes(reqBody.urlMatch),
        );
        if (!hit) throw new Error(`No tab matching ${reqBody.urlMatch}`);
        targetId = hit.targetId;
      }
      const sid = await ensureSession(targetId);
      const res = await send(
        "Runtime.evaluate",
        {
          expression: reqBody.expression,
          awaitPromise: reqBody.awaitPromise !== false,
          returnByValue: true,
        },
        sid,
      );
      if (res.exceptionDetails) {
        throw new Error(
          res.exceptionDetails.exception?.description ||
            res.exceptionDetails.text ||
            "Eval error",
        );
      }
      return { targetId, value: res.result?.value };
    }
    throw new Error(`Unknown action: ${action}`);
  }

  const cleanup = () => {
    try {
      fs.unlinkSync(socketPath);
    } catch {}
    process.exit(0);
  };
  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);

  connect()
    .then(() => {
      try {
        fs.unlinkSync(socketPath);
      } catch {}
      const server = http.createServer((req, res) => {
        let body = "";
        req.on("data", (chunk) => {
          body += chunk;
        });
        req.on("end", async () => {
          try {
            const data = body ? JSON.parse(body) : {};
            const result = await handle(data);
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, result }));
          } catch (err) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({ ok: false, error: err?.message || String(err) }),
            );
          }
        });
      });
      server.listen(socketPath, () => {
        fs.chmodSync(socketPath, 0o600);
        console.log(`[chrome-cdp-bridge] listening on ${socketPath}`);
      });
    })
    .catch((err) => {
      console.error("[chrome-cdp-bridge] failed to connect:", err);
      process.exit(1);
    });
}

function callSocket(socketPath, payload) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath,
        path: "/",
        method: "POST",
        headers: { "Content-Type": "application/json" },
      },
      (res) => {
        let raw = "";
        res.on("data", (chunk) => {
          raw += chunk;
        });
        res.on("end", () => {
          try {
            resolve(JSON.parse(raw));
          } catch {
            reject(new Error(raw));
          }
        });
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify(payload));
  });
}

async function main() {
  const { flags, positional } = parseArgs(process.argv.slice(2));
  const cmd = positional[0];
  const socketPath = String(flags.socket || DEFAULT_SOCKET);
  const cdpUrl = String(flags.cdp || DEFAULT_CDP_URL);

  if (!cmd || cmd === "help" || flags.help) {
    console.log(
      "Usage: chrome-cdp-bridge.mjs <serve|ping|targets|open|navigate|eval|close> [--socket PATH] [--cdp URL]",
    );
    process.exit(0);
  }
  if (cmd === "serve") {
    startServer(socketPath, cdpUrl);
    return;
  }

  let payload;
  if (cmd === "ping" || cmd === "targets") {
    payload = { action: cmd };
  } else if (cmd === "open") {
    payload = {
      action: "open",
      url: positional[1],
      background: !flags.foreground,
    };
  } else if (cmd === "navigate") {
    payload = {
      action: "navigate",
      targetId: positional[1],
      url: positional[2],
    };
  } else if (cmd === "eval") {
    payload = {
      action: "eval",
      targetId: positional[1],
      expression: positional[2],
    };
  } else if (cmd === "close") {
    payload = { action: "close", targetId: positional[1] };
  } else {
    throw new Error(`Unknown command: ${cmd}`);
  }

  const response = await callSocket(socketPath, payload);
  console.log(JSON.stringify(response, null, 2));
  if (!response.ok) process.exit(1);
}

main().catch((err) => {
  console.error(err?.message || String(err));
  process.exit(1);
});
