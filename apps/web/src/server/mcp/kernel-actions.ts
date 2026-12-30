import { previewOperationSchema } from "@cubby/schemas/entity-integrity";
import {
  financialTransactionMergePreviewOut,
  mergeFinancialTransactionsInput,
} from "@cubby/schemas/financial-transaction";
import { productShortcode, vendorShortcode } from "@cubby/schemas/identifiers";
import {
  ingredientResolvableNamesInput,
  ingredientResolveOrCreateResultOut,
} from "@cubby/schemas/ingredient";
import { resolvePlantsInput, resolvePlantsOutput } from "@cubby/schemas/plant";
import {
  productResolveNamesInput,
  productResolveNamesOut,
} from "@cubby/schemas/product";
import { lazyEntries } from "@cubby/schemas/values/record";
import {
  mergeVendorsInput,
  vendorMergePreviewOut,
} from "@cubby/schemas/vendor";
import { z } from "zod";

import type { KernelActionName } from "~/contracts/mcp-define";
import {
  entitySummaryFields,
  entitySummaryResultSchema,
  mcpResultsEnvelope,
  projectEntityResult,
} from "~/contracts/mcp-projections";
import { entityCardsInput, entityCardsOutput } from "~/contracts/mcp.contract";
import {
  buildGetResultSchema,
  buildListResultSchema,
  buildMergeResultSchema,
  buildMutationResultSchema,
  WHOLE_UNION,
} from "~/entity/model/binding-contracts";
import { type ListEntity, listEntities } from "~/entity/model/list-contracts";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import {
  type EntityCommand,
  entityBulkUpdateResultSchema,
  entityCommandSchema,
  entityDeleteResultSchema,
  entityMcpBulkUpdateCommandSchema,
  entityMcpCreateCommandSchema,
  entityMcpDeleteCommandSchema,
  entityMcpGetCommandSchema,
  entityMcpListCommandSchema,
  entityMcpMergeCommandSchema,
  entityMcpRelationCommandSchema,
  entityMcpSearchCommandSchema,
  entityMcpUpdateCommandSchema,
  entityRelationMutationResultSchema,
  entitySearchResultSchema,
  mcpActionEntities,
  mcpEntityCommandFor,
  resultDetailFields,
} from "~/server/entity-kernel/contracts";
import { getEntityFields } from "~/server/entity-kernel/detail-read";
import {
  executeEntity,
  executeEntityMutationRead,
  executeEntityUpdates,
} from "~/server/entity-kernel/execute";
import { listOperations } from "~/server/entity-kernel/list-operations";
import { loadMcpKernelActionHooks } from "~/server/entity-kernel/plugins";
import {
  entityPreviewInputSchema,
  entityPreviewOutputSchema,
  previewEntity,
} from "~/server/entity-kernel/preview";
import { parseInput } from "~/server/errors/parse-input";
import {
  generatedMcpEntityCreateCommandSchema,
  generatedMcpEntityListResultSchema,
  generatedMcpEntityMergeResultSchema,
  generatedMcpEntityMutationCreateResultSchema,
  generatedMcpEntityMutationUpdateResultSchema,
  generatedMcpEntityUpdateCommandSchema,
  mcpCreateResultSpec,
  mcpGetResultSpec,
  mcpListResultSpec,
  mcpMergeResultSpec,
  mcpUpdateResultSpec,
} from "~/server/generated/entity-bindings.gen";
import { generatedMcpEntityActionEntities } from "~/server/generated/entity-kernel-entities.gen";
import {
  generatedMcpEntityRelationCommandSchema,
  generatedMcpEntityRelationPreviewInputSchema,
} from "~/server/generated/entity-relation-contracts.gen";
import { previewOperation } from "~/server/generic/removal/repo/relation-preview";
import type { Principal } from "~/server/http/authenticate";
import { selectOperationContext } from "~/server/http/request-context";

import {
  type BatchManyContext,
  type BatchManyOutcome,
  batchInputSchema,
  batchOutputSchema,
  itemsBatchInputSchema,
  MCP_BATCH_MAX_BYTES,
  type McpBatchConfig,
  runMcpBatch,
} from "./batch";
import { executeEntityGets, type McpEntityGetsExecutor } from "./batch-get";

export type { McpEntityGetsExecutor } from "./batch-get";
import { readEntityCards } from "./entity-cards";
import {
  entitySelectedResultSchema,
  projectSelection,
  readSelection,
  type ReadSelection,
  selectionReadFields,
  summaryReadFields,
} from "./entity-field-selection";

/**
 * The entity-kernel verbs behind the `entity_read` / `entity` tools. Each verb
 * takes the tool arguments with the tool's `action` swapped for the kernel
 * command's own `action` literal (`link` → `attach`), so a kernel command is
 * exactly the object an agent sends.
 */
interface KernelMcpVerb {
  /** The kernel command `action` the input schema expects, when it has one. */
  readonly verb?: string;
  readonly input: z.ZodType;
  readonly output: z.ZodType;
  /**
   * The same schemas for only the entities a call names, so a cold isolate
   * builds no other entity's. Undefined when the verb lacks one of them.
   */
  readonly narrow?: (
    entities: readonly string[],
  ) => KernelVerbSchemas | undefined;
}
export type KernelVerbSchemas = Pick<KernelMcpVerb, "input" | "output">;

/**
 * Runs one unit of a composite verb as its own runner operation: `operation`
 * names it, `input` is that operation's input, and `run` gets the principal
 * bound to the runner-selected context.
 */
export type KernelUnitRunner = (
  operation: string,
  input: z.output<z.ZodType>,
  principal: Principal,
  run: (principal: Principal) => Promise<z.output<z.ZodType>>,
) => Promise<z.output<z.ZodType>>;

export type KernelMcpAction =
  | (KernelMcpVerb & {
      readonly composite?: false;
      /**
       * `input` is what `input` above parsed; the result is parsed by `output`.
       * `principal.context` is the runner-selected context the verb reads and
       * writes through. `name` is the `${tool}.${action}` the call arrived as.
       */
      run(
        input: z.output<z.ZodType>,
        principal: Principal,
        name: string,
        execution: BatchExecution,
      ): Promise<z.output<z.ZodType>>;
    })
  | (KernelMcpVerb & {
      /**
       * The verb is a batch: no runner operation wraps it, and each item runs
       * through `runUnit` with its own budget-free transaction and receipt.
       */
      readonly composite: true;
      run(
        input: z.output<z.ZodType>,
        principal: Principal,
        name: string,
        execution: BatchExecution,
        runUnit: KernelUnitRunner,
      ): Promise<z.output<z.ZodType>>;
    });

type BatchExecution = Parameters<typeof runMcpBatch>[1]["execution"];

/** `listRelation` is the `entityGraph.relation` action, not a kernel command. */
type McpEntityCommand = Exclude<EntityCommand, { action: "listRelation" }>;

const commandWithDetail = z.looseObject({
  resultDetail: z.enum(["summary", "compact", "full"]).optional(),
  fields: z.array(z.string()).optional(),
});

const kernelCommand = (
  command: z.output<typeof commandWithDetail>,
): McpEntityCommand => {
  const { resultDetail: _resultDetail, fields: _fields, ...rest } = command;
  const parsed = parseInput(entityCommandSchema, rest);
  if (parsed.action === "listRelation")
    throw new Error("listRelation is not an entity tool command");
  return parsed;
};

/**
 * The kernel executor the verbs run through. Injectable so a boundary test can
 * exercise dispatch, projection, and batches over synthetic kernel results.
 */
export type McpEntityExecutor = (
  context: EntityKernelContext,
  command: McpEntityCommand,
  detail?: ResultDetail | "reference",
  selection?: ReadSelection | null,
) => Promise<z.output<z.ZodType>>;

/**
 * The set-based executor for independent `update` commands on one entity:
 * one outcome per command in order, or `null` when they cannot run as one
 * unit. Injectable beside {@link McpEntityExecutor}; a synthetic executor
 * without one runs every command on its own.
 */
export type McpEntityUpdatesExecutor = (
  context: EntityKernelContext,
  commands: readonly McpEntityCommand[],
  detail: "reference" | "full",
) => Promise<ReadonlyArray<
  { ok: true; result: z.output<z.ZodType> } | { ok: false; error: unknown }
> | null>;

const updatesOutcomes = z
  .array(
    z.union([
      z.object({ ok: z.literal(true), result: z.unknown() }),
      z.object({ ok: z.literal(false), error: z.unknown() }),
    ]),
  )
  .nullable();

type ResultDetail = NonNullable<
  z.output<typeof commandWithDetail>["resultDetail"]
>;

const hasListReader = (entity: string): entity is ListEntity =>
  listEntities.some((key) => key === entity);

/**
 * Production executor. A summary list publishes only `entitySummaryFields`, so
 * it reads one page with the groups owning those fields instead of the
 * complete row (data quality, pricing, USDA, media); every other command and
 * an entity without a progressive reader run the full kernel operation.
 */
const executeMcpEntity: McpEntityExecutor = async (
  context,
  command,
  detail,
  selection,
) => {
  if (!selection) return executeDetail(context, command, detail);
  // A selection the list or detail reader can serve reads only its fields' groups.
  if (command.action === "list" && hasListReader(command.entity)) {
    const fields = selectionReadFields(command.entity, "list", selection);
    if (fields)
      return (await listOperations(command.entity)).listFields(
        context,
        { ...command, filters: command.filters ?? {} },
        fields,
      );
  }
  if (command.action === "get") {
    const fields = selectionReadFields(command.entity, "get", selection);
    if (fields) {
      const narrow = await getEntityFields(
        context,
        command.entity,
        command,
        fields,
      );
      if (narrow) return narrow;
    }
  }
  return executeEntity(context, command);
};

const executeDetail: McpEntityExecutor = async (context, command, detail) => {
  if (
    detail === "reference" &&
    (command.action === "create" || command.action === "update")
  )
    return executeEntityMutationRead(context, command, ["id"]);
  if (detail === "summary" && command.action === "get") {
    const fields = summaryReadFields(command.entity);
    if (fields) {
      const narrow = await getEntityFields(
        context,
        command.entity,
        command,
        fields,
      );
      if (narrow) return narrow;
    }
  }
  return detail === "summary" &&
    command.action === "list" &&
    hasListReader(command.entity)
    ? (await listOperations(command.entity)).listFields(
        context,
        { ...command, filters: command.filters ?? {} },
        entitySummaryFields(command.entity),
      )
    : executeEntity(context, command);
};

const runCommandWithProjection = async (
  execute: McpEntityExecutor,
  raw: z.output<z.ZodType>,
  principal: Principal,
  forcedAction?: "get",
) => {
  const parsed = parseInput(commandWithDetail, raw);
  const command = forcedAction ? { ...parsed, action: forcedAction } : parsed;
  const detail = command.resultDetail ?? "summary";
  const { context } = principal;
  const selection =
    command.action === "create" || command.action === "update"
      ? null
      : readSelection({
          ...parseInput(
            z.object({ action: z.string(), entity: z.string() }),
            command,
          ),
          resultDetail: command.resultDetail,
          fields: command.fields,
        });
  const result = z
    .object({ action: z.string(), entity: z.string() })
    .passthrough()
    .parse(await execute(context, kernelCommand(command), detail, selection));
  return selection
    ? projectSelection(result, selection)
    : // SAFETY: every kernel result names its entity; the projection reads
      // only the manifest title field for it and the published output re-parses.
      projectEntityResult(
        {
          ...command,
          resultDetail: detail === "full" ? "full" : "summary",
        },
        result as Parameters<typeof projectEntityResult>[1],
      );
};

/** A kernel command run through the executor, then projected by `resultDetail`. */
const commandAction = (
  execute: McpEntityExecutor,
  verb: string,
  input: () => z.ZodType,
  output: () => z.ZodType,
  narrow?: KernelMcpVerb["narrow"],
): KernelMcpAction => ({
  verb,
  get input() {
    return input();
  },
  get output() {
    return output();
  },
  narrow,
  run: (raw, principal) => runCommandWithProjection(execute, raw, principal),
});

const batchCommandItemInput = z.union([
  generatedMcpEntityCreateCommandSchema,
  generatedMcpEntityUpdateCommandSchema,
]);
const batchCommandItemOutput = z.union([
  generatedMcpEntityMutationCreateResultSchema,
  generatedMcpEntityMutationUpdateResultSchema,
]);

type BatchSpec<TInput extends z.ZodType, TOutput extends z.ZodType> = Omit<
  McpBatchConfig<TInput, z.output<TOutput>>,
  "name"
>;

const batchCommandReference = z
  .object({
    action: z.enum(["create", "update"]),
    entity: z.string(),
    item: z.object({ id: z.string() }),
  })
  .passthrough();
type BatchCommand = z.output<typeof batchCommandItemInput>;

const singleGetInput = entityMcpGetCommandSchema.omit({ action: true });
const batchGetItemInput = singleGetInput.extend({
  // Validated per item so one malformed or mismatched id never fails its neighbors.
  id: z.string().min(1),
});
type McpGetEntity = (typeof generatedMcpEntityActionEntities)["get"][number];
const singleGetOutputs = (entities: readonly McpGetEntity[]) =>
  [
    buildGetResultSchema({ ...mcpGetResultSpec, entities }, WHOLE_UNION),
    entitySummaryResultSchema,
    entitySelectedResultSchema,
  ] as const;
const batchGetReference = z
  .object({
    action: z.literal("get"),
    entity: z.string(),
    item: z.object({ id: z.string() }).passthrough().nullable(),
  })
  .passthrough();
type BatchGetItem = z.output<typeof batchGetItemInput>;

const getInput = () => z.union([singleGetInput, getBatchInput]);
const getOutput = (entities: readonly McpGetEntity[]) => {
  const outputs = singleGetOutputs(entities);
  return z.union([...outputs, batchOutputSchema(z.union(outputs))]);
};

const runSingleGet = (
  execute: McpEntityExecutor,
  raw: z.output<z.ZodType>,
  principal: Principal,
) => runCommandWithProjection(execute, raw, principal, "get");

/**
 * Group `get` items sharing one entity, detail level, and requested field list
 * into one set-based read per group, leaving singleton groups on the per-item
 * path. `runMcpBatch` keeps delegated principals off this path. Each item keeps its own
 * request order, index, duplicates, and per-item errors.
 */
const runGetsAsSet =
  (executeGets: McpEntityGetsExecutor) =>
  async (
    items: readonly BatchGetItem[],
    context: BatchManyContext,
  ): Promise<ReadonlyArray<BatchManyOutcome | undefined> | null> => {
    const { principal } = context;
    const outcomes: Array<BatchManyOutcome | undefined> = Array.from(
      { length: items.length },
      () => undefined,
    );
    type GetGroup = {
      entity: BatchGetItem["entity"];
      detail: ResultDetail;
      selection: ReadSelection | null;
      entries: Array<{ index: number; item: BatchGetItem }>;
    };
    const groups = new Map<string, GetGroup>();

    for (const [index, item] of items.entries()) {
      const detail = item.resultDetail ?? "summary";
      let selection: ReadSelection | null;
      try {
        selection = readSelection({
          action: "get",
          entity: item.entity,
          resultDetail: item.resultDetail,
          fields: item.fields,
        });
      } catch (error) {
        outcomes[index] = { ok: false, error };
        continue;
      }
      const key =
        selection === null
          ? `${item.entity}\0detail:${detail}`
          : selection.kind === "compact"
            ? `${item.entity}\0compact`
            : `${item.entity}\0fields:${JSON.stringify(item.fields ?? [])}`;
      const existing = groups.get(key);
      if (existing) {
        existing.entries.push({ index, item });
      } else {
        groups.set(key, {
          entity: item.entity,
          detail,
          selection,
          entries: [{ index, item }],
        });
      }
    }

    for (const group of groups.values()) {
      if (group.entries.length < 2) continue;
      if (context.hasBudget && !context.hasBudget()) break;
      try {
        const groupOutcomes = await executeGets(principal.context, {
          entity: group.entity,
          items: group.entries.map(({ item }) => ({
            id: item.id,
            missing: item.missing,
          })),
          detail: group.detail,
          selection: group.selection,
        });
        if (!groupOutcomes) continue;
        for (const [offset, entry] of group.entries.entries()) {
          const outcome = groupOutcomes[offset];
          if (!outcome) continue;
          outcomes[entry.index] = outcome.ok
            ? { ok: true, produced: outcome.result }
            : { ok: false, error: outcome.error };
        }
      } catch {
        // SILENT: one unreadable record must not fail its neighbors. Each item
        // reads on its own next and reports its own error.
      }
    }

    return outcomes;
  };

const formatGetReference = (parsed: z.output<typeof batchGetReference>) =>
  parsed.item?.id ?? `${parsed.entity}:null`;

const getReferenceOf = (result: unknown) =>
  formatGetReference(batchGetReference.parse(result));

const getsBatch = (
  execute: McpEntityExecutor,
  executeGets: McpEntityGetsExecutor | undefined,
  entities: readonly McpGetEntity[],
): BatchSpec<typeof batchGetItemInput, z.ZodType> => ({
  key: "items",
  itemInput: batchGetItemInput,
  itemOutput: z.union(singleGetOutputs(entities)),
  summaryOutput: batchGetReference.transform((result) => ({
    reference: formatGetReference(result),
  })),
  reference: getReferenceOf,
  resultDetail: "full",
  mutation: false,
  maxOutputBytes: MCP_BATCH_MAX_BYTES,
  telemetryEntity: (items: Array<{ entity: string }>) => items[0]?.entity,
  ...(executeGets && { runMany: runGetsAsSet(executeGets) }),
  run: (item, itemPrincipal) => runSingleGet(execute, item, itemPrincipal),
});

const getBatchInput = itemsBatchInputSchema({
  itemInput: batchGetItemInput,
  resultDetail: "full",
});

/**
 * Independent updates of one entity run as one set-based unit (one runner
 * operation, transaction and set of locks) and publish exactly the per-item
 * results their single commands would. Anything else (a create, mixed
 * entities, a repeated target, or a durable per-item receipt requested by an
 * Idempotency-Key) runs command by command.
 */
const runCommandsAsSet =
  (executeUpdates: McpEntityUpdatesExecutor, runUnit: KernelUnitRunner) =>
  async (
    items: readonly BatchCommand[],
    context: BatchManyContext,
  ): Promise<BatchManyOutcome[] | null> => {
    const { principal } = context;
    if (principal.context.headers.has("idempotency-key")) return null;
    const updates = items.filter(
      (item): item is Extract<BatchCommand, { action: "update" }> =>
        item.action === "update",
    );
    const entity = updates[0]?.entity;
    if (
      updates.length !== items.length ||
      updates.some((item) => item.entity !== entity) ||
      new Set(updates.map((item) => item.id)).size !== updates.length
    )
      return null;
    let outcomes: z.output<typeof updatesOutcomes>;
    try {
      outcomes = updatesOutcomes.parse(
        await runUnit(
          "entity.update",
          { action: "update", entity, commands: updates },
          principal,
          (unit) =>
            executeUpdates(
              unit.context,
              updates,
              context.resultDetail === "summary" ? "reference" : "full",
            ),
        ),
      );
    } catch (error) {
      // The unit reported no per-command outcome; each command shares its failure.
      return items.map(() => ({ ok: false, error }));
    }
    return outcomes
      ? outcomes.map((outcome) =>
          outcome.ok
            ? { ok: true, produced: outcome.result }
            : { ok: false, error: outcome.error },
        )
      : null;
  };

const commandsBatch = (
  execute: McpEntityExecutor,
  runUnit: KernelUnitRunner,
  executeUpdates: McpEntityUpdatesExecutor | undefined,
): BatchSpec<typeof batchCommandItemInput, typeof batchCommandItemOutput> => ({
  key: "commands",
  itemInput: batchCommandItemInput,
  itemOutput: batchCommandItemOutput,
  summaryOutput: batchCommandReference.transform((result) => ({
    reference: result.item.id,
  })),
  reference: (item: z.output<typeof batchCommandItemOutput>) => item.item.id,
  mutation: true,
  allowConcurrentMutations: true,
  telemetryEntity: (items: Array<{ entity: string }>) => items[0]?.entity,
  // Each command runs as the single-command mutation it names.
  operation: (item) => `entity.${item.action}`,
  ...(executeUpdates && {
    runMany: runCommandsAsSet(executeUpdates, runUnit),
  }),
  run: (item, principal, resultDetail) => {
    // A later full replay must return the original durable mutation receipt.
    const storesReceipt =
      principal.delegation || principal.context.headers.has("idempotency-key");
    const detail =
      resultDetail === "summary" && !storesReceipt ? "reference" : undefined;
    return runUnit(`entity.${item.action}`, item, principal, (unit) =>
      execute(unit.context, item, detail),
    );
  },
});

const previewBatch: BatchSpec<
  typeof entityPreviewInputSchema,
  typeof entityPreviewOutputSchema
> = {
  key: "items",
  itemInput: entityPreviewInputSchema,
  itemOutput: entityPreviewOutputSchema,
  reference: (result: z.output<typeof entityPreviewOutputSchema>) =>
    `${result.entity}:${String(result.proposed.id ?? "preview")}`,
  mutation: false,
  telemetryEntity: (items: Array<{ entity: string }>) => items[0]?.entity,
  run: async (
    item: z.output<typeof entityPreviewInputSchema>,
    principal: Principal,
  ) => previewEntity(principal.context, item),
};

const previewBatchInput = itemsBatchInputSchema({
  itemInput: previewBatch.itemInput,
  resultDetail: previewBatch.resultDetail,
});
const previewOperationInput = z.strictObject({
  operation: generatedMcpEntityRelationPreviewInputSchema,
});

const previewVendorMergeInput = z.strictObject({
  operation: z.strictObject({
    action: z.literal("merge"),
    entity: z.literal("vendor"),
    data: mergeVendorsInput.strict(),
  }),
});

const previewFinancialTransactionMergeInput = z.strictObject({
  operation: z.strictObject({
    action: z.literal("merge"),
    entity: z.literal("financialTransaction"),
    data: mergeFinancialTransactionsInput.strict(),
  }),
});

const commandsInput = batchInputSchema({
  key: "commands",
  itemInput: batchCommandItemInput,
});

const readResolveInput = z.discriminatedUnion("entity", [
  productResolveNamesInput.extend({ entity: z.literal("product") }),
  z.object({
    entity: z.literal("vendor"),
    names: z.array(z.string().min(1)).max(200),
  }),
]);
const vendorResolveOut = z.array(
  z.object({
    name: z.string(),
    status: z.enum(["matched", "ambiguous", "missing"]),
    id: vendorShortcode.nullable(),
    vendorName: z.string().nullable(),
    candidates: z
      .array(z.object({ id: vendorShortcode, name: z.string() }))
      .describe(
        "Every Vendor sharing an ambiguous name; choose one by id or merge them.",
      ),
  }),
);
const resolveOrCreateInput = z.discriminatedUnion("entity", [
  ingredientResolvableNamesInput.extend({
    entity: z.literal("ingredient"),
    linkProductId: productShortcode
      .optional()
      .describe(
        "Link this Product to the resolved ingredient (requires exactly one name), through the normal Product update. Pick it from a previous call's candidateProducts.",
      ),
  }),
  resolvePlantsInput.extend({ entity: z.literal("plant") }),
]);
const ingredientResolveWithProductsOut = z.array(
  ingredientResolveOrCreateResultOut.extend({
    candidateProducts: z
      .array(
        z.object({
          id: productShortcode,
          name: z.string(),
          brandName: z.string().nullable(),
        }),
      )
      .describe(
        "Up to 5 live Products with no ingredient link whose name contains every word of the ingredient, best match first. Advisory: link one with linkProductId.",
      ),
    linkedProduct: z
      .object({ id: productShortcode })
      .optional()
      .describe("Present when linkProductId was applied."),
  }),
);

/** Build the kernel verbs over one executor (production: `executeMcpEntity`). */
export const createKernelMcpActions = (
  execute: McpEntityExecutor = executeMcpEntity,
  executeUpdates: McpEntityUpdatesExecutor | undefined = execute ===
  executeMcpEntity
    ? executeEntityUpdates
    : undefined,
  executeGets: McpEntityGetsExecutor | undefined = execute === executeMcpEntity
    ? executeEntityGets
    : undefined,
) => {
  const verbs = {
    get: () => ({
      get input() {
        return getInput();
      },
      get output() {
        return getOutput(generatedMcpEntityActionEntities.get);
      },
      narrow: (entities) => {
        const known = mcpActionEntities("get", entities);
        return known && { input: getInput(), output: getOutput(known) };
      },
      run: async (raw, principal, name) => {
        const batch = getBatchInput.safeParse(raw);
        if (batch.success) {
          return runMcpBatch(
            {
              ...getsBatch(execute, executeGets, [
                ...new Set(batch.data.items.map(({ entity }) => entity)),
              ]),
              name,
            },
            {
              items: batch.data.items,
              resultDetail: batch.data.resultDetail,
              execution: undefined,
            },
            principal,
          );
        }
        return runSingleGet(execute, raw, principal);
      },
    }),
    list: () =>
      commandAction(
        execute,
        "list",
        () => entityMcpListCommandSchema,
        () =>
          z.union([
            generatedMcpEntityListResultSchema,
            entitySummaryResultSchema,
            entitySelectedResultSchema,
          ]),
        (entities) => {
          const known = mcpActionEntities("list", entities);
          return (
            known && {
              input: mcpEntityCommandFor.list(known),
              output: z.union([
                buildListResultSchema(
                  { ...mcpListResultSpec, entities: known },
                  WHOLE_UNION,
                ),
                entitySummaryResultSchema,
                entitySelectedResultSchema,
              ]),
            }
          );
        },
      ),
    search: () =>
      commandAction(
        execute,
        "search",
        () => entityMcpSearchCommandSchema,
        () => entitySearchResultSchema,
      ),
    create: () =>
      commandAction(
        execute,
        "create",
        () => entityMcpCreateCommandSchema,
        () => generatedMcpEntityMutationCreateResultSchema,
        (entities) => {
          const known = mcpActionEntities("create", entities);
          return (
            known && {
              input: mcpEntityCommandFor.create(known).and(resultDetailFields),
              output: buildMutationResultSchema(
                { ...mcpCreateResultSpec, entities: known },
                WHOLE_UNION,
              ),
            }
          );
        },
      ),
    update: () =>
      commandAction(
        execute,
        "update",
        () => entityMcpUpdateCommandSchema,
        () => generatedMcpEntityMutationUpdateResultSchema,
        (entities) => {
          const known = mcpActionEntities("update", entities);
          return (
            known && {
              input: mcpEntityCommandFor.update(known).and(resultDetailFields),
              output: buildMutationResultSchema(
                { ...mcpUpdateResultSpec, entities: known },
                WHOLE_UNION,
              ),
            }
          );
        },
      ),
    merge: () =>
      commandAction(
        execute,
        "merge",
        () => entityMcpMergeCommandSchema,
        () =>
          z.union([
            generatedMcpEntityMergeResultSchema,
            entitySummaryResultSchema,
          ]),
        (entities) => {
          const known = mcpActionEntities("merge", entities);
          return (
            known && {
              input: entityMcpMergeCommandSchema,
              output: z.union([
                buildMergeResultSchema(
                  { ...mcpMergeResultSpec, entities: known },
                  WHOLE_UNION,
                ),
                entitySummaryResultSchema,
              ]),
            }
          );
        },
      ),
    delete: () =>
      commandAction(
        execute,
        "delete",
        () => entityMcpDeleteCommandSchema,
        () => entityDeleteResultSchema,
      ),
    bulkUpdate: () =>
      commandAction(
        execute,
        "bulkUpdate",
        () => entityMcpBulkUpdateCommandSchema,
        () => entityBulkUpdateResultSchema,
        (entities) => {
          const known = mcpActionEntities("bulkUpdate", entities);
          return (
            known && {
              input: mcpEntityCommandFor.bulkUpdate(known),
              output: entityBulkUpdateResultSchema,
            }
          );
        },
      ),
    link: () =>
      commandAction(
        execute,
        "attach",
        () => entityMcpRelationCommandSchema,
        () => entityRelationMutationResultSchema,
      ),
    unlink: () =>
      commandAction(
        execute,
        "detach",
        () => entityMcpRelationCommandSchema,
        () => entityRelationMutationResultSchema,
      ),
    commands: () => ({
      composite: true,
      input: commandsInput,
      output: batchOutputSchema(batchCommandItemOutput),
      run: (raw, principal, name, execution, runUnit) => {
        const input = z
          .object({
            commands: z.array(batchCommandItemInput),
            resultDetail: z.enum(["summary", "full"]),
          })
          .parse(raw);
        return runMcpBatch(
          { ...commandsBatch(execute, runUnit, executeUpdates), name },
          {
            items: input.commands,
            resultDetail: input.resultDetail,
            execution,
          },
          principal,
        );
      },
    }),
    renderCards: () => ({
      input: entityCardsInput,
      output: entityCardsOutput,
      run: async (raw, principal) =>
        readEntityCards(
          principal.context,
          entityCardsInput.parse(raw),
          execute,
        ),
    }),
    /**
     * A read-only preview of creation, relation changes, or a Vendor or FinancialTransaction merge.
     */
    preview: () => ({
      input: z.union([
        entityPreviewInputSchema,
        previewBatchInput,
        previewOperationInput,
        previewVendorMergeInput,
        previewFinancialTransactionMergeInput,
      ]),
      output: z.union([
        entityPreviewOutputSchema,
        batchOutputSchema(entityPreviewOutputSchema),
        previewOperationSchema,
        vendorMergePreviewOut,
        financialTransactionMergePreviewOut,
      ]),
      run: async (raw, principal, name) => {
        const { context } = principal;
        const vendorMerge = previewVendorMergeInput.safeParse(raw);
        if (vendorMerge.success) {
          const [{ db }, { previewVendorMerge }] = await Promise.all([
            selectOperationContext(context, "strong"),
            loadMcpKernelActionHooks(),
          ]);
          return previewVendorMerge(db, vendorMerge.data.operation.data);
        }
        const ftxMerge = previewFinancialTransactionMergeInput.safeParse(raw);
        if (ftxMerge.success) {
          const [{ db, actorContext }, { previewFinancialTransactionMerge }] =
            await Promise.all([
              selectOperationContext(context, "strong"),
              loadMcpKernelActionHooks(),
            ]);
          return previewFinancialTransactionMerge(
            db,
            ftxMerge.data.operation.data,
            actorContext,
          );
        }
        const operation = previewOperationInput.safeParse(raw);
        if (operation.success)
          return previewOperation(
            context.db,
            parseInput(
              generatedMcpEntityRelationCommandSchema,
              operation.data.operation,
            ),
            new Date(),
          );
        const batch = previewBatchInput.safeParse(raw);
        if (batch.success) {
          return runMcpBatch(
            { ...previewBatch, name },
            {
              items: batch.data.items,
              resultDetail: batch.data.resultDetail,
              execution: undefined,
            },
            principal,
          );
        }
        return previewEntity(
          context,
          parseInput(entityPreviewInputSchema, raw),
        );
      },
    }),
    /**
     * Name or external-id → id lookup that never creates: a Product is
     * identity plus cost basis and a Vendor needs sender or distinctness
     * proof, so each create stays a deliberate write.
     */
    resolve: () => ({
      input: readResolveInput,
      output: z.union([
        mcpResultsEnvelope(productResolveNamesOut),
        mcpResultsEnvelope(vendorResolveOut),
      ]),
      run: async (raw, principal) => {
        const input = readResolveInput.parse(raw);
        const { db } = principal.context;
        const { resolveVendorNames, resolveProductNames } =
          await loadMcpKernelActionHooks();
        return {
          results:
            input.entity === "vendor"
              ? await resolveVendorNames(db, input.names)
              : await resolveProductNames(db, input),
        };
      },
    }),
    /** Name → id, creating what is missing (an ingredient or cultivar is just a name). */
    resolveOrCreate: () => ({
      input: resolveOrCreateInput,
      output: z.union([
        mcpResultsEnvelope(ingredientResolveWithProductsOut),
        resolvePlantsOutput,
      ]),
      run: async (raw, principal) => {
        const { context } = principal;
        const input = resolveOrCreateInput.parse(raw);
        const { resolveOrCreatePlants, resolveWithProductCandidatesWorkflow } =
          await loadMcpKernelActionHooks();
        if (input.entity === "plant")
          return resolveOrCreatePlants(context.db, input, context.actorContext);
        return {
          results: await resolveWithProductCandidatesWorkflow(context, {
            names: input.names,
            linkProductId: input.linkProductId,
          }),
        };
      },
    }),
  } satisfies Record<KernelActionName, () => KernelMcpAction>;
  // A verb's schemas cover every entity, so each is built when a tool binds it.
  return lazyEntries(verbs);
};

export const KERNEL_MCP_ACTIONS = createKernelMcpActions();
