import type { BackgroundGoalEntry } from "@cubby/schemas/background-overview";
import type { BackgroundWork } from "@cubby/schemas/background-work";
import { dataCheck, dataCheckLabel } from "@cubby/schemas/data-quality";
import type { Entity } from "@cubby/schemas/entity";
import type {
  NeedsYouDomain,
  NeedsYouQuestionWire,
} from "@cubby/schemas/needs-you";
import type {
  ScheduledJob,
  ScheduledJobs,
} from "@cubby/schemas/scheduled-jobs";
import { countLabel } from "@cubby/schemas/values/pluralize";
import type { WorkLedgerRow } from "@cubby/schemas/work-ledger";
import { groupBy } from "es-toolkit";

import { humanizeKey } from "~/domains/run/humanize-key";
import { formatCalendarDay, formatInstant } from "~/lib/date-format";
import { formatCurrency } from "~/lib/number-format";

export const workStates = [
  { value: "active", label: "Active" },
  { value: "eligible", label: "Ready" },
  { value: "open", label: "Open checks" },
  { value: "waiting", label: "Waiting" },
  { value: "off", label: "Off" },
  { value: "decision", label: "Decisions" },
] as const;

type WorkState = (typeof workStates)[number]["value"];

export type WorkLedgerSearch = {
  record?: string;
  item?: string;
  query?: string;
  state?: WorkState;
  resource?: string;
  entity?: Entity;
  domain?: NeedsYouDomain;
  sort?: WorkSort;
  descending?: boolean;
  knownGain?: boolean;
  group?: boolean;
  possible?: boolean;
};

export type WorkReference = {
  entity: Entity;
  id: string;
  name?: string | null;
};
export type LiveWork = BackgroundWork["items"][number];

type WorkEntryBody = {
  key: string;
  title: string;
  step: string;
  resource: string;
  state: WorkState;
  stateLabel?: string;
  explanation: string;
  next: string | null;
  record?: WorkReference;
};

export type WorkEntry = WorkEntryBody &
  (
    | { kind: "record"; row: WorkLedgerRow; rank?: number }
    | { kind: "live"; item: LiveWork }
    | { kind: "goal"; goal: BackgroundGoalEntry }
    | {
        kind: "schedule";
        job: ScheduledJob;
        maintenance?: ScheduledJobs["maintenance"];
      }
    | { kind: "decision"; question: NeedsYouQuestionWire }
  );

export const at = (value: string) => formatInstant(value, "dateShortTime");

export function workRecordContext(row: WorkLedgerRow) {
  return [
    row.date ? formatCalendarDay(row.date, "dateShort") : null,
    row.amount !== null ? formatCurrency(row.amount) : null,
  ]
    .filter((part) => part !== null)
    .join(" · ");
}

function recordEntry(row: WorkLedgerRow, rank?: number): WorkEntry {
  const check = dataCheck.safeParse(row.check).data;
  const waiting =
    row.executor === "external" || row.cause?.workClass === "evidence_wait";
  const member =
    row.executor === "human" || row.cause?.workClass === "member_hold";
  return {
    kind: "record",
    row,
    rank,
    key: `record:${row.key}:${row.check}`,
    title: row.name,
    step: row.placeGroup
      ? row.reason
      : check
        ? dataCheckLabel[check]
        : row.reason,
    resource: row.resource,
    state: waiting ? "waiting" : member ? "decision" : "open",
    stateLabel: waiting ? "Waiting" : member ? "Member review" : "Open",
    explanation: row.rankReason,
    next: null,
    record:
      row.entity && row.id
        ? { entity: row.entity, id: row.id, name: row.name }
        : undefined,
  };
}

function goalResource(id: BackgroundGoalEntry["id"]) {
  switch (id) {
    case "find_old_order_email":
    case "read_new_mail":
    case "sort_retained_mail":
    case "import_order_email":
      return "Mail";
    case "shop_order_history":
      return "Shop";
    case "parcels":
      return "Delivery";
    case "itemize_purchases":
      return "Chrome";
    case "match_payments":
      return "Bank";
    case "research_products":
      return "Research";
    default:
      return "Background";
  }
}

function goalEntry(goal: BackgroundGoalEntry): WorkEntry {
  const off = goal.state === "paused" || goal.state === "off";
  return {
    kind: "goal",
    goal,
    key: `goal:${goal.id}`,
    title: goal.label,
    step: goal.progress.label,
    resource: goalResource(goal.id),
    state: off ? "off" : goal.state === "running" ? "active" : "waiting",
    stateLabel: goal.stateLabel,
    explanation: goal.blocker?.summary ?? goal.reason,
    next: goal.nextAt && !off ? `Next opportunity ${at(goal.nextAt)}` : null,
  };
}

function liveEntry(item: LiveWork): WorkEntry {
  const producer = item.producer ?? "";
  return {
    kind: "live",
    item,
    key: `live:${item.id}`,
    title: item.label,
    step: item.reason,
    resource: producer.startsWith("mail_")
      ? "Mail"
      : producer === "shop_sync" || producer === "provider:shop"
        ? "Shop"
        : ["browser_repair", "provider:chrome"].includes(producer)
          ? "Chrome"
          : item.actor === "agent" || producer === "provider:ai"
            ? "Agent"
            : "Background",
    state: item.state,
    stateLabel: item.state === "active" ? "Claimed" : undefined,
    explanation: item.reason,
    next: item.eligibleAt
      ? `Earliest opportunity ${at(item.eligibleAt)}`
      : null,
    record: item.record ?? item.run ?? undefined,
  };
}

const duplicateScanPhases: Readonly<Record<string, string>> = {
  photo_duplicates: "Photo purchase duplicate scan",
  finance_duplicates: "Financial transaction duplicate scan",
  likely_duplicates: "Likely duplicate scan",
};

export function schedulePhaseLabel(job: ScheduledJob): string | null {
  const phase = job.progress?.phase;
  if (!phase) return null;
  return (
    (job.key === "purchase-discovery" ? duplicateScanPhases[phase] : null) ??
    humanizeKey(phase)
  );
}

function scheduleEntry(
  job: ScheduledJob,
  maintenance: ScheduledJobs["maintenance"] | undefined,
): WorkEntry {
  return {
    kind: "schedule",
    job,
    maintenance: job.key === "daily-maintenance" ? maintenance : undefined,
    key: `schedule:${job.key}`,
    title: job.label,
    step: job.progress?.detail ?? schedulePhaseLabel(job) ?? job.schedule,
    resource: "System",
    state: job.outcome === "running" ? "active" : "waiting",
    stateLabel:
      job.outcome === "running"
        ? "Running"
        : job.outcome === "failed"
          ? "Last attempt failed"
          : "Recurring",
    explanation: job.waitCause ?? job.description,
    next: job.availableAt
      ? `Earliest opportunity ${at(job.availableAt)}`
      : job.nextRunAt
        ? `Estimated tick ${at(job.nextRunAt)}`
        : null,
  };
}

function decisionEntry(question: NeedsYouQuestionWire): WorkEntry {
  return {
    kind: "decision",
    question,
    key: `decision:${question.id}`,
    title: question.prompt,
    step: question.urgency === "alert" ? "Priority alert" : "Member decision",
    resource: "Member",
    state: "decision",
    stateLabel: question.urgency === "alert" ? "Priority" : "Decide",
    explanation:
      question.reason ??
      question.anomaly?.summary ??
      "This outcome needs a member decision.",
    next: null,
    record: { ...question.primaryRef, name: question.primaryRef.label },
  };
}

export function workEntries({
  rows,
  scopedRows,
  live,
  goals,
  jobs,
  maintenance,
  questions,
  ranked,
}: {
  rows: readonly WorkLedgerRow[];
  scopedRows: readonly WorkLedgerRow[];
  live: readonly LiveWork[];
  goals: readonly BackgroundGoalEntry[];
  jobs: readonly ScheduledJob[];
  maintenance?: ScheduledJobs["maintenance"];
  questions: readonly NeedsYouQuestionWire[];
  ranked: boolean;
}): WorkEntry[] {
  const rankedEntries = rows.map((row, index) =>
    recordEntry(row, ranked ? index + 1 : undefined),
  );
  const rowKeys = new Set(rankedEntries.map((row) => row.key));
  const extraEntries = scopedRows
    .map((row) => recordEntry(row))
    .filter((row) => !rowKeys.has(row.key));
  return [
    ...questions.map(decisionEntry),
    ...live.map(liveEntry),
    ...rankedEntries,
    ...extraEntries,
    ...goals
      .filter(
        (goal) => goal.id !== "questions_for_you" && goal.state !== "done",
      )
      .map(goalEntry),
    ...jobs.map((job) => scheduleEntry(job, maintenance)),
  ];
}

const groups = [
  "Priority",
  "In progress",
  "Ranked outcomes",
  "Member decisions",
  "Scans & recurring work",
  "Ready & waiting",
] as const;

function groupOf(entry: WorkEntry): (typeof groups)[number] {
  if (entry.kind === "decision")
    return entry.question.urgency === "alert" ? "Priority" : "Member decisions";
  if (entry.kind === "record") return "Ranked outcomes";
  if (entry.state === "active") return "In progress";
  if (entry.kind === "goal" || entry.kind === "schedule")
    return "Scans & recurring work";
  return "Ready & waiting";
}

export function groupWork(entries: readonly WorkEntry[]) {
  const byGroup = groupBy(entries, groupOf);
  return groups.flatMap((label) => {
    const items = byGroup[label];
    return items ? [{ label, items }] : [];
  });
}

export function matchesWork(entry: WorkEntry, search: WorkLedgerSearch) {
  if (search.state && entry.state !== search.state) return false;
  if (search.resource && entry.resource !== search.resource) return false;
  if (search.entity) {
    const matchesPlaceAudit =
      search.entity === "inventory" &&
      entry.kind === "record" &&
      entry.row.check === "inventory_verified";
    if (!matchesPlaceAudit && entry.record?.entity !== search.entity)
      return false;
  }
  if (search.knownGain && workGain(entry) === null) return false;
  if (!search.query || entry.kind === "record") return true;
  const query = search.query.toLowerCase();
  return [entry.title, entry.step, entry.resource, entry.record?.id].some(
    (value) => value?.toLowerCase().includes(query),
  );
}

export type WorkSort =
  | "rank"
  | "work"
  | "source"
  | "score"
  | "gain"
  | "waiting"
  | "amount"
  | "next";

export function workGain(entry: WorkEntry) {
  if (entry.kind !== "record") return null;
  const score = entry.row.dataQuality?.score;
  const after = entry.row.scoreAfter;
  return score == null || after == null ? null : after - score;
}

export function sortWork(
  entries: readonly WorkEntry[],
  ranks: ReadonlyMap<string, number>,
  search: WorkLedgerSearch,
) {
  const value = (entry: WorkEntry) => {
    const row = entry.kind === "record" ? entry.row : undefined;
    switch (search.sort ?? "rank") {
      case "rank":
        return ranks.get(entry.key);
      case "work":
        return entry.record?.name ?? entry.title;
      case "source":
        return entry.resource;
      case "score":
        return row?.dataQuality?.score;
      case "gain":
        return workGain(entry);
      case "waiting":
        return row?.waitingDays;
      case "amount":
        return row?.amount;
      case "next":
        return entry.stateLabel ?? entry.state;
    }
  };
  return entries.toSorted((left, right) => {
    const a = value(left);
    const b = value(right);
    if (a == null) return b == null ? 0 : 1;
    if (b == null) return -1;
    const order =
      typeof a === "number" && typeof b === "number"
        ? a - b
        : String(a).localeCompare(String(b));
    return search.descending ? -order : order;
  });
}

export function qualitySummary(row: WorkLedgerRow) {
  const quality = row.dataQuality;
  return quality
    ? [
        quality.score !== null ? `${quality.score}/100` : null,
        countLabel(quality.missing, "open check", { formatted: true }),
        `${quality.exempt} exempt`,
      ]
        .filter((part) => part !== null)
        .join(" · ")
    : null;
}
