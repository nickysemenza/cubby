import { fieldSuggestionsInput } from "@cubby/schemas/ai";
import type { RunId } from "@cubby/schemas/identifiers";
import { sweepFieldTargets } from "@cubby/schemas/run-fields";
import { z } from "zod";

import {
  canFillInBackground,
  fieldsPlanOf,
} from "~/server/ai/fields/repo/plan";
import type { Database } from "~/server/db";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import { entityCommandSchema } from "~/server/entity-kernel/contracts";
import { executeEntity } from "~/server/entity-kernel/execute";
import { resolveLiveShortcodes } from "~/server/generic/shortcode/repo/shortcode-resolver";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJobs,
} from "~/server/worker/background-jobs";

const SUGGESTION_SWEEP_PAGE_SIZE = 100;

const sweepListRowSchema = z.object({ id: z.string() });
const sweepRunInputSchema = sweepFieldTargets.element.extend({
  entity: fieldSuggestionsInput.shape.entity,
});

export type RosterSuggestionTargetsPageResult = {
  queued: number;
  rowsSeen: number;
  totalCount: number;
  hasMore: boolean;
};

/**
 * Queues the `fields` job for one bounded page of listed records, owned by
 * the Sweep.
 */
export async function rosterSuggestionTargetsPage(
  db: Database,
  runId: RunId,
  target: z.output<typeof sweepFieldTargets.element>,
  context: EntityKernelContext,
  pageIndex: number,
  pageSize = SUGGESTION_SWEEP_PAGE_SIZE,
): Promise<RosterSuggestionTargetsPageResult> {
  const input = sweepRunInputSchema.parse(target);
  const requested = new Set(input.fields);
  const fields = fieldsPlanOf(input.entity)
    ?.fields.filter(
      (field) => requested.has(field.key) && canFillInBackground(field),
    )
    .map((field) => field.key);
  if (!fields?.length)
    return { queued: 0, rowsSeen: 0, totalCount: 0, hasMore: false };
  const command = entityCommandSchema.parse({
    action: "list",
    entity: input.entity,
    filters: input.filters,
    pagination: { pageIndex, pageSize },
  });
  const listed = await executeEntity(context, command);
  if (listed.action !== "list")
    throw new Error("Suggestion sweep target read returned a non-list result");
  const items = z.array(sweepListRowSchema).parse(listed.items);
  const totalCount = z.number().parse(listed.meta.totalCount);
  const rowsSeen = pageIndex * pageSize + items.length;
  const recordIds = await resolveLiveShortcodes(
    db,
    items.map((row) => row.id),
    input.entity,
  );
  const jobs = [...new Set(recordIds.values())].map((recordId) => ({
    version: BACKGROUND_JOB_MESSAGE_VERSION,
    kind: "field_fill" as const,
    entity: input.entity,
    recordId,
    fields,
    runId,
  }));
  if (jobs.length && !(await enqueueBackgroundJobs(jobs)))
    throw new Error("The field sweep queue is unavailable");
  return {
    queued: jobs.length * fields.length,
    rowsSeen,
    totalCount,
    hasMore: items.length > 0 && rowsSeen < totalCount,
  };
}
