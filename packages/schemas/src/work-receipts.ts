import { z } from "zod";

import { entitySchema } from "./entity";
import { runShortcode } from "./identifiers";
import { runPurpose, runStatus } from "./run-fields";

export const workReceiptCostKind = z.enum([
  "known",
  "plan",
  "not_reported",
  "none",
]);
export type WorkReceiptCostKind = z.infer<typeof workReceiptCostKind>;

export const workReceiptHelpedRecord = z.object({
  entity: entitySchema,
  id: z.string().min(1),
  name: z.string(),
});
export type WorkReceiptHelpedRecord = z.infer<typeof workReceiptHelpedRecord>;

export const workReceiptItem = z.object({
  runId: runShortcode,
  title: z.string().min(1),
  purpose: runPurpose,
  status: runStatus,
  startedAt: z.iso.datetime(),
  endedAt: z.iso.datetime().nullable(),
  durationMs: z.int().nonnegative().nullable(),
  aiCalls: z.int().nonnegative(),
  retries: z.int().nonnegative(),
  costKind: workReceiptCostKind,
  knownCost: z.number().nonnegative(),
  hasPlanCalls: z.boolean(),
  hasUnpricedCalls: z.boolean(),
  whatHappened: z.string(),
  helped: z.array(workReceiptHelpedRecord),
});
export type WorkReceiptItem = z.infer<typeof workReceiptItem>;

export const workReceiptsSummary = z.object({
  receiptCount: z.int().nonnegative(),
  knownCost: z.number().nonnegative(),
  includedInPlanCount: z.int().nonnegative(),
  notReportedCount: z.int().nonnegative(),
  noAiCallsCount: z.int().nonnegative(),
  totalRecordUses: z.int().nonnegative(),
  naiveDoubleCountedCost: z.number().nonnegative(),
});
export type WorkReceiptsSummary = z.infer<typeof workReceiptsSummary>;

export const workReceiptsInput = z.strictObject({
  limit: z.int().min(1).max(100).default(50),
});
export type WorkReceiptsInput = z.input<typeof workReceiptsInput>;

export const workReceiptsOutput = z.object({
  observedAt: z.iso.datetime(),
  summary: workReceiptsSummary,
  items: z.array(workReceiptItem),
});
export type WorkReceiptsOutput = z.infer<typeof workReceiptsOutput>;

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

/**
 * Single-owner receipt total rule: each receipt's known cost counts ONCE in
 * the household total even when the same receipt helped multiple records.
 */
export function summarizeWorkReceipts(
  items: readonly Pick<
    WorkReceiptItem,
    "costKind" | "knownCost" | "helped" | "hasPlanCalls" | "hasUnpricedCalls"
  >[],
): WorkReceiptsSummary {
  let knownCost = 0;
  let includedInPlanCount = 0;
  let notReportedCount = 0;
  let noAiCallsCount = 0;
  let totalRecordUses = 0;
  let naiveDoubleCountedCost = 0;

  for (const item of items) {
    const uses = item.helped.length;
    totalRecordUses += uses;
    if (item.costKind === "known") {
      knownCost += item.knownCost;
      naiveDoubleCountedCost += item.knownCost * Math.max(1, uses);
    } else if (item.costKind === "plan") {
      includedInPlanCount += 1;
    } else if (item.costKind === "not_reported") {
      notReportedCount += 1;
    } else {
      noAiCallsCount += 1;
    }
  }

  return {
    receiptCount: items.length,
    knownCost: roundUsd(knownCost),
    includedInPlanCount,
    notReportedCount,
    noAiCallsCount,
    totalRecordUses,
    naiveDoubleCountedCost: roundUsd(naiveDoubleCountedCost),
  };
}
