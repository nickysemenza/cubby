import {
  PRIVATE_REPAIR_READ_ACTIONS,
  PURCHASE_REPAIR_READ_TOOL,
  PURCHASE_REPAIR_WRITE_TOOL,
  PRIVATE_REPAIR_WRITES,
} from "@cubby/schemas/import-run-agent";
import {
  type ReceiptImportTool,
  isReceiptImportTool,
  receiptImportActions,
} from "@cubby/schemas/purchase-agent-services";

import { MCP_TOOL_DECLARATIONS } from "~/server/generated/mcp-tool-data.gen";
import type { Principal } from "~/server/http/authenticate";
import { recordMcpToolCall } from "~/server/observability/analytics-engine";
import { loadOperationHandler } from "~/server/operation-runtime/operation-handlers.server";

import {
  purchaseRepairReadBinding,
  purchaseRepairWriteBinding,
  receiptImportBinding,
} from "./agent-tool-catalog.scope";
import { withMcpPrincipal } from "./principal-context";
import { mcpToolSource } from "./tool-binding";
import { observeToolCall } from "./tools/tool-call-telemetry";
import {
  type CompiledTool,
  compiledMcpTools,
  invokePrivateRepair,
  invokeReceiptImport,
} from "./tools/tool-registration";

const readSource = mcpToolSource(
  PURCHASE_REPAIR_READ_TOOL,
  PRIVATE_REPAIR_READ_ACTIONS,
);
const writeSource = mcpToolSource(
  PURCHASE_REPAIR_WRITE_TOOL,
  new Set(PRIVATE_REPAIR_WRITES),
);
const [read, write] = compiledMcpTools(
  {
    [PURCHASE_REPAIR_READ_TOOL]: {
      ...readSource,
      load: async () =>
        purchaseRepairReadBinding(await readSource.load(), "transport"),
    },
    [PURCHASE_REPAIR_WRITE_TOOL]: {
      ...writeSource,
      load: async () =>
        purchaseRepairWriteBinding(await writeSource.load(), "transport"),
    },
  },
  MCP_TOOL_DECLARATIONS,
);

const receiptImportTools = compiledMcpTools(
  Object.fromEntries(
    Object.keys(receiptImportActions)
      .filter(isReceiptImportTool)
      .map((name) => {
        const source = mcpToolSource(name, new Set(receiptImportActions[name]));
        return [
          name,
          {
            ...source,
            load: async () => receiptImportBinding(name, await source.load()),
          },
        ];
      }),
  ),
  MCP_TOOL_DECLARATIONS,
);

export function callReceiptImport(
  name: ReceiptImportTool,
  principal: Principal,
  args: unknown,
  signal: AbortSignal,
  authorizeReceipt: Parameters<
    typeof invokeReceiptImport
  >[2]["authorizeReceipt"],
) {
  return invokeRepair(
    receiptImportTools.find((tool) => tool.name === name)!,
    principal,
    args,
    signal,
    (tool, input, caller) =>
      invokeReceiptImport(tool, input, { ...caller, authorizeReceipt }),
  );
}

export const readRepair = (
  principal: Principal,
  args: unknown,
  signal: AbortSignal,
) => invokeRepair(read!, principal, args, signal);

/** Load the binding and handler used by Pi's initial repair context read. */
export async function prepareRepairContextRead(): Promise<void> {
  await Promise.all([read!.load(), loadOperationHandler("run.repairContext")]);
}

/** The Run's writes, through the same writer and checks as standard MCP. */
export const writeRepair = (
  principal: Principal,
  args: unknown,
  signal: AbortSignal,
) => invokeRepair(write!, principal, args, signal);

function invokeRepair(
  tool: CompiledTool,
  principal: Principal,
  args: unknown,
  signal: AbortSignal,
  invoke = invokePrivateRepair,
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
          typeof action === "string" && tool.actionNames.includes(action)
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
      () => invoke(tool, args, { principal, signal }),
    ),
  );
}
