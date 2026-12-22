import {
  PURCHASE_REPAIR_ITEMIZE_ACTION,
  PURCHASE_REPAIR_READ_ACTIONS,
  PURCHASE_REPAIR_READ_TOOL,
  PURCHASE_REPAIR_WRITE_TOOL,
} from "@cubby/schemas/import-run-agent";

import { MCP_TOOL_DECLARATIONS } from "~/server/generated/mcp-tool-data.gen";
import type { Principal } from "~/server/http/authenticate";
import { recordMcpToolCall } from "~/server/observability/analytics-engine";

import {
  purchaseRepairReadBinding,
  purchaseRepairWriteBinding,
} from "./agent-tool-catalog.scope";
import { withMcpPrincipal } from "./principal-context";
import { mcpToolSource } from "./tool-binding";
import { observeToolCall } from "./tools/tool-call-telemetry";
import {
  compiledMcpTools,
  invokePrivateRepair,
} from "./tools/tool-registration";

const readSource = mcpToolSource(
  PURCHASE_REPAIR_READ_TOOL,
  PURCHASE_REPAIR_READ_ACTIONS,
);
const writeActions = new Set<string>([PURCHASE_REPAIR_ITEMIZE_ACTION]);
const writeSource = mcpToolSource(PURCHASE_REPAIR_WRITE_TOOL, writeActions);
const [read] = compiledMcpTools(
  {
    [PURCHASE_REPAIR_READ_TOOL]: {
      ...readSource,
      load: async () =>
        purchaseRepairReadBinding(await readSource.load(), "transport"),
    },
  },
  MCP_TOOL_DECLARATIONS,
);
const [write] = compiledMcpTools(
  {
    [PURCHASE_REPAIR_WRITE_TOOL]: {
      ...writeSource,
      load: async () => purchaseRepairWriteBinding(await writeSource.load()),
    },
  },
  MCP_TOOL_DECLARATIONS,
);

export const readRepair = (
  principal: Principal,
  args: unknown,
  signal: AbortSignal,
) => invokeRepair(read!, PURCHASE_REPAIR_READ_ACTIONS, principal, args, signal);

/** The Run's one write, through the same writer and checks as standard MCP. */
export const writeRepair = (
  principal: Principal,
  args: unknown,
  signal: AbortSignal,
) => invokeRepair(write!, writeActions, principal, args, signal);

function invokeRepair(
  tool: NonNullable<typeof read>,
  actions: ReadonlySet<string>,
  principal: Principal,
  args: unknown,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const { userId, oauthClientId } = principal.context.actorContext;
  const action =
    typeof args === "object" && args && "action" in args
      ? args.action
      : undefined;
  return withMcpPrincipal(principal, () =>
    observeToolCall(
      {
        toolName: tool.name,
        callName:
          typeof action === "string" && actions.has(action)
            ? `${tool.name}.${action}`
            : tool.name,
        registeredAtCall: true,
        telemetry: {
          identity: {
            userId,
            clientId: oauthClientId,
            runId: principal.delegation?.runId,
            surface: "in_app_agent",
          },
          emit: recordMcpToolCall,
        },
        entities: () => [],
      },
      () => invokePrivateRepair(tool, args, { principal, signal }),
    ),
  );
}
