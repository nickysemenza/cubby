import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import type { SourcesOverview } from "@cubby/schemas/observability";
import type {
  ProviderGateState,
  ProviderGateStatus,
} from "@cubby/schemas/provider-gate";
import { useMutation } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { type ReactNode, useEffect, useRef } from "react";

import {
  HouseholdTag,
  MemberCell,
  type MemberScope,
} from "~/domains/ledger-party/ui/member-scope";
import {
  formatCountdown,
  useSecondClock,
} from "~/domains/run/ui/run-health-model";
import { CalendarFeedInspectorCard } from "~/domains/system/ui/developer-diagnostics";
import { RecoveryFailureList } from "~/domains/system/ui/recovery-detail";
import { maintenance } from "~/integrations/tanstack-query/generated/domains/maintenance.gen";
import { copyTextWithToast } from "~/lib/clipboard";
import { formatInstant } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { type Fact, Facts } from "~/ui/domain/facts";
import { StateBadge } from "~/ui/domain/state-badge";
import { Button, buttonVariants } from "~/ui/primitives/button";
import { showErrorToast } from "~/ui/primitives/error-details";
import { countedProgress, ProgressMeter } from "~/ui/primitives/progress-meter";
import { StatusText } from "~/ui/primitives/status-text";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import { EmailFunnelSummary } from "./email-funnel";
import { GoogleCalendarSyncPanel } from "./google-calendar-sync";
import { AttachmentSearch, BankBalanceSheet } from "./intake-ledgers";
import { MessageIntakePanel } from "./message-intake";
import { ParcelSyncPanel } from "./parcel-sync";
import { GATE_STATUS_LABEL, gateCountdown } from "./provider-gate-model";
import { ShopSyncTimeline } from "./shop-sync";
import { gateOwner } from "./source-member-scope";
import {
  canClearProviderBlock,
  SOURCE_SETUP_META,
} from "./source-recovery-model";
import { isBankSource, type UnifiedSourceRow } from "./source-rows";
import type { SourcesView } from "./sources-search";

type Data = NonNullable<SourcesOverview["data"]>;

const GATE_BADGE = {
  open: { stage: "done", phase: "finished" },
  rate_limited: { stage: "waiting", phase: "active" },
  quiet_hours: { stage: "waiting", phase: "active" },
  funding: { stage: "waiting", phase: "active" },
  disconnected: { stage: "ended", phase: "finished" },
} as const satisfies Record<
  ProviderGateStatus,
  { stage: "done" | "waiting" | "ended"; phase: "finished" | "active" }
>;

/** A fact recorded only for the household, in a source members own parts of. */
function TaggedValue({
  household,
  children,
}: {
  household: boolean;
  children: ReactNode;
}) {
  return household ? (
    <span className="inline-flex flex-wrap items-center gap-x-1.5">
      {children}
      <HouseholdTag />
    </span>
  ) : (
    children
  );
}

function SourceProviderGatesDetail({
  gates,
  scope,
  nowMs,
  onCleared,
}: {
  gates: readonly ProviderGateState[];
  scope: MemberScope;
  nowMs: number;
  onCleared: () => void;
}) {
  const clearGate = useMutation(
    maintenance.clearProviderGate.mutationOptions({
      onSuccess: onCleared,
      onError: (error: Error) =>
        showErrorToast(error, "Couldn't clear expired block"),
    }),
  );
  if (gates.length === 0) return null;

  return (
    <Stack gap="xs">
      <h4 className="text-xs font-semibold text-foreground-strong">
        Provider limits
      </h4>
      <ul className="divide-y divide-hairline-soft rounded-sheet border border-border/70 bg-sheet/50">
        {gates.map((gate) => {
          const badge = GATE_BADGE[gate.status];
          const owner = gateOwner(gate);
          const countdown = gateCountdown(gate, nowMs);
          const rateLimitActive =
            gate.status === "rate_limited" && countdown !== null;
          const canClearExpired = canClearProviderBlock({
            status: gate.status,
            blockedUntil: gate.blockedUntil,
            nowMs,
          });
          return (
            <li key={gate.gateKey} className="space-y-1.5 px-3 py-2 text-xs">
              <Row align="center" justify="between" gap="sm" wrap>
                <span className="flex flex-wrap items-center gap-2">
                  <span
                    className={cn(
                      "font-medium",
                      !gate.connected && "text-muted-foreground",
                    )}
                  >
                    {owner && scope.isBoth ? (
                      <MemberCell
                        ledgerPartyId={owner}
                        members={scope.members}
                      />
                    ) : (
                      gate.label
                    )}
                  </span>
                  {owner === null ? <HouseholdTag /> : null}
                  <StateBadge
                    option={{
                      label: GATE_STATUS_LABEL[gate.status],
                      stage: badge.stage,
                    }}
                    phase={badge.phase}
                  />
                  {gate.blockedUntil && countdown ? (
                    <span
                      className="font-mono text-muted-foreground tabular-nums"
                      title={formatInstant(gate.blockedUntil, "timestampExact")}
                    >
                      Next eligible retry{" "}
                      {formatInstant(gate.blockedUntil, "clock")} ({countdown})
                    </span>
                  ) : null}
                </span>
                <span className="font-mono text-muted-foreground tabular-nums">
                  {formatCount(gate.upstream429Count)} 429s ·{" "}
                  {formatCount(gate.localDeferralCount)} deferred ·{" "}
                  {formatCount(gate.waitingRunCount)} waiting runs
                  {gate.streak > 0
                    ? ` · streak ${formatCount(gate.streak)}`
                    : ""}
                </span>
              </Row>
              {rateLimitActive && gate.blockedUntil ? (
                <p className="text-muted-foreground">
                  Rate limit enforced — waiting Runs resume automatically at{" "}
                  <span className="font-mono tabular-nums">
                    {formatInstant(gate.blockedUntil, "clock")}
                  </span>
                  .
                </p>
              ) : null}
              {gate.status === "funding" ? (
                <p className="text-muted-foreground">
                  Paused for AI funding limits — waiting Runs resume when budget
                  reopens.
                </p>
              ) : null}
              {gate.status === "quiet_hours" ? (
                <p className="text-muted-foreground">
                  Paused for quiet hours — routine work resumes automatically
                  after quiet hours end.
                </p>
              ) : null}
              {gate.lastErrorDetail ? (
                <Panel
                  tone="muted"
                  caption="Provider evidence"
                  actions={
                    <Button
                      variant="ghost"
                      size="xs"
                      onClick={() =>
                        void copyTextWithToast(
                          gate.lastErrorDetail ?? "",
                          "Details copied",
                        )
                      }
                    >
                      Copy
                    </Button>
                  }
                >
                  <pre className="max-h-40 overflow-auto font-mono text-xs/4 break-words whitespace-pre-wrap text-foreground">
                    {gate.lastErrorDetail}
                  </pre>
                </Panel>
              ) : null}
              {canClearExpired ? (
                <div>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={clearGate.isPending}
                    onClick={() => clearGate.mutate({ gateKey: gate.gateKey })}
                  >
                    Clear expired block
                  </Button>
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
    </Stack>
  );
}

/** One member's mail: only the stages and queue counts recorded per member. */
function MemberMailIntake({
  mail: { funnel, queue },
}: {
  mail: NonNullable<Data["mailByMember"]>[number];
}) {
  const count = (label: string, value: number): Fact => ({
    label,
    value: formatCount(value),
    className: "font-mono tabular-nums",
  });
  return (
    <Section headingAs="h4" compact title="Email intake">
      <Stack gap="sm">
        <ProgressMeter
          value={countedProgress({
            done: Math.min(funnel.linked, funnel.related),
            failed: funnel.failed,
            active: funnel.pending,
            total: funnel.related,
            unit: "order-related emails linked",
          })}
          label={`${formatCount(funnel.linked)} of ${formatCount(funnel.related)} order-related emails linked`}
        />
        <Facts
          layout="inline"
          facts={[
            count("Known", funnel.known),
            count("Failed", funnel.failed),
            count("Pending", funnel.pending),
            count("Ready to import", queue.readyToImport),
            count("Waiting classification", queue.waitingClassification),
            count("Researching", queue.researching),
            count("Active runs", queue.activeRuns),
          ]}
        />
      </Stack>
    </Section>
  );
}

export function SourceExpandedDetail({
  row,
  data,
  scope,
  only,
  nowMs: listNowMs,
  onCollapse,
  onOpenView,
  onRefetchOverview,
  onRefetchDiagnostics,
}: {
  row: UnifiedSourceRow;
  /** The household's snapshot; the panels tag its totals and filter its rows. */
  data: Data | null;
  scope: MemberScope;
  /** The one member shown, or null when the page covers everyone. */
  only: LedgerPartyShortcode | null;
  nowMs: number;
  onCollapse: () => void;
  onOpenView?: (view: SourcesView) => void;
  onRefetchOverview: () => void;
  onRefetchDiagnostics: () => void;
}) {
  const sectionRef = useRef<HTMLElement>(null);
  const setup = SOURCE_SETUP_META[row.id];
  const { sourceStatus } = row;
  // Ticks here, so a countdown never redraws the whole list each second.
  const ticking = row.nextRetryAt !== null;
  const secondNow = useSecondClock(ticking);
  const nowMs = ticking ? secondNow : listNowMs;
  const memberMail = only
    ? data?.mailByMember?.find((entry) => entry.ledgerPartyId === only)
    : undefined;
  const totalDiagnosticCount = row.diagnosticGroups.reduce(
    (sum, group) => sum + group.count,
    0,
  );
  const countAtLeast = row.diagnosticGroups.some((group) => group.countAtLeast);

  useEffect(() => {
    const node = sectionRef.current;
    if (!node) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      onCollapse();
    };
    node.addEventListener("keydown", handleKeyDown);
    return () => node.removeEventListener("keydown", handleKeyDown);
  }, [onCollapse]);

  const syncedAt = sourceStatus?.lastSuccessfulCheckAt;
  const reportedAt = sourceStatus?.lastReportedAt;
  // Only the last sync is ever a member's own; the rest cover the household.
  const memberSource = !row.shared && row.visibility === "household";
  const timestampFacts: Fact[] = (
    [
      ["Last synced", syncedAt, row.household.sync],
      [
        "Last reported",
        reportedAt !== syncedAt ? reportedAt : null,
        syncedAt ? memberSource : row.household.sync,
      ],
      ["Last brought in", sourceStatus?.lastNewEvidenceAt, memberSource],
    ] as const
  ).flatMap(([label, timestamp, household]) =>
    timestamp
      ? [
          {
            label,
            value: (
              <TaggedValue household={household}>
                <DateDisplay timestamp={timestamp} stacked={false} />
              </TaggedValue>
            ),
          },
        ]
      : [],
  );

  const facts: Fact[] = [
    {
      label: "Connection",
      value: (
        <TaggedValue household={row.household.counts}>
          {row.connectionSummary}
        </TaggedValue>
      ),
    },
    ...(row.authSummary
      ? [
          {
            label: "Authorization",
            value: row.authSummary,
            tone: row.authIssue ? ("destructive" as const) : undefined,
          },
        ]
      : []),
    {
      label: "Processing",
      value: (
        <TaggedValue household={row.household.counts || row.household.problem}>
          {row.processingSummary}
        </TaggedValue>
      ),
    },
    ...(row.nextRetryAt
      ? [
          {
            label: "Next eligible retry",
            value: (
              <TaggedValue household={row.household.counts}>
                <span title={formatInstant(row.nextRetryAt, "timestampExact")}>
                  {formatInstant(row.nextRetryAt, "clock")} (
                  {formatCountdown(Date.parse(row.nextRetryAt), nowMs)})
                </span>
              </TaggedValue>
            ),
            className: "font-mono tabular-nums",
            tone: "warning" as const,
          },
        ]
      : []),
    ...timestampFacts,
  ];

  const handleClearedGate = () => {
    onRefetchOverview();
    onRefetchDiagnostics();
  };

  return (
    <section
      ref={sectionRef}
      id={`source-detail-${row.id}`}
      aria-label={`${row.label} detail`}
      className="bg-well/25 px-3 py-3"
    >
      <Stack gap="md">
        <Stack gap="xs">
          <p className="text-xs text-muted-foreground">{row.description}</p>
          <Facts layout="inline" facts={facts} />
          <p className="text-xs text-muted-foreground">
            {setup.boundaryNote}
            {setup.sharedAuthNote ? ` ${setup.sharedAuthNote}` : ""}
          </p>
        </Stack>

        <SourceProviderGatesDetail
          gates={row.gates}
          scope={scope}
          nowMs={nowMs}
          onCleared={handleClearedGate}
        />

        {row.diagnosticFailures.length > 0 || totalDiagnosticCount > 0 ? (
          <Stack gap="xs">
            <h4 className="text-xs font-semibold text-foreground-strong">
              Failures and affected records
            </h4>
            <RecoveryFailureList
              failures={row.diagnosticFailures}
              totalCount={totalDiagnosticCount}
              countAtLeast={countAtLeast}
              now={nowMs}
              onRetried={onRefetchDiagnostics}
            />
          </Stack>
        ) : null}

        {row.id === "gmail" && data ? (
          <Stack gap="sm">
            {memberMail ? (
              <MemberMailIntake mail={memberMail} />
            ) : (
              <>
                {only ? <HouseholdTag /> : null}
                <EmailFunnelSummary data={data} />
              </>
            )}
          </Stack>
        ) : null}

        {row.id === "shop" && data ? (
          <ShopSyncTimeline timeline={data.shopTimeline} scope={scope} />
        ) : null}

        {row.id === "parcel" && data ? (
          <ParcelSyncPanel timeline={data.parcelTimeline} scope={scope} />
        ) : null}

        {row.id === "google_calendar" && data ? (
          <Stack gap="sm">
            {data.googleCalendarTimeline.authRequiredCalendars > 0 ? (
              <StatusText tone="destructive" as="p">
                Google authorization expired for{" "}
                {formatCount(data.googleCalendarTimeline.authRequiredCalendars)}{" "}
                {data.googleCalendarTimeline.authRequiredCalendars === 1
                  ? "calendar"
                  : "calendars"}
                . Reconnect Google access in personal Settings (affects both
                Gmail and Google Calendar). <HouseholdTag />
              </StatusText>
            ) : data.googleCalendarTimeline.failingCalendars > 0 ? (
              <StatusText tone="warning" as="p">
                Calendar sync hit a calendar-only error. Google authorization
                remains intact; inspect the failing receipts below before
                reconnecting. <HouseholdTag />
              </StatusText>
            ) : null}
            <GoogleCalendarSyncPanel
              timeline={data.googleCalendarTimeline}
              scope={scope}
            />
          </Stack>
        ) : null}

        {row.id === "messages" && data ? (
          <MessageIntakePanel
            timeline={data.messageIntakeTimeline}
            scope={scope}
          />
        ) : null}

        {isBankSource(row.id) && data ? (
          <BankBalanceSheet bank={data.bankBalanceSheet} />
        ) : null}

        {row.id === "attachments" && data ? (
          <AttachmentSearch attachments={data.attachmentSearch} />
        ) : null}

        {row.id === "calendar_feed" ? <CalendarFeedInspectorCard /> : null}

        <Row
          align="center"
          gap="sm"
          wrap
          className="border-t border-hairline-soft pt-2"
        >
          {row.id === "gmail" && onOpenView ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => onOpenView("mail")}
            >
              Open full Mail view
            </Button>
          ) : null}
          {isBankSource(row.id) && onOpenView ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => onOpenView("reconciliation")}
            >
              Open Reconciliation view
            </Button>
          ) : null}
          {row.id === "google_calendar" && row.authIssue ? (
            <Link
              to="/settings/purchases"
              hash="purchase-email"
              className={buttonVariants({ size: "xs", variant: "default" })}
            >
              Reconnect Google access
            </Link>
          ) : null}
          {setup.links.map((action) => (
            <Link
              key={`${action.to}#${action.hash ?? ""}:${action.label}`}
              to={action.to}
              hash={action.hash}
              search={action.search as never}
              className={buttonVariants({ size: "xs", variant: "outline" })}
            >
              {action.label}
            </Link>
          ))}
        </Row>
      </Stack>
    </section>
  );
}
