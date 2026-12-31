import { needsYouQuestionWireSchema } from "@cubby/schemas/needs-you";
import {
  productResearchActionInput,
  productResearchActionOut,
} from "@cubby/schemas/product-capture-research";
import {
  workCauseQueueInput,
  workCauseQueueOutput,
  workQueueRecordInput,
  workRecordChecksInput,
  workRecordChecksOutput,
  workResearchInput,
  workResearchOutput,
} from "@cubby/schemas/work-queue";
import {
  workDiagnostics,
  workRetryTarget,
  workStatus,
} from "@cubby/schemas/work-status";
import { z } from "zod";

import { ENTITY_ROOT_TAGS, type CacheTag } from "~/contracts/cache-policy";
import { defineContract, mutation, query } from "~/contracts/define";

/**
 * A record's open Needs you questions change with any entity write (an answer
 * or a reconcile closes them), so any of those writes must refresh the strip.
 */
const WORK_QUEUE_TAGS: readonly CacheTag[] = [
  ...ENTITY_ROOT_TAGS,
  ["problems"],
  ["workQueue"],
];

export const workQueueContract = defineContract(
  "workQueue",
  {
    research: query({
      native: { method: "research" },
      description:
        "Read the member's open Research records and resolved Research history.",
      input: workResearchInput,
      output: workResearchOutput,
      cache: { tags: WORK_QUEUE_TAGS, profile: "live-status" },
    }),
    researchAction: mutation({
      native: { method: "researchAction" },
      note: "Direct member action on a visible Research attempt",
      input: productResearchActionInput,
      output: productResearchActionOut,
      invalidates: ["runOnly"],
    }),
    causes: query({
      exposure: "capability",
      description:
        "List groups of outstanding record checks in your own member session. Follow nextCursor until null, including when a summary page has no groups. Keep coverage warnings from every page. Pass a group key as cause to page its records separately.",
      input: workCauseQueueInput.pick({
        cause: true,
        reason: true,
        order: true,
        cursor: true,
        limit: true,
      }),
      output: workCauseQueueOutput,
      cache: { tags: WORK_QUEUE_TAGS, profile: "live-status" },
    }),
    recordChecks: query({
      exposure: "capability",
      description:
        "Read open Work check keys, counts, coverage and Cubby link for one record in the authenticated member's scope. Returns canonical keys and counts only, without record names, free-form text, unrelated ids or raw URLs.",
      input: workRecordChecksInput,
      output: workRecordChecksOutput,
      cache: { tags: WORK_QUEUE_TAGS, profile: "live-status" },
    }),
    status: query({
      exposure: "capability",
      description:
        "Household kernel health: stuck count, backlog lag, and last completion. Use Work diagnostics for individual failures.",
      input: z.strictObject({}),
      output: workStatus,
      // Not entity roots: a status mounted in the shell must not refetch on every write.
      cache: { tags: [["run"], ["workQueue"]] },
    }),
    diagnostics: query({
      exposure: "capability",
      description:
        "Stuck work by producer and cause, raw failures, current household write-gate contention, and the latest Agent admission reason. Use machinery.backgroundWork for active, ready and waiting work.",
      input: z.strictObject({}),
      output: workDiagnostics,
      cache: { tags: [["workQueue"]], profile: "live-status" },
    }),
    retry: mutation({
      exposure: "capability",
      description:
        "Clear one blocked provider gate so its next call is admitted. Failed Runs retry through the Run's own retry action.",
      input: workRetryTarget,
      output: z.object({ retried: z.boolean() }),
      invalidates: ["runOnly"],
    }),
    forRecord: query({
      native: true,
      note: "Household record-detail strip; agents read machinery.needsYou instead",
      input: workQueueRecordInput,
      output: z.object({ items: z.array(needsYouQuestionWireSchema) }),
      cache: { tags: WORK_QUEUE_TAGS, profile: "live-status" },
    }),
  },
  { exposure: "view", mcpToolGroup: "activity" },
);
