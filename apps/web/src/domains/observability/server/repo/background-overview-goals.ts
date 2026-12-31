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
  MailAccountBucketRow,
  SnapshotOverlap,
} from "./background-overview-inputs";
import {
  computeGoalTrend,
  findOldMailFraction,
  importOrderEmailFraction,
  itemizePurchasesFraction,
  matchPaymentsFraction,
  nutritionFraction,
  photosAndSearchFraction,
  researchProductsFraction,
  sortRetainedMailFraction,
  type GoalFraction,
} from "./goal-progress-day";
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
  accountLimit: number;
  snapshot: BackgroundOverviewSnapshot;
  jobs: ScheduledJobs;
  activeItems: ActiveWorkRun[];
  quietActive: boolean;
  quietUntilIso: string | null;
  providerGates: ProviderGateState[];
  jobByKey: Map<string, ScheduledJobs["jobs"][number]>;
};

const trendFor = (
  ctx: GoalProjectionContext,
  goalId: WorkGoalId,
  current: GoalFraction,
) =>
  computeGoalTrend(
    ctx.snapshot.goalProgressHistory?.[goalId] ?? [],
    current,
    householdLocalDate(ctx.now),
  );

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

function activeByAccount(
  activeItems: readonly ActiveWorkRun[],
  goalId: WorkGoalId,
): Map<string, { stalled: boolean }> {
  const byAccount = new Map<string, { stalled: boolean }>();
  for (const active of activeItems) {
    if (active.goalId !== goalId || !active.vendorAccountId) continue;
    const existing = byAccount.get(active.vendorAccountId);
    byAccount.set(active.vendorAccountId, {
      stalled: existing ? existing.stalled && active.stalled : active.stalled,
    });
  }
  return byAccount;
}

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
    overlap?: SnapshotOverlap | null;
  },
): BackgroundGoalSource[] {
  const hasOverlap = Boolean(
    opts.overlap &&
    (opts.overlap.inNoRow > 0 || opts.overlap.inSeveralRows > 0),
  );
  return accounts.length || hasOverlap
    ? [makeGoalSource({ ...opts, accounts })]
    : [];
}

function buildFindOldMailGoal(ctx: GoalProjectionContext): BackgroundGoalEntry {
  const on = ctx.snapshot.historyEnabledAt !== null;
  const hasInvalidCoverage =
    ctx.snapshot.mailboxes?.some((mb) => mb.coverageInvalid === true) ?? false;
  const fraction = findOldMailFraction(ctx.snapshot.mailboxes);
  if (hasInvalidCoverage || (on && !fraction)) {
    return unknownGoal(
      "find_old_order_email",
      hasInvalidCoverage
        ? "Mail search coverage could not be read."
        : "Mail search progress is unavailable.",
    );
  }
  const doneTotal = fraction?.done ?? 0;
  const allTotal = fraction?.total ?? 0;
  const sources = (ctx.snapshot.mailboxes ?? []).map((mb) => {
    const done =
      mb.searchesTotal > 0 && mb.searchesCompleted >= mb.searchesTotal;
    // A Run names its member, not the mailbox, so it marks a row only when
    // the member has a single mailbox; the goal itself still shows running.
    const memberRunning =
      ctx.snapshot.mailboxes?.filter(
        (other) => other.memberShortcode === mb.memberShortcode,
      ).length === 1 &&
      ctx.activeItems.some(
        (item) =>
          item.goalId === "find_old_order_email" &&
          item.memberShortcode === mb.memberShortcode,
      );
    const state: GoalState = !on
      ? "off"
      : memberRunning
        ? "running"
        : done
          ? "done"
          : "waiting";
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
      reason: !on
        ? "Historical search switch is off."
        : memberRunning && left === 0
          ? "Searching older mail now."
          : `${fc(left)} queries remaining.`,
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
    reason: !on
      ? "Search of older mail is turned off. Mail Cubby already holds still imports."
      : state === "running" && allDone
        ? "Searching connected mailboxes for older order mail."
        : `${fc(Math.max(0, allTotal - doneTotal))} historical searches left across connected mailboxes.`,
    blocker: on
      ? null
      : makeBlocker(
          "Turned off by member",
          "member",
          null,
          "Until turned on by a member",
        ),
    trend: fraction ? trendFor(ctx, "find_old_order_email", fraction) : null,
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
  const waiting = src.mailImportQueue.waitingClassification;
  const fraction = sortRetainedMailFraction({
    known: src.globalEmailFunnel.known,
    waitingClassification: waiting,
  })!;
  const sources = (src.mailByMember ?? []).map((e) => {
    const name =
      ctx.snapshot.memberNameByCode[e.ledgerPartyId] ?? e.ledgerPartyId;
    const w = e.queue.waitingClassification;
    const memberSorted = Math.max(0, e.funnel.known - w);
    const memberRunning = ctx.activeItems.some(
      (item) =>
        item.goalId === "sort_retained_mail" &&
        item.memberShortcode === e.ledgerPartyId,
    );
    const sState: GoalState = memberRunning
      ? "running"
      : w > 0
        ? "waiting"
        : "done";
    return makeGoalSource({
      id: `sort-mail:${e.ledgerPartyId}`,
      label: `${name} · Saved mail`,
      memberShortcode: safePartyCode(e.ledgerPartyId),
      progress: fractionProgress(
        memberSorted,
        e.funnel.known,
        "emails sorted",
        {
          detail:
            w > 0 ? `${fc(w)} waiting classification` : "All known mail sorted",
        },
      ),
      state: sState,
      stateLabel: memberRunning
        ? "Running"
        : w > 0
          ? `${fc(w)} waiting`
          : "Caught up",
      reason:
        w > 0
          ? `${fc(w)} messages queued for relevance sorting.`
          : memberRunning
            ? "Classifying saved emails now."
            : "No unclassified messages waiting.",
      blocker: qLabel(ctx),
      nextAt: ctx.quietUntilIso,
      measures: {
        kind: "sort_mail",
        sorted: memberSorted,
        waiting: w,
        total: e.funnel.known,
      },
    });
  });
  const state = workState(ctx, "sort_retained_mail", waiting > 0);
  const reason =
    waiting > 0
      ? `${fc(waiting)} saved emails waiting to be classified before import.`
      : state === "running"
        ? "Classifying saved emails now."
        : "Saved mail classification is caught up.";
  return makeGoal({
    id: "sort_retained_mail",
    progress: fractionProgress(fraction.done, fraction.total, "emails sorted", {
      detail:
        waiting > 0
          ? `${fc(waiting)} waiting for classification`
          : "All known mail sorted",
    }),
    state,
    stateLabel:
      state === "waiting" && waiting > 0
        ? `${fc(waiting)} waiting`
        : goalStateLabel(state),
    reason,
    blocker: qBlocker(ctx),
    nextAt: ctx.quietUntilIso,
    trend: trendFor(ctx, "sort_retained_mail", fraction),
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
  const q = src.mailImportQueue;
  const activeMailKeys = new Set(ctx.snapshot.activeMailImportKeys);
  const byMember = new Map<string, MailAccountBucketRow[]>();
  for (const row of ctx.snapshot.mailAccountRows) {
    const list = byMember.get(row.memberShortcode) ?? [];
    list.push(row);
    byMember.set(row.memberShortcode, list);
  }
  const memberSummaries = ctx.snapshot.mailMemberSummary ?? {};
  const mailSummary = ctx.snapshot.mailSummary ?? null;
  const hasBucketSummaries =
    mailSummary !== null || Object.keys(memberSummaries).length > 0;

  let totalWaiting = 0;
  let totalTried = 0;
  let totalFailed = 0;
  let totalNotImportable = 0;
  let linked: number;
  let related: number;
  let oldestWaitingAt: string | null;

  if (mailSummary !== null) {
    linked = mailSummary.linked;
    totalWaiting = mailSummary.waiting;
    totalTried = mailSummary.triedNoOrder;
    totalFailed = mailSummary.failed;
    totalNotImportable = mailSummary.notImportable;
    related =
      linked + totalWaiting + totalTried + totalFailed + totalNotImportable;
    oldestWaitingAt = mailSummary.oldestWaitingAt;
  } else {
    linked = src.globalEmailFunnel.linked;
    related = src.globalEmailFunnel.related;
    if (hasBucketSummaries) {
      for (const summary of Object.values(memberSummaries)) {
        totalWaiting += summary.waiting;
        totalTried += summary.triedNoOrder;
        totalFailed += summary.failed;
        totalNotImportable += summary.notImportable;
      }
    } else {
      totalWaiting = q.readyToImport + q.researching;
      totalFailed = src.globalEmailFunnel.failed;
    }
    oldestWaitingAt = q.oldestReadyReceivedAt;
  }
  const fraction = importOrderEmailFraction({ linked, related })!;

  const mailByMemberMap = new Map(
    (src.mailByMember ?? []).map((entry) => [entry.ledgerPartyId, entry]),
  );
  const memberCodes: string[] = [
    ...(src.mailByMember ?? []).map((entry) => entry.ledgerPartyId),
    ...Object.keys(memberSummaries)
      .filter((code) => !mailByMemberMap.has(code as never))
      .sort(),
  ];

  const sources = memberCodes.map((memberCode) => {
    const e = mailByMemberMap.get(memberCode as never);
    const name = ctx.snapshot.memberNameByCode[memberCode] ?? memberCode;
    const allAcctRows = byMember.get(memberCode) ?? [];
    const accountsTotal = allAcctRows[0]?.totalAccounts ?? allAcctRows.length;
    const acctRows = allAcctRows.slice(0, ctx.accountLimit);
    const memberSummary = memberSummaries[memberCode];
    const memberLinked =
      mailSummary !== null
        ? (memberSummary?.linked ?? 0)
        : (memberSummary?.linked ?? e?.funnel.linked ?? 0);
    const memberWaiting =
      mailSummary !== null
        ? (memberSummary?.waiting ?? 0)
        : (memberSummary?.waiting ??
          (e ? e.queue.readyToImport + e.queue.researching : 0));
    const memberTried = memberSummary?.triedNoOrder ?? 0;
    const memberFailed =
      mailSummary !== null
        ? (memberSummary?.failed ?? 0)
        : (memberSummary?.failed ?? e?.funnel.failed ?? 0);
    const memberNotImportable = memberSummary?.notImportable ?? 0;
    const memberTotal =
      mailSummary !== null
        ? memberLinked +
          memberWaiting +
          memberTried +
          memberFailed +
          memberNotImportable
        : (e?.funnel.related ??
          memberLinked +
            memberWaiting +
            memberTried +
            memberFailed +
            memberNotImportable);
    const memberLastImportAt = allAcctRows.reduce<string | null>(
      (latest, row) =>
        row.lastImportAt &&
        (!latest || Date.parse(row.lastImportAt) > Date.parse(latest))
          ? row.lastImportAt
          : latest,
      null,
    );
    const liveMemberActiveRuns = ctx.activeItems.filter(
      (item) =>
        item.goalId === "import_order_email" &&
        item.memberShortcode === memberCode,
    ).length;
    const activeRuns =
      memberCode === ctx.snapshot.viewerPartyShortcode
        ? liveMemberActiveRuns
        : Math.max(liveMemberActiveRuns, e?.queue.activeRuns ?? 0);

    const accounts = acctRows.map((a) => {
      const running = activeMailKeys.has(
        `${a.memberShortcode}:${a.vendorShortcode}`,
      );
      const hasTypedBuckets = a.waiting !== undefined;
      const acctWaiting = a.waiting ?? a.openCount;
      const acctTried = a.triedNoOrder ?? 0;
      const acctFailed = a.failed ?? 0;
      const acctNotImportable = a.notImportable ?? 0;
      const acctState: GoalState = running
        ? "running"
        : acctWaiting > 0
          ? "waiting"
          : acctFailed > 0
            ? "failed"
            : "done";
      const acctStateLabel = running
        ? "Importing"
        : acctWaiting > 0
          ? "Queued"
          : acctFailed > 0
            ? "Failed"
            : acctTried > 0
              ? "Tried"
              : "Not importable";
      const acctReason = running
        ? "Importing saved order emails now."
        : acctWaiting > 0
          ? `${countLabel(acctWaiting, "email", { formatted: true })} waiting for import.`
          : acctFailed > 0
            ? `${countLabel(acctFailed, "failed email import", { formatted: true })}.`
            : acctTried > 0
              ? `${countLabel(acctTried, "email", { formatted: true })} tried with no order found.`
              : `${countLabel(acctNotImportable, "email", { formatted: true })} cannot be imported.`;
      return bucketAccount(a, {
        progress: countProgress(
          a.openCount,
          a.openCount === 1 ? "unlinked email" : "unlinked emails",
          {
            shared: a.countsShared,
            detail: a.countsShared ? "Shared across sibling brands" : null,
          },
        ),
        state: acctState,
        stateLabel: acctStateLabel,
        reason: acctReason,
        measures: hasTypedBuckets
          ? {
              kind: "import_mail",
              waiting: acctWaiting,
              triedNoOrder: acctTried,
              failed: acctFailed,
              notImportable: acctNotImportable,
              lastImportAt: a.lastImportAt ?? null,
            }
          : null,
      });
    });

    const mState: GoalState =
      activeRuns > 0
        ? "running"
        : memberWaiting > 0
          ? "waiting"
          : memberFailed > 0
            ? "failed"
            : "done";
    const mStateLabel =
      activeRuns > 0
        ? `Running (${activeRuns})`
        : mState === "waiting"
          ? "Queued"
          : mState === "failed"
            ? "Failed"
            : memberTried > 0
              ? "No order found"
              : memberNotImportable > 0
                ? "Not importable"
                : "Caught up";
    const mReason =
      activeRuns > 0
        ? `${countLabel(activeRuns, "active run")} importing saved order emails.`
        : memberWaiting > 0
          ? `${countLabel(memberWaiting, "email", { formatted: true })} waiting for import.`
          : memberFailed > 0
            ? `${countLabel(memberFailed, "failed email import", { formatted: true })}; none waiting.`
            : memberTried > 0
              ? `${countLabel(memberTried, "email", { formatted: true })} tried with no order found; none waiting.`
              : memberNotImportable > 0
                ? `${countLabel(memberNotImportable, "email", { formatted: true })} cannot be imported; none waiting.`
                : "No saved order emails waiting for import.";
    return makeGoalSource({
      id: `import-mail:${memberCode}`,
      label: `${name} · Saved order mail`,
      memberShortcode: safePartyCode(memberCode),
      progress: fractionProgress(memberLinked, memberTotal, "emails linked", {
        detail: `${fc(memberWaiting)} waiting · ${fc(memberFailed)} failed`,
      }),
      state: mState,
      stateLabel: mStateLabel,
      reason: mReason,
      blocker: qLabel(ctx),
      nextAt: ctx.quietUntilIso,
      accounts,
      accountsTotal,
      measures: {
        kind: "import_mail",
        waiting: memberWaiting,
        triedNoOrder: memberTried,
        failed: memberFailed,
        notImportable: memberNotImportable,
        lastImportAt: memberLastImportAt,
      },
      overlap: memberSummary?.overlap ?? null,
    });
  });

  const running = q.activeRuns > 0 || isRunning(ctx, "import_order_email");
  const state: GoalState = running
    ? "running"
    : totalWaiting > 0
      ? "waiting"
      : totalFailed > 0
        ? "failed"
        : "done";
  const stateLabel =
    state === "waiting"
      ? "Queued"
      : state === "done" && (totalTried > 0 || totalNotImportable > 0)
        ? totalTried > 0
          ? "No order found"
          : "Not importable"
        : goalStateLabel(state);
  const reason =
    q.lastHourCompletedRuns > 0
      ? `${fc(q.lastHourCompletedRuns)} runs, ${fc(q.lastHourCompletedEmails)} emails in the last hour.`
      : totalWaiting > 0
        ? `${fc(totalWaiting)} saved order emails waiting for import.`
        : running
          ? "Importing saved order emails now."
          : totalFailed > 0
            ? `${fc(totalFailed)} failed email imports; none waiting for import.`
            : totalTried > 0
              ? `${fc(totalTried)} tried with no order found; none waiting for import.`
              : totalNotImportable > 0
                ? `${fc(totalNotImportable)} cannot be imported; none waiting for import.`
                : "No saved order emails waiting for import.";
  return makeGoal({
    id: "import_order_email",
    progress: fractionProgress(fraction.done, fraction.total, "emails linked", {
      detail: `${fc(totalFailed)} failed · ${fc(totalWaiting)} waiting`,
    }),
    state,
    stateLabel,
    reason,
    blocker:
      qBlocker(ctx) ??
      (totalFailed > 0
        ? makeBlocker(`${fc(totalFailed)} failed email imports`, "system")
        : null),
    nextAt,
    overlapNote: null,
    oldestWaitingAt,
    trend: trendFor(ctx, "import_order_email", fraction),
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
  const snapshotTotals = ctx.snapshot.itemizationTotals;
  let totals: { done: number; total: number; open: number } | null;
  if (snapshotTotals === null) {
    totals = null;
  } else if (snapshotTotals !== undefined) {
    totals = snapshotTotals;
  } else {
    // Older retained snapshots written before live `itemizationTotals` fall back to the quality scorecard.
    const item = card?.checkCounts?.purchase_itemization;
    const legacyFraction = itemizePurchasesFraction(card);
    totals =
      item && legacyFraction
        ? {
            done: legacyFraction.done,
            total: legacyFraction.total,
            open: item.open,
          }
        : null;
  }
  const fraction = itemizePurchasesFraction(totals);
  if (!totals || !fraction) {
    return unknownGoal(
      "itemize_purchases",
      "Purchase itemization totals are unavailable.",
      {
        blocker: qBlocker(ctx),
        nextAt: ctx.quietUntilIso,
      },
    );
  }
  const acct = card?.checkCounts?.purchase_vendor_account;
  const unassessed = card?.unassessed ?? 0;
  const noChrome = ctx.snapshot.chrome.connectedBrowsers === 0;
  const activeRepairByAccount = activeByAccount(
    ctx.activeItems,
    "itemize_purchases",
  );
  const allRows = ctx.snapshot.itemizationAccountRows;
  const accountsTotal = allRows[0]?.totalAccounts ?? allRows.length;
  const accounts = allRows.slice(0, ctx.accountLimit).map((a) => {
    const activeRepair = activeRepairByAccount.get(a.vendorAccountShortcode);
    const acctState: GoalState = activeRepair
      ? activeRepair.stalled
        ? "paused"
        : "running"
      : a.latestRepairFailed
        ? "failed"
        : "waiting";
    const acctStateLabel = activeRepair
      ? activeRepair.stalled
        ? "Stalled"
        : "Repairing"
      : a.latestRepairFailed
        ? "Failed"
        : `${fc(a.openCount)} left`;
    const acctReason = activeRepair
      ? activeRepair.stalled
        ? "Order repair appears stalled without a recent heartbeat."
        : "Repairing unitemized purchases now."
      : a.latestRepairFailed
        ? "Latest order repair failed."
        : `${countLabel(a.openCount, "checked purchase", { formatted: true })} still need line items.`;
    return bucketAccount(a, {
      progress: fractionProgress(a.done, a.total, "itemized", {
        detail: `${fc(a.openCount)} left`,
      }),
      state: acctState,
      stateLabel: acctStateLabel,
      reason: acctReason,
      blocker: noChrome ? "Chrome not connected" : null,
      measures: {
        kind: "itemize",
        itemized: a.done,
        missing: a.openCount,
        total: a.total,
      },
    });
  });
  const state = workState(ctx, "itemize_purchases", totals.open > 0);
  const blocker =
    qBlocker(ctx) ??
    (noChrome && totals.open > 0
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
    progress: fractionProgress(
      fraction.done,
      fraction.total,
      "purchases itemized",
      {
        detail: `${fc(totals.open)} still need items${unassessed > 0 ? ` · ${fc(unassessed)} unassessed` : ""}`,
      },
    ),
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
      totals.open > 0
        ? `${fc(totals.open)} of ${fc(totals.total)} checked purchases still need items.`
        : state === "running"
          ? "Repairing purchases now."
          : "All checked purchases are itemized.",
    blocker,
    nextAt: ctx.quietUntilIso,
    overlapNote: null,
    trend: trendFor(ctx, "itemize_purchases", fraction),
    sources: wrapAccounts(accounts, {
      id: "itemize:verified-accounts",
      label: "Verified retailer accounts",
      progress: fractionProgress(
        fraction.done,
        fraction.total,
        "purchases itemized",
      ),
      state:
        state === "running" ? "running" : totals.open > 0 ? "waiting" : "done",
      stateLabel:
        state === "running"
          ? totals.open > 0
            ? `${fc(totals.open)} left`
            : "Repairing"
          : totals.open > 0
            ? `${fc(totals.open)} left`
            : "Caught up",
      reason: "Eligible for Chrome order repair when Chrome is open and idle.",
      blocker: qLabel(ctx),
      nextAt: ctx.quietUntilIso,
      accountsTotal,
      overlap: ctx.snapshot.itemizationOverlap ?? null,
    }),
  });
}

function buildMatchPaymentsGoal(
  ctx: GoalProjectionContext,
  sourceByKey: Map<string, { lastSuccessfulCheckAt: string | null }>,
): BackgroundGoalEntry {
  const stats = ctx.snapshot.paymentMatchStats;
  const fraction = matchPaymentsFraction(stats);
  const src = ctx.snapshot.sources;
  if (!stats || !fraction || !src) {
    return unknownGoal(
      "match_payments",
      "Payment match totals or bank status are unavailable.",
    );
  }
  const { heldOrReviewCount: held, unmatchedCount: unaccepted } =
    src.bankBalanceSheet;
  const monarchAt = sourceByKey.get("monarch")?.lastSuccessfulCheckAt ?? null;
  const merchantRows = ctx.snapshot.paymentMerchantRows;
  let accounts: BackgroundGoalAccount[];
  let accountsTotal: number;
  let overlap: SnapshotOverlap | null = null;
  if (merchantRows !== null && merchantRows !== undefined) {
    accountsTotal = ctx.snapshot.paymentMerchantsTotal ?? merchantRows.length;
    accounts = merchantRows.slice(0, ctx.accountLimit).map((m) => ({
      vendorAccountId: null,
      vendorId: safeVendorCode(m.vendorShortcode),
      label: m.vendorName ?? m.merchant ?? "Unknown merchant",
      memberShortcode: safePartyCode(m.memberShortcode),
      progress: countProgress(
        m.charges,
        m.charges === 1 ? "unmatched charge" : "unmatched charges",
      ),
      state: "waiting",
      stateLabel: "Unmatched",
      reason: "Bank charge without a linked purchase.",
      blocker: null,
      countsShared: false,
      measures: {
        kind: "charges",
        charges: m.charges,
        totalCents: m.totalCents,
        merchant: m.merchant,
      },
    }));
    overlap = { inSeveralRows: 0, extraRowCount: 0, inNoRow: 0 };
  } else {
    // Fallback for older retained snapshots written before `paymentMerchantRows` existed.
    const unallocated = (src.orderRecoveryInbox ?? []).filter(
      (e) => e.kind === "unallocated_charge",
    );
    accountsTotal = unallocated.length;
    accounts = unallocated.slice(0, ctx.accountLimit).map((e) => ({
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
  }
  const state = workState(
    ctx,
    "match_payments",
    stats.unmatchedPurchaseCharges > 0 || held > 0,
  );
  const detail = [
    `${fc(stats.unmatchedPurchaseCharges)} unmatched`,
    `${fc(held)} held`,
    ...(unaccepted ? [`${fc(unaccepted)} unaccepted`] : []),
    ...(monarchAt ? [`bank synced ${day(monarchAt)}`] : []),
  ].join(" · ");
  return makeGoal({
    id: "match_payments",
    progress: fractionProgress(
      fraction.done,
      fraction.total,
      "charges matched",
      { detail },
    ),
    state,
    stateLabel:
      state === "running"
        ? goalStateLabel(state)
        : monarchAt
          ? `Bank synced ${day(monarchAt)}`
          : goalStateLabel(state),
    reason: `${fc(stats.unmatchedPurchaseCharges)} of ${fc(stats.totalPurchaseCharges)} posted purchase charges lack a linked purchase; ${fc(held)} statement rows held for review.`,
    blocker:
      held > 0
        ? makeBlocker(`${fc(held)} statement rows held for review`, "member")
        : null,
    trend: trendFor(ctx, "match_payments", fraction),
    sources: wrapAccounts(accounts, {
      id: "payments:bank-imports",
      label: "Unmatched charges by merchant",
      progress: freshnessProgress(
        monarchAt,
        monarchAt ? `Synced ${day(monarchAt)}` : "No bank import recorded",
      ),
      state:
        state === "running"
          ? "running"
          : stats.unmatchedPurchaseCharges > 0
            ? "waiting"
            : "done",
      stateLabel:
        state === "running"
          ? "Running"
          : stats.unmatchedPurchaseCharges > 0
            ? `${fc(stats.unmatchedPurchaseCharges)} unmatched`
            : "Caught up",
      reason: "Updated on each Monarch or statement import.",
      accountsTotal,
      overlap,
    }),
  });
}

function buildResearchProductsGoal(
  ctx: GoalProjectionContext,
  product: ScorecardEntry | undefined,
): BackgroundGoalEntry {
  const coverJob = ctx.jobByKey.get("product-cover-lookup");
  const snapshotTotals = ctx.snapshot.productTotals;
  let totals: { done: number; total: number; open: number } | null;
  if (snapshotTotals === null) {
    totals = null;
  } else if (snapshotTotals !== undefined) {
    totals = snapshotTotals;
  } else {
    // Older retained snapshots written before live `productTotals` fall back to the quality scorecard.
    const legacyFraction = researchProductsFraction(product);
    totals =
      product && legacyFraction
        ? {
            done: legacyFraction.done,
            total: legacyFraction.total,
            open: Math.max(0, legacyFraction.total - legacyFraction.done),
          }
        : null;
  }
  const fraction = researchProductsFraction(totals);
  if (!totals || !fraction) {
    return unknownGoal(
      "research_products",
      "Product research totals are unavailable.",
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
  const activeResearchByAccount = activeByAccount(
    ctx.activeItems,
    "research_products",
  );
  const allRows = ctx.snapshot.productAccountRows;
  const accountsTotal = allRows[0]?.totalAccounts ?? allRows.length;
  const failedMap = ctx.snapshot.productFailedByAccount ?? null;
  const viewerPartyCode = ctx.snapshot.viewerPartyShortcode ?? null;
  const accounts = allRows.slice(0, ctx.accountLimit).map((a) => {
    const activeResearch = activeResearchByAccount.get(
      a.vendorAccountShortcode,
    );
    const failedCount =
      ctx.snapshot.directMember &&
      failedMap !== null &&
      viewerPartyCode !== null &&
      a.memberShortcode === viewerPartyCode
        ? (failedMap[a.vendorAccountShortcode] ?? 0)
        : null;
    const acctState: GoalState = activeResearch
      ? activeResearch.stalled
        ? "paused"
        : "running"
      : "waiting";
    const acctStateLabel = activeResearch
      ? activeResearch.stalled
        ? "Stalled"
        : "Researching"
      : `${fc(a.openCount)} open`;
    return bucketAccount(a, {
      progress: fractionProgress(a.done, a.total, "products complete", {
        detail: `${fc(a.openCount)} incomplete${a.countsShared ? " · shared across accounts" : ""}`,
      }),
      state: acctState,
      stateLabel: acctStateLabel,
      reason: activeResearch
        ? activeResearch.stalled
          ? "Product research appears stalled without a recent heartbeat."
          : "Researching products now."
        : a.countsShared
          ? "Some of these products were also bought through another account."
          : `${countLabel(a.openCount, "product", { formatted: true })} incomplete, waiting, or unassessed.`,
      measures: {
        kind: "research",
        researched: a.done,
        left: a.openCount,
        failed: failedCount,
        total: a.total,
      },
    });
  });
  const researchGaps = product?.blockers.researchGaps ?? 0;
  const waitingEvidence = product?.blockers.waitingEvidence ?? 0;
  const unassessed = product?.unassessed ?? 0;
  const incompleteProducts = totals.open;
  const incomplete = incompleteProducts > 0;
  const state: GoalState = isRunning(ctx, "research_products")
    ? "running"
    : activeFailure
      ? "failed"
      : incomplete
        ? "waiting"
        : "done";
  // Failure text lives once on the goal blocker (spec 8), never repeated in
  // the goal reason or source blocker.
  const blocker = activeFailure
    ? makeBlocker(
        activeFailure.outcome ?? "Recent Chrome read failed",
        "chrome",
      )
    : (qBlocker(ctx) ??
      (incomplete && waitingEvidence > 0
        ? makeBlocker(`${fc(waitingEvidence)} waiting for evidence`, "system")
        : null));
  const detail = !incomplete
    ? null
    : product
      ? `${fc(researchGaps)} research gaps · ${fc(waitingEvidence)} waiting for evidence${unassessed > 0 ? ` · ${fc(unassessed)} unassessed` : ""}`
      : `${fc(incompleteProducts)} incomplete`;
  return makeGoal({
    id: "research_products",
    progress: fractionProgress(
      fraction.done,
      fraction.total,
      "products complete",
      { detail },
    ),
    state,
    stateLabel:
      state === "failed" && activeFailure
        ? `Failed ${clock(activeFailure.at, ctx.now)}`
        : goalStateLabel(state),
    reason: incomplete
      ? `${fc(incompleteProducts)} of ${fc(totals.total)} products still incomplete.`
      : state === "running"
        ? "Researching products now."
        : "All products are complete.",
    blocker,
    nextAt: coverJob?.nextRunAt ?? null,
    overlapNote: null,
    trend: trendFor(ctx, "research_products", fraction),
    sources: wrapAccounts(accounts, {
      id: "research:store-accounts",
      label: "Retailer store listings (Chrome)",
      progress: countProgress(
        incompleteProducts,
        incompleteProducts === 1 ? "incomplete product" : "incomplete products",
      ),
      state:
        state === "running"
          ? "running"
          : activeFailure
            ? "failed"
            : incomplete
              ? "waiting"
              : "done",
      reason: "Reads store product pages when Chrome is idle.",
      blocker: qLabel(ctx),
      nextAt: coverJob?.nextRunAt ?? null,
      accountsTotal,
      overlap: ctx.snapshot.productOverlap ?? null,
    }),
  });
}

function buildNutritionGoal(
  ctx: GoalProjectionContext,
  byEntity: Map<string, ScorecardEntry>,
): BackgroundGoalEntry {
  const job = ctx.jobByKey.get("daily-maintenance");
  const productCard = byEntity.get("product");
  const food = productCard?.checkCounts?.product_nutrition;
  const fraction = nutritionFraction(productCard);
  const recipesTotal = byEntity.get("recipe")?.totalRecords ?? null;
  const recipesMissing = ctx.snapshot.recipesMissingNutritionCount;
  if (!food || !fraction || recipesTotal === null || recipesMissing === null) {
    return unknownGoal(
      "nutrition",
      "Quality or pulse nutrition counts are unavailable.",
      {
        blocker: qBlocker(ctx),
        nextAt: job?.nextRunAt ?? null,
      },
    );
  }
  const state = workState(
    ctx,
    "nutrition",
    food.open > 0 || recipesMissing > 0,
  );
  return makeGoal({
    id: "nutrition",
    progress: fractionProgress(fraction.done, fraction.total, "food products", {
      detail: `${fc(food.open)} missing nutrition`,
    }),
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
    trend: trendFor(ctx, "nutrition", fraction),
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
  const fraction = photosAndSearchFraction(att);
  if (!att || !fraction) {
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
    progress: fractionProgress(fraction.done, fraction.total, "indexed", {
      detail: `${fc(att.photoVectorsReady)}/${fc(att.totalImages)} images · ${fc(att.textVectorsReady)}/${fc(textTotal)} search docs`,
    }),
    state,
    stateLabel: goalStateLabel(state, {
      failed: "Attention",
      waiting: "Indexing",
    }),
    reason:
      state === "running" && allIndexed
        ? "Indexing images and search documents now."
        : `${fc(att.photoVectorsReady)} of ${fc(att.totalImages)} images embedded and ${fc(att.textVectorsReady)} of ${fc(textTotal)} search docs indexed.`,
    blocker: stuck
      ? makeBlocker(`${stuck.subject}: ${stuck.reason}`, "member")
      : qBlocker(ctx),
    nextAt: job?.nextRunAt ?? null,
    trend: trendFor(ctx, "photos_and_search", fraction),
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
      blocker: null,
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
      ? "Scheduled maintenance needs attention."
      : running
        ? `${running.label} is running.`
        : anyUnobserved
          ? "One or more upkeep jobs have unobserved status."
          : "Scheduled maintenance and recovery jobs are healthy.",
    blocker: failed
      ? makeBlocker(
          failed.lastError
            ? `${failed.label} failed: ${failed.lastError}`
            : `${failed.label} failed`,
          "system",
        )
      : null,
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
