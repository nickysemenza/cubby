import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { z } from "zod";

import type { Principal } from "~/server/http/authenticate";

import { createMcpServer } from "./server";
import { createMcpClientValidator } from "./validation";

/** One Cubby tool call's answer as a Pi session records it. */
export type CubbyToolAnswer =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; error: string };

const callResult = z.looseObject({
  isError: z.boolean().optional(),
  structuredContent: z.record(z.string(), z.unknown()).optional(),
  content: z
    .array(z.looseObject({ type: z.string(), text: z.string().optional() }))
    .optional(),
});

/**
 * An in-process MCP client bound to `principal`: the call takes the same
 * adapter path as an external MCP request (input parse, read policy,
 * deadlines, telemetry, the member Pi gate), with no network hop and no
 * token. A principal from `bindMemberPiPrincipal` is gated; a plain member
 * principal (an approved card, an Undo, the extractor's own source read) is
 * not.
 */
export async function withCubbyTools<T>(
  principal: Principal,
  telemetry: { runId?: string; emit?: (event: unknown) => void },
  work: (
    call: (
      name: string,
      args: Record<string, unknown>,
    ) => Promise<CubbyToolAnswer>,
  ) => Promise<T>,
): Promise<T> {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const server = createMcpServer();
  const client = new Client(
    { name: "cubby-member-pi", version: "1.0.0" },
    { jsonSchemaValidator: createMcpClientValidator() },
  );
  const { actorContext } = principal.context;
  const send = clientTransport.send.bind(clientTransport);
  clientTransport.send = (message, options) =>
    send(message, {
      ...options,
      authInfo: {
        token: "",
        clientId: actorContext.agentId ?? "member-pi",
        scopes: [],
        extra: {
          principal,
          ...(telemetry.emit && {
            telemetry: {
              identity: {
                userId: actorContext.userId,
                clientId: null,
                surface: "in_app_agent",
                ...(telemetry.runId && { runId: telemetry.runId }),
              },
              emit: telemetry.emit,
            },
          }),
        },
      },
    });
  try {
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    return await work(async (name, args) => {
      const result = callResult.parse(
        await client.callTool({ name, arguments: args }),
      );
      if (result.isError)
        return {
          ok: false,
          error:
            result.content
              ?.map((part) => part.text ?? "")
              .join("\n")
              .slice(0, 4000) || "The tool call failed.",
        };
      return { ok: true, value: result.structuredContent ?? {} };
    });
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
}
