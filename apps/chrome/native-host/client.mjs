#!/usr/bin/env node
/**
 * CLI client for the local `com.cubby.capture` Native Messaging host.
 *
 * Usage:
 *   pnpm --dir apps/chrome native-host:call '{"command":"ping"}'
 *   pnpm --dir apps/chrome native-host:call '{"command":"inspectChecks"}'
 *   pnpm --dir apps/chrome native-host:call '{"command":"captureUrl","payload":{"url":"https://store.example/orders/1234","destination":"order"}}'
 */
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

const SOCKET_PATH =
  process.env["CUBBY_NATIVE_SOCKET"] ||
  join(homedir(), ".cache", "cubby-capture", "native.sock");
const arg = process.argv[2] ?? '{"command":"ping"}';

let payload;
try {
  payload = JSON.parse(arg);
} catch {
  console.error("Invalid JSON argument.");
  process.exit(1);
}

const socket = createConnection(SOCKET_PATH);
let data = "";

socket.on("connect", () => {
  socket.write(JSON.stringify(payload) + "\n");
});
socket.setEncoding("utf8");
socket.on("data", (chunk) => {
  data += chunk;
});
socket.on("end", () => {
  process.stdout.write(data);
});
socket.on("error", (error) => {
  console.error(
    `Could not connect to ${SOCKET_PATH}: ${error.message}. Is Chrome running with the native host installed?`,
  );
  process.exit(1);
});
