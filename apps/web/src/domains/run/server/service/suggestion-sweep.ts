import { fieldSuggestionsInput } from "@cubby/schemas/ai";
import type { RunId } from "@cubby/schemas/identifiers";
import { sweepFieldTargets } from "@cubby/schemas/run-fields";
import { z } from "zod";

import { settledPredictions } from "~/server/ai/fields/repo/field-answer";
import {
  canFillInBackground,
  namedFieldsPlanOf,
} from "~/server/ai/fields/repo/plan";
import type { Database } from "~/server/db";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import { entityCommandSchema } from "~/server/entity-kernel/contracts";
import { executeEntity } from "~/server/entity-kernel/execute";
import { resolveLiveShortcodes } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { createLogger } from "~/server/observability/log";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJobs,
} from "~/server/worker/background-jobs";

const log = createLogger("suggestion-sweep");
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

/** Preview and dispatch must use the same member, filters and eligible fields. */
async function readFieldPage(
  target: z.output<typeof sweepFieldTargets.element>,
  context: EntityKernelContext,
  pageIndex: number,
  pageSize: number,
) {
  const input = sweepRunInputSchema.parse(target);
  const requested = new Set(input.fields);
  const plan = namedFieldsPlanOf(input.entity);
  const fields = plan?.fields.filter(
    (field) => requested.has(field.key) && canFillInBackground(field),
  );
  if (!plan || !fields?.length) return null;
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
  return { input, plan, fields, items, totalCount };
}

export async function estimateFieldRecords(
  context: EntityKernelContext,
  targets: z.output<typeof sweepFieldTargets>,
) {
  // A record counts once per requested scope, even for several fields.
  // Bound concurrent list reads when the member selects all entities.
  let count = 0;
  for (let i = 0; i < targets.length; i += 3) {
    const pages = await Promise.all(
      targets
        .slice(i, i + 3)
        .map((target) => readFieldPage(target, context, 0, 1)),
    );
    for (const page of pages) count += page?.totalCount ?? 0;
  }
  return count;
}

/**
 * Queues the `fields` job for one bounded page of listed records, owned by
 * the Sweep. A page checks its stored answers together, so a record with
 * nothing left to ask costs no job.
 */
export async function rosterSuggestionTargetsPage(
  db: Database,
  runId: RunId,
  target: z.output<typeof sweepFieldTargets.element>,
  context: EntityKernelContext,
  pageIndex: number,
  pageSize = SUGGESTION_SWEEP_PAGE_SIZE,
): Promise<RosterSuggestionTargetsPageResult> {
  const page = await readFieldPage(target, context, pageIndex, pageSize);
  if (!page) return { queued: 0, rowsSeen: 0, totalCount: 0, hasMore: false };
  const { input, plan, fields, items, totalCount } = page;
  const rowsSeen = pageIndex * pageSize + items.length;
  const recordIds = await resolveLiveShortcodes(
    db,
    items.map((row) => row.id),
    input.entity,
  );
  const listed = [...new Set(recordIds.values())];
  const settled = await settledPredictions(db, plan, fields, listed);
  const jobs = listed.flatMap((recordId) => {
    const open = fields.flatMap(({ key }) =>
      settled.get(recordId)?.has(key) ? [] : [key],
    );
    return open.length
      ? [
          {
            version: BACKGROUND_JOB_MESSAGE_VERSION,
            kind: "field_fill" as const,
            entity: input.entity,
            recordId,
            fields: open,
            runId,
          },
        ]
      : [];
  });
  if (jobs.length && !(await enqueueBackgroundJobs(jobs)))
    throw new Error("The field sweep queue is unavailable");
  if (jobs.length >= 10)
    log.info("field_fill_batch_enqueued", {
      producer: "suggestion_sweep",
      queued: jobs.length,
      sources: { [input.entity]: listed.length },
      targets: { [input.entity]: jobs.length },
    });
  return {
    queued: jobs.reduce((count, job) => count + job.fields.length, 0),
    rowsSeen,
    totalCount,
    hasMore: items.length > 0 && rowsSeen < totalCount,
  };
}
