import { PURCHASE_REPAIR_READ_ACTIONS } from "@cubby/schemas/import-run-agent";

import { MCP_TOOL_DECLARATIONS } from "~/server/generated/mcp-tool-data.gen";
import type { Principal } from "~/server/http/authenticate";
import { recordMcpToolCall } from "~/server/observability/analytics-engine";

import { purchaseRepairReadBinding } from "./agent-tool-catalog.scope";
import { withMcpPrincipal } from "./principal-context";
import { MCP_TOOL_SOURCES } from "./tool-binding";
import { observeToolCall } from "./tools/tool-call-telemetry";
import { compiledMcpTools, invokeRepairRead } from "./tools/tool-registration";

const repairReadSource = MCP_TOOL_SOURCES.run_read!;
const purchaseRepairSources = {
  run_read: {
    ...repairReadSource,
    actionNames: repairReadSource.actionNames.filter((name) =>
      PURCHASE_REPAIR_READ_ACTIONS.has(name),
    ),
    load: async () =>
      purchaseRepairReadBinding(await repairReadSource.load(), "transport"),
  },
};
const [read] = compiledMcpTools(purchaseRepairSources, MCP_TOOL_DECLARATIONS);

export function readRepair(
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
        toolName: "run_read",
        callName:
          typeof action === "string" && PURCHASE_REPAIR_READ_ACTIONS.has(action)
            ? "run_read." + action
            : "run_read",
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
      () => invokeRepairRead(read!, args, { principal, signal }),
    ),
  );
}
