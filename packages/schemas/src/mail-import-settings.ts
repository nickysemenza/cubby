import { z } from "zod";

import { mailSearchProgress } from "./mailbox-research";

const mailboxId = z.string().min(1);

/** Stored switch: automatic Mail import runs only for listed mailboxes. */
export const mailImportSettings = z.strictObject({
  enabledMailboxes: z.array(mailboxId),
  historyEnabledAt: z.iso.datetime().nullable().default(null),
  /** A member-selected import parks queued automatic work until explicit resume. */
  controlledPauses: z
    .array(z.strictObject({ mailboxId, enabledBefore: z.boolean() }))
    .default([]),
});
export type MailImportSettings = z.infer<typeof mailImportSettings>;

/** A funding source's spend in the current window; no source has a window budget. */
const sourceUse = z.strictObject({ spentUsd: z.number().nonnegative() });

/**
 * Frontier chat-model spend in the current fixed UTC window, reported for
 * diagnostics only: no source has a spend limit (ADR 0027). `credit`,
 * `openaiCredit` and `plan` sum standard API cost separately for the two
 * provider credit pools and ChatGPT plan; `paid` sums charged cost.
 */
const aiBudgetStatus = z.strictObject({
  windowStart: z.iso.datetime(),
  windowEnd: z.iso.datetime(),
  credit: sourceUse,
  openaiCredit: sourceUse,
  plan: sourceUse,
  paid: sourceUse,
});
export type AiBudgetStatus = z.infer<typeof aiBudgetStatus>;

/**
 * Whether the household ChatGPT plan can carry background work now:
 * `paused` after a recorded quota refusal until its reset (`until`);
 * `reason` keeps the raw refusal or connection diagnostic.
 */
const chatGptPlanAvailability = z.strictObject({
  state: z.enum([
    "available",
    "paused",
    "disconnected",
    "needs_reauthorization",
  ]),
  until: z.iso.datetime().nullable(),
  reason: z.string().nullable(),
});
export type ChatGptPlanAvailability = z.infer<typeof chatGptPlanAvailability>;

/**
 * Whether a provider accepts this funding source: `refused` after a recorded
 * funding refusal (a Console spend limit, a spent credit balance, an empty AI
 * Gateway balance) until the date it names or the window end (`until`), probed
 * once per window; `reason` keeps the provider's raw refusal.
 */
const fundingRefusalState = z.strictObject({
  state: z.enum(["available", "refused"]),
  until: z.iso.datetime().nullable(),
  reason: z.string().nullable(),
});

/** The funding sources whose recorded refusal a member can clear. */
export const fundingRefusalSource = z.enum(["credit", "openaiCredit", "paid"]);
export type FundingRefusalSource = z.infer<typeof fundingRefusalSource>;

/**
 * Whether work can draw this source now, derived on the server from its
 * recorded refusal or connection state. `blocker`
 * names why not; `until` is when it recovers by itself, if known.
 */
const fundingAvailability = z.strictObject({
  usable: z.boolean(),
  blocker: z
    .enum([
      "provider_refused",
      "plan_limit",
      "disconnected",
      "needs_reauthorization",
      "gateway_balance_empty",
    ])
    .nullable(),
  until: z.iso.datetime().nullable(),
});
export type FundingAvailability = z.infer<typeof fundingAvailability>;

const withAvailability = { availability: fundingAvailability };

/**
 * Household-wide frontier AI funding (ADR 0027): provider credit refusals, the
 * plan's state and the paid gateway refusal decide when background work waits.
 */
export const aiFundingStatus = aiBudgetStatus.extend({
  /**
   * Background work waiting for funding: funding-paused Runs and the
   * evaluations, embeddings and image jobs the funding wake brings back.
   * `resumeAt` is when they retry on their own, null when nothing waits.
   */
  waiting: z.strictObject({
    resumeAt: z.iso.datetime().nullable(),
    runs: z.number().int().nonnegative(),
    work: z.number().int().nonnegative(),
  }),
  credit: sourceUse.extend(fundingRefusalState.shape).extend(withAvailability),
  openaiCredit: sourceUse
    .extend(fundingRefusalState.shape)
    .extend(withAvailability),
  plan: sourceUse
    .extend(chatGptPlanAvailability.shape)
    .extend(withAvailability),
  paid: sourceUse.extend(fundingRefusalState.shape).extend(withAvailability),
});
export type AiFundingStatus = z.infer<typeof aiFundingStatus>;

export const historicalMailImportInput = z.strictObject({
  enabled: z.boolean(),
});

export const mailImportStatus = z.strictObject({
  historicalEnabled: z.boolean(),
  mailboxes: z.array(
    z.strictObject({
      mailboxId,
      label: z.string(),
      enabled: z.boolean(),
      searches: mailSearchProgress,
    }),
  ),
});
export type MailImportStatus = z.infer<typeof mailImportStatus>;

export const setMailImportInput = z.strictObject({
  mailboxId,
  enabled: z.boolean(),
});
export type SetMailImportInput = z.infer<typeof setMailImportInput>;
