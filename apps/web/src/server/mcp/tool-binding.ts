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

type BindingAction = McpToolBindings[string]["actions"][string];

/** Resolve one generated tool's actions to their runtime specs. */
export function bindMcpTool(
  name: string,
  tool: McpToolDatum,
  sources: McpBindingSources,
): McpToolBindings[string] {
  return {
    readOnly: tool.readOnly,
    destructive: tool.destructive,
    openWorld: tool.openWorld,
    actions: Object.fromEntries(
      Object.entries(tool.actions).map(
        ([actionName, action]): [string, BindingAction] => {
          if ("kernel" in action) {
            const spec = sources.kernelTools[name]?.actions[actionName];
            const kernel = sources.kernelActions[action.kernel];
            if (!spec || !kernel)
              throw new Error(`No kernel spec for ${name}.${actionName}`);
            return [actionName, { kind: action.kind, spec, kernel }];
          }
          const member = sources.contract(action.contract).ops[action.member];
          if (!member || member.kind === "subscription")
            throw new Error(`No MCP member for ${action.operation}`);
          return [
            actionName,
            {
              kind: action.kind,
              operation: action.operation,
              spec: mcpCapabilityAction(
                member,
                sources.overrides[action.operation],
              ),
            },
          ];
        },
      ),
    ),
  };
}

/** The data `registerMcpTools` needs before any binding loads. */
export interface McpToolSource {
  readonly readOnly: boolean;
  readonly destructive: boolean;
  readonly openWorld: boolean;
  readonly actionNames: readonly string[];
  readonly uiResourceUri?: string;
  readonly load: () => Promise<McpToolBindings[string]>;
}

export type McpToolSources = Readonly<Record<string, McpToolSource>>;

async function loadBinding(
  name: string,
  tool: McpToolDatum,
): Promise<McpToolBindings[string]> {
  const actions = Object.values(tool.actions);
  const contractNames = [
    ...new Set(
      actions.flatMap((action) =>
        "contract" in action ? [action.contract] : [],
      ),
    ),
  ];
  const needsKernel = actions.some((action) => "kernel" in action);
  const [contracts, declarations, kernel] = await Promise.all([
    Promise.all(
      contractNames.map(async (contractName) => {
        const load = MCP_CONTRACT_LOADERS[contractName];
        if (!load) throw new Error(`No MCP contract loader ${contractName}`);
        return [contractName, await load()] as const;
      }),
    ),
    needsKernel ||
    actions.some((action) => "override" in action && action.override)
      ? // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- MCP tool sources compile on first use (#5075).
        import("~/contracts/mcp-tools")
      : undefined,
    needsKernel
      ? // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- MCP tool sources compile on first use (#5075).
        import("~/server/mcp/kernel-actions")
      : undefined,
  ]);
  const byName = new Map(contracts);
  return bindMcpTool(name, tool, {
    contract: (contractName) => {
      const contract = byName.get(contractName);
      if (!contract) throw new Error(`Contract ${contractName} not loaded`);
      return contract;
    },
    kernelTools: declarations?.MCP_TOOLS ?? {},
    kernelActions: kernel?.KERNEL_MCP_ACTIONS ?? {},
    overrides: declarations?.MCP_ACTION_OVERRIDES ?? {},
  });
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
  let binding: Promise<McpToolBindings[string]> | undefined;
  return {
    readOnly: tool.readOnly,
    destructive: tool.destructive,
    openWorld: tool.openWorld,
    actionNames: Object.keys(tool.actions),
    ...(tool.uiResourceUri ? { uiResourceUri: tool.uiResourceUri } : {}),
    load: () =>
      (binding ??= loadBinding(name, tool).catch((error) => {
        binding = undefined;
        throw error;
      })),
  };
}

export const MCP_TOOL_SOURCES: McpToolSources = Object.fromEntries(
  Object.keys(MCP_TOOL_DATA).map((name) => [name, mcpToolSource(name)]),
);
