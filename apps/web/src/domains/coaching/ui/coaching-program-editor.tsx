import {
  COACHING_MAX_CALORIE_CEILING_KCAL,
  COACHING_MAX_GAIN_RATE_PCT,
  COACHING_MAX_LOSS_RATE_PCT,
  COACHING_MIN_CALORIE_FLOOR_KCAL,
  DAY_OF_WEEK_ORDER,
  saveCoachingProgramInputSchema,
  type CoachingGoalKind,
  type CoachingMode,
  type CoachingProgramOut,
  type DayCalorieDistribution,
  type DayOfWeek,
  type ProteinTargetMode,
} from "@cubby/schemas/coaching";
import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useId, useMemo, useState } from "react";
import { toast } from "sonner";

import { coaching } from "~/integrations/tanstack-query/generated/domains/coaching.gen";
import { buildWeeklyMacroTargets } from "~/lib/coaching-algorithm";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import { DatePickerInput } from "~/ui/data-ink/date-picker-input";
import { NumberInput, draftNumber, numberDraft } from "~/ui/forms/number-input";
import { Picker } from "~/ui/forms/picker";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { Field, FieldError, FieldLabel } from "~/ui/primitives/field";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/ui/primitives/table";
import { Textarea } from "~/ui/primitives/textarea";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Overlay } from "~/ui/surfaces/overlay";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import {
  COACHING_MODE_LABELS,
  DAY_OF_WEEK_FULL_LABELS,
  DAY_OF_WEEK_LABELS,
  GOAL_KIND_LABELS,
  PROTEIN_MODE_LABELS,
  type WeightUnit,
  formatGrams,
  formatKcal,
  formatWeight,
  kgToUnit,
  unitToKg,
} from "./coaching-model";

const EPHEMERAL_QUERY = {
  gcTime: 0,
  staleTime: 0,
  retry: false,
  refetchOnReconnect: "always",
} as const;

const GOAL_OPTIONS: readonly { value: CoachingGoalKind; label: string }[] = [
  { value: "lose", label: "Lose" },
  { value: "maintain", label: "Maintain" },
  { value: "gain", label: "Gain" },
];

const MODE_OPTIONS: readonly { value: CoachingMode; label: string }[] = [
  { value: "adaptive", label: "Adaptive" },
  { value: "manual", label: "Manual" },
];

const DISTRIBUTION_OPTIONS: readonly {
  value: DayCalorieDistribution["mode"];
  label: string;
}[] = [
  { value: "even", label: "Even daily" },
  { value: "weekday_weekend", label: "Weekday / weekend" },
  { value: "custom", label: "Custom 7-day" },
];

const DEFAULT_CUSTOM_WEIGHTS: Record<DayOfWeek, string> = {
  sun: "1",
  mon: "1",
  tue: "1",
  wed: "1",
  thu: "1",
  fri: "1",
  sat: "1",
};

function initialWeightsStrings(
  program: CoachingProgramOut | null,
): Record<DayOfWeek, string> {
  if (!program?.dayDistribution.dayWeights)
    return { ...DEFAULT_CUSTOM_WEIGHTS };
  return {
    sun: String(program.dayDistribution.dayWeights.sun),
    mon: String(program.dayDistribution.dayWeights.mon),
    tue: String(program.dayDistribution.dayWeights.tue),
    wed: String(program.dayDistribution.dayWeights.wed),
    thu: String(program.dayDistribution.dayWeights.thu),
    fri: String(program.dayDistribution.dayWeights.fri),
    sat: String(program.dayDistribution.dayWeights.sat),
  };
}

function ProgramScheduleFields({
  baseId,
  asOfDate,
  checkInWeekday,
  effectiveFrom,
  cutoverDate,
  showCutoverInline,
  onCheckInWeekdayChange,
  onEffectiveFromChange,
  onCutoverDateChange,
}: {
  baseId: string;
  asOfDate: string;
  checkInWeekday: number;
  effectiveFrom: string;
  cutoverDate: string;
  showCutoverInline: boolean;
  onCheckInWeekdayChange: (day: number) => void;
  onEffectiveFromChange: (date: string) => void;
  onCutoverDateChange: (date: string) => void;
}) {
  return (
    <>
      <div
        className={
          showCutoverInline
            ? "grid gap-3 sm:grid-cols-3"
            : "grid gap-3 sm:grid-cols-2"
        }
      >
        <Field>
          <FieldLabel>Check-in weekday</FieldLabel>
          <Picker
            mode="choose"
            label="Check-in weekday"
            options={DAY_OF_WEEK_ORDER.map((day, idx) => ({
              value: String(idx),
              label: DAY_OF_WEEK_FULL_LABELS[day],
            }))}
            value={String(checkInWeekday)}
            onValueChange={(value) => {
              if (value != null)
                onCheckInWeekdayChange(Number.parseInt(value, 10));
            }}
            clearable={false}
          />
        </Field>

        <Field>
          <FieldLabel htmlFor={`${baseId}-effective`}>
            Effective from
          </FieldLabel>
          <DatePickerInput
            id={`${baseId}-effective`}
            value={effectiveFrom || null}
            onChange={(value) => onEffectiveFromChange(value ?? asOfDate)}
            aria-label="Effective from date"
          />
        </Field>

        {showCutoverInline && (
          <Field>
            <FieldLabel htmlFor={`${baseId}-cutover`}>
              Cutover date (optional)
            </FieldLabel>
            <DatePickerInput
              id={`${baseId}-cutover`}
              value={cutoverDate || null}
              onChange={(value) => onCutoverDateChange(value ?? "")}
              clearable
              placeholder="Not set"
              aria-label="Cutover date"
            />
          </Field>
        )}
      </div>
      {showCutoverInline ? (
        <Description size="xs">
          Cutover date only controls per-member intake source precedence
          (imported history before cutover, Cubby diary on or after). It never
          runs an automatic switch or alters the other member.
        </Description>
      ) : (
        <Disclosure summary="Source cutover (optional)" keepFolded>
          <Stack gap="xs" className="pt-1">
            <Field>
              <FieldLabel htmlFor={`${baseId}-cutover`}>
                Cutover date
              </FieldLabel>
              <DatePickerInput
                id={`${baseId}-cutover`}
                value={cutoverDate || null}
                onChange={(value) => onCutoverDateChange(value ?? "")}
                clearable
                placeholder="Not set"
                aria-label="Cutover date"
              />
            </Field>
            <Description size="xs">
              Only needed if you import historical nutrition records later and
              want imported days before a specific date to take precedence over
              Cubby diary.
            </Description>
          </Stack>
        </Disclosure>
      )}
    </>
  );
}

function initialExpenditureHelpText(
  program: { effectiveFrom: string } | null,
  lastExpenditureUpdateDate: string | null | undefined,
  effectiveFrom: string,
): string {
  if (!program || !lastExpenditureUpdateDate) {
    return "Sets an initial daily baseline until adaptive updates start.";
  }
  if (effectiveFrom === program.effectiveFrom) {
    return "Editing the first program version in place reseeds historical replay (accepted check-in targets stay unchanged); editing a later version or choosing a later effective date keeps learned expenditure intact.";
  }
  return "Later program versions keep learned expenditure intact.";
}

export function CoachingProgramEditor({
  open,
  onOpenChange,
  memberId,
  memberName,
  asOfDate,
  program,
  referenceWeightKg,
  latestExpenditureKcal,
  lastExpenditureUpdateDate,
  unit,
  hasHistoricalData = false,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  memberId: LedgerPartyShortcode;
  memberName: string;
  asOfDate: string;
  program: CoachingProgramOut | null;
  referenceWeightKg: number | null;
  latestExpenditureKcal: number | null;
  lastExpenditureUpdateDate: string | null;
  unit: WeightUnit;
  hasHistoricalData?: boolean;
  onSaved: () => void;
}) {
  const formId = useId();
  const baseId = useId();

  const [goalKind, setGoalKind] = useState<CoachingGoalKind>(
    program?.goalKind ?? "maintain",
  );
  const [weeklyRatePct, setWeeklyRatePct] = useState(
    program ? String(program.weeklyRatePct) : "0",
  );
  const [targetWeightInput, setTargetWeightInput] = useState(() =>
    program?.targetWeightKg != null
      ? String(Math.round(kgToUnit(program.targetWeightKg, unit) * 10) / 10)
      : "",
  );
  const [coachingMode, setCoachingMode] = useState<CoachingMode>(
    program?.coachingMode ?? "adaptive",
  );
  const [manualTargetKcal, setManualTargetKcal] = useState(() =>
    program?.activeTargetKcal != null ? String(program.activeTargetKcal) : "",
  );
  const [initialExpenditureKcal, setInitialExpenditureKcal] = useState(() =>
    program?.initialExpenditureKcal != null
      ? String(Math.round(program.initialExpenditureKcal))
      : "",
  );
  const [calorieFloorKcal, setCalorieFloorKcal] = useState(() =>
    String(program?.calorieFloorKcal ?? COACHING_MIN_CALORIE_FLOOR_KCAL),
  );
  const [proteinMode, setProteinMode] = useState<ProteinTargetMode>(
    program?.proteinTargetMode ?? "g_per_kg",
  );
  const [proteinValue, setProteinValue] = useState(() =>
    program ? String(program.proteinTargetValue) : "1.8",
  );
  const [fatSharePct, setFatSharePct] = useState(() =>
    program ? String(program.fatSharePct) : "28",
  );
  const [distributionMode, setDistributionMode] = useState<
    DayCalorieDistribution["mode"]
  >(program?.dayDistribution.mode ?? "even");
  const [weekendShiftPct, setWeekendShiftPct] = useState(() =>
    String(program?.dayDistribution.weekendShiftPct ?? 12),
  );
  const [weekendDays, setWeekendDays] = useState<DayOfWeek[]>(
    program?.dayDistribution.weekendDays ?? ["sat", "sun"],
  );
  const [customWeights, setCustomWeights] = useState<Record<DayOfWeek, string>>(
    () => initialWeightsStrings(program),
  );
  const [checkInWeekday, setCheckInWeekday] = useState<number>(
    program?.checkInWeekday ?? 1,
  );
  const [effectiveFrom, setEffectiveFrom] = useState(
    program?.effectiveFrom ?? asOfDate,
  );
  const [cutoverDate, setCutoverDate] = useState(program?.cutoverDate ?? "");
  const [notes, setNotes] = useState(program?.notes ?? "");
  const [formError, setFormError] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const showCutoverInline = hasHistoricalData || cutoverDate.length > 0;

  const historyQuery = useQuery({
    ...coaching.getProgram.queryOptions({ memberId, includeHistory: true }),
    ...EPHEMERAL_QUERY,
    enabled: open && historyOpen,
  });

  const save = useMutation(
    coaching.saveProgram.mutationOptions({
      onSuccess: (result) => {
        toast.success(
          `Saved ${memberName}’s coaching program (${formatCount(result.recomputedDays)} days recomputed)`,
        );
        onSaved();
        onOpenChange(false);
      },
    }),
  );

  const buildDayDistribution = (): DayCalorieDistribution => {
    if (distributionMode === "weekday_weekend") {
      return {
        mode: "weekday_weekend",
        weekendShiftPct: Number.parseFloat(weekendShiftPct) || 0,
        weekendDays: weekendDays.length > 0 ? weekendDays : ["sat", "sun"],
      };
    }
    if (distributionMode === "custom") {
      return {
        mode: "custom",
        dayWeights: {
          sun: Number.parseFloat(customWeights.sun) || 1,
          mon: Number.parseFloat(customWeights.mon) || 1,
          tue: Number.parseFloat(customWeights.tue) || 1,
          wed: Number.parseFloat(customWeights.wed) || 1,
          thu: Number.parseFloat(customWeights.thu) || 1,
          fri: Number.parseFloat(customWeights.fri) || 1,
          sat: Number.parseFloat(customWeights.sat) || 1,
        },
      };
    }
    return { mode: "even" };
  };

  const toggleWeekendDay = (day: DayOfWeek) => {
    setWeekendDays((prev) => {
      if (prev.includes(day)) {
        return prev.length > 1 ? prev.filter((d) => d !== day) : prev;
      }
      return prev.length < 4 ? [...prev, day] : prev;
    });
  };

  const previewTargets = useMemo(() => {
    const floor = Math.max(
      COACHING_MIN_CALORIE_FLOOR_KCAL,
      Number.parseInt(calorieFloorKcal, 10) || COACHING_MIN_CALORIE_FLOOR_KCAL,
    );
    const parsedTargetWeight = Number.parseFloat(targetWeightInput);
    const targetWeightKgVal =
      Number.isFinite(parsedTargetWeight) && parsedTargetWeight > 0
        ? unitToKg(parsedTargetWeight, unit)
        : null;
    const refWeight = referenceWeightKg ?? targetWeightKgVal ?? 75;
    const parsedManual = Number.parseInt(manualTargetKcal, 10);
    const parsedInitExp = Number.parseFloat(initialExpenditureKcal);
    const rate =
      goalKind === "maintain" ? 0 : Number.parseFloat(weeklyRatePct) || 0;
    const signedRate =
      goalKind === "lose" ? -rate : goalKind === "gain" ? rate : 0;

    let avgKcal: number | null = null;
    if (
      coachingMode === "manual" &&
      Number.isFinite(parsedManual) &&
      parsedManual >= floor
    ) {
      avgKcal = parsedManual;
    } else if (
      Number.isFinite(parsedManual) &&
      parsedManual >= floor &&
      program?.activeTargetKcal === parsedManual
    ) {
      avgKcal = parsedManual;
    } else {
      const baseExp =
        latestExpenditureKcal ??
        (Number.isFinite(parsedInitExp) && parsedInitExp >= 900
          ? parsedInitExp
          : refWeight * 31);
      const offset = (((refWeight * signedRate) / 100) * 7700) / 7;
      avgKcal = Math.max(floor, Math.round((baseExp + offset) / 5) * 5);
    }

    const parsedProtein = Number.parseFloat(proteinValue);
    const parsedFat = Number.parseFloat(fatSharePct);
    if (
      !Number.isFinite(parsedProtein) ||
      parsedProtein <= 0 ||
      !Number.isFinite(parsedFat) ||
      parsedFat < 20 ||
      parsedFat > 60
    ) {
      return null;
    }

    const dayDist: DayCalorieDistribution =
      distributionMode === "weekday_weekend"
        ? {
            mode: "weekday_weekend",
            weekendShiftPct: Number.parseFloat(weekendShiftPct) || 0,
            weekendDays: weekendDays.length > 0 ? weekendDays : ["sat", "sun"],
          }
        : distributionMode === "custom"
          ? {
              mode: "custom",
              dayWeights: {
                sun: Math.max(0.1, Number.parseFloat(customWeights.sun) || 1),
                mon: Math.max(0.1, Number.parseFloat(customWeights.mon) || 1),
                tue: Math.max(0.1, Number.parseFloat(customWeights.tue) || 1),
                wed: Math.max(0.1, Number.parseFloat(customWeights.wed) || 1),
                thu: Math.max(0.1, Number.parseFloat(customWeights.thu) || 1),
                fri: Math.max(0.1, Number.parseFloat(customWeights.fri) || 1),
                sat: Math.max(0.1, Number.parseFloat(customWeights.sat) || 1),
              },
            }
          : { mode: "even" };

    return buildWeeklyMacroTargets({
      averageKcal: avgKcal,
      referenceWeightKg: refWeight,
      calorieFloorKcal: floor,
      proteinTargetMode: proteinMode,
      proteinTargetValue: parsedProtein,
      fatSharePct: parsedFat,
      dayDistribution: dayDist,
    }).targets;
  }, [
    calorieFloorKcal,
    coachingMode,
    customWeights,
    distributionMode,
    fatSharePct,
    goalKind,
    initialExpenditureKcal,
    latestExpenditureKcal,
    manualTargetKcal,
    program?.activeTargetKcal,
    proteinMode,
    proteinValue,
    referenceWeightKg,
    targetWeightInput,
    unit,
    weekendDays,
    weekendShiftPct,
    weeklyRatePct,
  ]);

  const handleGoalChange = (next: CoachingGoalKind) => {
    setGoalKind(next);
    if (next === "maintain") {
      setWeeklyRatePct("0");
    } else if (Number.parseFloat(weeklyRatePct) <= 0) {
      setWeeklyRatePct(next === "lose" ? "0.5" : "0.25");
    } else if (
      next === "gain" &&
      Number.parseFloat(weeklyRatePct) > COACHING_MAX_GAIN_RATE_PCT
    ) {
      setWeeklyRatePct(String(COACHING_MAX_GAIN_RATE_PCT));
    }
  };

  const handleProteinModeChange = (next: ProteinTargetMode) => {
    setProteinMode(next);
    const refKg = referenceWeightKg ?? 75;
    if (next === "fixed_grams") {
      const current = Number.parseFloat(proteinValue);
      const converted =
        Number.isFinite(current) && current <= 4
          ? Math.round(current * refKg)
          : 140;
      setProteinValue(String(Math.min(400, Math.max(40, converted))));
    } else {
      const current = Number.parseFloat(proteinValue);
      const converted =
        Number.isFinite(current) && current > 10
          ? Math.round((current / refKg) * 10) / 10
          : 1.8;
      setProteinValue(String(Math.min(3.2, Math.max(0.8, converted))));
    }
  };

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    setFormError(null);

    const parsedTargetWeight =
      targetWeightInput.trim() === ""
        ? null
        : unitToKg(Number.parseFloat(targetWeightInput), unit);
    const parsedInitialExp =
      initialExpenditureKcal.trim() === ""
        ? null
        : Number.parseFloat(initialExpenditureKcal);
    const parsedManualKcal =
      manualTargetKcal.trim() === ""
        ? null
        : Number.parseInt(manualTargetKcal, 10);

    const candidate = {
      memberId,
      effectiveFrom: effectiveFrom.trim() || asOfDate,
      goalKind,
      targetWeightKg:
        parsedTargetWeight != null
          ? Math.round(parsedTargetWeight * 100) / 100
          : null,
      weeklyRatePct:
        goalKind === "maintain" ? 0 : Number.parseFloat(weeklyRatePct),
      initialExpenditureKcal: parsedInitialExp,
      calorieFloorKcal: Number.parseInt(calorieFloorKcal, 10),
      proteinTargetMode: proteinMode,
      proteinTargetValue: Number.parseFloat(proteinValue),
      fatSharePct: Number.parseFloat(fatSharePct),
      dayDistribution: buildDayDistribution(),
      checkInWeekday,
      coachingMode,
      cutoverDate: cutoverDate.trim() || null,
      notes: notes.trim() || null,
      ...(coachingMode === "manual" || parsedManualKcal != null
        ? { manualTargetKcal: parsedManualKcal }
        : {}),
    };

    const parsed = saveCoachingProgramInputSchema.safeParse(candidate);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      setFormError(
        firstIssue
          ? `${firstIssue.path.join(".") ? `${firstIssue.path.join(".")}: ` : ""}${firstIssue.message}`
          : "Check the program inputs and try again.",
      );
      return;
    }

    save.mutate(parsed.data);
  };

  return (
    <Overlay
      open={open}
      onOpenChange={onOpenChange}
      placement="panel"
      size="md"
      title={
        program
          ? `Edit ${memberName}’s program`
          : `Set up ${memberName}’s program`
      }
      description={
        showCutoverInline
          ? "Goals, pace, macro distribution, and cutover apply independently to this member without altering accepted past check-ins."
          : "Goals, pace, and weekly macro distribution apply independently to this member without altering accepted past check-ins."
      }
      primary={{
        label: "Save program",
        pendingLabel: "Saving…",
        form: formId,
        pending: save.isPending,
      }}
      error={save.isError ? getErrorMessage(save.error) : null}
    >
      <form id={formId} onSubmit={handleSubmit}>
        <Stack gap="md">
          {formError && <FieldError>{formError}</FieldError>}

          <Field>
            <FieldLabel>Goal</FieldLabel>
            <fieldset
              aria-label="Coaching goal"
              className="m-0 inline-flex w-fit flex-wrap items-center gap-0.5 rounded-control border-0 bg-well p-0.5"
            >
              {GOAL_OPTIONS.map((option) => (
                <Button
                  key={option.value}
                  type="button"
                  size="sm"
                  variant={goalKind === option.value ? "outline" : "ghost"}
                  aria-pressed={goalKind === option.value}
                  onClick={() => handleGoalChange(option.value)}
                >
                  {option.label}
                </Button>
              ))}
            </fieldset>
          </Field>

          <div className="grid gap-3 sm:grid-cols-2">
            <Field>
              <FieldLabel htmlFor={`${baseId}-pace`}>
                Weekly pace (% body weight / week)
              </FieldLabel>
              <NumberInput
                id={`${baseId}-pace`}
                inputMode="decimal"
                step={0.05}
                min={0}
                max={
                  goalKind === "gain"
                    ? COACHING_MAX_GAIN_RATE_PCT
                    : COACHING_MAX_LOSS_RATE_PCT
                }
                endAdornment="%/wk"
                disabled={goalKind === "maintain"}
                value={draftNumber(weeklyRatePct)}
                onValueChange={(value) => setWeeklyRatePct(numberDraft(value))}
              />
              <Description size="xs">
                {goalKind === "maintain"
                  ? "Fixed at 0% for maintenance."
                  : goalKind === "lose"
                    ? `Safe range: 0.1–${COACHING_MAX_LOSS_RATE_PCT}%/week.`
                    : `Safe range: 0.1–${COACHING_MAX_GAIN_RATE_PCT}%/week.`}
              </Description>
            </Field>

            <Field>
              <FieldLabel htmlFor={`${baseId}-target-weight`}>
                Target weight ({unit}, optional)
              </FieldLabel>
              <NumberInput
                id={`${baseId}-target-weight`}
                inputMode="decimal"
                step={0.1}
                endAdornment={unit}
                placeholder={unit === "lb" ? "e.g. 165.0" : "e.g. 75.0"}
                value={draftNumber(targetWeightInput)}
                onValueChange={(value) =>
                  setTargetWeightInput(numberDraft(value))
                }
              />
            </Field>
          </div>

          <Field>
            <FieldLabel>Coaching mode</FieldLabel>
            <fieldset
              aria-label="Coaching mode"
              className="m-0 inline-flex w-fit flex-wrap items-center gap-0.5 rounded-control border-0 bg-well p-0.5"
            >
              {MODE_OPTIONS.map((option) => (
                <Button
                  key={option.value}
                  type="button"
                  size="sm"
                  variant={coachingMode === option.value ? "outline" : "ghost"}
                  aria-pressed={coachingMode === option.value}
                  onClick={() => setCoachingMode(option.value)}
                >
                  {option.label}
                </Button>
              ))}
            </fieldset>
            <Description size="xs">
              {coachingMode === "adaptive"
                ? "Proposes weekly target adjustments from logged intake and trend weight."
                : "Keeps calories fixed at your manual target unless you edit them."}
            </Description>
          </Field>

          <Field className="max-w-sm">
            <FieldLabel htmlFor={`${baseId}-initial-exp`}>
              Optional starting expenditure
            </FieldLabel>
            <NumberInput
              id={`${baseId}-initial-exp`}
              aria-describedby={`${baseId}-initial-exp-help`}
              inputMode="numeric"
              min={900}
              max={6500}
              endAdornment="kcal"
              placeholder="Auto"
              value={draftNumber(initialExpenditureKcal)}
              onValueChange={(value) =>
                setInitialExpenditureKcal(numberDraft(value))
              }
            />
            <Description id={`${baseId}-initial-exp-help`} size="xs">
              {initialExpenditureHelpText(
                program,
                lastExpenditureUpdateDate,
                effectiveFrom,
              )}
            </Description>
          </Field>

          <div className="grid gap-3 sm:grid-cols-2">
            <Field>
              <FieldLabel htmlFor={`${baseId}-manual-kcal`}>
                {coachingMode === "manual"
                  ? "Manual target (kcal)"
                  : "Starting target (kcal, optional)"}
              </FieldLabel>
              <NumberInput
                id={`${baseId}-manual-kcal`}
                inputMode="numeric"
                step={5}
                min={COACHING_MIN_CALORIE_FLOOR_KCAL}
                max={COACHING_MAX_CALORIE_CEILING_KCAL}
                endAdornment="kcal"
                placeholder="Auto"
                value={draftNumber(manualTargetKcal)}
                onValueChange={(value) =>
                  setManualTargetKcal(numberDraft(value))
                }
              />
            </Field>

            <Field>
              <FieldLabel htmlFor={`${baseId}-floor`}>
                Calorie safety floor (kcal)
              </FieldLabel>
              <NumberInput
                id={`${baseId}-floor`}
                inputMode="numeric"
                min={COACHING_MIN_CALORIE_FLOOR_KCAL}
                max={4000}
                step={10}
                endAdornment="kcal"
                value={draftNumber(calorieFloorKcal)}
                onValueChange={(value) =>
                  setCalorieFloorKcal(numberDraft(value))
                }
              />
            </Field>
          </div>

          <div className="grid gap-3 sm:grid-cols-3">
            <Field>
              <FieldLabel>Protein target mode</FieldLabel>
              <Picker
                mode="choose"
                label="Protein target mode"
                options={[
                  { value: "g_per_kg", label: PROTEIN_MODE_LABELS.g_per_kg },
                  {
                    value: "fixed_grams",
                    label: PROTEIN_MODE_LABELS.fixed_grams,
                  },
                ]}
                value={proteinMode}
                onValueChange={(value) => {
                  if (value === "g_per_kg" || value === "fixed_grams") {
                    handleProteinModeChange(value);
                  }
                }}
                clearable={false}
              />
            </Field>

            <Field>
              <FieldLabel htmlFor={`${baseId}-protein`}>
                Protein ({proteinMode === "g_per_kg" ? "g/kg" : "g/day"})
              </FieldLabel>
              <NumberInput
                id={`${baseId}-protein`}
                inputMode="decimal"
                step={proteinMode === "g_per_kg" ? 0.1 : 5}
                min={proteinMode === "g_per_kg" ? 0.8 : 40}
                max={proteinMode === "g_per_kg" ? 3.2 : 400}
                endAdornment={proteinMode === "g_per_kg" ? "g/kg" : "g"}
                value={draftNumber(proteinValue)}
                onValueChange={(value) => setProteinValue(numberDraft(value))}
              />
            </Field>

            <Field>
              <FieldLabel htmlFor={`${baseId}-fat`}>Fat share (%)</FieldLabel>
              <NumberInput
                id={`${baseId}-fat`}
                inputMode="decimal"
                min={20}
                max={60}
                step={1}
                endAdornment="%"
                value={draftNumber(fatSharePct)}
                onValueChange={(value) => setFatSharePct(numberDraft(value))}
              />
            </Field>
          </div>

          <Field>
            <FieldLabel>Weekday / weekend distribution</FieldLabel>
            <fieldset
              aria-label="Weekly calorie distribution"
              className="m-0 inline-flex w-fit flex-wrap items-center gap-0.5 rounded-control border-0 bg-well p-0.5"
            >
              {DISTRIBUTION_OPTIONS.map((option) => (
                <Button
                  key={option.value}
                  type="button"
                  size="sm"
                  variant={
                    distributionMode === option.value ? "outline" : "ghost"
                  }
                  aria-pressed={distributionMode === option.value}
                  onClick={() => setDistributionMode(option.value)}
                >
                  {option.label}
                </Button>
              ))}
            </fieldset>
          </Field>

          {distributionMode === "weekday_weekend" && (
            <Stack gap="sm" className="rounded-well border border-border p-3">
              <Field>
                <FieldLabel htmlFor={`${baseId}-weekend-shift`}>
                  Weekend calorie shift (% vs weekly average, -20 to +30)
                </FieldLabel>
                <NumberInput
                  id={`${baseId}-weekend-shift`}
                  inputMode="decimal"
                  min={-20}
                  max={30}
                  step={1}
                  endAdornment="%"
                  value={draftNumber(weekendShiftPct)}
                  onValueChange={(value) =>
                    setWeekendShiftPct(numberDraft(value))
                  }
                />
                <Description size="xs">
                  Weekdays adjust automatically to preserve your 7-day calorie
                  average while keeping protein steady.
                </Description>
              </Field>
              <Field>
                <FieldLabel>Higher-calorie / weekend days (1–4)</FieldLabel>
                <Row gap="xs" wrap>
                  {DAY_OF_WEEK_ORDER.map((day) => {
                    const selected = weekendDays.includes(day);
                    return (
                      <Button
                        key={day}
                        type="button"
                        size="xs"
                        variant={selected ? "secondary" : "outline"}
                        aria-pressed={selected}
                        onClick={() => toggleWeekendDay(day)}
                      >
                        {DAY_OF_WEEK_LABELS[day]}
                      </Button>
                    );
                  })}
                </Row>
              </Field>
            </Stack>
          )}

          {distributionMode === "custom" && (
            <div className="grid grid-cols-2 gap-2 rounded-well border border-border p-3 sm:grid-cols-4">
              {DAY_OF_WEEK_ORDER.map((day) => (
                <Field key={day}>
                  <FieldLabel htmlFor={`${baseId}-w-${day}`}>
                    {DAY_OF_WEEK_LABELS[day]} weight
                  </FieldLabel>
                  <NumberInput
                    id={`${baseId}-w-${day}`}
                    inputMode="decimal"
                    step={0.05}
                    min={0.1}
                    max={3}
                    value={draftNumber(customWeights[day])}
                    onValueChange={(value) =>
                      setCustomWeights((prev) => ({
                        ...prev,
                        [day]: numberDraft(value),
                      }))
                    }
                  />
                </Field>
              ))}
            </div>
          )}

          {previewTargets && (
            <div className="rounded-well border border-border bg-well/40 p-2.5">
              <Description size="xs" className="mb-1.5">
                Preview 7-day schedule (avg{" "}
                <span className="font-mono tabular-nums">
                  {formatKcal(previewTargets.average.kcal)}
                </span>{" "}
                · {formatGrams(previewTargets.average.proteinG)} P ·{" "}
                {formatGrams(previewTargets.average.carbsG)} C ·{" "}
                {formatGrams(previewTargets.average.fatG)} F)
              </Description>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Day</TableHead>
                    <TableHead className="text-right">kcal</TableHead>
                    <TableHead className="text-right">P</TableHead>
                    <TableHead className="text-right">C</TableHead>
                    <TableHead className="text-right">F</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {DAY_OF_WEEK_ORDER.map((day) => {
                    const row = previewTargets.byDay[day];
                    return (
                      <TableRow key={day}>
                        <TableCell className="font-medium">
                          {DAY_OF_WEEK_LABELS[day]}
                        </TableCell>
                        <TableCell className="text-right font-mono">
                          {formatCount(row.kcal)}
                        </TableCell>
                        <TableCell className="text-right font-mono">
                          {formatCount(row.proteinG)}g
                        </TableCell>
                        <TableCell className="text-right font-mono">
                          {formatCount(row.carbsG)}g
                        </TableCell>
                        <TableCell className="text-right font-mono">
                          {formatCount(row.fatG)}g
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          )}

          <ProgramScheduleFields
            baseId={baseId}
            asOfDate={asOfDate}
            checkInWeekday={checkInWeekday}
            effectiveFrom={effectiveFrom}
            cutoverDate={cutoverDate}
            showCutoverInline={showCutoverInline}
            onCheckInWeekdayChange={setCheckInWeekday}
            onEffectiveFromChange={setEffectiveFrom}
            onCutoverDateChange={setCutoverDate}
          />

          <Field>
            <FieldLabel htmlFor={`${baseId}-notes`}>
              Notes (optional)
            </FieldLabel>
            <Textarea
              id={`${baseId}-notes`}
              rows={2}
              placeholder="Optional training block or nutrition context"
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
            />
          </Field>

          <Disclosure
            summary="Program version history"
            keepFolded
            open={historyOpen}
            onOpenChange={setHistoryOpen}
          >
            <Stack gap="xs" className="pt-1">
              {historyQuery.isLoading && (
                <Description size="xs">Loading program history…</Description>
              )}
              {historyQuery.isError && (
                <Description size="xs" role="alert">
                  Couldn’t load program history.
                </Description>
              )}
              {historyQuery.data && historyQuery.data.history.length === 0 && (
                <Description size="xs">
                  No saved program versions yet.
                </Description>
              )}
              {historyQuery.data && historyQuery.data.history.length > 0 && (
                <div className="divide-y divide-border">
                  {historyQuery.data.history.map((item) => (
                    <Row
                      key={item.effectiveFrom}
                      justify="between"
                      align="center"
                      gap="sm"
                      wrap
                      className="py-1.5 text-xs"
                    >
                      <div>
                        <span className="font-medium text-foreground">
                          {formatCalendarDay(item.effectiveFrom, "dateShort")}
                          {item.effectiveTo
                            ? ` – ${formatCalendarDay(item.effectiveTo, "dateShort")}`
                            : " – current"}
                        </span>
                        <Description size="xs">
                          {GOAL_KIND_LABELS[item.goalKind]} (
                          {formatCount(item.weeklyRatePct, 2)}%/wk) ·{" "}
                          {COACHING_MODE_LABELS[item.coachingMode]}
                          {item.targetWeightKg != null
                            ? ` · Target ${formatWeight(item.targetWeightKg, unit, 1)}`
                            : ""}
                        </Description>
                      </div>
                      <Badge variant="outline" size="xs">
                        {formatKcal(item.activeTargetKcal)}
                      </Badge>
                    </Row>
                  ))}
                </div>
              )}
            </Stack>
          </Disclosure>
        </Stack>
      </form>
    </Overlay>
  );
}
