import { lazyRecord } from "@cubby/schemas/values/record";

import type { OperationContractMember } from "~/contracts/define";
import {
  mcpCapabilityAction,
  type McpActionOverride,
  type McpToolDeclaration,
} from "~/contracts/mcp-define";
import type { OperationIdOfKind } from "~/lib/generated/operation-registry.gen";
import { MCP_CONTRACT_LOADERS } from "~/server/generated/mcp-contract-loaders.gen";
import { MCP_TOOL_DATA } from "~/server/generated/mcp-tool-data.gen";
import type { KernelMcpAction } from "~/server/mcp/kernel-actions";
import type { McpToolBindings } from "~/server/mcp/tools/tool-registration";

/** One generated tool: its MCP annotations and where each action's spec lives. */
export type McpToolDatum = Readonly<{
  readOnly: boolean;
  destructive: boolean;
  openWorld: boolean;
  uiResourceUri?: string;
  actions: Readonly<
    Record<
      string,
      { kind: "query" | "mutation" } & (
        | { kernel: string }
        | {
            operation: OperationIdOfKind<"query" | "mutation">;
            contract: string;
            member: string;
            override?: true;
          }
      )
    >
  >;
}>;

export type McpToolData = Readonly<Record<string, McpToolDatum>>;

export type McpContract = {
  readonly ops: Readonly<Record<string, OperationContractMember>>;
};

/** What binding a tool reads: its contracts, the kernel specs and verbs, the overrides. */
export interface McpBindingSources {
  readonly contract: (exportName: string) => McpContract;
  readonly kernelTools: Readonly<Record<string, McpToolDeclaration>>;
  readonly kernelActions: Readonly<Record<string, KernelMcpAction>>;
  readonly overrides: Readonly<Record<string, McpActionOverride>>;
}

/** Resolve one generated tool's actions to their runtime specs, each on first use. */
export function bindMcpTool(
  name: string,
  tool: McpToolDatum,
  sources: McpBindingSources,
): McpToolBindings[string] {
  return {
    readOnly: tool.readOnly,
    destructive: tool.destructive,
    openWorld: tool.openWorld,
    actions: lazyRecord(Object.keys(tool.actions), (actionName) => {
      const action = tool.actions[actionName]!;
      if ("kernel" in action) {
        const spec = sources.kernelTools[name]?.actions[actionName];
        const kernel = sources.kernelActions[action.kernel];
        if (!spec || !kernel)
          throw new Error(`No kernel spec for ${name}.${actionName}`);
        return { kind: action.kind, spec, kernel };
      }
      const member = sources.contract(action.contract).ops[action.member];
      if (!member || member.kind === "subscription")
        throw new Error(`No MCP member for ${action.operation}`);
      return {
        kind: action.kind,
        operation: action.operation,
        spec: mcpCapabilityAction(member, sources.overrides[action.operation]),
      };
    }),
  };
}

/** The data `registerMcpTools` needs before any binding loads. */
export interface McpToolSource {
  readonly readOnly: boolean;
  readonly destructive: boolean;
  readonly openWorld: boolean;
  readonly actionNames: readonly string[];
  readonly uiResourceUri?: string;
  /** The binding, once one action's contract has loaded, or every action's. */
  readonly load: (action?: string) => Promise<McpToolBindings[string]>;
}

export type McpToolSources = Readonly<Record<string, McpToolSource>>;

/** A tool's binding, whose sources load for the actions a caller asks for. */
function bindingLoader(
  name: string,
  tool: McpToolDatum,
): McpToolSource["load"] {
  const contracts = new Map<string, McpContract>();
  let kernelTools: McpBindingSources["kernelTools"] = {};
  let kernelActions: McpBindingSources["kernelActions"] = {};
  let overrides: McpBindingSources["overrides"] = {};
  const binding = bindMcpTool(name, tool, {
    contract: (contractName) => {
      const contract = contracts.get(contractName);
      if (!contract) throw new Error(`Contract ${contractName} not loaded`);
      return contract;
    },
    get kernelTools() {
      return kernelTools;
    },
    get kernelActions() {
      return kernelActions;
    },
    get overrides() {
      return overrides;
    },
  });
  const loadAction = async (action: McpToolDatum["actions"][string]) => {
    if ("kernel" in action) {
      const [tools, kernel] = await Promise.all([
        // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- MCP tool sources compile on first use (#5075).
        import("~/contracts/mcp-kernel-tools"),
        // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- MCP tool sources compile on first use (#5075).
        import("~/server/mcp/kernel-actions"),
      ]);
      kernelTools = tools.MCP_TOOLS;
      kernelActions = kernel.KERNEL_MCP_ACTIONS;
      return;
    }
    const load = MCP_CONTRACT_LOADERS[action.contract];
    if (!load) throw new Error(`No MCP contract loader ${action.contract}`);
    const [contract, declared] = await Promise.all([
      load(),
      action.override
        ? // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- MCP tool sources compile on first use (#5075).
          import("~/contracts/mcp-tools")
        : undefined,
    ]);
    contracts.set(action.contract, contract);
    if (declared) overrides = declared.MCP_ACTION_OVERRIDES;
  };
  return async (actionName) => {
    const actions =
      actionName === undefined
        ? Object.values(tool.actions)
        : [tool.actions[actionName]].filter((action) => action !== undefined);
    await Promise.all(actions.map(loadAction));
    return binding;
  };
}

/** Filter before loading contracts. Each scope caches only its own binding. */
export function mcpToolSource(
  name: string,
  selected?: ReadonlySet<string>,
): McpToolSource {
  const all: McpToolData = MCP_TOOL_DATA;
  const data = all[name];
  if (!data) throw new Error(`Unknown MCP tool ${name}`);
  const tool = selected
    ? {
        ...data,
        actions: Object.fromEntries(
          Object.entries(data.actions).filter(([action]) =>
            selected.has(action),
          ),
        ),
      }
    : data;
  return {
    readOnly: tool.readOnly,
    destructive: tool.destructive,
    openWorld: tool.openWorld,
    actionNames: Object.keys(tool.actions),
    ...(tool.uiResourceUri ? { uiResourceUri: tool.uiResourceUri } : {}),
    load: bindingLoader(name, tool),
  };
}

export const MCP_TOOL_SOURCES: McpToolSources = Object.fromEntries(
  Object.keys(MCP_TOOL_DATA).map((name) => [name, mcpToolSource(name)]),
);
