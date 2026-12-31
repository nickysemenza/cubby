import type {
  BackgroundGoalEntry,
  BackgroundRecentEvent,
} from "@cubby/schemas/background-overview";
import type { VendorAccountShortcode } from "@cubby/schemas/identifiers";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { runHref } from "~/entity/routing/purchase-import-links";
import { formatInstant } from "~/lib/date-format";
import { formatDuration } from "~/lib/format-duration";
import { useIsMobile } from "~/lib/hooks/use-mobile";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { StateBadge } from "~/ui/domain/state-badge";
import { Button, buttonVariants } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { SidePanel } from "~/ui/surfaces/side-panel";

function eventStatusBadge(event: BackgroundRecentEvent) {
  const status = event.status.toLowerCase();
  if (
    event.kind === "browser_read_failed" ||
    status === "failed" ||
    status === "dispatch_failed" ||
    status === "error"
  ) {
    return (
      <StateBadge option={{ label: "Failed", stage: "stuck" }} phase="needs" />
    );
  }
  if (status === "running" || status === "active") {
    return (
      <StateBadge
        option={{ label: "Running", stage: "working" }}
        phase="active"
      />
    );
  }
  if (status === "completed" || status === "done" || status === "ok") {
    return (
      <StateBadge option={{ label: "Done", stage: "done" }} phase="finished" />
    );
  }
  if (
    status === "paused" ||
    status === "paused_auth" ||
    status === "paused_offline"
  ) {
    return (
      <StateBadge
        option={{ label: "Paused", stage: "waiting" }}
        phase="active"
      />
    );
  }
  if (status === "cancelled") {
    return (
      <StateBadge
        option={{ label: "Cancelled", stage: "ended" }}
        phase="finished"
      />
    );
  }
  return (
    <StateBadge
      option={{ label: event.status, stage: "waiting" }}
      phase="active"
    />
  );
}

/**
 * Structured "Why this ran" detail for one recent event, shared between the
 * desktop side-by-side panel and the mobile bottom-sheet inspector.
 */
function WhyPanelBody({
  event,
  goal,
  onInspectAccount,
  showHeader = true,
}: {
  event: BackgroundRecentEvent;
  goal: BackgroundGoalEntry | undefined;
  onInspectAccount: (accountId: VendorAccountShortcode) => void;
  showHeader?: boolean;
}) {
  return (
    <div data-testid="why-panel" className="flex min-w-0 flex-col gap-3">
      {showHeader ? (
        <div className="flex flex-col gap-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            {eventStatusBadge(event)}
            <span
              className="font-mono text-2xs text-muted-foreground tabular-nums"
              title={formatInstant(event.at, "timestampExact")}
            >
              {formatInstant(event.at, "dateShortTime")}
            </span>
          </div>
          <h3 className="text-sm leading-5 font-semibold text-foreground">
            {event.subject}
          </h3>
        </div>
      ) : null}

      <RecordPillHost host="prose">
        <dl className="grid grid-cols-1 gap-3 text-sm wrap-anywhere">
          <div>
            <dt className="text-xs text-muted-foreground">Working toward</dt>
            <dd className="mt-0.5 text-foreground">{event.goalLabel}</dd>
          </div>

          <div>
            <dt className="text-xs text-muted-foreground">Why it ran</dt>
            <dd className="mt-0.5 flex flex-wrap items-center gap-1.5 text-foreground">
              <span>{event.reason ?? "Reason not recorded."}</span>
              {event.predecessorRunId ? (
                <span className="inline-flex max-w-full min-w-0 items-center gap-1 text-xs text-muted-foreground">
                  <span className="shrink-0">Retry of</span>
                  <EntityRefLink entity="run" id={event.predecessorRunId} />
                </span>
              ) : null}
              {event.parentRunId ? (
                <span className="inline-flex max-w-full min-w-0 items-center gap-1 text-xs text-muted-foreground">
                  <span className="shrink-0">From</span>
                  <EntityRefLink entity="run" id={event.parentRunId} />
                </span>
              ) : null}
            </dd>
          </div>

          <div>
            <dt className="text-xs text-muted-foreground">What happened</dt>
            <dd className="mt-0.5 flex flex-col gap-1 text-foreground">
              {event.outcome ? <span>{event.outcome}</span> : null}
              {event.error && event.error !== event.outcome ? (
                <span className="text-xs text-destructive">{event.error}</span>
              ) : null}
              {!event.outcome && !event.error ? (
                <span className="text-muted-foreground">
                  No outcome recorded.
                </span>
              ) : null}
              {event.redirectOrigin ? (
                <span className="text-xs text-foreground-secondary">
                  Redirected to{" "}
                  <span className="font-mono text-foreground">
                    {event.redirectOrigin}
                  </span>
                </span>
              ) : null}
              {event.durationMs !== null ? (
                <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                  Duration {formatDuration(event.durationMs)}
                </span>
              ) : null}
            </dd>
          </div>

          <div>
            <dt className="text-xs text-muted-foreground">What happens next</dt>
            <dd className="mt-0.5 flex flex-col gap-1 text-foreground">
              <span>
                {goal?.nextItemRule ??
                  "No next-item rule recorded for this goal."}
              </span>
              {goal?.nextAt ? (
                <span
                  className="font-mono text-2xs text-muted-foreground tabular-nums"
                  title={formatInstant(goal.nextAt, "timestampExact")}
                >
                  Next scheduled {formatInstant(goal.nextAt, "monthDayTime")}
                </span>
              ) : null}
            </dd>
          </div>

          {event.runId ||
          event.vendorAccountId ||
          event.vendorId ||
          event.memberShortcode ? (
            <div>
              <dt className="text-xs text-muted-foreground">Records</dt>
              <dd className="mt-1 flex flex-wrap items-center gap-2">
                {event.runId ? (
                  <div className="flex max-w-full min-w-0 items-center">
                    <EntityRefLink entity="run" id={event.runId} />
                  </div>
                ) : null}
                {event.vendorAccountId ? (
                  <div className="flex max-w-full min-w-0 items-center">
                    <EntityRefLink
                      entity="vendorAccount"
                      id={event.vendorAccountId}
                    />
                  </div>
                ) : event.vendorId ? (
                  <div className="flex max-w-full min-w-0 items-center">
                    <EntityRefLink entity="vendor" id={event.vendorId} />
                  </div>
                ) : null}
                {event.memberShortcode ? (
                  <div className="flex max-w-full min-w-0 items-center">
                    <EntityRefLink
                      entity="ledgerParty"
                      id={event.memberShortcode}
                    />
                  </div>
                ) : null}
              </dd>
            </div>
          ) : null}
        </dl>
      </RecordPillHost>

      {event.runId || event.vendorAccountId ? (
        <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
          {event.runId ? (
            <Link
              to={runHref(event.runId)}
              className={buttonVariants({
                variant: "outline",
                size: "sm",
                mobileSize: "touch",
              })}
            >
              Open Run
            </Link>
          ) : null}
          {event.vendorAccountId ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              mobileSize="touch"
              onClick={() => onInspectAccount(event.vendorAccountId!)}
            >
              Inspect account
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** Mobile bottom-sheet wrapper for the Why panel inside `FloatingInspectorLayout`. */
export function WhyEventSidePanel({
  event,
  goal,
  onClose,
  onPrev,
  onNext,
  onInspectAccount,
}: {
  event: BackgroundRecentEvent;
  goal: BackgroundGoalEntry | undefined;
  onClose: () => void;
  onPrev?: () => void;
  onNext?: () => void;
  onInspectAccount: (accountId: VendorAccountShortcode) => void;
}) {
  return (
    <SidePanel
      label={`Why ${event.subject} ran`}
      eyebrow={`${event.goalLabel} · ${formatInstant(event.at, "dateShortTime")}`}
      title={event.subject}
      onClose={onClose}
      onPrev={onPrev}
      onNext={onNext}
    >
      <div className="p-4">
        <WhyPanelBody
          event={event}
          goal={goal}
          onInspectAccount={onInspectAccount}
          showHeader={false}
        />
      </div>
    </SidePanel>
  );
}

/**
 * Recent activity list paired with the "Why this ran" panel on desktop.
 * On phones (< 768px), the Why panel opens in the app's floating inspector
 * bottom sheet — never inserted above the list.
 */
export function RecentActivitySection({
  events,
  goals,
  selectedEventId,
  onSelectEvent,
  onInspectAccount,
}: {
  events: readonly BackgroundRecentEvent[];
  goals: readonly BackgroundGoalEntry[];
  selectedEventId: string | null;
  onSelectEvent: (eventId: string) => void;
  onInspectAccount: (accountId: VendorAccountShortcode) => void;
}) {
  const isPhone = useIsMobile();
  const goalById = new Map(goals.map((goal) => [goal.id, goal]));

  // On desktop, default to the first event so the Why panel is immediately useful.
  const desktopSelected =
    !isPhone && events.length > 0
      ? (events.find((event) => event.id === selectedEventId) ?? events[0]!)
      : null;

  return (
    <section
      aria-label="Recent activity"
      className="grid min-w-0 grid-cols-1 items-start gap-4 md:grid-cols-[minmax(0,1fr)_24rem]"
    >
      <div className="overflow-hidden rounded-sheet bg-sheet shadow-sheet">
        <div className="flex flex-wrap items-baseline justify-between gap-2 px-4 py-3">
          <h2 className="text-sm font-semibold text-foreground-strong">
            Recent activity
          </h2>
          <span className="text-xs text-muted-foreground">
            Pick one to see why it ran
          </span>
        </div>

        {events.length === 0 ? (
          <div className="border-t border-border px-4 py-4">
            <EmptyState size="inline">
              No recent background activity recorded.
            </EmptyState>
          </div>
        ) : (
          <RecordPillHost host="prose">
            <ul className="divide-y divide-border border-t border-border">
              {events.map((event) => {
                const pressed = isPhone
                  ? selectedEventId === event.id
                  : desktopSelected?.id === event.id;
                const hasPills = Boolean(
                  event.vendorAccountId ||
                  event.vendorId ||
                  event.memberShortcode ||
                  event.runId,
                );
                return (
                  <li
                    key={event.id}
                    className={cn(
                      "relative grid grid-cols-[4.75rem_minmax(0,1fr)_auto] items-start gap-3 px-4 py-2 transition-colors duration-(--brand-motion-fast) ease-cozy hover:bg-well/60 max-md:min-h-11",
                      pressed && "bg-link-surface hover:bg-link-surface",
                    )}
                  >
                    <span
                      className="font-mono text-xs leading-5 whitespace-nowrap text-muted-foreground tabular-nums"
                      title={formatInstant(event.at, "timestampExact")}
                    >
                      {formatInstant(event.at, "clock")}
                    </span>
                    <div className="flex min-w-0 flex-col gap-1">
                      <button
                        type="button"
                        aria-pressed={pressed}
                        onClick={() => onSelectEvent(event.id)}
                        className="min-w-0 truncate rounded-chip text-left text-sm leading-5 font-medium text-foreground after:absolute after:inset-0 hover:text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                      >
                        {event.subject}
                      </button>
                      <span className="block truncate text-xs leading-4 text-foreground-secondary">
                        {event.goalLabel}
                        {event.reason ? ` · ${event.reason}` : ""}
                      </span>
                      {hasPills ? (
                        <div className="relative z-10 flex min-w-0 flex-wrap items-center gap-1.5 pt-0.5">
                          {event.vendorAccountId ? (
                            <div className="flex max-w-full min-w-0 items-center">
                              <EntityRefLink
                                entity="vendorAccount"
                                id={event.vendorAccountId}
                              />
                            </div>
                          ) : event.vendorId ? (
                            <div className="flex max-w-full min-w-0 items-center">
                              <EntityRefLink
                                entity="vendor"
                                id={event.vendorId}
                              />
                            </div>
                          ) : null}
                          {event.memberShortcode ? (
                            <div className="flex max-w-full min-w-0 items-center">
                              <EntityRefLink
                                entity="ledgerParty"
                                id={event.memberShortcode}
                              />
                            </div>
                          ) : null}
                          {event.runId ? (
                            <div className="flex max-w-full min-w-0 items-center">
                              <EntityRefLink entity="run" id={event.runId} />
                            </div>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                    <span className="shrink-0">{eventStatusBadge(event)}</span>
                  </li>
                );
              })}
            </ul>
          </RecordPillHost>
        )}
      </div>

      {desktopSelected ? (
        <aside
          aria-label="Why this ran"
          className="hidden rounded-sheet bg-sheet p-4 shadow-sheet md:block"
        >
          <WhyPanelBody
            event={desktopSelected}
            goal={goalById.get(desktopSelected.goalId)}
            onInspectAccount={onInspectAccount}
          />
        </aside>
      ) : null}
    </section>
  );
}
