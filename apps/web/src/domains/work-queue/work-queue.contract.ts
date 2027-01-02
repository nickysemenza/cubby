import { needsYouQuestionWireSchema } from "@cubby/schemas/needs-you";
import {
  productResearchActionInput,
  productResearchActionOut,
} from "@cubby/schemas/product-capture-research";
import {
  workAttemptsInput,
  workAttemptsOutput,
} from "@cubby/schemas/work-attempts";
import {
  workChecklistsInput,
  workChecklistsOutput,
} from "@cubby/schemas/work-checklists";
import { workLedgerInput, workLedgerOutput } from "@cubby/schemas/work-ledger";
import {
  workPriorityInput,
  workPriorityOutput,
} from "@cubby/schemas/work-priority";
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
  workReceiptsInput,
  workReceiptsOutput,
} from "@cubby/schemas/work-receipts";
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
      exposure: "capability",
      description:
        "Run an offered Chrome research action for a visible attempt. Use the attempt's Run and, when required, its connected device.",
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
      input: z.strictObject({ readOnly: z.boolean().optional() }),
      output: workStatus,
      // Not entity roots: a status mounted in the shell must not refetch on every write.
      cache: { tags: [["run"], ["workQueue"]] },
    }),
    attempts: query({
      note: "Member casebook history for one visible purchase, shipment or product",
      input: workAttemptsInput,
      output: workAttemptsOutput,
      cache: { tags: WORK_QUEUE_TAGS, profile: "live-status" },
    }),
    diagnostics: query({
      exposure: "capability",
      description:
        "Stuck work by producer and cause, raw failures, current household write-gate contention, and the latest Agent admission reason. Use machinery.backgroundWork for active, ready and waiting work.",
      input: z.strictObject({}),
      output: workDiagnostics,
      cache: { tags: [["workQueue"]], profile: "live-status" },
    }),
    priority: mutation({
      exposure: "capability",
      native: { method: "priority" },
      description:
        "Move up a visible Work outcome for the current member, undo a move up, or dismiss a boost. A boost lasts through verification or dismissal. Requires the current revision and leaves checks and source authority intact.",
      input: workPriorityInput,
      output: workPriorityOutput,
      invalidates: [],
    }),
    retry: mutation({
      exposure: "capability",
      description:
        "Clear one blocked provider gate so its next call is admitted. Failed Runs retry through the Run's own retry action.",
      input: workRetryTarget,
      output: z.object({ retried: z.boolean() }),
      invalidates: ["runOnly"],
    }),
    ledger: query({
      exposure: "capability",
      native: { method: "ledger" },
      description:
        "Read a ranked page of open record outcomes in your own member session. Filter by record or search, follow nextCursor until null, and retain any coverage warnings.",
      input: workLedgerInput,
      output: workLedgerOutput,
      cache: { tags: WORK_QUEUE_TAGS, profile: "live-status" },
    }),
    checklists: query({
      exposure: "capability",
      description:
        "Read the checklist rubric and live visible passing/open counts across all 39 Cubby record types (including USDA foods) in your own member session.",
      input: workChecklistsInput,
      output: workChecklistsOutput,
      cache: { tags: WORK_QUEUE_TAGS, profile: "browse" },
    }),
    receipts: query({
      exposure: "capability",
      description:
        "Read recent Run receipts visible in your own member session, including duration, AI calls, retries, cost, and visible helped records. Each shared receipt counts once in the household known-cost total.",
      input: workReceiptsInput,
      output: workReceiptsOutput,
      cache: { tags: [["run"], ["workQueue"]], profile: "live-status" },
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
