import {
  attachableImageEntity,
  mcpAttachFileInput,
  type McpAttachFileInput,
} from "@cubby/schemas/image";
import { parseShortcode } from "@cubby/schemas/values/shortcode";

import {
  attachFilesToEntities,
  type AttachFileOutcome,
} from "~/domains/image/server/repo/image-storage";
import { boundTransaction } from "~/server/db/helpers/core";
import { isMoneyEntity } from "~/server/db/money-lock";
import { AppError, createAppError } from "~/server/errors/app-error";
import type { BatchManyContext, BatchManyOutcome } from "~/server/mcp/batch";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

import {
  repeatedSingularAttachmentError,
  repeatedSingularAttachmentTargets,
} from "./image";

export type AttachFileBatchContext = BatchManyContext & {
  /** The tool call's own headers, beside the principal's. */
  headers: Headers | undefined;
  /**
   * Run the batch once through the operation runner (write gate, deadline,
   * telemetry, freshness), resolving its result or throwing its failure.
   */
  runOperation: <T>(
    run: (context: AuthenticatedOperationContext) => Promise<T>,
  ) => Promise<T>;
};

/** As `attachFileWorkflow`: storage failures surface as one declared reason. */
const translateAttachFailure = (error: unknown) =>
  error instanceof AppError
    ? error
    : createAppError("IMAGE_UPLOAD_FAILED", "Failed to attach file", error);

const hasReceiptKey = (context: AttachFileBatchContext) =>
  [context.headers, context.principal.context.headers].some(
    (headers) => !!headers?.get("idempotency-key")?.trim(),
  );

/**
 * Decide which items the set-based path takes. Ordering only matters within a
 * target (gallery sort order, cover/logo replacement), so the decision is per
 * target: a target the batch cannot take keeps every one of its items on the
 * per-item path, where they still publish in request order.
 */
const planAttachFileBatch = (
  items: readonly unknown[],
): Array<McpAttachFileInput | undefined> | null => {
  const uploads = new Set<string>();
  const planned: Array<{ input: McpAttachFileInput; target: string } | null> =
    [];
  const refusedTargets = new Set<string>();
  const seenTargets = new Set<string>();
  for (const item of items) {
    const raw = item !== null && typeof item === "object" ? item : {};
    const entityId = "entityId" in raw ? raw.entityId : undefined;
    const target =
      typeof entityId === "string" ? parseShortcode(entityId) : null;
    const entityKind = attachableImageEntity.safeParse(target?.type);
    const parsed = entityKind.success
      ? mcpAttachFileInput.safeParse({ ...raw, entityKind: entityKind.data })
      : null;
    if (!target || !parsed?.success) {
      // The per-item path reports the refusal in the handler's own words.
      planned.push(null);
      continue;
    }
    const input = parsed.data;
    if (input.uploadId) {
      const upload =
        parseShortcode(input.uploadId)?.shortcode ?? input.uploadId;
      // A repeated upload is attached once and then consumed: keep the whole
      // batch on the path whose per-item order already says which one wins.
      if (uploads.has(upload)) return null;
      uploads.add(upload);
    }
    // Money targets publish under the money lock, item by item. A count
    // precondition reads the target before this batch's own files, so it may
    // only lead its target.
    if (
      isMoneyEntity(input.entityKind) ||
      (input.expectedImageCount !== undefined &&
        seenTargets.has(target.shortcode))
    )
      refusedTargets.add(target.shortcode);
    seenTargets.add(target.shortcode);
    planned.push({ input, target: target.shortcode });
  }
  return planned.map((entry) =>
    entry && !refusedTargets.has(entry.target) ? entry.input : undefined,
  );
};

/**
 * `runMany` for `image.attach_file`: the items the set-based path can take
 * run as one operation whose database work stays flat as the batch grows;
 * every other index falls back to the per-item path. A call carrying an
 * Idempotency-Key keeps its per-index session receipts on the per-item path.
 */
export async function runAttachFileBatch(
  items: readonly unknown[],
  context: AttachFileBatchContext,
): Promise<ReadonlyArray<BatchManyOutcome | undefined> | null> {
  // Validate the batch before falling back to per-item receipts. Publishing a
  // later cover or logo would invalidate the earlier success in this response.
  const requested = items.map((item) => {
    if (!item || typeof item !== "object" || !("entityId" in item)) return null;
    if (typeof item.entityId !== "string") return null;
    const code = parseShortcode(item.entityId);
    const entity = attachableImageEntity.safeParse(code?.type);
    return code && entity.success
      ? { id: code.shortcode, entity: entity.data }
      : null;
  });
  const repeated = repeatedSingularAttachmentTargets(
    requested.flatMap((ref) => (ref ? [ref] : [])),
  );
  if (repeated.size > 0) {
    const presets = requested.map((ref): BatchManyOutcome | undefined =>
      ref && repeated.has(ref.id)
        ? { ok: false, error: repeatedSingularAttachmentError() }
        : undefined,
    );
    // Preserve per-item order and receipts for every unrelated target.
    return presets;
  }
  if (hasReceiptKey(context)) return null;
  // Bytes must move before any write transaction opens.
  if (boundTransaction(context.principal.context.db)) return null;
  const plan = planAttachFileBatch(items);
  if (!plan) return null;
  const handled = plan.flatMap((input, index) =>
    input ? [{ index, input }] : [],
  );
  if (handled.length < 2) return null;

  let started = false;
  let outcomes: AttachFileOutcome[];
  try {
    outcomes = await context.runOperation(async (operationContext) => {
      started = true;
      return attachFilesToEntities(
        operationContext.db,
        handled.map(({ input }) => input),
        operationContext.actorContext,
      );
    });
  } catch (error) {
    // Refused before any work: every item may still run on its own.
    if (!started) return null;
    // Work began and its outcome is unknown: never repeat it. The runner
    // already settled the failure into its public shape.
    const failed = items.map((): BatchManyOutcome | undefined => undefined);
    for (const { index } of handled) failed[index] = { ok: false, error };
    return failed;
  }
  const results = items.map((): BatchManyOutcome | undefined => undefined);
  for (const [position, { index }] of handled.entries()) {
    const outcome = outcomes[position];
    if (!outcome) continue;
    if (outcome.ok) results[index] = { ok: true, produced: outcome.response };
    // A rolled-back publication attached nothing: rerun that item alone.
    else if (!outcome.unpublished)
      results[index] = {
        ok: false,
        error: translateAttachFailure(outcome.error),
      };
  }
  return results;
}
