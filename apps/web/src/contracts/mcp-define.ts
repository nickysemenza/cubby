import type { ParseableSchema } from "@cubby/schemas/parseable-schema";
import { type JSONType, z } from "zod";

import type { MutationContract, QueryContract } from "~/contracts/define";

/**
 * The MCP tool surface is declared as DATA: each tool is a named group of
 * actions, and each action is one `query()`/`mutation()` contract member or one
 * entity-kernel verb. `pnpm generate` binds every member to its
 * `implementOperationDomain` handler (`server/mcp/tool-bindings.ts`) and
 * emits the `${tool}.${action}` name unions (`@cubby/schemas/mcp-tools`).
 *
 * Operation actions are generated from capability members. This file keeps
 * entity-kernel verbs and MCP-specific projections or adapter policy.
 */

type OperationMember = QueryContract | MutationContract;
type Kind = "query" | "mutation";

/** Entity-kernel verbs; their schemas and executor live in `server/mcp/kernel-actions.ts`. */
export const kernelActionName = z.enum([
  "get",
  "list",
  "search",
  "preview",
  "renderCards",
  "resolve",
  "resolveOrCreate",
  "create",
  "update",
  "delete",
  "merge",
  "bulkUpdate",
  "link",
  "unlink",
  "commands",
]);
export type KernelActionName = z.infer<typeof kernelActionName>;

export interface KernelActionRef<K extends Kind = Kind> {
  readonly kernel: KernelActionName;
  readonly kind: K;
}

/**
 * The per-item form of an action: the contract member handles ONE item and the
 * tool accepts `{ items: [...] }`. Items succeed or fail independently and the
 * result is `{ summary, results }` (see `server/mcp/batch.ts`).
 */
interface McpBatchSpec<Output> {
  /** Default 50. */
  readonly maxItems?: number;
  /** Default `summary`: `{ index, status, reference }` per item. */
  readonly resultDetail?: "summary" | "full";
  /** The public identity reported for a succeeded item. */
  readonly reference: (item: Output) => string;
  /** Refuse two items addressing the same `id`. */
  readonly uniqueIds?: true;
}

/**
 * How a paged read's output holds its page (`server/mcp/tools/list-page.ts`).
 * Paging itself is read from the member's input fields.
 */
export interface McpPageSpec {
  /** The output array one page fills. Default `items`. */
  readonly items?: string;
  /**
   * The rows depend on each other (graph nodes and the edges between them):
   * an oversized page is read again at half the size instead of cut.
   */
  readonly refetch?: true;
  /**
   * The rows' child collections are their content (transcript message parts),
   * so `resultDetail` defaults to full instead of compact.
   */
  readonly fullRows?: true;
}

/** A kernel verb's input: the command object an agent sends. */
type KernelInput = { readonly [field: string]: JSONType };

type MemberInput<Op> = Op extends OperationMember
  ? z.output<Op["input"]>
  : KernelInput;
type MemberOutput<Op> = Op extends OperationMember
  ? z.output<Op["output"]>
  : unknown;

export interface McpActionSpec<
  Op extends OperationMember | KernelActionRef =
    | OperationMember
    | KernelActionRef,
  Projected = unknown,
  McpInput = MemberInput<Op>,
> {
  readonly op: Op;
  /** What the action does, as the agent reads it in the tool description. */
  readonly description: string;
  /**
   * Optional MCP-only input schema when the MCP tool publishes a uniform
   * surface (e.g. `{ entity, id }`) over a transport-neutral operation contract.
   */
  readonly input?: ParseableSchema<McpInput>;
  /** Pure mapper from the parsed MCP `input` to the underlying operation input. */
  readonly mapInput?: (input: McpInput) => MemberInput<Op>;
  /**
   * Token-budget projection of the member's output (slim rows, envelopes).
   * Pure: runs in the MCP adapter after the handler and before `output` parses.
   */
  readonly project?: (
    output: MemberOutput<Op>,
    input: MemberInput<Op>,
  ) => Projected;
  /** The published output when `project` changes the member's shape. */
  readonly output?: ParseableSchema<Projected>;
  readonly destructive?: true;
  readonly openWorld?: true;
  /**
   * A read that may wait on a model (the decision model or another AI call). Its MCP deadline
   * outlasts the model's retry budget instead of using the plain read budget.
   * Writes already have the longer write budget.
   */
  readonly modelBacked?: true;
  /** Selects the authoritative database for queries that require current data. */
  readonly readPolicy?: QueryContract["readPolicy"];
  /** A dedicated render tool's MCP Apps resource; never attach to data tools. */
  readonly uiResourceUri?: string;
  readonly batch?: McpBatchSpec<Projected>;
  readonly page?: McpPageSpec;
  /**
   * The entity a call acted on, for `mcp_tool_call` Analytics Engine telemetry
   * (a batch passes each item, and each distinct entity gets a row). Absent,
   * an input `entity` field is used.
   */
  readonly telemetryEntity?: (input: McpInput) => string | undefined;
}

/** MCP-only shaping stays beside the adapter, keyed by operation id. */
export type McpActionOverride<Op extends OperationMember = OperationMember> =
  Partial<
    Pick<
      McpActionSpec<Op, ErasedMcpType, ErasedMcpType>,
      | "input"
      | "mapInput"
      | "project"
      | "output"
      | "batch"
      | "page"
      | "telemetryEntity"
    >
  >;

// SAFETY: per-member callbacks are checked by mcpActionOverride before the
// heterogeneous generated catalog erases their operation and projection types.
// oxlint-disable-next-line typescript/no-explicit-any -- this alias is the intentional registry erasure boundary.
type ErasedMcpType = any;

type McpActionOverrideInput<
  Op extends OperationMember,
  Projected,
  McpInput,
> = Omit<
  McpActionSpec<Op, Projected, McpInput>,
  "op" | "description" | "destructive" | "openWorld" | "modelBacked"
>;

/** Use the operation only to infer the adapter override's schema types. */
export const mcpActionOverride = <
  const Op extends OperationMember,
  Projected = MemberOutput<Op>,
  McpInput = MemberInput<Op>,
>(
  _op: Op,
  override: McpActionOverrideInput<Op, Projected, McpInput>,
): McpActionOverride<Op> => override;

/** Build an action's runtime adapter spec from its transport-neutral member. */
export const mcpCapabilityAction = <const Op extends OperationMember>(
  op: Op,
  override?: McpActionOverride<ErasedMcpType>,
): McpActionSpec<Op, ErasedMcpType> => {
  if (!op.description?.trim())
    throw new Error("MCP actions require a described capability operation");
  return {
    op,
    description: op.description,
    destructive: op.destructive,
    openWorld: op.openWorld,
    modelBacked: op.modelBacked,
    ...override,
  };
};

export interface McpToolDeclaration {
  readonly actions: Readonly<Record<string, McpActionSpec>>;
}

/** Declare one action; the helper exists only to infer `project`'s types. */
export const mcpAction = <
  const Op extends OperationMember | KernelActionRef,
  Projected = MemberOutput<Op>,
>(
  spec: McpActionSpec<Op, Projected>,
): McpActionSpec =>
  // SAFETY: erasing `Op`/`Projected` only widens what the hooks accept;
  // the adapter hands each hook exactly this action's parsed input and output.
  spec as McpActionSpec;

export const kernelAction = <const K extends Kind>(
  kernel: KernelActionName,
  kind: K,
): KernelActionRef<K> => ({ kernel, kind });

export const defineMcpTools = <
  const Tools extends Readonly<Record<string, McpToolDeclaration>>,
>(
  tools: Tools,
): Tools => tools;

export const isKernelActionRef = (
  op: OperationMember | KernelActionRef,
): op is KernelActionRef => "kernel" in op;
