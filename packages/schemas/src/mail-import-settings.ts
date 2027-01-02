import { z } from "zod";

import { ledgerPartyShortcode } from "./identifier-fields";
import { mailSearchProgress } from "./mailbox-research";
import { syncActivityDay } from "./sync-activity";
import { CREDIT_SOURCE_IDS, FUNDING_SOURCE_IDS } from "./values/ai/funding";
import { mapRecord } from "./values/record";

const mailboxId = z.string().min(1);
const pauseReason = z.string().trim().min(1).max(280);
const mailControlRevision = z.string().regex(/^mail_[a-f0-9]{32}$/);
const mailSourceControl = z.strictObject({
  revision: mailControlRevision,
  pauseReason: pauseReason.nullable(),
});
const mailSourceChange = z.discriminatedUnion("intent", [
  z.strictObject({
    intent: z.literal("pause"),
    revision: mailControlRevision.nullable(),
    reviewRevision: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .optional(),
    reason: pauseReason,
  }),
  z.strictObject({ intent: z.literal("undo"), revision: mailControlRevision }),
]);
export type MailSourceChange = z.infer<typeof mailSourceChange>;

/** Stored switch: automatic Mail import runs only for listed mailboxes. */
export const mailImportSettings = z
  .strictObject({
    enabledMailboxes: z.array(mailboxId),
    historyEnabledAt: z.iso.datetime().nullable().default(null),
    householdReceiptLookupConnections: z.array(z.string()).default([]),
    /**
     * Retired. A Worker from before the migration can still park a mailbox
     * here during a deploy. Reading restores the switch it turned off, and the
     * next write drops the key.
     */
    controlledPauses: z
      .array(z.strictObject({ mailboxId, enabledBefore: z.boolean() }))
      .optional(),
  })
  .transform(({ controlledPauses = [], enabledMailboxes, ...settings }) => {
    const parked = controlledPauses.flatMap((pause) =>
      pause.enabledBefore ? [pause.mailboxId] : [],
    );
    return {
      ...settings,
      enabledMailboxes: parked.length
        ? [...new Set([...enabledMailboxes, ...parked])].sort()
        : enabledMailboxes,
    };
  });

/** Pause controls stored alongside the switch, tied to its current row version. */
export const mailImportControlsMetadata = z
  .strictObject({
    settingsRevision: z.string(),
    mailboxControls: z.record(mailboxId, mailSourceControl).optional(),
    historyControl: mailSourceControl
      .extend({ previousEnabledAt: z.iso.datetime().nullable() })
      .optional(),
  })
  .transform(
    ({ settingsRevision: _settingsRevision, ...controls }) => controls,
  );
export type MailImportSettings = z.infer<typeof mailImportSettings> &
  z.infer<typeof mailImportControlsMetadata>;

/** A funding source's spend in the current window; no source has a window budget. */
const sourceUse = z.strictObject({ spentUsd: z.number().nonnegative() });

/**
 * Frontier chat-model spend in the current fixed UTC window, reported for
 * diagnostics only (ADR 0045). Each included source sums standard API cost.
 */
const aiBudgetStatus = z.strictObject({
  windowStart: z.iso.datetime(),
  windowEnd: z.iso.datetime(),
  ...mapRecord(FUNDING_SOURCE_IDS, () => sourceUse),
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
 * funding refusal (a Console spend limit or a spent credit balance) until the
 * date it names or the window end (`until`), probed once per window; `reason`
 * keeps the provider's raw refusal.
 */
const fundingRefusalState = z.strictObject({
  state: z.enum(["available", "refused"]),
  until: z.iso.datetime().nullable(),
  reason: z.string().nullable(),
});

/** The funding sources whose recorded refusal a member can clear. */
export const fundingRefusalSource = z.enum(CREDIT_SOURCE_IDS);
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
    ])
    .nullable(),
  until: z.iso.datetime().nullable(),
});
export type FundingAvailability = z.infer<typeof fundingAvailability>;

const withAvailability = { availability: fundingAvailability };

/**
 * Household-wide frontier AI funding (ADR 0045): provider credit refusals and
 * the plan's state decide when background work waits.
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
  ...mapRecord(CREDIT_SOURCE_IDS, () =>
    sourceUse.extend(fundingRefusalState.shape).extend(withAvailability),
  ),
  plan: sourceUse
    .extend(chatGptPlanAvailability.shape)
    .extend(withAvailability),
});
export type AiFundingStatus = z.infer<typeof aiFundingStatus>;

export const historicalMailImportInput = z.strictObject({
  enabled: z.boolean(),
  sourceControl: mailSourceChange.optional(),
});

export const mailImportStatus = z.strictObject({
  historicalEnabled: z.boolean(),
  historyControl: mailSourceControl.optional(),
  mailboxes: z.array(
    z.strictObject({
      mailboxId,
      label: z.string(),
      enabled: z.boolean(),
      control: mailSourceControl.optional(),
      householdReceiptLookup: z.boolean(),
      searches: mailSearchProgress,
      /** Targeted searches finished per household day, and the latest finish. */
      searchDays: z.array(syncActivityDay),
      lastSearchAt: z.iso.datetime().nullable(),
      /** When Cubby last read this mailbox, for new mail or a history search. */
      lastCheckedAt: z.iso.datetime().nullable(),
    }),
  ),
});
export type MailImportStatus = z.infer<typeof mailImportStatus>;

export const setMailImportInput = z.strictObject({
  mailboxId,
  enabled: z.boolean(),
  member: ledgerPartyShortcode.optional(),
  sourceControl: mailSourceChange.optional(),
});
export type SetMailImportInput = z.infer<typeof setMailImportInput>;
export type SetHouseholdReceiptLookupInput = Omit<
  SetMailImportInput,
  "sourceControl"
>;

/** Maximum pending vendor or charge searches one backfill step advances. */
export const MAIL_BACKFILL_MAX_QUERIES = 5;
