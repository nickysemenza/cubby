import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";

/** An ephemeral loopback response avoids env-size limits and source files. */
export function privateEvalStdin(options: {
  task: "eval:mail-prompts" | "eval:mail-replay";
  inputVariable: "MAIL_PROMPT_INPUT_URL" | "MAIL_REPLAY_INPUT_URL";
}) {
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buffer += chunk;
  });
  process.stdin.once("end", () => {
    try {
      if (!Array.isArray(JSON.parse(buffer))) throw new Error("Expected array");
    } catch {
      console.error("Expected a complete JSON array on stdin");
      process.exitCode = 1;
      return;
    }
    const route = `/${randomUUID()}`;
    const server = createServer((request, response) => {
      if (request.method !== "GET" || request.url !== route) {
        response.writeHead(404).end();
        return;
      }
      response.setHeader("content-type", "application/json");
      response.end(buffer);
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("Missing local input socket");
      const child = spawn("pnpm", [options.task], {
        env: {
          ...process.env,
          [options.inputVariable]: `http://127.0.0.1:${address.port}${route}`,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      child.stdout?.pipe(process.stdout);
      child.stderr?.pipe(process.stderr);
      child.once("error", (error) => console.error(error));
      child.once("close", (code) => {
        buffer = "";
        server.close();
        process.exitCode = code ?? 1;
      });
    });
  });
}
