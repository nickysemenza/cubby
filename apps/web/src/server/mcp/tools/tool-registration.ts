import { runEntityId } from "@cubby/schemas/identifiers";
import {
  type AgentToolArguments,
  PURCHASE_REPAIR_IMAGE_ACTION,
  PURCHASE_REPAIR_SHOP_ACTION,
  INVESTIGATION_MAIL_SEARCH,
  scriptOperationScope,
  PURCHASE_REPAIR_READ_TOOL,
  PURCHASE_REPAIR_WRITE_TOOL,
} from "@cubby/schemas/import-run-agent";
import {
  repairImageResult,
  repairImageText,
} from "@cubby/schemas/purchase-agent-services";
import { purchaseImportRunExecution } from "@cubby/schemas/purchase-import";
import {
  ProtocolError,
  type InputRequiredResult,
  type McpServer,
  type ResourceLink,
  type ToolCallback,
  type CallToolResult,
  type ToolAnnotations,
} from "@modelcontextprotocol/server";
import { declaresTasksExtension } from "@modelcontextprotocol/server/ext/tasks";
import { eq } from "drizzle-orm";
import { type JSONType, z } from "zod";

import type { McpActionSpec } from "~/contracts/mcp-define";
import type { OperationIdOfKind } from "~/lib/generated/operation-registry.gen";
import {
  type OperationResult,
  operationWireValueSchema,
} from "~/lib/operation-result";
import { roundTo } from "~/lib/round-to";
import { getDb } from "~/server/db/helpers/core";
import {
  withPiPublicationCheck,
  withPiWriteScope,
} from "~/server/db/pi-write-context";
import { run as runTable } from "~/server/db/schema";
import {
  loadMcpAttachFileBatch,
  loadMcpPiControlHooks,
} from "~/server/entity-kernel/plugins";
import { createAppError } from "~/server/errors/app-error";
import {
  translateDatabaseWriteFailure,
  withDatabaseWriteOutcome,
} from "~/server/errors/db-errors";
import {
  errorReportingHeaders,
  withErrorReporting,
} from "~/server/errors/report-error";
import {
  type Principal,
  principalWithContext,
} from "~/server/http/authenticate";
import {
  batchInputSchema,
  batchOutputSchema,
  runMcpBatch,
} from "~/server/mcp/batch";
import { checkDestructiveConfirmation } from "~/server/mcp/elicitation";
import type {
  KernelMcpAction,
  KernelUnitRunner,
  KernelVerbSchemas,
} from "~/server/mcp/kernel-actions";
import {
  gateMemberPiCall,
  memberPiBindingOf,
  type MemberPiGateOutcome,
  stagedAnswer,
} from "~/server/mcp/member-pi-gate";
import { assertPiWriteScope } from "~/server/mcp/pi-write-scope";
import {
  executePurchaseAgentMutation,
  purchaseAgentSelfGoverned,
} from "~/server/mcp/purchase-agent-protocol";
import { cubbyTasksExtension } from "~/server/mcp/tasks";
import type { McpToolSource, McpToolSources } from "~/server/mcp/tool-binding";
import { dispatchOperation } from "~/server/operation-runtime/operation-dispatch.server";
import {
  type AuthenticatedOperationContext,
  type OperationStage,
  executeOperation,
  withinCompositeBudget,
} from "~/server/operation-runtime/operation.server";

import { inputRequiredFields } from "./input-required-fields";
import { oneOrManyLists, pagedRead } from "./list-page";
import {
  describeInputSchema,
  describeMcpActions,
  describeToolOutputSchema,
} from "./progressive-disclosure";
import { declareToolListing, type ToolListing } from "./tool-catalog";
import {
  describeToolError,
  SettledToolFailure,
  type ToolErrorDetail,
} from "./tool-error";
import { safeToJsonSchema } from "./tool-json-schema";

/**
 * The MCP SDK adapter registers every generated tool binding
 * (`server/mcp/tool-bindings.ts`). Capability groups and `entity_read` publish
 * compact `{ action, input }` schemas with a `describe` action; the `entity`
 * write kernel tool keeps detailed schemas. Every action runs through the
 * shared runner (`executeOperation`): an operation action by id through
 * `dispatchOperation`, a kernel verb as an ad hoc runner operation named
 * by its tool action. The runner owns read policy, the per-principal deadline,
 * calendar and freshness bookkeeping; this adapter owns tool grouping,
 * published schemas, output projections, the error shape, and the
 * purchase-agent gate and approval protocol.
 */

const requiredRunExecutionSchema = z.object({
  _runExecution: purchaseImportRunExecution,
});
const emptyInputSchema = z.object({});
/** A contract member's declared member Pi ceiling; kernel verbs have none. */
const declaredPiRisk = z.looseObject({
  piRisk: z.enum(["approve", "never"]).optional(),
});

export type ToolArguments = AgentToolArguments;
/** Every distinct entity a call acted on, in input order. */
export type ToolEntityExtractor = (params: ToolArguments) => readonly string[];
type ToolExtra = Parameters<ToolCallback<typeof emptyInputSchema>>[1];
type JsonObject = Extract<JSONType, { [key: string]: JSONType }>;

type McpOperationId = OperationIdOfKind<"query" | "mutation">;

type McpToolBindingAction =
  | {
      readonly kind: "query" | "mutation";
      readonly spec: McpActionSpec;
      readonly kernel: KernelMcpAction;
    }
  | {
      readonly kind: "query" | "mutation";
      readonly spec: McpActionSpec;
      readonly operation: McpOperationId;
    };

export type McpToolBindings = Readonly<
  Record<
    string,
    {
      readonly readOnly: boolean;
      readonly destructive: boolean;
      readonly openWorld: boolean;
      readonly actions: Readonly<Record<string, McpToolBindingAction>>;
    }
  >
>;

export interface McpToolRegistrationRuntime {
  /** Operation actions' dispatch; tests bind their own handlers. */
  dispatchOperation?: typeof dispatchOperation;
  /** The kernel verbs' runner; tests observe its side effects. */
  executeOperation?: typeof executeOperation;
  /** A composite unit's overrun write; tests observe it. */
  recordDatabaseWrite?: (operation: string) => Promise<void>;
}

/**
 * The principal `authenticate(request, MCP_AUTH)` minted, which the MCP
 * ingress places in the SDK's untyped authInfo bag.
 */
function principalFromExtra(extra: ToolExtra): Principal {
  const principal = principalInExtra(extra);
  if (!principal) throw new Error("Authenticated MCP principal is missing");
  return principal;
}

function principalInExtra(extra: ToolExtra): Principal | undefined {
  const candidate: unknown = extra.http?.authInfo?.extra?.principal;
  return isPrincipal(candidate) ? candidate : undefined;
}

const principalFields = z.looseObject({
  channel: z.string(),
  context: z.looseObject({
    db: z.custom((value) => value !== undefined),
    actorContext: z.custom((value) => value !== undefined),
  }),
});
const isPrincipal = (value: unknown): value is Principal =>
  principalFields.safeParse(value).success;

const toolEntityExtractors = new WeakMap<
  McpServer,
  Map<string, ToolEntityExtractor>
>();
const toolActionNames = new WeakMap<McpServer, Map<string, Set<string>>>();

export function getToolEntityExtractor(
  server: McpServer,
  name: string,
): ToolEntityExtractor | undefined {
  return toolEntityExtractors.get(server)?.get(name);
}

/** The action names a registered tool accepts, for telemetry naming. */
export function getToolActionNames(
  server: McpServer,
  name: string,
): ReadonlySet<string> | undefined {
  return toolActionNames.get(server)?.get(name);
}

function remember<T>(
  map: WeakMap<McpServer, Map<string, T>>,
  server: McpServer,
  name: string,
  value: T,
) {
  const existing = map.get(server) ?? new Map<string, T>();
  existing.set(name, value);
  map.set(server, existing);
}

function annotationsFor(
  tool: Pick<McpToolSource, "readOnly" | "destructive" | "openWorld">,
): ToolAnnotations {
  return {
    readOnlyHint: tool.readOnly,
    destructiveHint: tool.readOnly ? false : tool.destructive,
    idempotentHint: tool.readOnly,
    openWorldHint: tool.openWorld,
  };
}

/** Concise plain-text fallback for UI-bound card tools; avoids duplicate raw JSON narration. */
function uiToolTextFallback(data: Record<string, unknown>): string | undefined {
  const items = Array.isArray(data.items) ? data.items : null;
  if (!items) return undefined;
  const lines = items
    .map((entry) => {
      if (!entry || typeof entry !== "object") return "";
      const row = entry as Record<string, unknown>;
      const code = typeof row.shortcode === "string" ? row.shortcode : "";
      if (row.status === "unavailable") {
        return `- ${code}: unavailable (${String(row.reason ?? "not_found")})`;
      }
      const name = typeof row.name === "string" ? row.name : code;
      const label =
        typeof row.entityLabel === "string" ? row.entityLabel : "Record";
      const hero =
        typeof row.heroValue === "string" && row.heroValue
          ? ` · ${row.heroValue}`
          : "";
      const href =
        typeof row.href === "string" && row.href ? ` — ${row.href}` : "";
      return `- ${label} ${code}: ${name}${hero}${href}`;
    })
    .filter(Boolean);
  return [
    `Cubby preview data for ${items.length} ${items.length === 1 ? "record" : "records"} (the host displays the attached Cubby UI card when supported; do not recreate the card, substitute illustrative images, or claim rendering failed unless the host reports an error):`,
    ...lines,
  ].join("\n");
}

const TOOL_TITLE_ACRONYMS = new Set(["ai", "mcp", "ui", "usda"]);

/** Human-readable display title per SEP-973 (e.g. `entity_read` -> `Entity Read`). */
function formatToolTitle(name: string): string {
  return name
    .split("_")
    .filter(Boolean)
    .map((word) =>
      TOOL_TITLE_ACRONYMS.has(word.toLowerCase())
        ? word.toUpperCase()
        : `${word[0]?.toUpperCase() ?? ""}${word.slice(1)}`,
    )
    .join(" ");
}

/** Optional `resource_link` content blocks for supported read/preview actions. */
const TASK_HANDOFF_ACTIONS = new Set([
  "run.sweep",
  "run.start_repair",
  "run.start_investigation",
]);

function resourceLinksForAction(
  actionName: string,
  parsed: Record<string, unknown>,
): ResourceLink[] {
  if (actionName === "run_read.work_snapshot") {
    const runId = typeof parsed.runId === "string" ? parsed.runId : undefined;
    if (!runId) return [];
    return [
      {
        type: "resource_link",
        uri: `cubby://run/${runId}`,
        name: `Run ${runId}`,
        description: "Sanitized Cubby Run summary resource",
        mimeType: "application/json",
      },
    ];
  }
  if (actionName === "entity_preview.show") {
    const items = Array.isArray(parsed.items) ? parsed.items : [];
    const links: ResourceLink[] = [];
    for (const entry of items) {
      if (!entry || typeof entry !== "object") continue;
      const row = entry as Record<string, unknown>;
      if (row.status !== "available" || typeof row.shortcode !== "string") {
        continue;
      }
      links.push({
        type: "resource_link",
        uri: `cubby://entity/${row.shortcode}`,
        name:
          typeof row.name === "string" && row.name
            ? `${row.shortcode} — ${row.name}`
            : row.shortcode,
        mimeType: "application/json",
      });
    }
    return links;
  }
  return [];
}

/** `outputSchema` is absent when the runner already parsed `data`. */
function structuredSuccess(
  data: unknown,
  outputSchema: z.ZodType | undefined,
  textFallback?: (parsed: Record<string, unknown>) => string | undefined,
  extraLinks?: (parsed: Record<string, unknown>) => ResourceLink[],
): CallToolResult {
  const parsed = z
    .looseObject({})
    .parse(outputSchema ? outputSchema.parse(data) : data);
  const text = textFallback?.(parsed) ?? JSON.stringify(parsed);
  const links = extraLinks?.(parsed) ?? [];
  return {
    structuredContent: parsed,
    content: [{ type: "text", text }, ...links],
  };
}

/**
 * Refusal details stay in `_meta`, not `structuredContent`. The reference SDK
 * validates structured content against the success schema even for `isError`,
 * so putting `{code, reason}` there makes an ordinary refusal throw McpError.
 * `suffix` is appended after reporting, so it can name the captured Sentry
 * event.
 */
function renderToolError(
  detail: ToolErrorDetail,
  suffix?: (detail: ToolErrorDetail) => string,
): CallToolResult {
  const causes =
    detail.diagnostics?.causes
      .filter(
        ({ message }) =>
          message !== detail.message &&
          !(
            detail.validationIssues?.length &&
            message.trimStart().startsWith("[")
          ),
      )
      .map((cause) =>
        cause.code ? `${cause.message} (${cause.code})` : cause.message,
      ) ?? [];
  const issues = detail.validationIssues?.map(({ path, message }) => ({
    path,
    message,
  }));
  // Validation detail lives in `issues`; the message only names where.
  const paths = issues?.map(({ path }) => path.join(".") || "(root)") ?? [];
  const message = paths.length
    ? `${detail.reason === "INVALID_OUTPUT" ? "Output does not match its schema" : "Invalid input"} at ${paths.slice(0, 3).join(", ")}${paths.length > 3 ? ` and ${paths.length - 3} more` : ""}; see issues`
    : [detail.message, ...causes].join(": ");
  const envelope = {
    code: detail.code,
    reason: detail.reason,
    message,
    issues,
    next: suffix?.(detail).trim(),
    requestId: detail.requestId,
  };
  return {
    content: [{ type: "text", text: JSON.stringify(envelope) }],
    isError: true,
    _meta: { "cubby/error": envelope },
  };
}

/**
 * What the caller of a call that outlived its principal's budget
 * (`MCP_TOOL_DEADLINE_MS`) reads after the bare overrun: how long, which
 * request and Sentry event, and what it can do next. The error reaches Sentry
 * as the bare overrun; the suffix is appended once the event id is known.
 */
function deadlineSuffix(write: boolean, elapsedMs: number) {
  const next = write
    ? "The write may have completed; re-read the affected records before retrying."
    : "The work may still be running server-side; it is too slow for the connector. Try a narrower request or the web app.";
  return ({ requestId, diagnostics }: ToolErrorDetail) => {
    const request = requestId ? `; Cubby request ${requestId}` : "";
    const sentry = diagnostics?.sentryEventId
      ? `; Sentry ${diagnostics.sentryEventId}`
      : "";
    return ` (answered after ${roundTo(elapsedMs / 1000, 1)}s${request}${sentry}). ${next}`;
  };
}

/** What a refused input's caller does next; a compact tool names `describe`. */
function inputNext(tool: CompiledTool, operationName: string) {
  if (operationName === `${tool.name}.describe`)
    return "Call describe with input.actions naming one or more available actions.";
  const action = tool.isLoaded(operationName.split(".")[1] ?? "")
    ? tool.action(operationName.split(".")[1] ?? "")
    : undefined;
  return action
    ? `Correct the input from issues, or call describe with input.actions ["${shortName(action)}"] for the full contract, then retry.`
    : "Correct the input from issues, then retry.";
}

const overran = (detail: ToolErrorDetail) =>
  detail.reason === "MCP_TOOL_DEADLINE_EXCEEDED";

/**
 * The object (or union of objects) an action's member input is published as,
 * and how tool arguments become the member's own input: a no-input member
 * (`z.undefined()`, `z.null()`) takes no fields, an optional object is
 * published as the object, and a union of objects (a discriminated input such
 * as `run.start`'s purposes) publishes each variant beside `action`.
 */
function memberInput(name: string, schema: z.ZodType) {
  const inner =
    schema instanceof z.ZodOptional || schema instanceof z.ZodDefault
      ? schema.unwrap()
      : undefined;
  const object =
    schema instanceof z.ZodObject
      ? schema
      : inner instanceof z.ZodObject
        ? inner
        : schema instanceof z.ZodUnion &&
            schema.options.every((option) => option instanceof z.ZodObject)
          ? schema
          : undefined;
  if (object) return { object, toMember: (args: ToolArguments) => args };
  if (schema instanceof z.ZodUndefined || schema instanceof z.ZodVoid)
    return { object: z.strictObject({}), toMember: () => undefined };
  if (schema instanceof z.ZodNull)
    return { object: z.strictObject({}), toMember: () => null };
  throw new Error(
    `MCP action ${name}: a member input must be an object, an optional object, a union of objects, or no input`,
  );
}

/** Def fields that differ per schema class; `clone` takes them back. */
type DefChanges = Record<string, unknown>;

/** The def fields of `schema` that hold child schemas, made strict; null for a leaf. */
function strictChildren(
  schema: z.ZodType,
  strict: (inner: z.core.$ZodType) => z.ZodType,
): DefChanges | null {
  if (schema instanceof z.ZodObject)
    return {
      shape: Object.fromEntries(
        Object.entries(schema.shape).map(([key, field]) => [
          key,
          strict(field),
        ]),
      ),
      catchall: schema.def.catchall ? strict(schema.def.catchall) : z.never(),
    };
  if (schema instanceof z.ZodArray)
    return { element: strict(schema.def.element) };
  if (
    schema instanceof z.ZodOptional ||
    schema instanceof z.ZodNullable ||
    schema instanceof z.ZodDefault ||
    schema instanceof z.ZodPrefault ||
    schema instanceof z.ZodNonOptional ||
    schema instanceof z.ZodReadonly ||
    schema instanceof z.ZodCatch
  )
    return { innerType: strict(schema.def.innerType) };
  // A discriminated union is a ZodUnion; the clone keeps its discriminator.
  if (schema instanceof z.ZodUnion)
    return { options: schema.def.options.map(strict) };
  if (schema instanceof z.ZodIntersection)
    return { left: strict(schema.def.left), right: strict(schema.def.right) };
  if (schema instanceof z.ZodRecord)
    return { valueType: strict(schema.def.valueType) };
  if (schema instanceof z.ZodTuple)
    return {
      items: schema.def.items.map(strict),
      rest: schema.def.rest ? strict(schema.def.rest) : null,
    };
  if (schema instanceof z.ZodPipe)
    return { in: strict(schema.def.in), out: strict(schema.def.out) };
  if (schema instanceof z.ZodLazy) {
    const { getter } = schema.def;
    return { getter: () => strict(getter()) };
  }
  return null;
}

const strictSchemas = new WeakMap<z.core.$ZodType, z.ZodType>();

/**
 * Refuse undeclared keys in every object an action accepts, at any depth.
 * Clone only paths to changed objects or lazy getters. Preserve refinements,
 * defaults, descriptions and discriminated unions. An explicit catchall
 * (`z.looseObject`) stays open.
 */
function strictSchema(name: string, schema: z.core.$ZodType): z.ZodType {
  if (!(schema instanceof z.ZodType))
    throw new Error(`MCP action ${name}: unsupported input schema`);
  const cached = strictSchemas.get(schema);
  if (cached) return cached;
  // Objects may need a catchall and a lazy getter can reveal an object later.
  // Other containers can reuse their original validator if no child changed.
  let changed = schema instanceof z.ZodObject || schema instanceof z.ZodLazy;
  const children = strictChildren(schema, (inner) => {
    const strict = strictSchema(name, inner);
    if (strict !== inner) changed = true;
    return strict;
  });
  const result =
    changed && children
      ? schema.clone({ ...schema.def, ...children }, { parent: true })
      : schema;
  strictSchemas.set(schema, result);
  return result;
}

/**
 * A value an action's own schema produced or its handler returned. The
 * adapter moves it between the action's schemas and hooks, and never reads
 * it except through one of those schemas.
 */
type ActionValue = z.output<z.ZodType>;

/** How one call reaches the runner, under the call's principal. */
type ActionCall = {
  principal: Principal;
  headers: Headers | undefined;
  signal: AbortSignal;
  runtime: McpToolRegistrationRuntime;
};

type CompiledAction = {
  name: string;
  kind: "query" | "mutation";
  spec: McpActionSpec;
  /** The member's own input declares the purchase-agent `_runExecution` envelope. */
  keepsRunExecution: boolean;
  input: z.ZodType;
  /** Published aliases leave the member operation contract unchanged. */
  publishedInput?: z.ZodType;
  /** Tool arguments (minus `action` and the run envelope) → action input. */
  prepareInput: (args: ToolArguments) => ToolArguments;
  output: z.ZodType;
  /** Whether the runner's output parse leaves the published shape unchecked. */
  parsesOutput: boolean;
  /**
   * A composite runs its inner runner calls inside one budget of its own; it
   * is a batch that governs each item's delegated write itself.
   */
  composite: boolean;
  /** Every distinct entity the call acted on, in input order; a batch names each item's. */
  telemetryEntities: (input: ActionValue) => readonly string[];
  /** Refuses parsed input the schema cannot, as invalid input. */
  check?: (input: ActionValue) => void;
  /**
   * Run one call. A runner failure is thrown as a {@link SettledToolFailure},
   * so a delegated transaction rolls back and a batch item fails alone.
   */
  invoke: (
    input: ActionValue,
    call: ActionCall,
    toolAction: string,
    execution: z.output<typeof purchaseImportRunExecution> | undefined,
    /** The tool arguments `input` parsed from, for a member the runner parses. */
    raw: ToolArguments,
  ) => Promise<ActionValue>;
};

const settled = <T>(result: OperationResult<T>): T => {
  if (!result.ok) throw new SettledToolFailure(result.error);
  return result.data;
};

/** An operation action's published schemas: its contract member's own. */
const memberSchemas = z.object({
  input: z.custom<z.ZodType>(),
  output: z.custom<z.ZodType>(),
});

const entityOf = z.object({ entity: z.string() });
// Inputs have already been parsed into domain values (including Dates).
// JSON validation here would discard the entire batch before attribution.
const batchItems = z.object({ items: z.array(z.unknown()) });
const commandItems = z.object({ commands: z.array(z.unknown()) });

/** A batch input's items, so telemetry can attribute each one. */
const batchItemsOf = (input: ActionValue): readonly unknown[] | undefined =>
  batchItems.safeParse(input).data?.items ??
  commandItems.safeParse(input).data?.commands;

const distinctEntities = (
  entities: Iterable<string | undefined>,
): readonly string[] => [
  ...new Set(
    [...entities].filter((entity): entity is string => entity !== undefined),
  ),
];

/** Strip a kernel verb's fixed `action` literal from the schema published inside `input`. */
function omitKernelVerbAction(schema: z.ZodType): z.ZodType {
  if (schema instanceof z.ZodObject && "action" in schema.shape)
    return schema.omit({ action: true });
  if (schema instanceof z.ZodUnion) {
    const options = schema.options.map((option) =>
      option instanceof z.ZodType ? omitKernelVerbAction(option) : option,
    );
    if (options.every((option, index) => option === schema.options[index]))
      return schema;
    return z.union([options[0]!, options[1]!, ...options.slice(2)]);
  }
  if (schema instanceof z.ZodIntersection) {
    const left =
      schema.def.left instanceof z.ZodType
        ? omitKernelVerbAction(schema.def.left)
        : schema.def.left;
    const right =
      schema.def.right instanceof z.ZodType
        ? omitKernelVerbAction(schema.def.right)
        : schema.def.right;
    if (left === schema.def.left && right === schema.def.right) return schema;
    return z.intersection(left, right);
  }
  return schema;
}

/** The tool reserves `action`; a member's discriminator uses `operationAction`. */
function publishMemberAction<T extends z.core.$ZodType>(
  input: T,
): T | z.ZodType {
  if (input instanceof z.ZodObject && "action" in input.shape) {
    if ("operationAction" in input.shape)
      throw new Error(
        "MCP member input declares both action and operationAction",
      );
    return input
      .omit({ action: true })
      .extend({ operationAction: input.shape.action });
  }
  if (input instanceof z.ZodUnion) {
    const options = input.options.map(publishMemberAction);
    if (options.every((option, index) => option === input.options[index]))
      return input;
    return z.union([options[0]!, options[1]!, ...options.slice(2)]);
  }
  return input;
}

function compileAction(
  toolAction: string,
  binding: McpToolBindingAction,
  /** A kernel verb's schemas for the entities one call names. */
  narrowed?: KernelVerbSchemas,
): CompiledAction {
  const { spec, kind } = binding;

  if ("kernel" in binding) {
    const { kernel } = binding;
    const { input: verbInput, output: verbOutput } = narrowed ?? kernel;
    const paged =
      kind === "query"
        ? pagedRead(toolAction, verbInput, verbOutput, spec.page)
        : null;
    const lists = oneOrManyLists(kind, paged?.input ?? verbInput);
    // The verb runs as an ad hoc runner operation named by its tool action;
    // its input was already parsed, so the runner parses only its output.
    const runKernel = async (
      input: ActionValue,
      call: ActionCall,
      name: string,
      execution: z.output<typeof purchaseImportRunExecution> | undefined,
    ) => {
      const runUnit: KernelUnitRunner = async (
        operation,
        unitInput,
        principal,
        run,
      ) =>
        settled(
          await (call.runtime.executeOperation ?? executeOperation)({
            operation: { id: operation, kind },
            type: kind,
            input: unitInput,
            inputSchema: z.unknown(),
            // A composite's units are parsed by its own item schemas.
            outputSchema: kernel.composite ? z.unknown() : verbOutput,
            request: {
              principal,
              headers: call.headers ?? new Headers(),
              signal: call.signal,
              modelBacked: spec.modelBacked,
            },
            run: (context) => run(principalWithContext(principal, context)),
          }),
        );
      return kernel.composite
        ? kernel.run(input, call.principal, name, execution, runUnit)
        : runUnit(name, input, call.principal, (principal) =>
            kernel.run(input, principal, name, execution),
          );
    };
    const strictInput = strictSchema(toolAction, lists.schema);
    const publishedInput = kernel.verb
      ? omitKernelVerbAction(strictInput)
      : undefined;
    return {
      name: toolAction,
      kind,
      spec,
      keepsRunExecution: false,
      input: strictInput,
      ...(publishedInput ? { publishedInput } : {}),
      prepareInput: (args) => {
        const listed = lists.normalize(args);
        if (!kernel.verb) return listed;
        if ("action" in listed)
          throw inputRefusal(
            ["input", "action"],
            "Pass action at the top level, not inside input.",
          );
        return { ...listed, action: kernel.verb };
      },
      output: paged?.output ?? verbOutput,
      parsesOutput: !kernel.composite && !paged,
      composite: kernel.composite === true,
      ...(paged && {
        check: (input: ActionValue) =>
          paged.check(z.looseObject({}).parse(input)),
      }),
      telemetryEntities: (input) => {
        const own =
          spec.telemetryEntity?.(input) ??
          entityOf.safeParse(input).data?.entity;
        if (own) return [own];
        return distinctEntities(
          (batchItemsOf(input) ?? []).map(
            (item) => entityOf.safeParse(item).data?.entity,
          ),
        );
      },
      invoke: (input, call, name, execution) => {
        if (!paged) return runKernel(input, call, name, execution);
        const parsed = z.looseObject({}).parse(input);
        return paged.read(parsed, parsed, (member) =>
          runKernel(member, call, name, execution),
        );
      },
    };
  }

  const operation = memberSchemas.parse(spec.op);
  const operationId = binding.operation;
  const effectiveInput = spec.input ?? operation.input;
  if (!(effectiveInput instanceof z.ZodType))
    throw new Error(`Expected ZodType input schema for ${toolAction}`);
  const { object, toMember } = memberInput(toolAction, effectiveInput);
  const published = strictSchema(toolAction, object);
  const memberOutput = spec.output ?? operation.output;
  if (!(memberOutput instanceof z.ZodType))
    throw new Error(`Expected ZodType output schema for ${toolAction}`);
  // The runner parses the member's own input and output from the raw tool
  // arguments; the published parse here only names fields, refuses unknown
  // keys, and feeds telemetry and the purchase-agent fingerprint.
  const runMember = async (raw: ActionValue, call: ActionCall) => {
    const parsedMcp = toMember(z.looseObject({}).parse(raw ?? {}));
    const member = spec.mapInput
      ? spec.mapInput(spec.input ? spec.input.parse(parsedMcp) : parsedMcp)
      : parsedMcp;
    const dispatched = await (
      call.runtime.dispatchOperation ?? dispatchOperation
    )(
      call.principal,
      {
        operation: operationId,
        input: operationWireValueSchema.parse(member),
        headers: call.headers ?? new Headers(),
        signal: call.signal,
        modelBacked: spec.modelBacked,
      },
      [kind],
    );
    if (!("result" in dispatched))
      throw new Error(`${operationId} is not a ${kind}`);
    const result = settled<ActionValue>(dispatched.result);
    return spec.project ? spec.project(result, member) : result;
  };

  if (spec.batch) {
    const batch = spec.batch;
    const input = batchInputSchema({
      key: "items",
      itemInput: published,
      maxItems: batch.maxItems,
      resultDetail: batch.resultDetail,
      uniqueIds: batch.uniqueIds,
    });
    const parsedBatch = z.object({
      items: z.array(published),
      resultDetail: z.enum(["summary", "full"]),
    });
    return {
      name: toolAction,
      kind,
      spec,
      keepsRunExecution: false,
      input,
      prepareInput: (args) => args,
      output: batchOutputSchema(memberOutput),
      parsesOutput: false,
      composite: true,
      telemetryEntities: (value) =>
        distinctEntities(
          (batchItemsOf(value) ?? []).map(
            (item) =>
              spec.telemetryEntity?.(item) ??
              entityOf.safeParse(item).data?.entity,
          ),
        ),
      invoke: (value, call, name, execution, raw) => {
        const parsed = parsedBatch.parse(value);
        const rawItems = batchItems.parse(raw).items;
        return runMcpBatch(
          {
            name,
            key: "items",
            itemInput: published,
            itemOutput: memberOutput,
            reference: batch.reference,
            mutation: kind === "mutation",
            run: (_item, principal, _detail, index) =>
              runMember(rawItems[index], { ...call, principal }),
            // Attachments share one set-based write; the runner owns which
            // items it can take and falls back per index for the rest.
            ...(name === "image.attach_file" &&
              kind === "mutation" && {
                runMany: async (items, context) =>
                  (await loadMcpAttachFileBatch())(items, {
                    ...context,
                    headers: call.headers,
                    runOperation: async <T>(
                      run: (
                        context: AuthenticatedOperationContext,
                      ) => Promise<T>,
                    ) =>
                      settled(
                        await (
                          call.runtime.executeOperation ?? executeOperation
                        )({
                          operation: { id: name, kind },
                          type: kind,
                          input: { items },
                          inputSchema: z.unknown(),
                          outputSchema: z.unknown(),
                          request: {
                            principal: context.principal,
                            headers: call.headers ?? new Headers(),
                            signal: call.signal,
                            modelBacked: spec.modelBacked,
                          },
                          external: true,
                          run,
                        }),
                      ) as T,
                  }),
              }),
          },
          {
            items: parsed.items,
            resultDetail: parsed.resultDetail,
            execution,
          },
          call.principal,
        );
      },
    };
  }

  const paged =
    kind === "query"
      ? pagedRead(toolAction, object, memberOutput, spec.page)
      : null;
  const lists = oneOrManyLists(kind, paged?.input ?? object);
  const readInput = strictSchema(toolAction, lists.schema);
  const publishedInput = publishMemberAction(readInput);
  return {
    name: toolAction,
    kind,
    spec,
    publishedInput,
    keepsRunExecution:
      readInput instanceof z.ZodObject && "_runExecution" in readInput.shape,
    input: readInput,
    prepareInput: (args) => {
      const listed = lists.normalize(args);
      if (publishedInput === readInput) return listed;
      const { operationAction, ...member } = listed;
      return { ...member, action: operationAction };
    },
    output: paged?.output ?? memberOutput,
    // A projection or paged envelope changes the member's shape after the runner's parse.
    parsesOutput: !spec.project && !paged,
    composite: false,
    ...(paged && {
      check: (input: ActionValue) =>
        paged.check(z.looseObject({}).parse(input)),
    }),
    telemetryEntities: (input) =>
      distinctEntities([
        spec.telemetryEntity?.(input) ?? entityOf.safeParse(input).data?.entity,
      ]),
    invoke: (input, call, _name, _execution, raw) =>
      paged
        ? paged.read(z.looseObject({}).parse(input), raw, (member) =>
            runMember(member, call),
          )
        : runMember(raw, call),
  };
}

const runExecutionJsonSchema = safeToJsonSchema(
  purchaseImportRunExecution,
  "input",
);

function actionJsonSchema(action: CompiledAction): JsonObject {
  return safeToJsonSchema(action.publishedInput ?? action.input, "input");
}

const shortName = (action: CompiledAction) => action.name.split(".")[1]!;

/**
 * The tool description: its purpose, then one line per action naming the
 * fields it requires. The fields come from the Zod tree, so publishing a
 * compact tool converts no action schema to JSON.
 */
function toolDescription(
  declaration: string,
  actions: readonly CompiledAction[],
): string {
  const lines = actions.map((action) => {
    const required = inputRequiredFields(action.publishedInput ?? action.input);
    const suffix =
      required.length > 0 ? ` Requires: ${required.join(", ")}.` : "";
    return `- ${shortName(action)}: ${action.spec.description}${suffix}`;
  });
  return `${declaration}\n\nCall with {action, input}. Use action \`describe\` with input.actions to inspect full action schemas. Actions:\n${lines.join("\n")}`;
}

/**
 * A compact tool publishes a static `{ action, input }` envelope; `describe`
 * converts the actions a caller names.
 */
function toolSchema(
  declaration: string,
  actions: readonly CompiledAction[],
): { description: string; inputJsonSchema: JsonObject } {
  const description = toolDescription(declaration, actions);
  const actionNames = actions.map(shortName);
  return {
    description,
    inputJsonSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [...actionNames, "describe"],
          description:
            "Which action to run, or describe to inspect action schemas.",
        },
        input: {
          type: "object",
          description:
            "Action-specific input. For describe, pass { actions: [actionName, ...], entity?, includeOutputSchema? }.",
          properties: {
            actions: {
              type: "array",
              items: { type: "string", enum: actionNames },
              minItems: 1,
            },
            entity: {
              type: "string",
              description:
                "Optional entity kind (e.g. 'recipe', 'product') to narrow entity-polymorphic schemas.",
            },
            includeOutputSchema: {
              type: "boolean",
              description:
                "Include full outputSchema per action (defaults to false).",
            },
          },
          additionalProperties: true,
        },
        _runExecution: runExecutionJsonSchema,
      },
      required: ["action", "input"],
      additionalProperties: false,
    },
  };
}

/**
 * One generated tool. `createMcpServer` runs per request and a call reaches
 * one tool, so registration reads only the tool's generated metadata: its
 * binding (the contracts and kernel verbs behind its actions) loads on the
 * first call, `describe` or `tools/list` that needs it (`load`), and the
 * action schemas, the published JSON Schema and the description each compile
 * once per isolate when first read.
 */
/** Batches can name any mix of entities; past this the whole action serves. */
const MAX_NARROWED_ACTIONS = 64;

class CompiledTool implements ToolListing {
  readonly name: string;
  readonly declaration: string;
  readonly annotations: ToolAnnotations;
  readonly uiResourceUri?: string;
  /** The SDK registration's `_meta`, shared so `tools/list` entries stay cached. */
  readonly meta?: {
    readonly ui: { readonly resourceUri: string };
    readonly "openai/outputTemplate": string;
  };
  readonly actionNames: readonly string[];
  #binding?: McpToolBindings[string];
  readonly #loadBinding: McpToolSource["load"];
  /** Loads by action, with "" for the whole tool. */
  readonly #loading = new Map<string, Promise<void>>();
  /** Actions whose contract is in `#binding`; "" once all of them are. */
  readonly #loaded = new Set<string>();
  /** By action name; a narrowed action adds the entities it was built for. */
  readonly #actions = new Map<string, CompiledAction>();
  #published?: {
    readonly description: string;
    readonly inputJsonSchema: JsonObject;
  };
  #output?: z.ZodType;

  constructor(
    name: string,
    source: McpToolSource,
    declaration: string,
    binding?: McpToolBindings[string],
  ) {
    this.name = name;
    this.#loadBinding = source.load;
    this.#binding = binding;
    if (binding) this.#loaded.add("");
    this.declaration = declaration;
    this.annotations = annotationsFor(source);
    this.actionNames = source.actionNames;
    if (source.uiResourceUri && this.actionNames.length !== 1)
      throw new Error(
        `MCP render tool ${name} must own one action and one UI resource`,
      );
    this.uiResourceUri = source.uiResourceUri;
    this.meta = this.uiResourceUri
      ? {
          ui: { resourceUri: this.uiResourceUri },
          "openai/outputTemplate": this.uiResourceUri,
        }
      : undefined;
  }

  /** Whether `action` can be compiled without loading its contract. */
  isLoaded(action: string): boolean {
    return this.#loaded.has("") || this.#loaded.has(action);
  }

  /**
   * Load what one action binds, or every action; a reader of `action` or
   * `actions` awaits it first. An unknown action loads nothing.
   */
  load(action = ""): Promise<void> {
    if (this.isLoaded(action)) return Promise.resolve();
    const loading =
      this.#loading.get(action) ??
      this.#loadBinding(action || undefined)
        .then((binding) => {
          this.#binding = binding;
          this.#loaded.add(action);
        })
        .finally(() => this.#loading.delete(action));
    this.#loading.set(action, loading);
    return loading;
  }

  /**
   * One action compiled for any call or, given the entities a call names, from
   * their schemas alone. A narrowed action accepts what the whole one does;
   * {@link parseActionInput} answers a refusal from the whole one.
   */
  action(
    name: string,
    entities?: readonly string[],
  ): CompiledAction | undefined {
    const loaded = this.#binding;
    if (!loaded)
      throw new Error(
        `MCP tool ${this.name} was used before its binding loaded`,
      );
    if (!this.actionNames.includes(name)) return undefined;
    const compiled = this.#actions.get(name);
    if (compiled) return compiled;
    const binding = loaded.actions[name]!;
    const narrow =
      entities?.length &&
      this.#actions.size < MAX_NARROWED_ACTIONS &&
      "kernel" in binding
        ? binding.kernel.narrow?.(entities)
        : undefined;
    const key = narrow ? `${name} ${entities!.join(" ")}` : name;
    const known = this.#actions.get(key);
    if (known) return known;
    const action = compileAction(`${this.name}.${name}`, binding, narrow);
    this.#actions.set(key, action);
    return action;
  }

  /** Every action, compiled: what a listing or the whole output reads. */
  get actions(): readonly CompiledAction[] {
    return this.actionNames.map((name) => this.action(name)!);
  }

  /**
   * A compact tool's description and envelope read only the Zod trees, so a
   * cold `tools/list` converts nothing; `describe` converts the actions it
   * names.
   */
  #publish() {
    this.#published ??= toolSchema(this.declaration, this.actions);
    return this.#published;
  }

  /** The full published input of one action, for `describe`. */
  actionInputJson(name: string): JsonObject | undefined {
    const action = this.action(name);
    return action ? actionJsonSchema(action) : undefined;
  }

  get description(): string {
    return this.#publish().description;
  }

  get inputJsonSchema(): JsonObject {
    return this.#publish().inputJsonSchema;
  }

  get output(): z.ZodType {
    if (this.#output) return this.#output;
    const outputs = [...new Set(this.actions.map((action) => action.output))];
    this.#output = z.union([
      describeToolOutputSchema,
      // SAFETY: generated tools always have at least one action output.
      ...(outputs as [z.ZodType, ...z.ZodType[]]),
    ]);
    return this.#output;
  }
}

type ToolDescriptions = Readonly<Record<string, { description: string }>>;

const compiledTools = new WeakMap<
  McpToolBindings | McpToolSources,
  WeakMap<ToolDescriptions, CompiledTool[]>
>();

const isBound = (
  tool: McpToolBindings[string] | McpToolSource,
): tool is McpToolBindings[string] => "actions" in tool;

/** An already bound tool's metadata, as the generated sources carry it. */
function boundSource(binding: McpToolBindings[string]): McpToolSource {
  const uiResources = [
    ...new Set(
      Object.values(binding.actions).flatMap(({ spec }) =>
        spec.uiResourceUri ? [spec.uiResourceUri] : [],
      ),
    ),
  ];
  if (uiResources.length > 1)
    throw new Error("An MCP render tool must own one UI resource");
  return {
    readOnly: binding.readOnly,
    destructive: binding.destructive,
    openWorld: binding.openWorld,
    actionNames: Object.keys(binding.actions),
    ...(uiResources[0] ? { uiResourceUri: uiResources[0] } : {}),
    load: () => Promise.resolve(binding),
  };
}

/**
 * Bound registries (tests, the catalog snapshot) compile in place; the
 * Worker's generated sources load each tool's binding on use.
 */
function compileTools(
  bindings: McpToolBindings | McpToolSources,
  descriptions: ToolDescriptions,
): CompiledTool[] {
  let byDescription = compiledTools.get(bindings);
  if (!byDescription) {
    byDescription = new WeakMap();
    compiledTools.set(bindings, byDescription);
  }
  const cached = byDescription.get(descriptions);
  if (cached) return cached;
  const tools = Object.entries(bindings).map(([name, tool]) => {
    const declaration = descriptions[name]?.description ?? name;
    return isBound(tool)
      ? new CompiledTool(name, boundSource(tool), declaration, tool)
      : new CompiledTool(name, tool, declaration);
  });
  byDescription.set(descriptions, tools);
  return tools;
}

/**
 * Whether the purchase agent's own writer governs its run protocol (replay,
 * target checks, per-item operation ids) so the adapter must not wrap the
 * call in the generic approval flow.
 */
const selfGoverned = (action: CompiledAction) =>
  action.composite || purchaseAgentSelfGoverned(action.name);

type ToolCall =
  | {
      kind: "describe";
      request: () => {
        actions: readonly string[];
        entity?: string;
        includeOutputSchema?: boolean;
      };
    }
  | {
      kind: "action";
      action: CompiledAction;
      /** The fields parsed from `input` plus the run envelope. */
      args: () => ToolArguments;
    };

const actionName = z.object({ action: z.string() });
/** A compact call: `action`, its `input` fields and the run envelope, nothing flat. */
const compactCall = z.strictObject({
  action: z.string(),
  input: z
    .looseObject(
      {},
      { error: () => "input must be an object of the action's fields" },
    )
    .optional(),
  _runExecution: z.unknown().optional(),
});

const nestedInput = z
  .object({ input: z.looseObject({}) })
  .transform(({ input }) => input);

/** The entities a call's input or its batch items name, before any parse. */
const namedEntities = (input: ActionValue): readonly string[] =>
  distinctEntities(
    [input, ...(batchItemsOf(input) ?? [])].map(
      (item) => entityOf.safeParse(item).data?.entity,
    ),
  ).toSorted();

/**
 * Parse one call's arguments. A narrowed action refuses with fewer
 * alternatives than the tool publishes, so the whole action states a refusal.
 */
function parseActionInput(
  tool: CompiledTool,
  action: CompiledAction,
  args: ToolArguments,
): { raw: ToolArguments; input: ActionValue } {
  const raw = action.prepareInput(args);
  const parsed = action.input.safeParse(raw);
  if (parsed.success) return { raw, input: parsed.data };
  const whole = tool.action(shortName(action))!;
  if (whole === action) throw parsed.error;
  const wholeRaw = whole.prepareInput(args);
  return { raw: wholeRaw, input: whole.input.parse(wholeRaw) };
}

/** An input refusal at `path`, rendered as `INVALID_INPUT` with the shared envelope. */
const inputRefusal = (path: string[], message: string): z.ZodError =>
  // A parse-produced ZodError: a constructed one is not an `Error`, so it
  // would not be classified as an input refusal.
  z
    .unknown()
    .superRefine((_, ctx) => ctx.addIssue({ code: "custom", path, message }))
    .safeParse(undefined).error!;

/**
 * The one reading of a tool call. Every generated tool (including `entity_read`,
 * `entity`, `entity_graph_read`, and `field_explanation`) nests the action's
 * fields under `input` (`describe` included).
 */
function toolCall(tool: CompiledTool, params: ToolArguments): ToolCall {
  const name = actionName.safeParse(params).data?.action;
  if (name === "describe")
    return {
      kind: "describe",
      request: () => describeInputSchema.parse(compactCall.parse(params).input),
    };
  const action =
    name === undefined
      ? undefined
      : tool.action(name, namedEntities(nestedInput.safeParse(params).data));
  if (!action)
    throw inputRefusal(
      ["action"],
      `${tool.name} needs an \`action\`: one of ${tool.actionNames.join(", ")}, describe.`,
    );
  return {
    kind: "action",
    action,
    args: () => {
      const { input, _runExecution } = compactCall.parse(params);
      return {
        ...input,
        ...(_runExecution === undefined ? {} : { _runExecution }),
      };
    },
  };
}

/** `describe`'s answer; an unknown action name is an input refusal. */
function describeCall(
  tool: CompiledTool,
  request: {
    actions: readonly string[];
    entity?: string;
    includeOutputSchema?: boolean;
  },
  sibling: CompiledTool | undefined,
) {
  try {
    return describeToolOutputSchema.parse(
      describeMcpActions(tool, request.actions, sibling, {
        entity: request.entity,
        includeOutputSchema: request.includeOutputSchema,
      }),
    );
  } catch (error) {
    if (error instanceof z.ZodError || !(error instanceof Error)) throw error;
    throw inputRefusal(["input", "actions"], error.message);
  }
}

/**
 * The tool arguments an action parses: everything but `action`, and the
 * `_runExecution` envelope only when the action's writer reads it from its
 * own input (the purchase-import and photo-run writers); otherwise the
 * adapter keeps it for the approval protocol.
 */
function actionArguments(
  action: CompiledAction,
  params: ToolArguments,
  signedGeneration: string | undefined,
): ToolArguments {
  const { _runExecution, ...args } = params;
  if (!action.keepsRunExecution || _runExecution === undefined) return args;
  // Only the run-bound delegation's signature names a coordinator
  // generation; a caller-written value is never trusted.
  const { generation: _claimed, ...envelope } = z
    .looseObject({ generation: z.unknown().optional() })
    .parse(_runExecution);
  return {
    ...args,
    _runExecution: signedGeneration
      ? { ...envelope, generation: signedGeneration }
      : envelope,
  };
}

/** Every action parses its own arguments; the SDK sees one loose bag. */
const registeredInput = z.looseObject({
  action: z.string(),
  input: z.looseObject({}).optional(),
});

/**
 * The SDK's normalizer returns undefined for a non-object output schema and
 * its validator then crashes while parsing structured content (the regression
 * that took out union-returning `list_problems`). Every action's result is
 * parsed with its exact schema before it is returned, and `tools/list`
 * publishes the declared output, so the SDK only needs an open object.
 */
const registeredOutput = z.looseObject({});

export function registerMcpTools(
  server: McpServer,
  bindings: McpToolBindings | McpToolSources,
  descriptions: Readonly<Record<string, { description: string }>>,
  runtime: McpToolRegistrationRuntime = {},
): void {
  const tools = compileTools(bindings, descriptions);
  for (const tool of tools) {
    const siblingName = tool.name.endsWith("_read")
      ? tool.name.slice(0, -"_read".length)
      : `${tool.name}_read`;
    registerCompiledTool(
      server,
      tool,
      runtime,
      tools.find((candidate) => candidate.name === siblingName),
    );
  }
}

function registerCompiledTool(
  server: McpServer,
  tool: CompiledTool,
  runtime: McpToolRegistrationRuntime,
  sibling?: CompiledTool,
): void {
  remember(toolActionNames, server, tool.name, new Set(tool.actionNames));
  remember(toolEntityExtractors, server, tool.name, (params) => {
    // A call that failed to load its binding acted on nothing.
    if (!tool.isLoaded(actionName.safeParse(params).data?.action ?? ""))
      return [];
    const call = toolCall(tool, params);
    if (call.kind !== "action") return [];
    const { action } = call;
    return action.telemetryEntities(
      parseActionInput(
        tool,
        action,
        actionArguments(action, call.args(), undefined),
      ).input,
    );
  });
  declareToolListing(server, tool.name, tool);

  const registeredCallback = toolHandler(tool, runtime, sibling);
  // The description and schemas `tools/list` publishes come from the
  // declared listing, so registering a tool compiles nothing.
  server.registerTool(
    tool.name,
    {
      title: formatToolTitle(tool.name),
      inputSchema: registeredInput,
      outputSchema: registeredOutput,
      annotations: tool.annotations,
      ...(tool.meta ? { _meta: tool.meta } : {}),
    },
    // SAFETY: the SDK's conditional ToolCallback type does not reduce for a
    // loose object. This callback accepts that argument bag, parses each
    // action's own schema, preserves ToolExtra, and returns a CallToolResult
    // in every branch.
    registeredCallback as ToolCallback<typeof registeredInput>,
  );
}

function handoffTask(
  extra: ToolExtra | undefined,
  actionName: string,
  value: unknown,
) {
  // SEP-2663 Tasks: when a direct member starts a background Run with the
  // tasks extension declared, return a durable task handle backed by the Run.
  if (
    TASK_HANDOFF_ACTIONS.has(actionName) &&
    extra &&
    declaresTasksExtension(extra)
  ) {
    const startedRunId = z.object({ runId: z.string().min(1) }).safeParse(value)
      .data?.runId;
    if (startedRunId) {
      return cubbyTasksExtension.create(extra, {
        context: { runId: startedRunId },
      });
    }
  }
  return undefined;
}

function refusesExternalRead(
  caller: ToolExtra | LocalRepair,
  tool: CompiledTool,
  action: CompiledAction,
) {
  return (
    action.spec.openWorld &&
    !(
      !("mcpReq" in caller) &&
      caller.principal.delegation?.scope === "purchase_repair" &&
      tool.name === "run_read" &&
      [PURCHASE_REPAIR_SHOP_ACTION, INVESTIGATION_MAIL_SEARCH].some(
        (name) => name === shortName(action),
      )
    )
  );
}
type LocalRepair = {
  principal: Principal;
  signal: AbortSignal;
  authorizeReceipt?: (db: Principal["context"]["db"]) => Promise<void>;
};

function actionSuccess(
  tool: CompiledTool,
  action: CompiledAction,
  value: unknown,
  delegated: boolean,
): CallToolResult {
  if (
    tool.name === "run_read" &&
    shortName(action) === PURCHASE_REPAIR_IMAGE_ACTION
  ) {
    const parsed = repairImageResult.parse(value);
    return {
      structuredContent: parsed,
      content: [
        { type: "text", text: repairImageText(parsed) },
        ...(!delegated
          ? parsed.stagedPhotos.map(({ dataBase64, mimeType }) => ({
              type: "image" as const,
              data: dataBase64,
              mimeType,
            }))
          : []),
      ],
    };
  }
  return structuredSuccess(
    value,
    action.parsesOutput ? undefined : action.output,
    tool.uiResourceUri ? uiToolTextFallback : undefined,
    (parsed) => resourceLinksForAction(action.name, parsed),
  );
}

function toolHandler(
  tool: CompiledTool,
  runtime: McpToolRegistrationRuntime,
  sibling?: CompiledTool,
) {
  const callback = async (
    params: ToolArguments,
    caller: ToolExtra | LocalRepair,
  ): Promise<CallToolResult | InputRequiredResult> =>
    withErrorReporting(async () => {
      const startedAt = performance.now();
      let stage: OperationStage = "input";
      let entity: string | undefined;
      let operationName = tool.name;
      let mutation = false;
      const answer = <T>(error: T) => {
        const detail = describeToolError(
          error,
          { operation: operationName, authenticated: true, entity },
          stage,
        );
        return renderToolError(
          detail,
          overran(detail)
            ? deadlineSuffix(
                mutation,
                Math.round(performance.now() - startedAt),
              )
            : stage === "input" && detail.reason === "INVALID_INPUT"
              ? () => inputNext(tool, operationName)
              : undefined,
        );
      };
      try {
        const named = actionName.safeParse(params).data?.action;
        await tool.load(named === "describe" ? undefined : named);
        const parsed = toolCall(tool, params);
        if (parsed.kind === "describe") {
          operationName = `${tool.name}.describe`;
          return structuredSuccess(
            describeCall(tool, parsed.request(), sibling),
            undefined,
          );
        }
        const { action } = parsed;
        operationName = action.name;
        mutation = action.kind === "mutation";
        const extra = "mcpReq" in caller ? caller : undefined;
        const principal =
          "mcpReq" in caller ? principalFromExtra(caller) : caller.principal;
        const { delegation } = principal;
        let execution = purchaseImportRunExecution
          .optional()
          .parse(params._runExecution);
        if (
          delegation?.scope === "purchase_repair" &&
          (execution?.runId !== delegation.runId ||
            !delegation.generation ||
            execution.generation !== delegation.generation)
        )
          throw createAppError(
            "RUN_CONTROL_REFUSED",
            "This call requires this private repair Run's current dispatch.",
          );
        const { raw, input } = parseActionInput(
          tool,
          action,
          actionArguments(action, parsed.args(), delegation?.generation),
        );
        action.check?.(input);
        entity = action.telemetryEntities(input)[0];
        stage = "context";
        if (delegation) {
          const { assertPiControl } = await loadMcpPiControlHooks();
          assertPiControl(action.name, raw);
          if (!mutation && refusesExternalRead(caller, tool, action))
            throw new Error(
              "This call requires external access through a member session.",
            );
          if (!mutation && action.spec.modelBacked) {
            const [owner] = await getDb(principal.context.db)
              .select({ id: runTable.id })
              .from(runTable)
              .where(eq(runTable.id, runEntityId.parse(delegation.runId)))
              .limit(1);
            if (!owner)
              throw new Error(
                "This model-backed read requires a member session.",
              );
          }
        }
        // A member Pi session's call is held to its server-side risk class
        // before any writer runs (ADR 0031, `member-pi-gate.ts`).
        const piBinding = memberPiBindingOf(principal);
        let piGate: MemberPiGateOutcome = { kind: "run" };
        if (piBinding) {
          piGate = await gateMemberPiCall(piBinding, {
            name: action.name,
            kind: action.kind,
            declared: declaredPiRisk.safeParse(action.spec.op).data?.piRisk,
            openWorld: action.spec.openWorld === true,
            destructive: action.spec.destructive === true,
            // The caller's published arguments, so an approved card replays
            // exactly the call the Pi made.
            args: actionArguments(action, parsed.args(), undefined),
          });
          if (piGate.kind === "staged")
            return structuredSuccess(stagedAnswer(piGate.change), undefined);
        }
        const checkScope = async (
          db: Principal["context"]["db"],
          item?: { action: string; args: ToolArguments },
        ) => {
          if (delegation && mutation) {
            if (!("mcpReq" in caller)) await caller.authorizeReceipt?.(db);
            return assertPiWriteScope(
              db,
              delegation,
              item?.action ?? action.name,
              item?.args ?? raw,
              execution && scriptOperationScope(execution.operationId),
            );
          }
        };
        const governed = selfGoverned(action);
        // A self-governed writer that reads the envelope must name the
        // delegated Run; one without it (mail.*) is bound by the actor's
        // delegated runId instead.
        if (delegation && mutation && governed && action.keepsRunExecution) {
          if (!execution) {
            stage = "input";
            execution = requiredRunExecutionSchema.parse(params, {
              error: () =>
                "Purchase-agent writes require the run execution envelope",
            })._runExecution;
          }
          const [delegatedRun] = await getDb(principal.context.db)
            .select({ id: runTable.id })
            .from(runTable)
            .where(eq(runTable.id, runEntityId.parse(delegation.runId)))
            .limit(1);
          if (delegatedRun?.id !== execution.runId)
            throw createAppError(
              "RUN_CONTROL_REFUSED",
              "_runExecution.runId must be the id of the Run this agent was delegated; name it as runId, never as run.",
            );
        }
        stage = "run";
        // Capability-gated SEP-2322 MRTR Form Elicitation on destructive
        // `entity.delete` calls for interactive member sessions.
        if (extra && !delegation && action.name === "entity.delete") {
          const deleteTarget = z
            .object({
              entity: z.string().min(1),
              ids: z.array(z.string().min(1)).min(1),
            })
            .safeParse(input).data;
          if (deleteTarget) {
            const canonicalIds = [...new Set(deleteTarget.ids)].toSorted();
            const idList = canonicalIds.join(", ");
            const confirmation = await checkDestructiveConfirmation(extra, {
              operation: action.name,
              target: `${deleteTarget.entity}:${canonicalIds.join(",")}`,
              message: `Confirm permanent deletion of ${deleteTarget.entity} ${idList}?`,
            });
            if (confirmation.status === "elicit") {
              return confirmation.result;
            }
            if (confirmation.status === "cancelled") {
              return renderToolError({
                code: "CONFLICT",
                reason: "ELICITATION_CANCELLED",
                message: `Deletion of ${deleteTarget.entity} ${idList} was cancelled by the member.`,
              });
            }
          }
        }
        const call: ActionCall = {
          principal,
          headers: errorReportingHeaders(),
          signal: "mcpReq" in caller ? caller.mcpReq.signal : caller.signal,
          runtime,
        };
        // A delegated write the writer does not govern runs in one
        // transaction with its approval and replay record.
        const delegatedReceipt = delegation && mutation && !governed;
        const invoke = (unit: ActionCall) => {
          if (!delegatedReceipt) {
            const run = () =>
              action.invoke(input, unit, action.name, execution, raw);
            if (!delegation || !mutation) return run();
            // The domain writer rechecks after replay and immediately before publication.
            return withPiWriteScope(checkScope, run);
          }
          if (!execution) {
            stage = "input";
            execution = requiredRunExecutionSchema.parse(params, {
              error: () =>
                "Purchase-agent writes require the run execution envelope",
            })._runExecution;
          }
          return executePurchaseAgentMutation({
            principal: unit.principal,
            delegation,
            toolName: action.name,
            args: input,
            execution,
            authorizeBeforePrepare: async () => {
              await checkScope(unit.principal.context.db);
            },
            run: async (inTransaction) => {
              const publication = await checkScope(inTransaction.context.db);
              return withPiPublicationCheck(publication, () =>
                action.invoke(
                  input,
                  { ...unit, principal: inTransaction },
                  action.name,
                  execution,
                  raw,
                ),
              );
            },
          });
        };
        // One call is budgeted by the runner. A composite spends one budget
        // around all of its inner calls: none of them may answer a deadline
        // from inside a delegated transaction.
        const outcome =
          action.composite || delegatedReceipt
            ? await withinCompositeBudget<
                { ok: true; value: ActionValue } | { ok: false; error: Error }
              >({
                principal,
                name: action.name,
                kind: action.kind,
                modelBacked: action.spec.modelBacked,
                signal: call.signal,
                recordWrite: runtime.recordDatabaseWrite,
                work: async (unbudgeted, signal) => ({
                  ok: true,
                  value: await invoke({
                    ...call,
                    principal: unbudgeted,
                    signal,
                  }),
                }),
                expired: (error) => ({ ok: false, error }),
              })
            : {
                ok: true as const,
                value: await (piGate.kind === "auto"
                  ? piGate.around(() => invoke(call))
                  : invoke(call)),
              };
        if (!outcome.ok) return answer(outcome.error);
        stage = "output";
        const task =
          !delegation && handoffTask(extra, action.name, outcome.value);
        if (task) return await task;
        return actionSuccess(tool, action, outcome.value, Boolean(delegation));
      } catch (error) {
        if (error instanceof ProtocolError) {
          throw error;
        }
        return answer(
          (mutation && stage === "run"
            ? translateDatabaseWriteFailure(error)
            : null) ?? error,
        );
      }
    });

  return (params: ToolArguments, extra: ToolExtra | LocalRepair) =>
    withDatabaseWriteOutcome(() => callback(params, extra));
}

export function invokePrivateRepair(
  tool: CompiledTool,
  args: unknown,
  caller: LocalRepair,
) {
  if (
    caller.principal.delegation?.scope !== "purchase_repair" ||
    (tool.name !== PURCHASE_REPAIR_READ_TOOL &&
      tool.name !== PURCHASE_REPAIR_WRITE_TOOL)
  )
    throw new Error("Expected private repair delegation");
  return toolHandler(tool, {})(registeredInput.parse(args), caller);
}

/** Use the normal action runner with the host's Mail delegation. */
export function invokeReceiptImport(
  tool: CompiledTool,
  args: unknown,
  caller: LocalRepair,
) {
  if (!caller.authorizeReceipt || !caller.principal.delegation)
    throw new Error("Expected a bound receipt claim");
  return toolHandler(tool, {})(registeredInput.parse(args), caller);
}

/** The registered household actions with their generated schemas. */
export function compiledMcpTools(
  bindings: McpToolBindings | McpToolSources,
  descriptions: Readonly<Record<string, { description: string }>>,
): readonly CompiledTool[] {
  return compileTools(bindings, descriptions);
}

export type { CompiledTool };
