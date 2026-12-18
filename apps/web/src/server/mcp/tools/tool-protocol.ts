import {
  type McpServer,
  type ServerContext,
  type CallToolRequest,
  type Result,
} from "@modelcontextprotocol/server";
import { z } from "zod";

export type ToolCallMiddlewareNext = (
  request: CallToolRequest,
  extra: ServerContext,
) => Promise<Result>;

const callToolParamsSchema = z.looseObject({
  name: z.string(),
  arguments: z.record(z.string(), z.unknown()).optional(),
});

/**
 * Installs middleware around `tools/call` via the SDK 2.6.0 public
 * `server.server.use("tools/call", ...)` API so it composes cleanly with
 * `TasksExtension`, multi-round-trip `input_required` results, and OTel
 * propagation without mutating private `_requestHandlers`.
 */
export function installToolCallProtocolHandler(
  server: McpServer,
  decorate: (
    dispatch: ToolCallMiddlewareNext,
    request: CallToolRequest,
    extra: ServerContext,
  ) => Promise<Result>,
): void {
  server.server.use("tools/call", (rawRequest, extra, next) => {
    const parsedParams = callToolParamsSchema.safeParse(rawRequest.params);
    const callRequest: CallToolRequest = {
      method: "tools/call",
      params: parsedParams.success ? parsedParams.data : { name: "" },
    };
    return decorate(
      (_req, nextExtra) => next(rawRequest, nextExtra),
      callRequest,
      extra,
    );
  });
}
