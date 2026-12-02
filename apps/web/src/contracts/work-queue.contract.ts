import {
  workQueueInput,
  workQueueOutSchema,
  workQueueRecordInput,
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
 * The work sources read records, their related evidence and ownership, data
 * exceptions, Runs, findings and Problems diagnostics (every entity root,
 * `run` included), so any of those writes must refresh it (a resolved gap
 * leaves the record strip at once).
 */
const WORK_QUEUE_TAGS: readonly CacheTag[] = [
  ...ENTITY_ROOT_TAGS,
  ["problems"],
  // Suggestion and connection reviews refresh the pending-suggestions source.
  ["workQueue"],
];

export const workQueueContract = defineContract(
  "workQueue",
  {
    status: query({
      exposure: "capability",
      description:
        "Household kernel health: stuck count, backlog lag, and last completion. Use Work diagnostics or machinery.read for individual failures.",
      input: z.strictObject({}),
      output: workStatus,
      // Not entity roots: a status mounted in the shell must not refetch on every write.
      cache: { tags: [["run"], ["workQueue"]] },
    }),
    diagnostics: query({
      description:
        "Kernel scopes, asks and passes by kind: due, claimed, waiting, oldest waiting and raw failures.",
      input: z.strictObject({
        cursor: z.string().optional(),
        pageSize: z.number().int().min(1).max(100).default(25),
      }),
      output: workDiagnostics,
      cache: { tags: [["workQueue"]], profile: "live-status" },
    }),
    retry: mutation({
      description:
        "Retry one Stuck scope, ask or pass, clearing its attempts and making it available. Retrying an unknown call requires a member and may charge again.",
      input: workRetryTarget,
      output: z.object({ retried: z.boolean() }),
      invalidates: ["runOnly"],
    }),
    queue: query({
      exposure: "internal",
      description:
        "Live source projection for the browser work list, with entity, owner, family, executor and reason filters.",
      input: workQueueInput,
      output: workQueueOutSchema,
      cache: { tags: WORK_QUEUE_TAGS },
    }),
    forRecord: query({
      note: "Household record-detail strip; agents filter the queue instead",
      input: workQueueRecordInput,
      output: workQueueOutSchema,
      cache: { tags: WORK_QUEUE_TAGS, profile: "live-status" },
    }),
  },
  { exposure: "view", mcpToolGroup: "activity" },
);
