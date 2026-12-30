import {
  attachableImageEntity,
  attachmentRoleForEntity,
} from "@cubby/schemas/image";
import { mcpResultDetail } from "@cubby/schemas/mcp-detail";
import type { ParseableSchema } from "@cubby/schemas/parseable-schema";
import type { purchaseImportRunExecution } from "@cubby/schemas/purchase-import";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { z } from "zod";

import { mapConcurrently } from "~/lib/concurrency-limiter";
import { afterResponse } from "~/server/cf-env";
import {
  boundTransaction,
  withAfterCommitScope,
} from "~/server/db/helpers/core";
import { isMoneyEntity } from "~/server/db/money-lock";
import { checkPiWriteScope } from "~/server/db/pi-write-context";
import { loadMcpPiControlHooks } from "~/server/entity-kernel/plugins";
import {
  translateDatabaseWriteFailure,
  withDatabaseWriteOutcome,
} from "~/server/errors/db-errors";
import { parseInput } from "~/server/errors/parse-input";
import {
  MCP_TOOL_DEADLINE_MS,
  type Principal,
} from "~/server/http/authenticate";
import { orderedPublication } from "~/server/lib/ordered-publication";
import { memberPiBindingOf } from "~/server/mcp/member-pi-gate";
import { executePurchaseAgentMutation } from "~/server/mcp/purchase-agent-protocol";

import {
  describeToolError,
  type ToolErrorDetail,
  toolErrorDetailSchema,
} from "./tools/tool-error";

/**
 * The batch form of an MCP action: up to `maxItems` independent items in
 * request order. A failed item neither stops nor rolls back the others, so the
 * result reports every index. A trusted purchase agent runs each mutation item
 * through its own stable operation id, so approval, replay, and the Run audit
 * trail stay per item.
 *
 * The whole batch spends one MCP budget. Items still running at the deadline
 * keep committing after the answer, so the batch stops starting new items
 * while it can still answer and reports them as not started.
 */

const DEFAULT_BATCH_MAX_ITEMS = 50;
const BATCH_START_MARGIN_MS = 30_000;
/** Default serialized response size cap for read batches, matching paged reads. */
export const MCP_BATCH_MAX_BYTES = 100_000;

const utf8Bytes = (value: unknown) =>
  Buffer.byteLength(JSON.stringify(value), "utf8");

type BatchResultDetail = "summary" | "full";

export interface McpBatchConfig<TItemInput extends z.ZodType, TItemOutput> {
  /** `${tool}.${action}`, the protocol and error-report name. */
  name: string;
  /** The envelope key holding the items (`items`, or `commands` for `entity`). */
  key: string;
  itemInput: TItemInput;
  itemOutput: ParseableSchema<TItemOutput>;
  /** A summary receipt validates its reference without hydrating a full item. */
  summaryOutput?: ParseableSchema<{ reference: string }>;
  /** Complete a persisted summary receipt for a later full replay without repeating its mutation. */
  completeOutput?: (
    produced: z.output<ParseableSchema>,
    item: z.output<TItemInput>,
    principal: Principal,
  ) => Promise<z.output<ParseableSchema>>;
  reference: (item: TItemOutput) => string;
  maxItems?: number;
  resultDetail?: BatchResultDetail;
  uniqueIds?: boolean;
  mutation: boolean;
  allowConcurrentMutations?: boolean;
  /**
   * Maximum serialized UTF-8 byte size for a read batch response. Index 0 is
   * always kept. Results outside the returned prefix are `omitted` if the
   * read ran, or `not_started` if the read never started.
   */
  maxOutputBytes?: number;
  /** The operation an item runs as, for delegated write scope; defaults to `name`. */
  operation?: (item: z.output<TItemInput>) => string;
  telemetryEntity?: (items: Array<z.output<TItemInput>>) => string | undefined;
  /**
   * Runs a batch (or homogeneous groups within a mixed batch) as set-based
   * units instead of item by item. It returns one outcome per item in request
   * order, or `null` to fall back to per-item `run`. An `undefined` entry
   * falls back to `run` for that index only. Outcomes are parsed exactly like
   * `run` results, so each index keeps its own success, refusal, and error.
   * Never offered to a delegated or Member Pi principal, whose items keep
   * per-item handling.
   */
  runMany?: (
    items: Array<z.output<TItemInput>>,
    context: BatchManyContext,
  ) => Promise<ReadonlyArray<BatchManyOutcome | undefined> | null>;
  /** Its result is parsed by `itemOutput` before anything reads it. */
  run: (
    item: z.output<TItemInput>,
    principal: Principal,
    resultDetail: BatchResultDetail,
    index: number,
  ) => Promise<z.output<ParseableSchema>>;
}

export interface BatchManyContext {
  principal: Principal;
  /** The principal a per-item run would see, with its per-index idempotency key. */
  itemPrincipal: (index: number) => Principal;
  resultDetail: BatchResultDetail;
  /** Claims budget to start one more set; false when too little remains. */
  hasBudget?: () => boolean;
}

export type BatchManyOutcome =
  | { ok: true; produced: z.output<ParseableSchema> }
  | { ok: false; error: unknown };

export function batchOutputSchema<TItemOutput extends z.ZodType>(
  itemOutputSchema: TItemOutput,
) {
  return z.object({
    summary: z.object({
      requested: z.number().int().nonnegative(),
      succeeded: z.number().int().nonnegative(),
      failed: z.number().int().nonnegative(),
      notStarted: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Operations that never started."),
      omitted: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          "Reads that ran but whose results exceeded the response byte limit.",
        ),
    }),
    results: z.array(
      z.discriminatedUnion("status", [
        z.object({
          index: z.number().int().nonnegative(),
          status: z.literal("succeeded"),
          reference: z.string(),
          item: itemOutputSchema.optional(),
        }),
        z.object({
          index: z.number().int().nonnegative(),
          status: z.literal("failed"),
          error: toolErrorDetailSchema,
        }),
        z.object({
          index: z.number().int().nonnegative(),
          status: z.literal("not_started"),
        }),
        z.object({
          index: z.number().int().nonnegative(),
          status: z
            .literal("omitted")
            .describe(
              "This read ran, but the response byte limit excluded its result.",
            ),
        }),
      ]),
    ),
  });
}

const duplicateBatchItemIdSchema = z.object({ id: z.string() });

function rejectDuplicateIds(
  key: string,
  items: ReadonlyArray<unknown>,
  ctx: z.core.$RefinementCtx,
): void {
  const seen = new Set<string>();
  for (const [index, item] of items.entries()) {
    const id = duplicateBatchItemIdSchema.safeParse(item).data?.id;
    if (!id) continue;
    if (seen.has(id))
      ctx.addIssue({
        code: "custom",
        path: [key, index, "id"],
        message: `Duplicate update id ${id}; each item must target a different entity.`,
      });
    seen.add(id);
  }
}

export function itemsBatchInputSchema<TItemInput extends z.ZodType>(config: {
  itemInput: TItemInput;
  maxItems?: number;
  resultDetail?: BatchResultDetail;
}) {
  const fallback = config.resultDetail ?? "summary";
  return z.strictObject({
    items: z
      .array(config.itemInput)
      .min(1)
      .max(config.maxItems ?? DEFAULT_BATCH_MAX_ITEMS),
    resultDetail: mcpResultDetail
      .default(fallback)
      .describe(
        `How much of each result to return. 'summary' gives {index, status, reference}; 'full' also includes the parsed item. Defaults to '${fallback}'.`,
      ),
  });
}

export function batchInputSchema<TItemInput extends z.ZodType>(
  config: Pick<
    McpBatchConfig<TItemInput, z.output<ParseableSchema>>,
    "key" | "itemInput" | "maxItems" | "resultDetail" | "uniqueIds"
  >,
) {
  const fallback = config.resultDetail ?? "summary";
  const envelope = {
    [config.key]: z
      .array(config.itemInput)
      .min(1)
      .max(config.maxItems ?? DEFAULT_BATCH_MAX_ITEMS),
    resultDetail: mcpResultDetail
      .default(fallback)
      .describe(
        `How much of each result to return. 'summary' gives {index, status, reference}; 'full' also includes the parsed item. Defaults to '${fallback}'.`,
      ),
  };
  const schema = z.strictObject(envelope);
  return config.uniqueIds
    ? schema.superRefine((input, ctx) => {
        const items = input[config.key];
        rejectDuplicateIds(config.key, Array.isArray(items) ? items : [], ctx);
      })
    : schema;
}

type BatchSuccess<TItem> = {
  index: number;
  status: "succeeded";
  reference: string;
  item?: TItem;
};
type BatchResult<TItem> =
  | BatchSuccess<TItem>
  | { index: number; status: "failed"; error: ToolErrorDetail }
  | { index: number; status: "not_started" | "omitted" };

function sessionItem(principal: Principal, index: number) {
  const key = principal.context.headers?.get("idempotency-key")?.trim();
  if (!key || principal.delegation) return principal;
  const headers = new Headers(principal.context.headers);
  headers.set("idempotency-key", `${key}/${index}`);
  return { ...principal, context: { ...principal.context, headers } };
}

const batchUpdateTarget = z.object({
  action: z.literal("update"),
  entity: z.string(),
  id: z.string(),
});

function hasIndependentUpdateTargets(items: readonly unknown[]): boolean {
  const ids = new Set<string>();
  for (const item of items) {
    // Creates assign their ids inside the write and can contend on identity.
    const target = batchUpdateTarget.safeParse(item).data;
    if (
      !target ||
      isMoneyEntity(target.entity) ||
      target.entity === "financialAccount" ||
      target.entity === "vendor" ||
      ids.has(target.id)
    )
      return false;
    ids.add(target.id);
  }
  return true;
}

const attachmentTarget = z.object({
  entityId: z.string(),
  uploadId: z.string().optional(),
  idempotencyKey: z.string().optional(),
});

function canOverlapAttachmentPreparation(items: readonly unknown[]): boolean {
  const uploads = new Set<string>();
  const replacementTargets = new Set<string>();
  const replayKeys = new Set<string>();
  for (const item of items) {
    const input = attachmentTarget.safeParse(item).data;
    const target = input && parseShortcode(input.entityId);
    const entity = attachableImageEntity.safeParse(target?.type).data;
    if (!input || !target || !entity || isMoneyEntity(entity)) return false;
    // A cover/logo replacement may invalidate an earlier replay result.
    if (attachmentRoleForEntity(entity) !== "attachment") {
      if (replacementTargets.has(target.shortcode)) return false;
      replacementTargets.add(target.shortcode);
    }
    if (input.idempotencyKey) {
      const replayKey = `${target.shortcode}/${input.idempotencyKey.trim()}`;
      if (replayKeys.has(replayKey)) return false;
      replayKeys.add(replayKey);
    }
    if (input.uploadId) {
      const upload = parseShortcode(input.uploadId)?.shortcode;
      if (!upload || uploads.has(upload)) return false;
      uploads.add(upload);
    }
  }
  return uploads.size > 0;
}

export async function runMcpBatch<TItemInput extends z.ZodType, TItemOutput>(
  config: McpBatchConfig<TItemInput, TItemOutput>,
  input: {
    items: Array<z.output<TItemInput>>;
    resultDetail: BatchResultDetail;
    execution: z.output<typeof purchaseImportRunExecution> | undefined;
  },
  principal: Principal,
) {
  const trusted = config.mutation ? principal.delegation : null;
  const { execution } = input;
  if (trusted) {
    const itemOperationIds = execution?.itemOperationIds;
    if (
      !execution ||
      !itemOperationIds ||
      itemOperationIds.length !== input.items.length ||
      new Set(itemOperationIds).size !== itemOperationIds.length ||
      itemOperationIds.includes(execution.operationId)
    )
      throw new Error(
        "Purchase-agent batches require one distinct stable operation id per item",
      );
  }
  const suppliedKey =
    config.mutation && !trusted
      ? principal.context.headers?.get("idempotency-key")
      : null;
  if (suppliedKey !== null && suppliedKey !== undefined) {
    const suffixLength = 1 + String(Math.max(0, input.items.length - 1)).length;
    parseInput(
      z
        .string()
        .trim()
        .min(1)
        .max(200 - suffixLength),
      suppliedKey,
    );
  }
  const startedAt = Date.now();
  const budgetMs = MCP_TOOL_DEADLINE_MS[config.mutation ? "write" : "read"];
  const deadlineAt = startedAt + budgetMs;
  const maxOutputBytes = !config.mutation ? config.maxOutputBytes : undefined;
  let slowestMs = 0;
  let outputBytesExceeded = false;
  let accumulatedItemBytes = 0;
  let lastStartedAt: number | undefined;
  // The first piece of work always starts, whether an item or a set. Time
  // since the last start bounds how long that work took, so a slow set holds
  // back the items after it.
  const hasBudget = () => {
    const now = Date.now();
    if (lastStartedAt !== undefined) {
      slowestMs = Math.max(slowestMs, now - lastStartedAt);
      const needed = Math.max(
        Math.min(BATCH_START_MARGIN_MS, budgetMs / 4),
        2 * slowestMs,
      );
      if (deadlineAt - now < needed) return false;
    }
    lastStartedAt = now;
    return true;
  };
  const runItem = async (
    item: z.output<TItemInput>,
    index: number,
    preset?: BatchManyOutcome,
  ): Promise<BatchResult<TItemOutput>> => {
    if (!preset && ((index > 0 && outputBytesExceeded) || !hasBudget()))
      return { index, status: "not_started" };
    const itemStartedAt = Date.now();
    return withDatabaseWriteOutcome(async () => {
      let stage: "run" | "output" = "run";
      try {
        if (preset && !preset.ok) throw preset.error;
        const produced = preset
          ? preset.produced
          : trusted
            ? await executePurchaseAgentMutation({
                principal,
                delegation: trusted,
                toolName: config.name,
                args: { index, item },
                execution: {
                  // SAFETY: `trusted` implies the envelope checks above passed.
                  runId: execution!.runId,
                  operationId: execution!.itemOperationIds![index]!,
                },
                run: async (transactional) => {
                  const raw = z.record(z.string(), z.unknown()).parse(item);
                  const action = config.operation?.(item) ?? config.name;
                  const { assertPiControl } = await loadMcpPiControlHooks();
                  assertPiControl(action, raw);
                  await checkPiWriteScope(transactional.context.db, {
                    action,
                    args: raw,
                  });
                  return config.run(
                    item,
                    transactional,
                    input.resultDetail,
                    index,
                  );
                },
              })
            : await config.run(
                item,
                sessionItem(principal, index),
                input.resultDetail,
                index,
              );
        const noteOutputBytes = <T extends BatchResult<TItemOutput>>(
          entry: T,
        ): T => {
          if (maxOutputBytes !== undefined) {
            accumulatedItemBytes += utf8Bytes(entry);
            if (accumulatedItemBytes > maxOutputBytes)
              outputBytesExceeded = true;
          }
          return entry;
        };
        stage = "output";
        if (input.resultDetail === "summary" && config.summaryOutput)
          return noteOutputBytes({
            index,
            status: "succeeded",
            reference: config.summaryOutput.parse(produced).reference,
          });
        const completed =
          input.resultDetail === "full" && config.completeOutput
            ? await config.completeOutput(produced, item, principal)
            : produced;
        const parsed = config.itemOutput.parse(completed);
        const success: BatchSuccess<TItemOutput> = {
          index,
          status: "succeeded",
          reference: config.reference(parsed),
        };
        if (input.resultDetail === "full") success.item = parsed;
        return noteOutputBytes(success);
      } catch (error) {
        const failed: BatchResult<TItemOutput> = {
          index,
          status: "failed",
          error: describeToolError(
            (config.mutation && stage === "run"
              ? translateDatabaseWriteFailure(error)
              : null) ?? error,
            {
              operation: config.name,
              authenticated: true,
              // The failed item's own entity, not the batch's first.
              entity: config.telemetryEntity?.([item]),
              batchIndex: index,
            },
            stage,
          ),
        };
        if (maxOutputBytes !== undefined) {
          accumulatedItemBytes += utf8Bytes(failed);
          if (accumulatedItemBytes > maxOutputBytes) outputBytesExceeded = true;
        }
        return failed;
      } finally {
        slowestMs = Math.max(slowestMs, Date.now() - itemStartedAt);
      }
    }, true);
  };
  const independentImageWrites =
    config.mutation &&
    !trusted &&
    input.items.length > 1 &&
    (config.name === "image.create_file_upload" ||
      config.name === "image.attach_file") &&
    !boundTransaction(principal.context.db);
  const orderedAttachment =
    independentImageWrites &&
    config.name === "image.attach_file" &&
    canOverlapAttachmentPreparation(input.items);
  const parallelImageBatch =
    orderedAttachment ||
    (independentImageWrites && config.name === "image.create_file_upload");
  const concurrency = config.mutation
    ? config.allowConcurrentMutations &&
      !trusted &&
      hasIndependentUpdateTargets(input.items)
      ? 4
      : parallelImageBatch
        ? 2
        : 1
    : 2;
  let earlierAttachments = Promise.resolve();
  const canRunMany = Boolean(
    config.runMany &&
    !principal.delegation &&
    !memberPiBindingOf(principal) &&
    input.items.length > 1,
  );
  // Workers start in request order. A failed or replayed item can finish
  // early, so its own completion never bypasses earlier items' turns.
  const rawResults = await withAfterCommitScope(async () => {
    const presets = canRunMany
      ? await withDatabaseWriteOutcome(
          () =>
            config.runMany!(input.items, {
              principal,
              itemPrincipal: (index) => sessionItem(principal, index),
              resultDetail: input.resultDetail,
              hasBudget,
            }),
          true,
        )
      : null;
    return mapConcurrently(input.items, concurrency, async (item, index) => {
      const preset = presets?.[index];
      if (preset) return runItem(item, index, preset);
      if (!orderedAttachment) return runItem(item, index);
      const turn = earlierAttachments;
      const settled = Promise.withResolvers<void>();
      earlierAttachments = turn.then(() => settled.promise);
      try {
        return await orderedPublication.run(turn, () => runItem(item, index));
      } finally {
        settled.resolve();
      }
    });
  }, afterResponse);
  const formatOutput = (entries: BatchResult<TItemOutput>[]) => {
    const count = (status: BatchResult<TItemOutput>["status"]) =>
      entries.filter((result) => result.status === status).length;
    const notStarted = count("not_started");
    const omitted = count("omitted");
    return {
      summary: {
        requested: entries.length,
        succeeded: count("succeeded"),
        failed: count("failed"),
        ...(notStarted > 0 && { notStarted }),
        ...(omitted > 0 && { omitted }),
      },
      results: entries,
    };
  };
  let results = rawResults;
  if (maxOutputBytes !== undefined && results.length > 1) {
    const complete = formatOutput(results);
    if (utf8Bytes(complete) > maxOutputBytes) {
      // Keep the longest prefix (always keeping index 0) whose full envelope
      // with trailing status-only entries stays within `maxOutputBytes`.
      const tailAt = (prefixLength: number): BatchResult<TItemOutput>[] => [
        ...results.slice(0, prefixLength),
        ...results
          .slice(prefixLength)
          .map((entry): BatchResult<TItemOutput> =>
            entry.status === "not_started"
              ? entry
              : { index: entry.index, status: "omitted" },
          ),
      ];
      let lo = 1;
      let hi = results.length - 1;
      let fit = 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (utf8Bytes(formatOutput(tailAt(mid))) <= maxOutputBytes) {
          fit = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      results = tailAt(fit);
    }
  }
  return formatOutput(results);
}
