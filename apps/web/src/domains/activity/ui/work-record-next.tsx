import type {
  BackgroundGoalEntry,
  BackgroundOverview,
} from "@cubby/schemas/background-overview";
import type { WorkGoalId } from "@cubby/schemas/values/work-goals";
import type { WorkLedgerRow } from "@cubby/schemas/work-ledger";
import { memberCanWork } from "@cubby/schemas/work-queue-policy";

import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import { formatCalendarDay } from "~/lib/date-format";

import { at, type LiveWork } from "./work-ledger-model";

// This routes checks to existing source observations. Admission and ordering
// stay with each source, and a scan's next tick says nothing about selection.
const goalsByCheck = new Map<string, WorkGoalId>([
  ["purchase_itemization", "itemize_purchases"],
  ["purchase_primary_evidence", "find_old_order_email"],
  ["email_relevance_undecided", "sort_retained_mail"],
  ["email_preview_missing", "import_order_email"],
  ["email_not_imported", "import_order_email"],
  ["shipment_tracking_progress", "parcels"],
]);

function sourceGoal(row: WorkLedgerRow): WorkGoalId | undefined {
  return (
    goalsByCheck.get(row.check) ??
    (row.entity === "product" && row.family === "research" && memberCanWork(row)
      ? "research_products"
      : undefined)
  );
}

function observedWork(row: WorkLedgerRow, live: readonly LiveWork[]) {
  const matches = live.filter((item) => {
    const target = item.record ?? item.run;
    return !!target && target.id === row.id && target.entity === row.entity;
  });
  return matches.find((item) => item.state === "active") ?? matches[0];
}

function recordActionLabel(row: WorkLedgerRow) {
  if (row.check === "purchase_itemization") return "Item details required";
  if (row.check === "purchase_itemization_expectation")
    return "Decide whether this purchase needs item details";
  if (row.check === "carrier_tracking") return "Chrome carrier check";
  if (row.check === "email_relevance_undecided") return "Classify saved email";
  if (row.check === "email_not_imported") return "Import saved order email";
  if (row.executor === "human" || row.cause?.workClass === "member_hold")
    return "Member action";
  if (memberCanWork(row)) return "Research or review";
  if (row.executor === "external") return "Waiting for evidence";
  return "Open prerequisite";
}

function sourceForMail(goal: BackgroundGoalEntry, row: WorkLedgerRow) {
  if (row.entity !== "email" || row.owners.length !== 1) return;
  const owner = row.owners[0]?.id;
  const sources = goal.sources.filter(
    (source) => source.memberShortcode === owner,
  );
  if (sources.length === 1) return sources[0];
}

function SourceObservation({
  goal,
  observation,
  row,
}: {
  goal: BackgroundGoalEntry;
  observation: BackgroundOverview;
  row: WorkLedgerRow;
}) {
  const mail = sourceForMail(goal, row);
  const state = mail?.state ?? goal.state;
  const sourceOff = mail?.state === "off" || goal.state === "off";
  const goalBlocker = mail?.state === "off" ? null : goal.blocker;
  const stale = observation.meta.stale === true;
  const constraint =
    mail?.blocker ??
    goalBlocker?.summary ??
    (sourceOff || state === "paused" || state === "unknown"
      ? (mail?.reason ?? goal.reason)
      : null);
  const coverOnly = goal.id === "research_products";
  const tick = coverOnly && row.check !== "product_image" ? null : goal.nextAt;
  const candidate = goalBlocker?.untilAt ?? mail?.nextAt ?? tick;
  const next = sourceOff || stale || state === "unknown" ? null : candidate;
  const nextLabel = goalBlocker?.untilAt
    ? "Source hold until"
    : coverOnly
      ? "Cover lookup forecast"
      : "Source forecast";
  const last = next
    ? undefined
    : observation.data?.recentEvents.find(
        (event) =>
          event.kind === "run" &&
          event.goalId === goal.id &&
          (!mail || event.memberShortcode === mail.memberShortcode),
      );
  return (
    <>
      <p className="text-muted-foreground">
        <span className="font-medium">{mail?.label ?? goal.label}</span>
        {" · "}
        <ShortcodeProse>{constraint ?? goal.nextItemRule}</ShortcodeProse>
        {goalBlocker?.untilLabel && !goalBlocker.untilAt
          ? ` · ${goalBlocker.untilLabel}`
          : null}
        {next && (
          <>
            {" · "}
            {nextLabel} <time dateTime={next}>{at(next)}</time>
          </>
        )}
        {stale && " · Last saved observation"}
      </p>
      {last && (
        <p className="text-xs text-muted-foreground">
          Last observed source run ·{" "}
          <ShortcodeProse>{last.subject}</ShortcodeProse>
          {" · "}
          <time dateTime={last.at}>{at(last.at)}</time>
        </p>
      )}
    </>
  );
}

export function WorkRecordNext({
  row,
  reason,
  live,
  observation,
}: {
  row: WorkLedgerRow;
  reason: string;
  live: readonly LiveWork[];
  observation?: BackgroundOverview;
}) {
  const work = observedWork(row, live);
  const goalId = sourceGoal(row);
  const goal = observation?.data?.goals.find(({ id }) => id === goalId);
  const aiGate =
    goalId === "sort_retained_mail"
      ? live.find((item) => item.producer === "provider:ai")
      : undefined;
  const due = row.check === "task-overdue" ? row.date : null;
  return (
    <div className="grid gap-1 text-sm">
      <p>
        <span className="font-medium">{recordActionLabel(row)}</span>
        {due && (
          <>
            {" · Due "}
            <time dateTime={due}>{formatCalendarDay(due, "dateShort")}</time>
          </>
        )}
        {" · "}
        <ShortcodeProse>{reason}</ShortcodeProse>
      </p>
      {work && (
        <p className="text-muted-foreground">
          {work.state === "active"
            ? "In progress on this record"
            : work.kind === "run"
              ? "Admitted work"
              : "Related work on this record"}
          {" · "}
          <ShortcodeProse>{work.label}</ShortcodeProse>
          {" · "}
          <ShortcodeProse>{work.reason}</ShortcodeProse>
          {work.eligibleAt && (
            <>
              {" · Earliest "}
              <time dateTime={work.eligibleAt}>{at(work.eligibleAt)}</time>
            </>
          )}
        </p>
      )}
      {!work && goal && observation && (
        <SourceObservation goal={goal} observation={observation} row={row} />
      )}
      {!work && aiGate && (
        <p className="text-muted-foreground">
          {"AI classifier · "}
          <ShortcodeProse>{aiGate.reason}</ShortcodeProse>
          {aiGate.eligibleAt && (
            <>
              {" · Earliest provider retry "}
              <time dateTime={aiGate.eligibleAt}>{at(aiGate.eligibleAt)}</time>
            </>
          )}
        </p>
      )}
    </div>
  );
}
