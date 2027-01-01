import { z } from "zod";

import { dataCheck, dataCheckEntity } from "./data-quality";
import { shortcodeEntities } from "./generated/entity-roster.gen";
import { anyShortcodeSchema } from "./identifier-fields";
import { nonEmptyTuple } from "./identifiers";

/**
 * Shared outcome identity, member priority state, control contract and ranking
 * policy for Cubby Work (one ranked ledger across entity types).
 */

const workOutcomeId = anyShortcodeSchema(nonEmptyTuple([...shortcodeEntities]));
const workOutcomeCheck = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/u);

export const workOutcome = z.strictObject({
  id: workOutcomeId,
  check: workOutcomeCheck,
});
export type WorkOutcome = { id: string; check: string };

/**
 * Stable lookup key for one `(record shortcode, outcome check)` pair.
 * Shortcodes never contain `:`, so `${id}:${check}` is injective.
 */
export function workOutcomeKey(outcome: WorkOutcome): string {
  return `${outcome.id}:${outcome.check}`;
}

export const CARRIER_TRACKING_CHECK = "carrier_tracking";

/** Controls need a quality publication or an evidence writer to verify completion. */
export function supportsWorkPriority(entity: string, check: string): boolean {
  if (entity === "shipment" && check === CARRIER_TRACKING_CHECK) return true;
  const quality = dataCheck.safeParse(check);
  return quality.success && dataCheckEntity[quality.data] === entity;
}

export const workPriorityMode = z.enum(["boost", "snooze"]);
export type WorkPriorityMode = z.infer<typeof workPriorityMode>;

export const workPriority = z.object({
  mode: workPriorityMode,
  until: z.iso.datetime().nullable(),
  reason: z.string().trim().min(1).max(280),
  revision: z.string().min(1).max(128),
});
export type WorkPriority = z.infer<typeof workPriority>;

const workPriorityIntent = z.enum(["boost", "snooze", "undo", "dismiss"]);

/**
 * Plain strict object with no schema-level refinements so MCP member-action
 * publication (`publishMemberAction` calling `.omit(...)`) works cleanly.
 * Cross-field `until` rules are enforced in `mutateWorkPriority`.
 */
export const workPriorityInput = z.strictObject({
  id: workOutcomeId,
  check: workOutcomeCheck,
  intent: workPriorityIntent,
  until: z.iso.datetime().optional(),
  reason: z.string().trim().min(1).max(280),
  revision: z.string().min(1).max(128).nullable(),
});
export type WorkPriorityInput = z.input<typeof workPriorityInput>;

export const workPriorityOutput = z.object({
  priority: workPriority.nullable(),
});
export type WorkPriorityOutput = z.infer<typeof workPriorityOutput>;

export type PriorityScoreInput = {
  urgent: boolean;
  waitingDays: number;
  ageDays: number | null;
  amount: number | null;
  fixableWeight: number;
  boosted: boolean;
};

/**
 * Tiered, bounded ranking weights:
 * - Urgency dominates (`URGENT_BONUS = 1000`), above any non-urgent boost.
 * - Member "Move up" (`BOOST_BONUS = 250`) outranks all normal work within its
 *   urgency tier (max normal score < 195).
 * - Static components are strictly bounded (`RECENCY_MAX = 30`,
 *   `VALUE_MAX = 25`, `FIXABLE_MAX = 30`, sum < 85).
 * - Fair aging (`AGING_MAX = 110 > 85`) strictly exceeds the maximum possible
 *   static score so every eligible outcome — even with `amount: null`,
 *   `fixableWeight: 0`, and old `ageDays` — eventually overtakes fresh work
 *   within its tier instead of starving forever. The squared curve gives
 *   early waits less weight and reaches half the aging maximum at 90 days.
 */
export const PRIORITY_SCORE_CONSTANTS = {
  urgentBonus: 1000,
  boostBonus: 250,
  recencyMax: 30,
  recencyHalfLifeDays: 14,
  recencyUndated: 10,
  valueMax: 25,
  valueLogScale: 4, // saturates at $10,000
  fixableMax: 30,
  agingMax: 110,
  agingHalfLifeDays: 90,
} as const;

function nonNegativeFinite(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Deterministic priority score for one eligible Work outcome. Higher scores
 * rank first.
 */
export function priorityScore(input: PriorityScoreInput): number {
  const c = PRIORITY_SCORE_CONSTANTS;
  const waitingDays = nonNegativeFinite(input.waitingDays);
  const fixableWeight = nonNegativeFinite(input.fixableWeight);

  const recency =
    input.ageDays === null
      ? c.recencyUndated
      : c.recencyMax /
        (1 + nonNegativeFinite(input.ageDays) / c.recencyHalfLifeDays);

  const absAmount =
    input.amount !== null && Number.isFinite(input.amount)
      ? Math.abs(input.amount)
      : 0;
  const value =
    absAmount > 0
      ? c.valueMax * Math.min(1, Math.log10(1 + absAmount) / c.valueLogScale)
      : 0;

  const fixable =
    fixableWeight > 0
      ? c.fixableMax * (fixableWeight / (fixableWeight + 1))
      : 0;

  const aging =
    waitingDays > 0
      ? c.agingMax / (1 + (c.agingHalfLifeDays / waitingDays) ** 2)
      : 0;

  const total =
    (input.urgent ? c.urgentBonus : 0) +
    (input.boosted ? c.boostBonus : 0) +
    recency +
    value +
    fixable +
    aging;

  return Math.round(total * 1000) / 1000;
}
