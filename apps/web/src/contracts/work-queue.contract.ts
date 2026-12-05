import {
  financialAccountShortcode,
  vendorAccountShortcode,
  vendorShortcode,
} from "@cubby/schemas/identifiers";
import {
  workCauseQueueInput,
  workCauseQueueOutput,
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

export const standingRuleRef = z.strictObject({
  entity: z.enum(["financialAccount", "vendor", "vendorAccount"]),
  target: z.union([
    financialAccountShortcode,
    vendorShortcode,
    vendorAccountShortcode,
  ]),
  key: z.string().regex(/^[a-f0-9]{64}$/u),
});

export const standingRule = standingRuleRef.extend({
  name: z.string(),
  coverage: z.string(),
  source: z.string().nullable(),
  setBy: z.string().nullable(),
  setAt: z.iso.datetime().nullable(),
});

export const workQueueContract = defineContract(
  "workQueue",
  {
    standingRules: query({
      exposure: "internal",
      description:
        "Standing account identities, Vendor aliases and mail purchasers visible to the member.",
      input: z.strictObject({}),
      output: z.object({ rules: z.array(standingRule) }),
      cache: { tags: [["financialAccount"], ["vendor"], ["vendorAccount"]] },
    }),
    removeStandingRule: mutation({
      exposure: "internal",
      description:
        "Remove a standing answer from its owning record. Future questions use the remaining rules; accepted history stands.",
      input: standingRuleRef,
      output: z.object({ removed: z.boolean() }),
      invalidates: ["financialAccount", "vendor", "vendorAccountOnly"],
    }),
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
        "Retry one Stuck Ask or Pass, clearing its attempts and making it available. Retrying an unknown call requires a member and may charge again.",
      input: workRetryTarget,
      output: z.object({ retried: z.boolean() }),
      invalidates: ["runOnly"],
    }),
    queue: query({
      exposure: "internal",
      description:
        "Work causes and their overlapping counts. Pass a cause key to read records within that cause.",
      input: workCauseQueueInput,
      output: workCauseQueueOutput,
      cache: { tags: WORK_QUEUE_TAGS },
    }),
    forRecord: query({
      note: "Household record-detail strip; agents filter the queue instead",
      input: workQueueRecordInput,
      output: workQueueOutSchema,
      cache: { tags: WORK_QUEUE_TAGS, profile: "live-status" },
    }),
    workItemConsistency: query({
      exposure: "internal",
      description:
        "Compare the maintained WorkItem projection against live ScopeState and report missing, extra, or mismatched rows.",
      input: z.strictObject({}),
      output: z.object({
        consistent: z.boolean(),
        storedCount: z.number().int().nonnegative(),
        liveCount: z.number().int().nonnegative(),
        missingCount: z.number().int().nonnegative(),
        extraCount: z.number().int().nonnegative(),
        mismatchedCount: z.number().int().nonnegative(),
        sampleDriftingScopes: z.array(
          z.object({
            scopeKind: z.string(),
            scopeKey: z.string(),
            reason: z.enum(["missing", "extra", "mismatched"]),
          }),
        ),
      }),
      cache: { tags: [["workQueue"]], profile: "live-status" },
    }),
    rebuildWorkItems: mutation({
      exposure: "internal",
      description:
        "Transactionally rebuild the WorkItem projection from live ScopeState.",
      input: z.strictObject({}),
      output: z.object({ rowCount: z.number().int().nonnegative() }),
      invalidates: ["runOnly"],
    }),
  },
  { exposure: "view", mcpToolGroup: "activity" },
);
