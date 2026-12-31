import {
  countProgress,
  cursorProgress,
  fractionProgress,
  freshnessProgress,
  type ActiveWorkRun,
  type BackgroundGoalAccount,
  type BackgroundGoalEntry,
  type BackgroundGoalSource,
  type GoalProgress,
} from "@cubby/schemas/background-overview";
import type { ProviderGateState } from "@cubby/schemas/provider-gate";
import { runStatus } from "@cubby/schemas/run-fields";
import type { ScheduledJobs } from "@cubby/schemas/scheduled-jobs";
import { countLabel } from "@cubby/schemas/values/pluralize";
import {
  SYSTEM_UPKEEP_GOAL_ID,
  WORK_GOAL_LABEL,
  type WorkGoalId,
} from "@cubby/schemas/values/work-goals";

import { householdLocalDate } from "~/lib/household-date";
import { formatCount as fc } from "~/lib/number-format";
import type { LiveScheduledJobKey } from "~/lib/schedule-descriptors";

import type {
  AccountBucketRow,
  BackgroundOverviewSnapshot,
} from "./background-overview-inputs";
import {
  formatClockShort as clock,
  formatDayShort as day,
  fractionMeasure,
  goalStateLabel,
  makeBlocker,
  makeGoal,
  makeGoalSource,
  quietHoursBlocker,
  rateLimitBlocker,
  safeAccountCode,
  safePartyCode,
  safeVendorCode,
  unknownGoal,
} from "./overview-shared";

export type GoalProjectionContext = {
  now: Date;
  snapshot: BackgroundOverviewSnapshot;
  jobs: ScheduledJobs;
  activeItems: ActiveWorkRun[];
  quietActive: boolean;
  quietUntilIso: string | null;
  providerGates: ProviderGateState[];
  jobByKey: Map<string, ScheduledJobs["jobs"][number]>;
};

type GoalState = BackgroundGoalEntry["state"];
type JobEntry = ScheduledJobs["jobs"][number];
type ScorecardEntry = NonNullable<
  BackgroundOverviewSnapshot["quality"]
>["entityScorecard"][number];

const qBlocker = (ctx: GoalProjectionContext) =>
  quietHoursBlocker(ctx.quietActive, ctx.quietUntilIso);
const qLabel = (ctx: GoalProjectionContext) =>
  ctx.quietActive ? "Quiet hours" : null;
const isRunning = (ctx: GoalProjectionContext, id: WorkGoalId) =>
  ctx.activeItems.some((r) => r.goalId === id);

const activeGate = (
  ctx: GoalProjectionContext,
  provider: ProviderGateState["provider"],
) =>
  ctx.providerGates.find(
    (g) =>
      g.provider === provider &&
      g.status !== "open" &&
      g.blockedUntil &&
      Date.parse(g.blockedUntil) > ctx.now.getTime(),
  );

function scheduledState(
  ctx: GoalProjectionContext,
  job: JobEntry | undefined,
  paused: boolean,
): GoalState {
  if (paused) return "paused";
  if (job?.outcome === "running") return "running";
  if (job?.outcome === "failed") return "failed";
  if (!ctx.jobs.schedulerAvailable || job?.outcome === "unobserved")
    return "unknown";
  return "waiting";
}

function workState(
  ctx: GoalProjectionContext,
  id: WorkGoalId,
  hasOpen: boolean,
): GoalState {
  if (isRunning(ctx, id)) return "running";
  return hasOpen ? "waiting" : "done";
}

function bucketAccount(
  a: AccountBucketRow,
  fields: Pick<
    BackgroundGoalAccount,
    "progress" | "state" | "stateLabel" | "reason"
  > & { blocker?: string | null; measures?: BackgroundGoalAccount["measures"] },
): BackgroundGoalAccount {
  return {
    vendorAccountId: safeAccountCode(a.vendorAccountShortcode),
    vendorId: safeVendorCode(a.vendorShortcode),
    label: `${a.vendorName} · ${a.memberName}`,
    memberShortcode: safePartyCode(a.memberShortcode),
    blocker: fields.blocker ?? null,
    countsShared: a.countsShared,
    measures: null,
    ...fields,
  };
}

function wrapAccounts(
  accounts: BackgroundGoalAccount[],
  opts: {
    id: string;
    label: string;
    progress: GoalProgress;
    state: GoalState;
    stateLabel?: string;
    reason: string;
    blocker?: string | null;
    nextAt?: string | null;
    accountsTotal: number;
  },
): BackgroundGoalSource[] {
  return accounts.length ? [makeGoalSource({ ...opts, accounts })] : [];
}

function buildFindOldMailGoal(ctx: GoalProjectionContext): BackgroundGoalEntry {
  const on = ctx.snapshot.historyEnabledAt !== null;
  if (on && !ctx.snapshot.mailboxes) {
    return unknownGoal(
      "find_old_order_email",
      "Mail search progress is unavailable.",
    );
  }
  let doneTotal = 0;
  let allTotal = 0;
  const sources = (ctx.snapshot.mailboxes ?? []).map((mb) => {
    doneTotal += mb.searchesCompleted;
    allTotal += mb.searchesTotal;
    const done =
      mb.searchesTotal > 0 && mb.searchesCompleted >= mb.searchesTotal;
    const state: GoalState = !on ? "off" : done ? "done" : "waiting";
    const left = Math.max(0, mb.searchesTotal - mb.searchesCompleted);
    return makeGoalSource({
      id: `find-old-mail:${mb.memberShortcode}:${mb.mailboxOrdinal}`,
      label: `${mb.memberName} · Gmail historical search`,
      memberShortcode: safePartyCode(mb.memberShortcode),
      progress: fractionProgress(
        mb.searchesCompleted,
        mb.searchesTotal,
        "searches",
      ),
      state,
      stateLabel: goalStateLabel(state, {
        done: "Complete",
        waiting: "Pending",
      }),
      reason: on
        ? `${fc(left)} queries remaining.`
        : "Historical search switch is off.",
      blocker: on ? null : "Historical search switch is off",
    });
  });
  const allDone = allTotal > 0 && doneTotal >= allTotal;
  const state: GoalState = !on
    ? "off"
    : workState(ctx, "find_old_order_email", !allDone);
  const detail =
    sources
      .map((s) => `${s.label.split(" · ")[0]}: ${s.progress.label}`)
      .join(" · ") || null;
  return makeGoal({
    id: "find_old_order_email",
    progress: fractionProgress(doneTotal, allTotal, "searches", { detail }),
    state,
    reason: on
      ? `${fc(Math.max(0, allTotal - doneTotal))} historical searches left across connected mailboxes.`
      : "Search of older mail is turned off. Mail Cubby already holds still imports.",
    blocker: on
      ? null
      : makeBlocker(
          "Turned off by member",
          "member",
          null,
          "Until turned on by a member",
        ),
    sources,
  });
}

function buildReadNewMailGoal(
  ctx: GoalProjectionContext,
  sourceByKey: Map<string, { lastSuccessfulCheckAt: string | null }>,
): BackgroundGoalEntry {
  const job = ctx.jobByKey.get("mailbox-discovery");
  if (!ctx.jobs.schedulerAvailable || !ctx.snapshot.sources) {
    return unknownGoal(
      "read_new_mail",
      "Scheduler or Sources status is unavailable.",
      {
        blocker: qBlocker(ctx),
      },
    );
  }
  const gate = activeGate(ctx, "gmail");
  const checkedAt =
    sourceByKey.get("gmail")?.lastSuccessfulCheckAt ?? ctx.jobs.lastMailCheck;
  const sources = (ctx.snapshot.mailboxes ?? []).map((mb) =>
    makeGoalSource({
      id: `read-new-mail:${mb.memberShortcode}:${mb.mailboxOrdinal}`,
      label: `${mb.memberName} · Gmail inbox`,
      memberShortcode: safePartyCode(mb.memberShortcode),
      progress: freshnessProgress(
        mb.lastPolledAt,
        mb.lastPolledAt
          ? `Checked ${clock(mb.lastPolledAt, ctx.now)}`
          : "Not yet checked",
      ),
      state: mb.lastPolledAt ? "done" : "waiting",
      stateLabel: mb.lastPolledAt ? "Current" : "Pending",
      reason: mb.lastPolledAt
        ? `Last polled at ${clock(mb.lastPolledAt, ctx.now)}.`
        : "No incremental poll recorded yet.",
      blocker: qLabel(ctx),
      nextAt: job?.nextRunAt ?? null,
    }),
  );
  const state = scheduledState(ctx, job, Boolean(gate));
  const reason = gate
    ? `${gate.label} paused until ${clock(gate.blockedUntil, ctx.now)}.`
    : state === "unknown"
      ? "Scheduler status unavailable."
      : checkedAt
        ? `Last mailbox check succeeded at ${clock(checkedAt, ctx.now)}.`
        : "Waiting for next scheduled Gmail poll.";
  return makeGoal({
    id: "read_new_mail",
    progress: freshnessProgress(
      checkedAt,
      checkedAt ? `Checked ${clock(checkedAt, ctx.now)}` : "Not yet checked",
      job?.nextRunAt ? `Next check ${clock(job.nextRunAt, ctx.now)}` : null,
    ),
    state,
    stateLabel: goalStateLabel(state, { paused: "Rate limited" }),
    reason,
    blocker: gate
      ? rateLimitBlocker(
          `${gate.label} rate limited`,
          gate.blockedUntil,
          ctx.now,
        )
      : qBlocker(ctx),
    nextAt: gate?.blockedUntil ?? job?.nextRunAt ?? null,
    sources,
  });
}

function buildSortRetainedMailGoal(
  ctx: GoalProjectionContext,
): BackgroundGoalEntry {
  const src = ctx.snapshot.sources;
  if (!src) {
    return unknownGoal(
      "sort_retained_mail",
      "Sources snapshot is unavailable.",
      {
        blocker: qBlocker(ctx),
        nextAt: ctx.quietUntilIso,
      },
    );
  }
  const { known, related, disregarded } = src.globalEmailFunnel;
  const decided = related + disregarded;
  const undecided = Math.max(0, known - decided);
  const waiting = src.mailImportQueue.waitingClassification;
  const sources = (src.mailByMember ?? []).map((e) => {
    const name =
      ctx.snapshot.memberNameByCode[e.ledgerPartyId] ?? e.ledgerPartyId;
    const w = e.queue.waitingClassification;
    return makeGoalSource({
      id: `sort-mail:${e.ledgerPartyId}`,
      label: `${name} · Saved mail`,
      memberShortcode: safePartyCode(e.ledgerPartyId),
      progress: fractionProgress(
        Math.max(0, e.funnel.known - w),
        e.funnel.known,
        "emails sorted",
        {
          detail:
            w > 0 ? `${fc(w)} waiting classification` : "All known mail sorted",
        },
      ),
      state: w > 0 ? "waiting" : "done",
      stateLabel: w > 0 ? `${fc(w)} waiting` : "Caught up",
      reason:
        w > 0
          ? `${fc(w)} messages queued for relevance sorting.`
          : "No unclassified messages waiting.",
      blocker: qLabel(ctx),
      nextAt: ctx.quietUntilIso,
    });
  });
  const state = workState(
    ctx,
    "sort_retained_mail",
    waiting > 0 || undecided > 0,
  );
  const reason =
    waiting > 0
      ? `${fc(waiting)} saved emails waiting to be classified before import.`
      : undecided > 0
        ? `${fc(undecided)} saved emails not yet classified.`
        : "Saved mail classification is caught up.";
  return makeGoal({
    id: "sort_retained_mail",
    progress: fractionProgress(decided, known, "emails sorted", {
      detail: `${fc(undecided)} undecided · ${fc(waiting)} waiting for classification`,
    }),
    state,
    stateLabel:
      state === "waiting" && waiting > 0
        ? `${fc(waiting)} waiting`
        : goalStateLabel(state),
    reason,
    blocker: qBlocker(ctx),
    nextAt: ctx.quietUntilIso,
    sources,
  });
}

function buildImportOrderEmailGoal(
  ctx: GoalProjectionContext,
): BackgroundGoalEntry {
  const nextAt =
    ctx.quietUntilIso ??
    ctx.jobByKey.get("purchase-discovery")?.nextRunAt ??
    null;
  const src = ctx.snapshot.sources;
  if (!src) {
    return unknownGoal(
      "import_order_email",
      "Sources snapshot is unavailable.",
      {
        blocker: qBlocker(ctx),
        nextAt,
      },
    );
  }
  const { linked, related, failed } = src.globalEmailFunnel;
  const q = src.mailImportQueue;
  const activeMailKeys = new Set(ctx.snapshot.activeMailImportKeys);
  const byMember = new Map<string, AccountBucketRow[]>();
  let anyShared = false;
  for (const row of ctx.snapshot.mailAccountRows) {
    if (row.countsShared) anyShared = true;
    const list = byMember.get(row.memberShortcode) ?? [];
    list.push(row);
    byMember.set(row.memberShortcode, list);
  }
  const sources = (src.mailByMember ?? []).map((e) => {
    const name =
      ctx.snapshot.memberNameByCode[e.ledgerPartyId] ?? e.ledgerPartyId;
    const acctRows = byMember.get(e.ledgerPartyId) ?? [];
    const accounts = acctRows.map((a) => {
      const running = activeMailKeys.has(
        `${a.memberShortcode}:${a.vendorShortcode}`,
      );
      return bucketAccount(a, {
        progress: countProgress(
          a.openCount,
          a.openCount === 1 ? "unlinked email" : "unlinked emails",
          {
            shared: a.countsShared,
            detail: a.countsShared ? "Shared across sibling brands" : null,
          },
        ),
        state: running ? "running" : "waiting",
        stateLabel: running ? "Importing" : "Queued",
        reason: a.countsShared
          ? "Other brands use the same sender, so these emails also count there."
          : `${countLabel(a.openCount, "related email", { formatted: true })} awaiting import.`,
      });
    });
    const mState: GoalState =
      e.queue.activeRuns > 0
        ? "running"
        : e.queue.readyToImport > 0 || e.funnel.related > e.funnel.linked
          ? "waiting"
          : "done";
    return makeGoalSource({
      id: `import-mail:${e.ledgerPartyId}`,
      label: `${name} · Retained order mail`,
      memberShortcode: safePartyCode(e.ledgerPartyId),
      progress: fractionProgress(
        e.funnel.linked,
        e.funnel.related,
        "emails linked",
        {
          detail: `${fc(e.queue.readyToImport)} ready · ${fc(e.funnel.failed)} failed`,
        },
      ),
      state: mState,
      stateLabel:
        e.queue.activeRuns > 0
          ? `Running (${e.queue.activeRuns})`
          : goalStateLabel(mState, { waiting: "Queued" }),
      reason:
        e.queue.activeRuns > 0
          ? `${countLabel(e.queue.activeRuns, "active run")} importing saved order emails.`
          : `${fc(e.queue.readyToImport)} emails ready for first admission.`,
      blocker: qLabel(ctx),
      nextAt: ctx.quietUntilIso,
      accounts,
      accountsTotal: acctRows[0]?.totalAccounts ?? 0,
    });
  });
  const state =
    q.activeRuns > 0
      ? "running"
      : workState(
          ctx,
          "import_order_email",
          q.readyToImport > 0 || related > linked,
        );
  return makeGoal({
    id: "import_order_email",
    progress: fractionProgress(linked, related, "emails linked", {
      detail: `${fc(failed)} failed · ${fc(q.readyToImport)} ready`,
    }),
    state,
    stateLabel: goalStateLabel(state, { waiting: "Queued" }),
    reason:
      q.lastHourCompletedRuns > 0
        ? `${fc(q.lastHourCompletedRuns)} runs, ${fc(q.lastHourCompletedEmails)} emails in the last hour.`
        : `${fc(q.readyToImport)} saved order emails ready for import.`,
    blocker:
      qBlocker(ctx) ??
      (failed > 0
        ? makeBlocker(`${fc(failed)} failed email imports`, "system")
        : null),
    nextAt,
    overlapNote: anyShared
      ? "Some brands share a sender, so an email can appear under more than one account. The total above counts each email once."
      : null,
    sources,
  });
}

function buildShopOrderHistoryGoal(
  ctx: GoalProjectionContext,
): BackgroundGoalEntry {
  const job = ctx.jobByKey.get("shop-sync");
  if (!ctx.jobs.schedulerAvailable || !ctx.snapshot.sources) {
    return unknownGoal(
      "shop_order_history",
      "Scheduler or Sources status is unavailable.",
      {
        blocker: qBlocker(ctx),
        nextAt: job?.nextRunAt ?? null,
      },
    );
  }
  const retryAt =
    activeGate(ctx, "shop")?.blockedUntil ??
    ctx.snapshot.sources.shopTimeline.activeRetryAt ??
    null;
  const rateLimited = Boolean(
    retryAt && Date.parse(retryAt) > ctx.now.getTime(),
  );
  const oldest =
    ctx.snapshot.shopBackfills
      .map((c) => c.oldestPlacedAt)
      .filter((v): v is string => Boolean(v))
      .sort()[0] ?? null;
  const sources = ctx.snapshot.shopBackfills.map((row) => {
    const sState: GoalState = rateLimited
      ? "paused"
      : row.runStatus === runStatus.enum.running
        ? "running"
        : "waiting";
    const oldestDay = row.oldestPlacedAt
      ? householdLocalDate(new Date(row.oldestPlacedAt))
      : null;
    return makeGoalSource({
      id: `shop:${row.memberShortcode}`,
      label: `${row.memberName} · Shop account`,
      memberShortcode: safePartyCode(row.memberShortcode),
      progress: cursorProgress(
        row.oldestPlacedAt,
        oldestDay,
        row.oldestPlacedAt
          ? `Back to ${day(row.oldestPlacedAt)}`
          : "No history cursor recorded",
        "Total Shop order history is unknown",
      ),
      state: sState,
      stateLabel: goalStateLabel(sState, { paused: "Rate limited" }),
      reason: rateLimited
        ? "Paused on Shop provider rate limit."
        : row.oldestPlacedAt
          ? `History walked back to ${day(row.oldestPlacedAt)}.`
          : "Waiting for next Shop sync pass.",
      blocker: rateLimited ? "Shop provider rate limit" : null,
      nextAt: retryAt ?? job?.nextRunAt ?? null,
    });
  });
  const state = scheduledState(ctx, job, rateLimited);
  const oldestLocal = oldest ? householdLocalDate(new Date(oldest)) : null;
  return makeGoal({
    id: "shop_order_history",
    progress: cursorProgress(
      oldest,
      oldestLocal,
      oldest ? `Back to ${day(oldest)}` : "No history cursor recorded",
      "Total order count is unknown",
    ),
    state,
    stateLabel: goalStateLabel(state, { paused: "Rate limited" }),
    reason: rateLimited
      ? `Shop rate limited; retry at ${clock(retryAt, ctx.now)}.`
      : oldest
        ? `Oldest Shop order reached is ${day(oldest)}.`
        : "Waiting for next Shop sync.",
    blocker: rateLimited
      ? rateLimitBlocker("Shop provider rate limit", retryAt, ctx.now)
      : qBlocker(ctx),
    nextAt: retryAt ?? job?.nextRunAt ?? null,
    sources,
  });
}

function buildItemizePurchasesGoal(
  ctx: GoalProjectionContext,
  card: ScorecardEntry | undefined,
): BackgroundGoalEntry {
  const item = card?.checkCounts?.purchase_itemization;
  if (!card || !item) {
    return unknownGoal(
      "itemize_purchases",
      "Quality snapshot is unavailable.",
      {
        blocker: qBlocker(ctx),
        nextAt: ctx.quietUntilIso,
      },
    );
  }
  const done = Math.max(0, item.applicable - item.open);
  const acct = card.checkCounts?.purchase_vendor_account;
  const noChrome = ctx.snapshot.chrome.connectedBrowsers === 0;
  const accounts = ctx.snapshot.itemizationAccountRows.map((a) =>
    bucketAccount(a, {
      progress: fractionProgress(a.done, a.total, "itemized", {
        detail: `${fc(a.openCount)} left`,
      }),
      state: "waiting",
      stateLabel: `${fc(a.openCount)} left`,
      reason: `${countLabel(a.openCount, "checked purchase", { formatted: true })} still need line items.`,
      blocker: noChrome ? "Chrome not connected" : null,
    }),
  );
  const state = workState(
    ctx,
    "itemize_purchases",
    item.open > 0 || card.unassessed > 0 || card.unavailableRecords > 0,
  );
  const blocker =
    qBlocker(ctx) ??
    (noChrome && item.open > 0
      ? makeBlocker(
          "No Chrome browser connected",
          "chrome",
          null,
          "When Chrome is open",
        )
      : acct && acct.open > 0
        ? makeBlocker(
            `${fc(acct.open)} purchases lack a confirmed account`,
            "member",
          )
        : null);
  return makeGoal({
    id: "itemize_purchases",
    progress: fractionProgress(done, item.applicable, "purchases itemized", {
      detail: `${fc(item.open)} still need items${card.unassessed > 0 ? ` · ${fc(card.unassessed)} unassessed` : ""}`,
    }),
    secondaryMeasure: acct
      ? fractionMeasure(
          "Purchases assigned to a retailer account",
          Math.max(0, acct.applicable - acct.open),
          acct.applicable,
          "purchases assigned",
          `${fc(acct.open)} missing a confirmed account`,
        )
      : null,
    state,
    reason:
      item.open > 0
        ? `${fc(item.open)} of ${fc(item.applicable)} checked purchases still need items.`
        : card.unassessed > 0
          ? `${fc(card.unassessed)} purchases have not been assessed yet.`
          : "All checked purchases are itemized.",
    blocker,
    nextAt: ctx.quietUntilIso,
    sources: wrapAccounts(accounts, {
      id: "itemize:verified-accounts",
      label: "Verified retailer accounts",
      progress: fractionProgress(done, item.applicable, "purchases itemized"),
      state: item.open > 0 ? "waiting" : "done",
      stateLabel: item.open > 0 ? `${fc(item.open)} left` : "Caught up",
      reason: "Eligible for Chrome order repair when Chrome is open and idle.",
      blocker: qLabel(ctx),
      nextAt: ctx.quietUntilIso,
      accountsTotal:
        ctx.snapshot.itemizationAccountRows[0]?.totalAccounts ??
        accounts.length,
    }),
  });
}

function buildMatchPaymentsGoal(
  ctx: GoalProjectionContext,
  sourceByKey: Map<string, { lastSuccessfulCheckAt: string | null }>,
): BackgroundGoalEntry {
  const stats = ctx.snapshot.paymentMatchStats;
  const src = ctx.snapshot.sources;
  if (!stats || !src) {
    return unknownGoal(
      "match_payments",
      "Payment match totals or bank status are unavailable.",
    );
  }
  const { heldOrReviewCount: held, unmatchedCount: unaccepted } =
    src.bankBalanceSheet;
  const monarchAt = sourceByKey.get("monarch")?.lastSuccessfulCheckAt ?? null;
  const unallocated = (src.orderRecoveryInbox ?? []).filter(
    (e) => e.kind === "unallocated_charge",
  );
  const accounts: BackgroundGoalAccount[] = unallocated
    .slice(0, ctx.snapshot.accountLimit)
    .map((e) => ({
      vendorAccountId: null,
      vendorId: safeVendorCode(e.vendorShortcode),
      label: e.vendorName,
      memberShortcode: e.ledgerPartyIds?.[0] ?? null,
      progress: countProgress(
        e.orderCount,
        e.orderCount === 1 ? "unmatched charge" : "unmatched charges",
      ),
      state: "waiting",
      stateLabel: "Unmatched",
      reason: "Bank charge without a linked purchase.",
      blocker: null,
      countsShared: false,
      measures: null,
    }));
  const state: GoalState =
    stats.unmatchedPurchaseCharges > 0 || held > 0 ? "waiting" : "done";
  const detail = [
    `${fc(stats.unmatchedPurchaseCharges)} unmatched`,
    `${fc(held)} held`,
    ...(unaccepted ? [`${fc(unaccepted)} unaccepted`] : []),
    ...(monarchAt ? [`bank synced ${day(monarchAt)}`] : []),
  ].join(" · ");
  return makeGoal({
    id: "match_payments",
    progress: fractionProgress(
      stats.matchedPurchaseCharges,
      stats.totalPurchaseCharges,
      "charges matched",
      { detail },
    ),
    state,
    stateLabel: monarchAt
      ? `Bank synced ${day(monarchAt)}`
      : goalStateLabel(state),
    reason: `${fc(stats.unmatchedPurchaseCharges)} of ${fc(stats.totalPurchaseCharges)} posted purchase charges lack a linked purchase; ${fc(held)} statement rows held for review.`,
    blocker:
      held > 0
        ? makeBlocker(`${fc(held)} statement rows held for review`, "member")
        : null,
    sources: wrapAccounts(accounts, {
      id: "payments:bank-imports",
      label: "Unmatched charges by merchant",
      progress: freshnessProgress(
        monarchAt,
        monarchAt ? `Synced ${day(monarchAt)}` : "No bank import recorded",
      ),
      state: stats.unmatchedPurchaseCharges > 0 ? "waiting" : "done",
      stateLabel:
        stats.unmatchedPurchaseCharges > 0
          ? `${fc(stats.unmatchedPurchaseCharges)} unmatched`
          : "Caught up",
      reason: "Updated on each Monarch or statement import.",
      accountsTotal: unallocated.length,
    }),
  });
}

function buildResearchProductsGoal(
  ctx: GoalProjectionContext,
  product: ScorecardEntry | undefined,
): BackgroundGoalEntry {
  const coverJob = ctx.jobByKey.get("product-cover-lookup");
  if (!product) {
    return unknownGoal(
      "research_products",
      "Quality snapshot is unavailable.",
      {
        blocker: qBlocker(ctx),
        nextAt: coverJob?.nextRunAt ?? null,
      },
    );
  }
  const latestFailure = ctx.snapshot.browserFailedEvents.find(
    (e) => e.goalId === "research_products",
  );
  const laterSuccess = ctx.snapshot.latestProductBrowserSuccessAt;
  const activeFailure =
    latestFailure &&
    (!laterSuccess || Date.parse(latestFailure.at) > Date.parse(laterSuccess))
      ? latestFailure
      : null;
  let anyShared = false;
  const accounts = ctx.snapshot.productAccountRows.map((a) => {
    if (a.countsShared) anyShared = true;
    return bucketAccount(a, {
      progress: fractionProgress(a.done, a.total, "products complete", {
        detail: `${fc(a.openCount)} incomplete${a.countsShared ? " · shared across accounts" : ""}`,
      }),
      state: "waiting",
      stateLabel: `${fc(a.openCount)} open`,
      reason: a.countsShared
        ? "Some of these products were also bought through another account."
        : `${countLabel(a.openCount, "product", { formatted: true })} incomplete, waiting, or unassessed.`,
    });
  });
  const { researchGaps, waitingEvidence } = product.blockers;
  const incompleteProducts = Math.max(
    0,
    product.totalRecords - product.completeRecords,
  );
  const incomplete =
    researchGaps > 0 ||
    waitingEvidence > 0 ||
    product.unassessed > 0 ||
    product.unavailableRecords > 0 ||
    incompleteProducts > 0;
  const state: GoalState = isRunning(ctx, "research_products")
    ? "running"
    : activeFailure
      ? "failed"
      : incomplete
        ? "waiting"
        : "done";
  const blocker = activeFailure
    ? makeBlocker(
        activeFailure.outcome ?? "Recent Chrome read failed",
        "chrome",
      )
    : (qBlocker(ctx) ??
      (waitingEvidence > 0
        ? makeBlocker(`${fc(waitingEvidence)} waiting for evidence`, "system")
        : null));
  return makeGoal({
    id: "research_products",
    progress: fractionProgress(
      product.completeRecords,
      product.totalRecords,
      "products complete",
      {
        detail: `${fc(researchGaps)} research gaps · ${fc(waitingEvidence)} waiting for evidence${product.unassessed > 0 ? ` · ${fc(product.unassessed)} unassessed` : ""}`,
      },
    ),
    state,
    stateLabel: activeFailure
      ? `Failed ${clock(activeFailure.at, ctx.now)}`
      : goalStateLabel(state),
    reason: activeFailure
      ? `${activeFailure.subject}: ${activeFailure.outcome ?? "Failed."}`
      : `${fc(researchGaps)} open research gaps, ${fc(waitingEvidence)} waiting for evidence, ${fc(product.unassessed)} unassessed.`,
    blocker,
    nextAt: coverJob?.nextRunAt ?? null,
    overlapNote: anyShared
      ? "A product bought through more than one account appears under each. The total above counts each product once."
      : null,
    sources: wrapAccounts(accounts, {
      id: "research:store-accounts",
      label: "Retailer store listings (Chrome)",
      progress: countProgress(
        incompleteProducts,
        incompleteProducts === 1 ? "incomplete product" : "incomplete products",
      ),
      state: activeFailure ? "failed" : incomplete ? "waiting" : "done",
      reason: "Reads store product pages when Chrome is idle.",
      blocker: activeFailure?.outcome ?? null,
      nextAt: coverJob?.nextRunAt ?? null,
      accountsTotal:
        ctx.snapshot.productAccountRows[0]?.totalAccounts ?? accounts.length,
    }),
  });
}

function buildNutritionGoal(
  ctx: GoalProjectionContext,
  byEntity: Map<string, ScorecardEntry>,
): BackgroundGoalEntry {
  const job = ctx.jobByKey.get("daily-maintenance");
  const food = byEntity.get("product")?.checkCounts?.product_nutrition;
  const recipesTotal = byEntity.get("recipe")?.totalRecords ?? null;
  const recipesMissing = ctx.snapshot.recipesMissingNutritionCount;
  if (!food || recipesTotal === null || recipesMissing === null) {
    return unknownGoal(
      "nutrition",
      "Quality or pulse nutrition counts are unavailable.",
      {
        blocker: qBlocker(ctx),
        nextAt: job?.nextRunAt ?? null,
      },
    );
  }
  const state: GoalState =
    food.open > 0 || recipesMissing > 0 ? "waiting" : "done";
  return makeGoal({
    id: "nutrition",
    progress: fractionProgress(
      Math.max(0, food.applicable - food.open),
      food.applicable,
      "food products",
      {
        detail: `${fc(food.open)} missing nutrition`,
      },
    ),
    secondaryMeasure: fractionMeasure(
      "Recipes with complete nutrition",
      Math.max(0, recipesTotal - recipesMissing),
      recipesTotal,
      "recipes",
      `${fc(recipesMissing)} incomplete`,
    ),
    state,
    reason: `${fc(food.open)} of ${fc(food.applicable)} food products missing nutrition; ${fc(recipesMissing)} of ${fc(recipesTotal)} recipes incomplete.`,
    blocker: qBlocker(ctx),
    nextAt: job?.nextRunAt ?? null,
  });
}

function buildParcelsGoal(
  ctx: GoalProjectionContext,
  sourceByKey: Map<string, { lastSuccessfulCheckAt: string | null }>,
  byEntity: Map<string, ScorecardEntry>,
): BackgroundGoalEntry {
  const job = ctx.jobByKey.get("parcel-sync");
  const active = ctx.snapshot.activeParcelsCount;
  if (
    active === null ||
    !ctx.snapshot.sources ||
    !ctx.jobs.schedulerAvailable
  ) {
    return unknownGoal(
      "parcels",
      "Active parcel count, Sources, or scheduler status is unavailable.",
      {
        blocker: qBlocker(ctx),
        nextAt: job?.nextRunAt ?? null,
      },
    );
  }
  const gate = activeGate(ctx, "parcel");
  const checkedAt =
    [
      sourceByKey.get("parcel")?.lastSuccessfulCheckAt,
      sourceByKey.get("tracking_links")?.lastSuccessfulCheckAt,
    ]
      .filter((v): v is string => Boolean(v))
      .sort()
      .at(-1) ?? null;
  const contents = byEntity.get("shipment")?.checkCounts?.shipment_contents;
  const state = scheduledState(ctx, job, Boolean(gate));
  return makeGoal({
    id: "parcels",
    progress: freshnessProgress(
      checkedAt,
      checkedAt
        ? `Checked ${clock(checkedAt, ctx.now)} · ${fc(active)} active`
        : `${fc(active)} active`,
      contents && contents.applicable > 0
        ? `${fc(contents.open)} of ${fc(contents.applicable)} delivered missing contents`
        : null,
    ),
    secondaryMeasure: contents
      ? fractionMeasure(
          "Delivered parcels with linked contents",
          Math.max(0, contents.applicable - contents.open),
          contents.applicable,
          "parcels",
          `${fc(contents.open)} missing contents`,
        )
      : null,
    state,
    stateLabel:
      state === "waiting" && checkedAt
        ? `Checked ${clock(checkedAt, ctx.now)}`
        : goalStateLabel(state, { paused: "Rate limited" }),
    reason: gate
      ? `${gate.label} rate limited until ${clock(gate.blockedUntil, ctx.now)}.`
      : `${countLabel(active, "active parcel")} tracked${contents ? `; ${fc(contents.open)} delivered parcels still missing contents` : ""}.`,
    blocker: gate
      ? rateLimitBlocker(
          "Parcel provider rate limit",
          gate.blockedUntil,
          ctx.now,
        )
      : qBlocker(ctx),
    nextAt: gate?.blockedUntil ?? job?.nextRunAt ?? null,
  });
}

function buildPhotosAndSearchGoal(
  ctx: GoalProjectionContext,
): BackgroundGoalEntry {
  const job = ctx.jobByKey.get("embedding-sync");
  const att = ctx.snapshot.sources?.attachmentSearch;
  if (!att) {
    return unknownGoal(
      "photos_and_search",
      "Sources snapshot is unavailable.",
      {
        blocker: qBlocker(ctx),
        nextAt: job?.nextRunAt ?? null,
      },
    );
  }
  const textTotal =
    att.textVectorsReady + att.textVectorsStale + att.textVectorsMissing;
  const stuck = ctx.snapshot.stuckRunItems.find(
    (i) => i.goalId === "photos_and_search",
  );
  const allIndexed =
    att.photoVectorsReady >= att.totalImages &&
    att.textVectorsReady >= textTotal;
  const state = stuck
    ? "failed"
    : workState(ctx, "photos_and_search", !allIndexed);
  return makeGoal({
    id: "photos_and_search",
    progress: fractionProgress(
      att.photoVectorsReady + att.textVectorsReady,
      att.totalImages + textTotal,
      "indexed",
      {
        detail: `${fc(att.photoVectorsReady)}/${fc(att.totalImages)} images · ${fc(att.textVectorsReady)}/${fc(textTotal)} search docs`,
      },
    ),
    state,
    stateLabel: goalStateLabel(state, {
      failed: "Attention",
      waiting: "Indexing",
    }),
    reason: stuck
      ? `${stuck.subject} (${stuck.reason}).`
      : `${fc(att.photoVectorsReady)} of ${fc(att.totalImages)} images embedded and ${fc(att.textVectorsReady)} of ${fc(textTotal)} search docs indexed.`,
    blocker: stuck
      ? makeBlocker(`${stuck.subject}: ${stuck.reason}`, "member")
      : qBlocker(ctx),
    nextAt: job?.nextRunAt ?? null,
  });
}

function buildQuestionsForYouGoal(
  ctx: GoalProjectionContext,
): BackgroundGoalEntry {
  const oq = ctx.snapshot.openQuestions;
  if (!oq)
    return unknownGoal(
      "questions_for_you",
      "Open question count is unavailable.",
    );
  const state: GoalState = oq.totalCount > 0 ? "waiting" : "done";
  return makeGoal({
    id: "questions_for_you",
    progress: countProgress(
      oq.totalCount,
      oq.totalCount === 1 ? "open question" : "open questions",
      {
        detail: `${fc(oq.alertCount)} urgent · ${countLabel(oq.clusterCount, "group", { formatted: true })}`,
      },
    ),
    state,
    stateLabel: goalStateLabel(state, {
      waiting: "Waiting on you",
      done: "All clear",
    }),
    reason:
      oq.totalCount > 0
        ? `${countLabel(oq.totalCount, "open question", { formatted: true })} in ${countLabel(oq.clusterCount, "group", { formatted: true })}.`
        : "No open questions waiting for a member.",
    blocker:
      oq.totalCount > 0
        ? makeBlocker("Waiting on a household member", "member")
        : null,
  });
}

function buildSystemUpkeepGoal(
  ctx: GoalProjectionContext,
): BackgroundGoalEntry {
  const keys: readonly LiveScheduledJobKey[] = [
    "daily-maintenance",
    "retention",
    "derived-rebuild",
    "orphan-run-reconcile",
    "oauth-client-prune",
  ];
  const jobs = keys
    .map((k) => ctx.jobByKey.get(k))
    .filter((j): j is JobEntry => Boolean(j));
  if (!ctx.jobs.schedulerAvailable || !jobs.length) {
    return unknownGoal(
      SYSTEM_UPKEEP_GOAL_ID,
      "Scheduler status is unavailable.",
    );
  }
  const failed = jobs.find((j) => j.outcome === "failed");
  const running = jobs.find((j) => j.outcome === "running");
  const anyUnobserved = jobs.some((j) => j.outcome === "unobserved");
  const lastDone =
    jobs
      .map((j) => j.lastDoneAt)
      .filter((v): v is string => Boolean(v))
      .sort()
      .at(-1) ?? null;
  const nextAt =
    jobs
      .map((j) => j.nextRunAt)
      .filter((v): v is string => Boolean(v))
      .sort()[0] ?? null;
  const state: GoalState = failed
    ? "failed"
    : running
      ? "running"
      : anyUnobserved
        ? "unknown"
        : "done";
  const sources = jobs.map((job) => {
    const sState: GoalState =
      job.outcome === "running"
        ? "running"
        : job.outcome === "failed"
          ? "failed"
          : job.outcome === "done"
            ? "done"
            : job.outcome === "unobserved"
              ? "unknown"
              : "waiting";
    return makeGoalSource({
      id: `upkeep:${job.key}`,
      label: job.label,
      progress: freshnessProgress(
        job.lastDoneAt,
        job.lastDoneAt
          ? `Done ${clock(job.lastDoneAt, ctx.now)}`
          : job.outcome === "never"
            ? "Never run"
            : job.outcome,
      ),
      state: sState,
      stateLabel: goalStateLabel(sState, { done: "Done" }),
      reason: job.description,
      blocker: job.lastError,
      nextAt: job.nextRunAt,
    });
  });
  return makeGoal({
    id: SYSTEM_UPKEEP_GOAL_ID,
    progress: freshnessProgress(
      lastDone,
      lastDone
        ? `Last upkeep ${clock(lastDone, ctx.now)}`
        : "No upkeep run recorded",
    ),
    state,
    stateLabel: goalStateLabel(state, { done: "Healthy" }),
    reason: failed
      ? `${failed.label} failed: ${failed.lastError ?? "see Runs"}.`
      : running
        ? `${running.label} is running.`
        : anyUnobserved
          ? "One or more upkeep jobs have unobserved status."
          : "Scheduled maintenance and recovery jobs are healthy.",
    blocker: failed ? makeBlocker(`${failed.label} failed`, "system") : null,
    nextAt,
    sources,
  });
}

/** Project all 13 household goals in canonical `WORK_GOAL_LABEL` order. */
export function buildOverviewGoals(
  ctx: GoalProjectionContext,
): BackgroundGoalEntry[] {
  const sourceByKey = new Map(
    (ctx.snapshot.sources?.sources ?? []).map((s) => [s.key, s]),
  );
  const byEntity = new Map(
    (ctx.snapshot.quality?.entityScorecard ?? []).map((e) => [e.entityType, e]),
  );
  const byId = new Map<WorkGoalId, BackgroundGoalEntry>(
    [
      buildFindOldMailGoal(ctx),
      buildReadNewMailGoal(ctx, sourceByKey),
      buildSortRetainedMailGoal(ctx),
      buildImportOrderEmailGoal(ctx),
      buildShopOrderHistoryGoal(ctx),
      buildItemizePurchasesGoal(ctx, byEntity.get("purchase")),
      buildMatchPaymentsGoal(ctx, sourceByKey),
      buildResearchProductsGoal(ctx, byEntity.get("product")),
      buildNutritionGoal(ctx, byEntity),
      buildParcelsGoal(ctx, sourceByKey, byEntity),
      buildPhotosAndSearchGoal(ctx),
      buildQuestionsForYouGoal(ctx),
      buildSystemUpkeepGoal(ctx),
    ].map((g) => [g.id, g]),
  );
  return (Object.keys(WORK_GOAL_LABEL) as WorkGoalId[]).map((id) =>
    byId.get(id)!,
  );
}
