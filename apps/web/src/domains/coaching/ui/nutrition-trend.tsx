import {
  COACHING_DISCLAIMER,
  DAY_OF_WEEK_ORDER,
  type CoachingOverviewOut,
  type CoachingProgramOut,
  type DayOfWeek,
} from "@cubby/schemas/coaching";
import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useId, useMemo, useState } from "react";
import { toast } from "sonner";

import { coaching } from "~/integrations/tanstack-query/generated/domains/coaching.gen";
import { health } from "~/integrations/tanstack-query/generated/domains/health.gen";
import { plainDateDayOfWeek } from "~/lib/coaching-algorithm";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { Picker } from "~/ui/forms/picker";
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
import { ErrorDisplay } from "~/ui/primitives/error-display";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/ui/primitives/table";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import {
  ExpenditureIntakeChart,
  ResumeProgress,
  WeightTrendChart,
} from "./coaching-charts";
import {
  COACHING_MODE_LABELS,
  CONFIDENCE_LABELS,
  DAY_OF_WEEK_LABELS,
  GOAL_KIND_LABELS,
  EXPENDITURE_STATUS_LABELS,
  HOLD_REASON_LABELS,
  INTAKE_SOURCE_LABELS,
  type WeightUnit,
  formatGrams,
  formatKcal,
  formatWeight,
  formatWeightVelocity,
  hasImportedHistoryContext,
  formatResumeCriterion,
  weekdayLabelFromIndex,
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

const EPHEMERAL_QUERY = {
  gcTime: 0,
  staleTime: 0,
  retry: false,
  refetchOnReconnect: "always",
} as const;

const WEIGHT_UNIT_KEY = "cubby.coaching.weight-unit";

const RANGE_OPTIONS = [
  { days: 14, label: "14D" },
  { days: 30, label: "30D" },
  { days: 90, label: "90D" },
  { days: 180, label: "6M" },
  { days: 365, label: "1Y" },
  { days: 3650, label: "All" },
] as const;

type RangeDays = (typeof RANGE_OPTIONS)[number]["days"];

/** A right-aligned macro column header led by its muted glyph. */
function MacroHead({
  icon: MacroIcon,
  children,
}: {
  icon: Icon;
  children: string;
}) {
  return (
    <TableHead className="text-right">
      <span className="inline-flex items-center gap-1">
        <MacroIcon
          className="size-3.5 shrink-0 text-muted-foreground"
          aria-hidden
        />
        {children}
      </span>
    </TableHead>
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
  unit,
  showMigrationDetails,
  onEdit,
}: {
  program: CoachingProgramOut | null;
  asOfDate: string;
  isOwner: boolean;
  unit: WeightUnit;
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
                      ? `Target ${formatWeight(program.targetWeightKg, unit, 1)}`
                      : "Hold steady weight"
                    : `${program.goalKind === "lose" ? "-" : "+"}${formatCount(program.weeklyRatePct, 2)}%/wk${program.targetWeightKg != null ? ` · Target ${formatWeight(program.targetWeightKg, unit, 1)}` : ""}`,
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
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Day</TableHead>
                  <MacroHead icon={CaloriesIcon}>Calories</MacroHead>
                  <MacroHead icon={ProteinIcon}>Protein</MacroHead>
                  <MacroHead icon={CarbsIcon}>Carbs</MacroHead>
                  <MacroHead icon={FatIcon}>Fat</MacroHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {DAY_OF_WEEK_ORDER.map((day) => {
                  const target = program.activeMacroTargets!.byDay[day];
                  const isToday = day === todayDay;
                  return (
                    <TableRow
                      key={day}
                      data-state={isToday ? "selected" : undefined}
                    >
                      <TableCell className="font-medium">
                        {DAY_OF_WEEK_LABELS[day]}
                        {isToday && (
                          <Badge
                            variant="secondary"
                            size="xs"
                            className="ml-1.5"
                          >
                            Today
                          </Badge>
                        )}
                      </TableCell>
                      <TableCell className="text-right font-mono">
                        {formatKcal(target.kcal, { withUnit: false })}
                      </TableCell>
                      <TableCell className="text-right font-mono">
                        {formatGrams(target.proteinG)}
                      </TableCell>
                      <TableCell className="text-right font-mono">
                        {formatGrams(target.carbsG)}
                      </TableCell>
                      <TableCell className="text-right font-mono">
                        {formatGrams(target.fatG)}
                      </TableCell>
                    </TableRow>
                  );
                })}
                <TableRow className="border-t border-hairline-strong font-medium">
                  <TableCell>7-day average</TableCell>
                  <TableCell className="text-right font-mono">
                    {formatKcal(program.activeMacroTargets.average.kcal, {
                      withUnit: false,
                    })}
                  </TableCell>
                  <TableCell className="text-right font-mono">
                    {formatGrams(program.activeMacroTargets.average.proteinG)}
                  </TableCell>
                  <TableCell className="text-right font-mono">
                    {formatGrams(program.activeMacroTargets.average.carbsG)}
                  </TableCell>
                  <TableCell className="text-right font-mono">
                    {formatGrams(program.activeMacroTargets.average.fatG)}
                  </TableCell>
                </TableRow>
              </TableBody>
            </Table>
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
  unit,
  latestScale,
}: {
  overview: CoachingOverviewOut;
  unit: WeightUnit;
  latestScale: CoachingOverviewOut["series"][number] | null;
}) {
  const coverage = overview.coverageSummary;
  const latest = overview.latestState;
  const program = overview.program;

  const weightContext =
    latest?.trendWeightKg != null
      ? [
          latest.weightVelocityKgPerWeek != null
            ? formatWeightVelocity(latest.weightVelocityKgPerWeek, unit)
            : "Velocity needs 5+ days",
          latestScale
            ? `Scale ${formatWeight(latestScale.scaleWeightKg, unit, 1)} · ${formatCalendarDay(latestScale.date, "monthDay")}`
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
          value: formatWeight(latest?.trendWeightKg, unit, 1),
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
  unit,
  healthConnected,
  overview,
  onRefresh,
}: {
  unit: WeightUnit;
  healthConnected: boolean | null;
  overview: CoachingOverviewOut;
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

      <OverviewSummaryNumbers
        overview={overview}
        unit={unit}
        latestScale={latestScale}
      />

      <div className="grid gap-6 xl:grid-cols-2">
        <WeightTrendChart
          series={overview.series}
          unit={unit}
          targetWeightKg={program?.targetWeightKg ?? null}
          hasHistoricalData={showMigrationTools}
          projectedWeightPoints={overview.projectedWeightPoints}
        />
        <ExpenditureIntakeChart
          overview={overview}
          unit={unit}
          activeTargetKcal={program?.activeTargetKcal ?? null}
        />
      </div>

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
          unit={unit}
          onDecided={onRefresh}
        />
      </div>

      <ProgramSummarySection
        program={program}
        asOfDate={overview.asOfDate}
        isOwner={isOwner}
        unit={unit}
        showMigrationDetails={showMigrationTools}
        onEdit={() => setEditorOpen(true)}
      />

      {showMigrationTools && (
        <div className="grid gap-6 xl:grid-cols-2">
          <ReplayComparisonSection overview={overview} unit={unit} />
          <SwitchReadinessSection
            overview={overview}
            healthConnected={healthConnected}
            unit={unit}
            onEditProgram={isOwner ? () => setEditorOpen(true) : undefined}
          />
        </div>
      )}

      <CheckInHistory checkIns={overview.recentCheckIns} unit={unit} />

      <footer className="border-t border-border pt-3">
        <Description size="xs">
          {overview.disclaimer || COACHING_DISCLAIMER} · Algorithm{" "}
          <span className="font-mono">{overview.algorithmVersion}</span> · As of{" "}
          {formatCalendarDay(overview.asOfDate, "dateShort")}.
        </Description>
      </footer>

      {isOwner && editorOpen && (
        <CoachingProgramEditor
          key={`${overview.member.id}:${programVersionKey}:${unit}`}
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
          unit={unit}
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
  const [rangeDays, setRangeDays] = useState<RangeDays>(30);
  const [unit, setUnit] = useState<WeightUnit>("kg");

  const selectedMember = hideMemberPicker ? externalMember : internalMember;

  useEffect(() => {
    try {
      if (window.localStorage.getItem(WEIGHT_UNIT_KEY) === "lb") setUnit("lb");
    } catch {
      // SILENT: The default remains usable when storage is unavailable.
    }
  }, []);

  function selectWeightUnit(next: WeightUnit) {
    setUnit(next);
    try {
      window.localStorage.setItem(WEIGHT_UNIT_KEY, next);
    } catch {
      // SILENT: The selection still applies for this screen.
    }
  }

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

  return (
    <Stack gap="md">
      <Row
        justify="between"
        align="center"
        gap="sm"
        wrap
        className="border-b border-border pb-3"
      >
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

        <Row align="center" gap="sm" wrap>
          <Picker
            mode="segmented"
            compact
            label="Trend window"
            value={String(rangeDays)}
            onValueChange={(val) =>
              val && setRangeDays(Number(val) as RangeDays)
            }
            options={RANGE_OPTIONS.map((option) => ({
              value: String(option.days),
              label: option.label,
            }))}
          />

          <Picker
            mode="segmented"
            compact
            label="Weight unit"
            value={unit}
            onValueChange={(val) => val && selectWeightUnit(val as WeightUnit)}
            options={[
              { value: "kg", label: "kg" },
              { value: "lb", label: "lb" },
            ]}
          />
        </Row>
      </Row>

      {overviewQuery.isError ? (
        <ErrorDisplay
          title="nutrition trend"
          error={overviewQuery.error}
          onRetry={() => void overviewQuery.refetch()}
        />
      ) : !overviewQuery.data ? (
        <output className="block py-6 text-sm text-muted-foreground">
          {overviewQuery.isPaused
            ? "Trend unavailable offline."
            : "Loading nutrition trend…"}
        </output>
      ) : (
        <CoachingMemberContent
          key={selectedMember ?? "current"}
          unit={unit}
          healthConnected={healthStatus.data?.connected ?? null}
          overview={
            rangeDays === 3650
              ? trimOverviewForAllTime(overviewQuery.data)
              : overviewQuery.data
          }
          onRefresh={() => void overviewQuery.refetch()}
        />
      )}
    </Stack>
  );
}
