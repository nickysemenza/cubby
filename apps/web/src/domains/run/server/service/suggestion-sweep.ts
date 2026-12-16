import { fieldSuggestionsInput } from "@cubby/schemas/ai";
import type { RunId } from "@cubby/schemas/identifiers";
import { sweepFieldTargets } from "@cubby/schemas/run-fields";
import {
  supportedDecisionModelSchema,
  type SupportedDecisionModel,
} from "@cubby/schemas/values/ai/models";
import { z } from "zod";

import { spendingClassificationRevision } from "~/domains/expense/server/repo/expense-category-resolution";
import {
  suggestFields,
  type SuggestFieldsPorts,
} from "~/server/ai/fields/suggest";
import type { Database } from "~/server/db";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import { entityCommandSchema } from "~/server/entity-kernel/contracts";
import { executeEntity } from "~/server/entity-kernel/execute";
import { resolveLiveShortcodes } from "~/server/generic/shortcode/repo/shortcode-resolver";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";

const SUGGESTION_SWEEP_PAGE_SIZE = 100;

export type SuggestionSweepPorts = {
  /** Entity operations need the authenticated request's kernel services. */
  context: EntityKernelContext;
  decisionModel?: () => SupportedDecisionModel;
  suggest?: typeof suggestFields;
  suggestPorts?: SuggestFieldsPorts;
  /** Test seam that pauses after a persisted number of processed targets. */
  pauseAfter?: number;
};
const sweepListRowSchema = z.object({ id: z.string() });
const sweepRunInputSchema = sweepFieldTargets.element.extend({
  entity: fieldSuggestionsInput.shape.entity,
  model: supportedDecisionModelSchema.optional(),
  taxonomyRevision: z.string().optional(),
});
type SweepInput = z.infer<typeof sweepRunInputSchema>;
/** The stored input a field pass evaluates under, captured by its roster step. */
export async function suggestionSweepInput(
  db: Database,
  input: SweepInput,
  ports: Pick<SuggestionSweepPorts, "decisionModel" | "suggestPorts"> = {},
) {
  return sweepRunInputSchema.parse({
    ...input,
    model: ports.decisionModel?.() ?? ports.suggestPorts?.decisionModel,
    taxonomyRevision: await spendingClassificationRevision(db),
  });
}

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
  storedInput: unknown,
  ports: SuggestionSweepPorts,
  pageIndex: number,
  pageSize = SUGGESTION_SWEEP_PAGE_SIZE,
): Promise<RosterSuggestionTargetsPageResult> {
  const input = sweepRunInputSchema.parse(storedInput);
  const command = entityCommandSchema.parse({
    action: "list",
    entity: input.entity,
    filters: input.filters,
    pagination: { pageIndex, pageSize },
  });
  const listed = await executeEntity(ports.context, command);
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
  const uniqueEntityIds = new Set<string>();
  let queued = 0;
  for (const row of items) {
    const recordId = recordIds.get(row.id);
    if (!recordId) continue;
    queued += input.fields.length;
    uniqueEntityIds.add(recordId);
  }
  for (const recordId of uniqueEntityIds)
    await enqueueBackgroundJob({
      version: BACKGROUND_JOB_MESSAGE_VERSION,
      kind: "field_fill",
      entity: input.entity,
      recordId,
      fields: input.fields,
      runId,
    });
  return {
    queued,
    rowsSeen,
    totalCount,
    hasMore: items.length > 0 && rowsSeen < totalCount,
  };
}
