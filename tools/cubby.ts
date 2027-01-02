#!/usr/bin/env node
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const usage = `Usage:
  cubby call <tool> <action> [json-input-or-stdin]
  cubby call --batch [--concurrency N] [--file path]
  cubby upload <filePath> --url <presignedPutUrl> [--content-type MIME]
  cubby cdp [args...]
  cubby --help

Call options: --url (CUBBY_URL or https://cubby.nickysemenza.com), --token (CUBBY_TOKEN).
OAuth bearer tokens are required by Cubby's public MCP route. CUBBY_API_KEY
sends x-api-key for endpoints configured to accept it.
Batch input: one {"tool":"...","action":"...","input":{},"id":"optional"}
object per line. Output is ordered, one {id,result} or {id,error} per line.`;

const protocolVersion = "2026-07-28";

type JsonObject = Record<string, unknown>;
type AuthHeaders = Record<string, string>;

const isObject = (value: unknown): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);

async function readStdin(): Promise<string> {
  process.stdin.setEncoding("utf8");
  let text = "";
  for await (const chunk of process.stdin) text += String(chunk);
  return text;
}

class CallError extends Error {
  detail: unknown;
  constructor(message: string, detail: unknown) {
    super(message);
    this.detail = detail;
  }
}

function findTextContent(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  for (const item of content) {
    if (isObject(item) && item.type === "text" && typeof item.text === "string")
      return item.text;
  }
  return undefined;
}

function parseEventStreamJsonRpc(body: string, id: string | number): unknown {
  let fallback: unknown = null;
  for (const event of body.split(/\r?\n\r?\n/u)) {
    const dataLines: string[] = [];
    for (const line of event.split(/\r?\n/u)) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).replace(/^ /u, ""));
      }
    }
    if (dataLines.length === 0) continue;
    const payload = dataLines.join("\n").trim();
    if (!payload) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      continue;
    }
    if (isObject(parsed) && parsed.jsonrpc === "2.0") {
      if (parsed.id === id) return parsed;
      if (isObject(parsed.error) || isObject(parsed.result)) fallback = parsed;
    }
  }
  return fallback;
}

async function parseMcpResponse(
  response: Response,
  id: string | number,
): Promise<unknown> {
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("text/event-stream")) {
    const text = await response.text().catch(() => "");
    return parseEventStreamJsonRpc(text, id);
  }
  return response.json().catch(() => null);
}

async function callTool(
  endpoint: URL,
  auth: AuthHeaders,
  call: { tool: unknown; action: unknown; input: unknown },
  id: string | number,
): Promise<unknown> {
  const { tool, action, input } = call;
  if (
    typeof tool !== "string" ||
    !/^[a-zA-Z0-9_.-]+$/u.test(tool) ||
    typeof action !== "string" ||
    !action.trim() ||
    !isObject(input)
  )
    throw new Error(
      "Each call requires a tool, an action, and an input object",
    );

  const response = await fetch(endpoint, {
    method: "POST",
    redirect: "error",
    headers: {
      ...auth,
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      "MCP-Protocol-Version": protocolVersion,
      "MCP-Method": "tools/call",
      "MCP-Name": tool,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: tool,
        arguments: { action, input },
        _meta: {
          "io.modelcontextprotocol/protocolVersion": protocolVersion,
          "io.modelcontextprotocol/clientInfo": {
            name: "cubby-cli",
            version: "1.0.0",
          },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const rpc: unknown = await parseMcpResponse(response, id);
  if (isObject(rpc) && isObject(rpc.error)) {
    const message =
      typeof rpc.error.message === "string"
        ? rpc.error.message
        : "MCP request failed";
    throw new CallError(message, rpc.error);
  }
  if (!response.ok)
    throw new Error(`MCP request failed (HTTP ${response.status})`);
  if (
    !isObject(rpc) ||
    rpc.jsonrpc !== "2.0" ||
    rpc.id !== id ||
    !isObject(rpc.result)
  )
    throw new Error("Invalid MCP response");
  const { result } = rpc;
  if (result.isError) {
    const message = findTextContent(result.content);
    throw new CallError(
      message ?? "MCP tool failed",
      result.structuredContent ?? result,
    );
  }
  return result.structuredContent ?? result;
}

function errorOutput(error: unknown): { message: string; detail?: unknown } {
  if (error instanceof CallError)
    return { message: error.message, detail: error.detail };
  if (error instanceof Error) return { message: error.message };
  return { message: String(error) };
}

async function callBatch(
  endpoint: URL,
  auth: AuthHeaders,
  options: { concurrency?: string; file?: string },
): Promise<void> {
  const limit = Number(options.concurrency ?? "4");
  if (!Number.isSafeInteger(limit) || limit < 1)
    throw new Error("--concurrency must be a positive integer");
  const text =
    options.file === undefined
      ? await readStdin()
      : await readFile(options.file, "utf8");
  const lines = text.split(/\r?\n/u).filter((line) => line.trim());
  const results: Array<Record<string, unknown>> = Array.from({
    length: lines.length,
  });
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, lines.length) }, async () => {
      while (next < lines.length) {
        const index = next++;
        const line = lines[index]!;
        let id: string | number = index;
        try {
          const item: unknown = JSON.parse(line);
          if (!isObject(item)) throw new Error("Expected an NDJSON object");
          if (typeof item.id === "string") id = item.id;
          else if (typeof item.id === "number" && Number.isFinite(item.id))
            id = item.id;
          results[index] = {
            id,
            result: await callTool(
              endpoint,
              auth,
              {
                tool: item.tool,
                action: item.action,
                input: item.input ?? {},
              },
              id,
            ),
          };
        } catch (error) {
          process.exitCode = 1;
          results[index] = { id, error: errorOutput(error) };
        }
      }
    }),
  );
  for (const result of results) console.log(JSON.stringify(result));
}

async function main([command, ...args]: string[]): Promise<void> {
  if (!command || command === "--help" || command === "help") {
    console.log(usage);
    return;
  }
  if (command === "cdp") {
    const bridge = fileURLToPath(
      new URL(
        "../.agents/skills/record-work/scripts/chrome-cdp-bridge.mjs",
        import.meta.url,
      ),
    );
    const child = spawn(process.execPath, [bridge, ...args], {
      stdio: "inherit",
    });
    const [code] = await once(child, "exit");
    process.exitCode = typeof code === "number" ? code : 1;
    return;
  }
  if (command === "upload") {
    const { values, positionals } = parseArgs({
      args,
      options: { url: { type: "string" }, "content-type": { type: "string" } },
      allowPositionals: true,
    });
    const [file] = positionals;
    if (positionals.length !== 1 || !file || !values.url)
      throw new Error(
        "Usage: cubby upload <filePath> --url <presignedPutUrl> [--content-type MIME]",
      );
    const info = await stat(file);
    if (!info.isFile()) throw new Error("Upload path must be a file");
    const bytes = await readFile(file);
    const response = await fetch(values.url, {
      method: "PUT",
      redirect: "error",
      headers: {
        "Content-Length": String(bytes.byteLength),
        ...(values["content-type"] && {
          "Content-Type": values["content-type"],
        }),
      },
      body: bytes,
    });
    await response.body?.cancel();
    if (!response.ok)
      throw new Error(`Upload failed (HTTP ${response.status})`);
    console.log(JSON.stringify({ status: response.status }));
    return;
  }
  if (command !== "call") throw new Error(`Unknown command: ${command}`);

  const { values, positionals } = parseArgs({
    args,
    options: {
      url: { type: "string" },
      token: { type: "string" },
      batch: { type: "boolean" },
      concurrency: { type: "string" },
      file: { type: "string" },
    },
    allowPositionals: true,
  });
  const endpoint = new URL(
    "/api/mcp",
    values.url ?? process.env.CUBBY_URL ?? "https://cubby.nickysemenza.com",
  );
  const token = values.token ?? process.env.CUBBY_TOKEN;
  const apiKey = process.env.CUBBY_API_KEY;
  const auth: AuthHeaders | undefined = token
    ? { Authorization: `Bearer ${token}` }
    : apiKey
      ? { "x-api-key": apiKey }
      : undefined;
  if (!auth)
    throw new Error("Supply a Cubby OAuth token with --token or CUBBY_TOKEN");
  if (values.batch) {
    if (positionals.length)
      throw new Error("Batch calls read NDJSON from stdin or --file");
    return callBatch(endpoint, auth, values);
  }
  if (
    values.file ||
    values.concurrency ||
    positionals.length < 2 ||
    positionals.length > 3
  )
    throw new Error("Usage: cubby call <tool> <action> [json-input-or-stdin]");
  const [tool, action, raw] = positionals;
  const text =
    raw === "-" || (raw === undefined && !process.stdin.isTTY)
      ? await readStdin()
      : raw;
  const input: unknown = text?.trim() ? JSON.parse(text) : {};
  const result = await callTool(endpoint, auth, { tool, action, input }, 0);
  console.log(JSON.stringify(result, null, 2));
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(JSON.stringify({ error: errorOutput(error) }));
  process.exitCode = 1;
});
