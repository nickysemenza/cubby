import {
  COACHING_MODE_LABELS,
  CONFIDENCE_LABELS,
  DAY_OF_WEEK_LABELS,
  GOAL_KIND_LABELS,
  EXPENDITURE_STATUS_LABELS,
  HOLD_REASON_LABELS,
  INTAKE_SOURCE_LABELS,
  COACHING_DISCLAIMER,
  DAY_OF_WEEK_ORDER,
  type CoachingOverviewOut,
  type CoachingProgramOut,
  type DayOfWeek,
} from "@cubby/schemas/coaching";
import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import type { PlotSeriesRequest } from "@cubby/schemas/plot";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useId, useMemo, useState } from "react";
import { toast } from "sonner";

import {
  AnalyticsRangeControls,
  AnalyticsToolbar,
} from "~/domains/plot/ui/analytics-chrome";
import { buildExploreSearch } from "~/domains/plot/ui/plot-format";
import { useAnalyticsWindow } from "~/domains/plot/ui/use-analytics-window";
import { coaching } from "~/integrations/tanstack-query/generated/domains/coaching.gen";
import { health } from "~/integrations/tanstack-query/generated/domains/health.gen";
import { plainDateDayOfWeek } from "~/lib/coaching-algorithm";
import {
  formatKcal,
  formatWeight,
  formatResumeCriterion,
  weekdayLabelFromIndex,
} from "~/lib/coaching-format";
import { formatCalendarDay } from "~/lib/date-format";
import { shiftPlainDate } from "~/lib/household-date";
import { formatCount } from "~/lib/number-format";
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-ink/table/static-table";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import type { Icon } from "~/ui/icon";
import { CalendarIcon } from "~/ui/icons/calendar.gen";
import { CaloriesIcon } from "~/ui/icons/calories.gen";
import { CarbsIcon } from "~/ui/icons/carbs.gen";
import { CoachingIcon } from "~/ui/icons/coaching.gen";
import { EditIcon } from "~/ui/icons/edit.gen";
import { EnergyExpenditureIcon } from "~/ui/icons/energy-expenditure.gen";
import { FatIcon } from "~/ui/icons/fat.gen";
import { PausedIcon } from "~/ui/icons/paused.gen";
import { ProteinIcon } from "~/ui/icons/protein.gen";
import { RefreshIcon } from "~/ui/icons/refresh.gen";
import { WeightIcon } from "~/ui/icons/weight.gen";
import { Alert, AlertDescription, AlertTitle } from "~/ui/primitives/alert";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { EmptyState } from "~/ui/primitives/empty-state";
import { QueryError } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import {
  ExpenditureIntakeChart,
  ResumeProgress,
  WeightTrendChart,
} from "./coaching-charts";
import {
  formatGrams,
  formatWeightVelocity,
  hasImportedHistoryContext,
} from "./coaching-model";
import { CoachingProgramEditor } from "./coaching-program-editor";
import {
  ReplayComparisonSection,
  SwitchReadinessSection,
} from "./coaching-replay-readiness";
import {
  CheckInHistory,
  UncertainDaysReview,
  WeeklyCheckInSection,
} from "./coaching-review";
import { LoggingCoverageCalendar } from "./logging-coverage";

const EPHEMERAL_QUERY = {
  gcTime: 0,
  staleTime: 0,
  retry: false,
  refetchOnReconnect: "always",
} as const;

/** Coaching replay accepts 7–3650 days; All reads the full replay history. */
const COACHING_MIN_RANGE_DAYS = 7;
const COACHING_MAX_RANGE_DAYS = 3650;

/** A right-aligned macro column header led by its muted glyph. */
function MacroLabel({
  icon: MacroIcon,
  children,
}: {
  icon: Icon;
  children: string;
}) {
  return (
    <span className="inline-flex items-center gap-1">
      <MacroIcon
        className="size-3.5 shrink-0 text-muted-foreground"
        aria-hidden
      />
      {children}
    </span>
  );
}

function trimOverviewForAllTime(
  overview: CoachingOverviewOut,
): CoachingOverviewOut {
  const firstIdx = overview.series.findIndex(
    (s) =>
      s.trendWeightKg !== null ||
      s.scaleWeightKg !== null ||
      s.expenditureKcal !== null ||
      s.intakeKcal !== null,
  );
  if (firstIdx <= 0) return overview;
  return {
    ...overview,
    series: overview.series.slice(firstIdx),
  };
}

function distributionSummary(program: CoachingProgramOut): string {
  const dist = program.dayDistribution;
  if (dist.mode === "even") return "Even daily";
  if (dist.mode === "weekday_weekend") {
    const days = (dist.weekendDays ?? ["sat", "sun"])
      .map((d) => DAY_OF_WEEK_LABELS[d])
      .join(", ");
    const shift = dist.weekendShiftPct ?? 0;
    const sign = shift > 0 ? "+" : "";
    return `${sign}${formatCount(shift, 1)}% on ${days}`;
  }
  return "Custom 7-day weights";
}

function precedenceLabel(
  sources: readonly ("cubby_diary" | "historical_import")[],
): string {
  return sources.map((source) => INTAKE_SOURCE_LABELS[source]).join(" → ");
}

function ProgramSummarySection({
  program,
  asOfDate,
  isOwner,
  showMigrationDetails,
  onEdit,
}: {
  program: CoachingProgramOut | null;
  asOfDate: string;
  isOwner: boolean;
  showMigrationDetails: boolean;
  onEdit: () => void;
}) {
  const todayDay: DayOfWeek = useMemo(
    () => plainDateDayOfWeek(asOfDate),
    [asOfDate],
  );

  return (
    <Section
      title="Program & weekly targets"
      headingAs="h3"
      caption={
        program
          ? `Effective ${formatCalendarDay(program.effectiveFrom, "dateShort")} · ${weekdayLabelFromIndex(program.checkInWeekday)} check-ins`
          : "Configure goal, pace, protein target, and weekday/weekend distribution"
      }
      actions={
        isOwner ? (
          <Button type="button" size="xs" variant="outline" onClick={onEdit}>
            <EditIcon className="size-3" />
            {program ? "Edit program" : "Set up program"}
          </Button>
        ) : (
          <Badge variant="outline" size="xs">
            Owner-editable only
          </Badge>
        )
      }
    >
      {!program ? (
        <EmptyState size="inline">
          {isOwner
            ? "No coaching program configured yet. Set up your goal, pace, protein, and weekday/weekend schedule."
            : "This member has not configured a coaching program yet."}
        </EmptyState>
      ) : (
        <Stack gap="md">
          <KeyNumbers
            layout="strip"
            glance
            label="Coaching program settings"
            items={[
              {
                label: "Goal & pace",
                icon: CoachingIcon,
                value: GOAL_KIND_LABELS[program.goalKind],
                context:
                  program.goalKind === "maintain"
                    ? program.targetWeightKg != null
                      ? `Target ${formatWeight(program.targetWeightKg, 1)}`
                      : "Hold steady weight"
                    : `${program.goalKind === "lose" ? "-" : "+"}${formatCount(program.weeklyRatePct, 2)}%/wk${program.targetWeightKg != null ? ` · Target ${formatWeight(program.targetWeightKg, 1)}` : ""}`,
              },
              {
                label: "Mode & floor",
                icon: CaloriesIcon,
                value: COACHING_MODE_LABELS[program.coachingMode],
                context: `Safety floor ${formatKcal(program.calorieFloorKcal)}/day`,
              },
              {
                label: "Protein & fat",
                icon: ProteinIcon,
                value:
                  program.proteinTargetMode === "g_per_kg"
                    ? `${formatCount(program.proteinTargetValue, 2)} g/kg`
                    : `${formatCount(program.proteinTargetValue, 0)} g/day`,
                context: showMigrationDetails
                  ? `${formatCount(program.fatSharePct, 0)}% fat · ${distributionSummary(program)}`
                  : `${formatCount(program.fatSharePct, 0)}% fat share`,
              },
              showMigrationDetails
                ? {
                    label: "Cutover & sources",
                    icon: CalendarIcon,
                    value: program.cutoverDate
                      ? formatCalendarDay(program.cutoverDate, "dateShort")
                      : "Not set",
                    context: `Post: ${precedenceLabel(program.sourcePrecedence.intake)}`,
                  }
                : {
                    label: "Weekly schedule",
                    icon: CalendarIcon,
                    value: distributionSummary(program),
                    context: `${weekdayLabelFromIndex(program.checkInWeekday)} check-ins`,
                  },
            ]}
          />

          {program.activeMacroTargets ? (
            <StaticTable<DayOfWeek>
              rows={DAY_OF_WEEK_ORDER}
              rowKey={(day) => day}
              rowClassName={(day) =>
                day === todayDay ? "bg-fill-1/60" : undefined
              }
              footerClassName="border-t border-hairline-strong font-medium"
              columns={
                [
                  {
                    id: "day",
                    header: "Day",
                    rowHeader: true,
                    cellClassName: "font-medium",
                    cell: (day) => (
                      <>
                        {DAY_OF_WEEK_LABELS[day]}
                        {day === todayDay && (
                          <Badge
                            variant="secondary"
                            size="xs"
                            className="ml-1.5"
                          >
                            Today
                          </Badge>
                        )}
                      </>
                    ),
                    footer: "7-day average",
                  },
                  {
                    id: "calories",
                    header: (
                      <MacroLabel icon={CaloriesIcon}>Calories</MacroLabel>
                    ),
                    numeric: true,
                    cell: (day) =>
                      formatKcal(program.activeMacroTargets!.byDay[day].kcal, {
                        withUnit: false,
                      }),
                    footer: formatKcal(
                      program.activeMacroTargets.average.kcal,
                      {
                        withUnit: false,
                      },
                    ),
                  },
                  {
                    id: "protein",
                    header: <MacroLabel icon={ProteinIcon}>Protein</MacroLabel>,
                    numeric: true,
                    cell: (day) =>
                      formatGrams(
                        program.activeMacroTargets!.byDay[day].proteinG,
                      ),
                    footer: formatGrams(
                      program.activeMacroTargets.average.proteinG,
                    ),
                  },
                  {
                    id: "carbs",
                    header: <MacroLabel icon={CarbsIcon}>Carbs</MacroLabel>,
                    numeric: true,
                    cell: (day) =>
                      formatGrams(
                        program.activeMacroTargets!.byDay[day].carbsG,
                      ),
                    footer: formatGrams(
                      program.activeMacroTargets.average.carbsG,
                    ),
                  },
                  {
                    id: "fat",
                    header: <MacroLabel icon={FatIcon}>Fat</MacroLabel>,
                    numeric: true,
                    cell: (day) =>
                      formatGrams(program.activeMacroTargets!.byDay[day].fatG),
                    footer: formatGrams(
                      program.activeMacroTargets.average.fatG,
                    ),
                  },
                ] satisfies StaticTableColumn<DayOfWeek>[]
              }
            />
          ) : (
            <Description size="xs">
              Daily targets will populate once an initial expenditure, manual
              target, or scale weight is recorded.
            </Description>
          )}

          {program.notes && (
            <Description size="xs">Notes: {program.notes}</Description>
          )}
        </Stack>
      )}
    </Section>
  );
}

function OverviewSummaryNumbers({
  overview,
  latestScale,
}: {
  overview: CoachingOverviewOut;
  latestScale: CoachingOverviewOut["series"][number] | null;
}) {
  const coverage = overview.coverageSummary;
  const latest = overview.latestState;
  const program = overview.program;

  const weightContext =
    latest?.trendWeightKg != null
      ? [
          latest.weightVelocityKgPerWeek != null
            ? formatWeightVelocity(latest.weightVelocityKgPerWeek)
            : "Velocity needs 5+ days",
          latestScale
            ? `Scale ${formatWeight(latestScale.scaleWeightKg, 1)} · ${formatCalendarDay(latestScale.date, "monthDay")}`
            : null,
        ]
          .filter(Boolean)
          .join(" · ")
      : "No scale readings yet";

  const status = overview.expenditureStatus;
  const paused = status === "held";
  const nextStep = overview.resumeCriteria.find(
    (criterion) => !criterion.satisfied,
  );
  const updateDate = overview.lastExpenditureUpdateDate;
  const uncertainty = latest?.expenditureUncertaintyKcal;
  const statusLabel = paused
    ? "Paused"
    : status === "active" && latest
      ? CONFIDENCE_LABELS[latest.confidence]
      : EXPENDITURE_STATUS_LABELS[status];

  // Top Alert owns the full pause reason + resume checklist; keep the KPI card concise.
  const expenditureContext = [
    statusLabel,
    status === "active" && uncertainty != null
      ? `Heuristic uncertainty ±${formatKcal(uncertainty)}`
      : null,
    updateDate && (paused || status === "active")
      ? `${paused ? "Last updated" : "Updated"} ${formatCalendarDay(updateDate, "monthDay")}`
      : null,
    status === "initial_baseline" && nextStep
      ? formatResumeCriterion(nextStep)
      : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const targetValue = overview.todayTarget
    ? formatKcal(overview.todayTarget.kcal)
    : program?.activeTargetKcal != null
      ? formatKcal(program.activeTargetKcal)
      : "—";

  const targetContext = overview.todayTarget
    ? `${formatGrams(overview.todayTarget.proteinG)} P · ${formatGrams(overview.todayTarget.carbsG)} C · ${formatGrams(overview.todayTarget.fatG)} F`
    : program
      ? "Awaiting initial expenditure or weight"
      : "No program configured";

  const coverageTone =
    coverage.partialOrUncertainDays > coverage.maxPartialOrUncertainDays ||
    coverage.validIntakeDays < coverage.minValidIntakeDays ||
    coverage.weighInDays < coverage.minWeighInDays
      ? ("warning" as const)
      : undefined;

  const coverageContext = [
    `${formatCount(coverage.weighInDays)} ${coverage.weighInDays === 1 ? "weigh-in" : "weigh-ins"}`,
    coverage.partialOrUncertainDays > 0
      ? `${formatCount(coverage.partialOrUncertainDays)} partial/uncertain`
      : null,
    coverage.fastingDays > 0
      ? `${formatCount(coverage.fastingDays)} fasting`
      : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <KeyNumbers
      layout="strip"
      label={`${overview.member.name} nutrition trend summary`}
      items={[
        {
          label: "Trend weight",
          icon: WeightIcon,
          value: formatWeight(latest?.trendWeightKg, 1),
          context: weightContext,
        },
        {
          label: "Adaptive expenditure",
          icon: EnergyExpenditureIcon,
          value: formatKcal(status === "none" ? null : latest?.expenditureKcal),
          tone: paused ? "warning" : undefined,
          context: expenditureContext,
        },
        {
          label: "Today’s target",
          icon: CaloriesIcon,
          value: targetValue,
          context: targetContext,
        },
        {
          label: `${coverage.windowDays}-day coverage`,
          icon: CalendarIcon,
          value: `${formatCount(coverage.validIntakeDays)}/${coverage.windowDays}d`,
          tone: coverageTone,
          context: coverageContext,
        },
      ]}
    />
  );
}

function CoachingMemberContent({
  overview,
  coverageFrom,
  onRefresh,
}: {
  overview: CoachingOverviewOut;
  coverageFrom: string;
  onRefresh: () => void;
}) {
  const [editorOpen, setEditorOpen] = useState(false);
  const reviewSectionId = useId();

  const recompute = useMutation(
    coaching.recompute.mutationOptions({
      onSuccess: (result) => {
        toast.success(`Recomputed ${formatCount(result.recomputedDays)} days`);
        onRefresh();
      },
    }),
  );

  const latest = overview.latestState;
  const paused = overview.expenditureStatus === "held";
  const pauseReason = latest?.holdReason
    ? HOLD_REASON_LABELS[latest.holdReason]
    : null;
  const program = overview.program;
  const isOwner = overview.member.isOwner;
  const latestScale = useMemo(() => {
    for (let i = overview.series.length - 1; i >= 0; i--) {
      const day = overview.series[i]!;
      if (day.scaleWeightKg != null) return day;
    }
    return null;
  }, [overview.series]);

  const needsOwnerAttention =
    overview.uncertainDays.length > 0 || overview.pendingCheckIn != null;
  const showMigrationTools = useMemo(
    () => hasImportedHistoryContext(overview),
    [overview],
  );
  const programVersionKey = program?.updatedAt
    ? program.updatedAt.toISOString()
    : "new";

  return (
    <Stack gap="lg">
      {isOwner && (
        <Row justify="end" gap="xs" wrap>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => setEditorOpen(true)}
          >
            <EditIcon className="size-3.5" />
            {program ? "Edit program" : "Set up program"}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={recompute.isPending}
            onClick={() => recompute.mutate({ memberId: overview.member.id })}
            title="Rebuild cached weight trend and expenditure from history without changing accepted check-ins"
          >
            <RefreshIcon className="size-3.5" />
            {recompute.isPending ? "Recomputing…" : "Recompute"}
          </Button>
        </Row>
      )}

      {recompute.isError && (
        <Alert variant="destructive">
          <AlertDescription>
            Couldn’t recompute coaching history.{" "}
            {getErrorMessage(recompute.error)}
          </AlertDescription>
        </Alert>
      )}

      {!program && !needsOwnerAttention && !paused && (
        <Alert variant="info">
          <AlertTitle>
            {isOwner
              ? "Set up your nutrition program"
              : `${overview.member.name} has not configured a program yet`}
          </AlertTitle>
          <AlertDescription>
            {isOwner
              ? "Choose a goal, weekly pace, protein target, and weekday/weekend distribution to enable targets and weekly check-ins."
              : "Trend weight and adaptive expenditure still compute from shared history once readings arrive."}
          </AlertDescription>
        </Alert>
      )}

      {!needsOwnerAttention && paused && (
        <Alert variant="warning">
          <AlertTitle>
            Expenditure updates paused{pauseReason ? ` · ${pauseReason}` : ""}
          </AlertTitle>
          <AlertDescription>
            <ResumeProgress overview={overview} />
          </AlertDescription>
        </Alert>
      )}

      {overview.nutritionStale && (
        <Alert variant="default">
          <AlertTitle>Trend may be stale</AlertTitle>
          <AlertDescription>
            Linked food totals are awaiting refresh. Check-in proposals resume
            when those totals are current.
          </AlertDescription>
        </Alert>
      )}

      {needsOwnerAttention && (
        <Alert variant="default">
          <AlertTitle>
            <Row align="center" gap="xs" wrap>
              <span>
                {overview.pendingCheckIn
                  ? "Weekly check-in ready"
                  : `${formatCount(overview.uncertainDays.length)} uncertain ${overview.uncertainDays.length === 1 ? "day needs" : "days need"} review`}
              </span>
              {paused && (
                <Badge variant="warning" size="xs">
                  <PausedIcon className="size-2.5" />
                  Paused{pauseReason ? ` · ${pauseReason}` : ""}
                </Badge>
              )}
            </Row>
          </AlertTitle>
          <AlertDescription>
            <Row justify="between" align="center" gap="sm" wrap>
              <span>
                {overview.pendingCheckIn
                  ? overview.uncertainDays.length > 0
                    ? `Proposal for ${formatCalendarDay(overview.pendingCheckIn.checkInDate, "dateShort")} · ${formatCount(overview.uncertainDays.length)} uncertain ${overview.uncertainDays.length === 1 ? "day" : "days"} to classify first.`
                    : `Proposal for ${formatCalendarDay(overview.pendingCheckIn.checkInDate, "dateShort")} is ready to accept, edit, or skip.`
                  : "Classify each day below so expenditure updates stay accurate."}
              </span>
              <a
                href={`#${reviewSectionId}`}
                className="font-medium text-link hover:underline"
              >
                Jump to review
              </a>
            </Row>
            {paused && <ResumeProgress overview={overview} />}
          </AlertDescription>
        </Alert>
      )}

      <OverviewSummaryNumbers overview={overview} latestScale={latestScale} />

      <div className="grid gap-6 xl:grid-cols-2">
        <WeightTrendChart
          series={overview.series}
          targetWeightKg={program?.targetWeightKg ?? null}
          hasHistoricalData={showMigrationTools}
          projectedWeightPoints={overview.projectedWeightPoints}
        />
        <ExpenditureIntakeChart
          overview={overview}
          activeTargetKcal={program?.activeTargetKcal ?? null}
        />
      </div>

      <LoggingCoverageCalendar
        series={overview.series}
        asOfDate={overview.asOfDate}
        dateFrom={coverageFrom}
      />

      <div id={reviewSectionId} className="grid gap-6 xl:grid-cols-2">
        <UncertainDaysReview
          memberId={overview.member.id}
          asOfDate={overview.asOfDate}
          isOwner={isOwner}
          uncertainDays={overview.uncertainDays}
          onMutated={onRefresh}
        />
        <WeeklyCheckInSection
          key={overview.pendingCheckIn?.checkInDate ?? "no-pending"}
          memberId={overview.member.id}
          isOwner={isOwner}
          program={program}
          pendingCheckIn={overview.pendingCheckIn}
          onDecided={onRefresh}
        />
      </div>

      <ProgramSummarySection
        program={program}
        asOfDate={overview.asOfDate}
        isOwner={isOwner}
        showMigrationDetails={showMigrationTools}
        onEdit={() => setEditorOpen(true)}
      />

      {showMigrationTools && (
        <div className="grid gap-6 xl:grid-cols-2">
          <ReplayComparisonSection overview={overview} />
          <SwitchReadinessSection
            overview={overview}
            onEditProgram={isOwner ? () => setEditorOpen(true) : undefined}
          />
        </div>
      )}

      <CheckInHistory checkIns={overview.recentCheckIns} />

      <footer className="border-t border-border pt-3">
        <Description size="xs">
          {overview.disclaimer || COACHING_DISCLAIMER} · Algorithm{" "}
          <span className="font-mono">{overview.algorithmVersion}</span> · As of{" "}
          {formatCalendarDay(overview.asOfDate, "dateShort")}.
        </Description>
      </footer>

      {isOwner && editorOpen && (
        <CoachingProgramEditor
          key={`${overview.member.id}:${programVersionKey}`}
          open={editorOpen}
          onOpenChange={setEditorOpen}
          memberId={overview.member.id}
          memberName={overview.member.name}
          asOfDate={overview.asOfDate}
          program={program}
          referenceWeightKg={
            latest?.trendWeightKg ?? latestScale?.scaleWeightKg ?? null
          }
          latestExpenditureKcal={latest?.expenditureKcal ?? null}
          lastExpenditureUpdateDate={overview.lastExpenditureUpdateDate}
          hasHistoricalData={showMigrationTools}
          onSaved={onRefresh}
        />
      )}
    </Stack>
  );
}

/**
 * Adaptive nutrition coaching and progress surface, designed as a sibling tab
 * to Diary and Health inside DailyNutrition.
 */
export function NutritionTrend({
  member: externalMember,
  hideMemberPicker = false,
}: {
  member?: LedgerPartyShortcode;
  hideMemberPicker?: boolean;
} = {}) {
  const [internalMember, setInternalMember] = useState<LedgerPartyShortcode>();
  const analyticsWindow = useAnalyticsWindow({ defaultRange: "30d" });
  const rangeDays = analyticsWindow.isAllTime
    ? COACHING_MAX_RANGE_DAYS
    : Math.min(
        COACHING_MAX_RANGE_DAYS,
        Math.max(COACHING_MIN_RANGE_DAYS, analyticsWindow.spanDays),
      );

  const selectedMember = hideMemberPicker ? externalMember : internalMember;

  const healthStatus = useQuery({
    ...health.status.queryOptions({ member: selectedMember }),
    ...EPHEMERAL_QUERY,
  });

  const overviewQuery = useQuery({
    ...coaching.getOverview.queryOptions({
      memberId: selectedMember,
      rangeDays,
    }),
    ...EPHEMERAL_QUERY,
  });

  const activeMemberId =
    overviewQuery.data?.member.id ??
    healthStatus.data?.member ??
    selectedMember;
  const members = healthStatus.data?.members ?? [];

  const exploreMember = selectedMember ?? activeMemberId;
  const exploreSearch = useMemo(() => {
    const filters = exploreMember ? { member: exploreMember } : undefined;
    const series: PlotSeriesRequest[] = [
      { metric: "coaching.trend_weight", filters },
      { metric: "coaching.expenditure", filters },
      { metric: "coaching.intake", filters },
    ];
    return buildExploreSearch({
      from: analyticsWindow.storedFrom,
      to: analyticsWindow.isAllTime ? undefined : analyticsWindow.dateTo,
      granularity: analyticsWindow.granularity,
      layout: "lanes",
      series,
    });
  }, [
    analyticsWindow.dateTo,
    analyticsWindow.granularity,
    analyticsWindow.isAllTime,
    analyticsWindow.storedFrom,
    exploreMember,
  ]);

  return (
    <Stack gap="md">
      <AnalyticsToolbar exploreSearch={exploreSearch}>
        {!hideMemberPicker ||
        (overviewQuery.data && !overviewQuery.data.member.isOwner) ? (
          <Row as="fieldset" align="center" gap="xs" wrap aria-label="Member">
            {!hideMemberPicker ? (
              members.length > 0 ? (
                members.map((item) => {
                  const selected = item.id === activeMemberId;
                  return (
                    <Button
                      key={item.id}
                      type="button"
                      size="sm"
                      variant={selected ? "secondary" : "ghost"}
                      aria-pressed={selected}
                      onClick={() => setInternalMember(item.id)}
                    >
                      {item.name}
                    </Button>
                  );
                })
              ) : overviewQuery.data ? (
                <span className="text-sm font-medium text-foreground-strong">
                  {overviewQuery.data.member.name}
                </span>
              ) : null
            ) : null}
            {overviewQuery.data && !overviewQuery.data.member.isOwner && (
              <Badge variant="outline" size="xs">
                Shared · Read-only
              </Badge>
            )}
          </Row>
        ) : null}

        <AnalyticsRangeControls
          analyticsWindow={analyticsWindow}
          label="Trend window"
        />
      </AnalyticsToolbar>

      {overviewQuery.isError ? (
        <QueryError query={overviewQuery} title="nutrition trend" />
      ) : !overviewQuery.data ? (
        overviewQuery.isPaused ? (
          <Description className="py-6">Trend unavailable offline.</Description>
        ) : (
          <LoadingLine className="py-6" label="Loading nutrition trend…" />
        )
      ) : (
        <CoachingMemberContent
          key={selectedMember ?? "current"}
          overview={
            analyticsWindow.isAllTime
              ? trimOverviewForAllTime(overviewQuery.data)
              : overviewQuery.data
          }
          coverageFrom={shiftPlainDate(
            overviewQuery.data.asOfDate,
            1 - rangeDays,
          )}
          onRefresh={() => void overviewQuery.refetch()}
        />
      )}
    </Stack>
  );
}
