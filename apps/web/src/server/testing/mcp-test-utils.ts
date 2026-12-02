import { buildActorContext } from "@cubby/schemas/context";
import { userId } from "@cubby/schemas/identifiers";
import type {
  McpTelemetryIdentity,
  McpToolCallTelemetry,
} from "@cubby/schemas/telemetry";
import { Client } from "@modelcontextprotocol/client";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { fromAny } from "@total-typescript/shoehorn";
import {
  mcpFixtureRoot,
  withMcpRequestDatabase,
} from "tooling/mcp-request-database";
import { z } from "zod";

import { mutation, query } from "~/contracts/define";
import { isKernelActionRef, type McpActionSpec } from "~/contracts/mcp-define";
import { operationWireValueSchema } from "~/lib/operation-result";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import {
  type DeadlineBudget,
  MCP_TOOL_DEADLINE_MS,
  type Principal,
  type RunDelegation,
  principalWithContext,
} from "~/server/http/authenticate";
import type { AuthenticatedRequestContext } from "~/server/http/request-context";
import {
  createKernelMcpActions,
  type McpEntityExecutor,
} from "~/server/mcp/kernel-actions";
import { MCP_TOOL_BINDINGS } from "~/server/mcp/tool-bindings";
import { observeOperation } from "~/server/observability/observed-request";
import type { OperationHandler } from "~/server/operation-runtime/operation-handlers.server";
import { createOperationExecutor } from "~/server/operation-runtime/operation.server";

import {
  type McpToolBindings,
  type McpToolRegistrationRuntime,
  registerMcpTools,
  type ToolArguments,
} from "../mcp/tools/tool-registration";

type McpRequestContext = AuthenticatedRequestContext;

/**
 * The production tool bindings with the entity-kernel verbs rebuilt over
 * `execute`, for boundary tests over synthetic kernel results.
 */
export function bindingsWithKernelExecutor(
  execute: McpEntityExecutor,
): McpToolBindings {
  const kernel = createKernelMcpActions(execute);
  return Object.fromEntries(
    Object.entries(MCP_TOOL_BINDINGS).map(([name, tool]) => [
      name,
      {
        ...tool,
        actions: Object.fromEntries(
          Object.entries(tool.actions).map(
            ([action, binding]: [
              string,
              McpToolBindings[string]["actions"][string],
            ]) => {
              const op = binding.spec.op;
              return [
                action,
                "kernel" in binding && isKernelActionRef(op)
                  ? { ...binding, kernel: kernel[op.kernel] }
                  : binding,
              ];
            },
          ),
        ),
      },
    ]),
  );
}

/**
 * A registration runtime whose runner reports its calendar and freshness side
 * effects to the given spies (absent spies discard them).
 */
export function observedMcpRuntime(spies: {
  markCalendarDirty?: (reason: string) => void;
  recordDatabaseWrite?: (operation: string) => Promise<void>;
}): McpToolRegistrationRuntime {
  const recordDatabaseWrite =
    spies.recordDatabaseWrite ?? (async () => undefined);
  return {
    executeOperation: createOperationExecutor({
      observe: observeOperation,
      markCalendarDirty: (reason) => spies.markCalendarDirty?.(reason),
      recordDatabaseWrite,
    }),
    recordDatabaseWrite,
  };
}

/**
 * Register one single-action tool backed by an ad hoc handler, for tests of
 * the shared adapter (errors, deadlines, batches, bookkeeping). The action is
 * `run`; call it as `{ action: "run", ...input }`. The handler runs through
 * `runtime.executeOperation` (default: the shared runner with isolated
 * side-effect observers) as the ad hoc
 * operation `${name}.run`, the way a generated handler runs its operation.
 */
export function registerTestTool<
  Input extends z.ZodType,
  Output extends z.ZodType,
>(
  server: McpServer,
  config: {
    name: string;
    kind: "query" | "mutation";
    input: Input;
    output: Output;
    run: (
      context: McpRequestContext & { signal: AbortSignal },
      input: z.output<Input>,
    ) => Promise<z.input<Output>>;
    spec?: Partial<Omit<McpActionSpec, "op">>;
  },
  runtime?: McpToolRegistrationRuntime,
): void {
  const member =
    config.kind === "query"
      ? query({ input: config.input, output: config.output })
      : mutation({ input: config.input, output: config.output });
  const defaultRuntime = observedMcpRuntime({
    recordDatabaseWrite: runtime?.recordDatabaseWrite,
  });
  const run = runtime?.executeOperation ?? defaultRuntime.executeOperation!;
  const handler: OperationHandler<z.output<Output>> = (options) => {
    // Ad hoc writes still exercise the runner's after-commit path. Supply a
    // harmless test database handle when the tool test intentionally omitted
    // request context; real database tests keep their provided handle.
    const principal = options.request.principal;
    const request =
      principal.context.db === null
        ? {
            ...options.request,
            principal: principalWithContext(principal, {
              ...principal.context,
              db: fromAny({}),
            }),
          }
        : options.request;
    return run({
      operation: { id: `${config.name}.run`, kind: config.kind },
      type: config.kind,
      input: options.data,
      inputSchema: config.input,
      outputSchema: config.output,
      request,
      run: (context, input, signal) =>
        config.run({ ...context, signal }, input),
    });
  };
  const bindings: McpToolBindings = {
    [config.name]: {
      readOnly: config.kind === "query",
      destructive: false,
      openWorld: false,
      actions: {
        run: {
          kind: config.kind,
          spec: { op: member, description: "Test action.", ...config.spec },
          // SAFETY: a test operation id is not in the generated registry; the
          // loader below is the only one that resolves it.
          operation: fromAny("test.run"),
        },
      },
    },
  };
  registerMcpTools(
    server,
    bindings,
    { [config.name]: { description: "Test tool." } },
    {
      ...runtime,
      executeOperation: run,
      // The test id is not in the registry, so it bypasses dispatch's
      // resolver and runs the handler directly.
      dispatchOperation: async (principal, call) => {
        const result = await handler({
          data: call.input,
          request: {
            principal,
            headers: call.headers,
            signal: call.signal,
            modelBacked: call.modelBacked,
          },
        });
        return {
          result: result.ok
            ? {
                ...result,
                data: operationWireValueSchema.parse(result.data),
              }
            : result,
        };
      },
    },
  );
}

/** Only the members a tool under test reads; absent handles stay null. */
export type McpTestRequestContext = {
  [Key in keyof McpRequestContext]?: McpRequestContext[Key] | null;
};

type McpTestEntityKernelContext = {
  [Key in keyof EntityKernelContext]: EntityKernelContext[Key] | null;
};

interface ToolCallExtra {
  entityKernel?: McpTestEntityKernelContext;
  /** The delegation a trusted purchase agent's token carries. */
  purchaseAgent?: RunDelegation;
  /** Default: the production MCP budget. */
  budget?: DeadlineBudget | null;
  telemetry?: {
    identity: McpTelemetryIdentity;
    emit: (event: McpToolCallTelemetry) => Promise<void>;
  };
}

/**
 * A kernel context doubles as the request context for tests: contract-member
 * actions read `db`/`actorContext`/clients from the request context, kernel
 * verbs from the entity-kernel one, and a test drives both from one database.
 */
export function kernelRequestContext(
  kernel: EntityKernelContext,
): McpTestRequestContext {
  // SAFETY: every member an action handler reads in tests (`db`,
  // `actorContext`, the USDA/UPC clients, `services.recipeCosting`) is present
  // on the kernel context; absent request-only members stay undefined.
  return kernel as McpTestRequestContext;
}

const TEST_USER = userId.parse("mcp-test-user");

/**
 * The principal `authenticate(request, MCP_AUTH)` would mint for this
 * context: the entity-kernel and request contexts merged, with a synthetic
 * actor and auth when the test supplies none.
 */
export function mcpTestPrincipal(
  requestContext: McpTestRequestContext,
  extra: ToolCallExtra = {},
): Principal {
  const merged = { ...extra.entityKernel, ...requestContext };
  const actorContext =
    merged.actorContext ??
    buildActorContext(TEST_USER, "mcp", {
      runId: fromAny(extra.purchaseAgent?.runId ?? null),
    });
  return {
    channel: "mcp",
    credential: "mcp-token",
    // SAFETY: a test supplies only the members the tool under test reads.
    context: fromAny({
      // A pool-bound stand-in: the runner's after-commit work runs at once.
      db: {},
      auth: { userId: actorContext.userId, sessionId: null },
      headers: new Headers(),
      requestOrigin: "mcp",
      ...merged,
      ...(merged.db ? { db: mcpFixtureRoot(merged.db) } : {}),
      actorContext,
    }),
    client: null,
    delegation: extra.purchaseAgent ?? null,
    budget:
      extra.budget === undefined ? { ms: MCP_TOOL_DEADLINE_MS } : extra.budget,
    session: null,
    responseHeaders: new Headers(),
  };
}

/**
 * Run client requests through the production transport with a test-supplied
 * context; the transports stay open until `request` settles.
 */
export async function withTestClient<T>(
  server: McpServer,
  requestContext: McpTestRequestContext,
  extra: ToolCallExtra,
  request: (client: Client) => Promise<T>,
): Promise<T> {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1.0.0" });

  const send = clientTransport.send.bind(clientTransport);
  clientTransport.send = (message, options) =>
    send(message, {
      ...options,
      authInfo: {
        token: "",
        clientId: "test",
        scopes: [],
        extra: {
          principal: mcpTestPrincipal(requestContext, extra),
          telemetry: extra.telemetry,
        },
      },
    });

  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  try {
    return await withMcpRequestDatabase(
      requestContext.db ?? extra.entityKernel?.db,
      () => request(client),
    );
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
}

const outputValidator = new AjvJsonSchemaValidator();
const readOutputValidators = new Map<
  string,
  ReturnType<typeof outputValidator.getValidator>
>();
let readOutputSchemas:
  | Promise<
      ReadonlyMap<string, Parameters<typeof outputValidator.getValidator>[0]>
    >
  | undefined;

async function readOutputValidator(toolName: string) {
  const cached = readOutputValidators.get(toolName);
  if (cached) return cached;
  readOutputSchemas ??= import("~/server/mcp/server").then(
    async ({ listMcpToolCatalog }) => {
      const { tools } = await listMcpToolCatalog();
      return new Map(
        tools.flatMap((tool) =>
          tool.outputSchema &&
          (tool.name.endsWith("_read") || tool.annotations?.readOnlyHint)
            ? [[tool.name, tool.outputSchema] as const]
            : [],
        ),
      );
    },
  );
  const schema = (await readOutputSchemas).get(toolName);
  if (!schema) return undefined;
  const validate = outputValidator.getValidator(schema);
  readOutputValidators.set(toolName, validate);
  return validate;
}

/** Calls a tool through the production transport and checks successful read output. */
export async function callMcpTool(
  server: McpServer,
  toolName: string,
  args: ToolArguments,
  requestContext: McpTestRequestContext = {},
  extra: ToolCallExtra = {},
) {
  const result = await withTestClient(server, requestContext, extra, (client) =>
    client.callTool({ name: toolName, arguments: args }),
  );
  if (!result.isError && Object.hasOwn(MCP_TOOL_BINDINGS, toolName)) {
    const validate = await readOutputValidator(toolName);
    // In-memory transport retains Dates; an HTTP MCP client validates JSON.
    const content = result.structuredContent;
    const validation = validate?.(
      content === undefined
        ? undefined
        : z.json().parse(JSON.parse(JSON.stringify(content))),
    );
    if (validation && !validation.valid) {
      throw new Error(
        `${toolName} rejected by its advertised output schema: ${validation.errorMessage}`,
      );
    }
  }
  return result;
}

/** `tools/list` as a caller with this context sees it (a purchase agent's is narrowed). */
export async function listMcpTools(
  server: McpServer,
  requestContext: McpTestRequestContext = {},
  extra: ToolCallExtra = {},
) {
  return withTestClient(server, requestContext, extra, (client) =>
    client.listTools(),
  );
}
