#!/usr/bin/env node
/**
 * Local Native Messaging host for Cubby Capture (`com.cubby.capture`).
 *
 * Chrome launches this process on demand when the extension calls
 * `chrome.runtime.connectNative("com.cubby.capture")`. It exposes a
 * user-only Unix socket (`~/.cache/cubby-capture/native.sock`, mode 0600)
 * so local scripts and agents can run typed extension commands without
 * opening Chrome's CDP remote debugging prompt.
 */
import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const SOCKET_PATH =
  process.env["CUBBY_NATIVE_SOCKET"] ||
  join(homedir(), ".cache", "cubby-capture", "native.sock");
const MAX_FRAME_BYTES = 1024 * 1024;
const MAX_SOCKET_LINE_BYTES = 256 * 1024;
const MAX_PENDING_REQUESTS = 32;
const SOCKET_IDLE_TIMEOUT_MS = 15_000;
const REQUEST_TIMEOUT_MS = 90_000;

const pending = new Map();
let readBuf = Buffer.alloc(0);

function writeNativeMessage(payload) {
  const json = Buffer.from(JSON.stringify(payload), "utf8");
  if (json.length > MAX_FRAME_BYTES) return;
  const header = Buffer.alloc(4);
  header.writeUInt32LE(json.length, 0);
  process.stdout.write(Buffer.concat([header, json]));
}

function handleNativeMessage(message) {
  if (!message || typeof message !== "object" || typeof message.id !== "string")
    return;
  const entry = pending.get(message.id);
  if (!entry) return;
  pending.delete(message.id);
  clearTimeout(entry.timer);
  entry.resolve(message);
}

process.stdin.on("data", (chunk) => {
  readBuf = Buffer.concat([readBuf, chunk]);
  while (readBuf.length >= 4) {
    const length = readBuf.readUInt32LE(0);
    if (length === 0 || length > MAX_FRAME_BYTES) {
      process.exit(1);
    }
    if (readBuf.length < 4 + length) break;
    const body = readBuf.subarray(4, 4 + length).toString("utf8");
    readBuf = readBuf.subarray(4 + length);
    try {
      handleNativeMessage(JSON.parse(body));
    } catch {
      // Ignore malformed frame.
    }
  }
});

process.stdin.on("end", () => cleanupAndExit(0));
process.on("SIGINT", () => cleanupAndExit(0));
process.on("SIGTERM", () => cleanupAndExit(0));

mkdirSync(dirname(SOCKET_PATH), { recursive: true, mode: 0o700 });
chmodSync(dirname(SOCKET_PATH), 0o700);
try {
  rmSync(SOCKET_PATH, { force: true });
} catch {
  // Ignore missing socket.
}

const server = createServer((socket) => {
  let chunks = [];
  let totalBytes = 0;
  let handled = false;
  socket.setTimeout(SOCKET_IDLE_TIMEOUT_MS, () => {
    socket.destroy();
  });
  socket.on("data", (chunk) => {
    if (handled) return;
    totalBytes += chunk.length;
    if (totalBytes > MAX_SOCKET_LINE_BYTES) {
      handled = true;
      socket.end(
        JSON.stringify({ ok: false, error: "Request exceeds size limit." }) +
          "\n",
      );
      socket.destroy();
      return;
    }
    chunks.push(chunk);
    const nlIndex = chunk.indexOf(0x0a);
    if (nlIndex === -1) return;
    handled = true;
    socket.setTimeout(0);
    const full = Buffer.concat(chunks).toString("utf8");
    const raw = full.slice(0, full.indexOf("\n")).trim();
    chunks = [];
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      socket.end(JSON.stringify({ ok: false, error: "Invalid JSON." }) + "\n");
      return;
    }
    if (!parsed || typeof parsed.command !== "string") {
      socket.end(
        JSON.stringify({ ok: false, error: "Missing command." }) + "\n",
      );
      return;
    }
    if (pending.size >= MAX_PENDING_REQUESTS) {
      socket.end(
        JSON.stringify({ ok: false, error: "Too many pending requests." }) +
          "\n",
      );
      return;
    }
    const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const timer = setTimeout(() => {
      pending.delete(id);
      socket.end(
        JSON.stringify({ ok: false, error: "Extension timed out." }) + "\n",
      );
    }, REQUEST_TIMEOUT_MS);
    pending.set(id, {
      timer,
      resolve: (reply) => {
        socket.end(JSON.stringify(reply) + "\n");
      },
    });
    writeNativeMessage({
      id,
      command: parsed.command,
      payload: parsed.payload ?? {},
    });
  });
});

server.listen(SOCKET_PATH, () => {
  try {
    chmodSync(SOCKET_PATH, 0o600);
  } catch {
    // Fail closed if socket permissions cannot be restricted to the owner.
    cleanupAndExit(1);
  }
});

function cleanupAndExit(code) {
  for (const [, entry] of pending) clearTimeout(entry.timer);
  pending.clear();
  try {
    server.close();
  } catch {
    // Ignore close errors.
  }
  try {
    rmSync(SOCKET_PATH, { force: true });
  } catch {
    // Ignore unlink errors.
  }
  process.exit(code);
}
