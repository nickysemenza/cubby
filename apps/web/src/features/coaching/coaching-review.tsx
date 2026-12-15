import {
  COACHING_MAX_CALORIE_CEILING_KCAL,
  COACHING_MIN_CALORIE_FLOOR_KCAL,
  type CheckInProposalSnapshot,
  type CoachingCheckInOut,
  type CoachingProgramOut,
  type CoachingUncertainDay,
  type DayCompletenessReview,
} from "@cubby/schemas/coaching";
import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import { getErrorMessage } from "@cubby/shared";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { toast } from "sonner";

import { coaching } from "~/integrations/tanstack-query/generated/domains/coaching.gen";
import { formatCalendarDay, formatInstant } from "~/lib/date-format";
import { shiftPlainDate } from "~/lib/household-date";
import { formatCount } from "~/lib/number-format";
import { NumberInput, draftNumber, numberDraft } from "~/ui/forms/number-input";
import { CheckIcon } from "~/ui/icons/check.gen";
import { PausedIcon } from "~/ui/icons/paused.gen";
import { Alert, AlertDescription, AlertTitle } from "~/ui/primitives/alert";
import { Badge, type BadgeVariant } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { EmptyState } from "~/ui/primitives/empty-state";
import { Field, FieldError, FieldLabel } from "~/ui/primitives/field";
import { Input } from "~/ui/primitives/input";
import { Textarea } from "~/ui/primitives/textarea";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";
import { SunroomSheet } from "~/ui/surfaces/sunroom";

import {
  CHECK_IN_RECOMMENDATION_LABELS,
  CHECK_IN_STATUS_LABELS,
  COMPLETENESS_LABELS,
  CONFIDENCE_DETAILS,
  CONFIDENCE_LABELS,
  DAY_REVIEW_REASON_LABELS,
  HOLD_REASON_DETAILS,
  HOLD_REASON_LABELS,
  INTAKE_SOURCE_LABELS,
  REVIEW_CHOICE_HINTS,
  REVIEW_CHOICE_LABELS,
  SAFETY_ADJUSTMENT_LABELS,
  type WeightUnit,
  confidenceBadgeVariant,
  formatGrams,
  formatKcal,
  formatWeight,
  formatWeightVelocity,
  weekdayLabelFromIndex,
} from "./coaching-model";

const EPHEMERAL_QUERY = {
  gcTime: 0,
  staleTime: 0,
  retry: false,
  refetchOnReconnect: "always",
} as const;

const REVIEW_CHOICES: readonly DayCompletenessReview[] = [
  "complete",
  "partial",
  "fasting",
  "untracked",
];

function checkInStatusVariant(
  status: CoachingCheckInOut["status"],
): BadgeVariant {
  switch (status) {
    case "accepted":
      return "secondary";
    case "edited":
      return "info";
    case "held":
      return "warning";
    case "skipped":
      return "outline";
    case "proposed":
      return "signal";
  }
}

export function UncertainDaysReview({
  memberId,
  asOfDate,
  isOwner,
  uncertainDays,
  onMutated,
}: {
  memberId: LedgerPartyShortcode;
  asOfDate: string;
  isOwner: boolean;
  uncertainDays: readonly CoachingUncertainDay[];
  onMutated: () => void;
}) {
  const [notesByDate, setNotesByDate] = useState<Record<string, string>>({});
  const [noteOpenByDate, setNoteOpenByDate] = useState<Record<string, boolean>>(
    {},
  );
  const [savingDate, setSavingDate] = useState<string | null>(null);
  const [allDaysOpen, setAllDaysOpen] = useState(false);
  const noteListId = useId();

  const saveReview = useMutation(
    coaching.saveDayReview.mutationOptions({
      onSuccess: (result) => {
        toast.success(
          `Saved ${formatCalendarDay(result.review.date, "monthDay")} as ${REVIEW_CHOICE_LABELS[result.review.completeness]}`,
        );
        setNotesByDate((prev) => {
          const { [result.review.date]: _, ...rest } = prev;
          return rest;
        });
        setNoteOpenByDate((prev) => {
          const { [result.review.date]: _, ...rest } = prev;
          return rest;
        });
        onMutated();
      },
      onSettled: () => {
        setSavingDate(null);
      },
    }),
  );

  const clearReview = useMutation(
    coaching.clearDayReview.mutationOptions({
      onSuccess: (result) => {
        toast.success(
          `Reverted ${formatCalendarDay(result.date, "monthDay")} to inferred status`,
        );
        onMutated();
      },
      onSettled: () => {
        setSavingDate(null);
      },
    }),
  );

  const listFrom = shiftPlainDate(asOfDate, -13);
  const recentDaysQuery = useQuery({
    ...coaching.listDayReviews.queryOptions({
      memberId,
      from: listFrom,
      to: asOfDate,
    }),
    ...EPHEMERAL_QUERY,
    enabled: allDaysOpen,
  });

  const handleClassify = (
    date: string,
    completeness: DayCompletenessReview,
  ) => {
    const trimmed = (notesByDate[date] ?? "").trim();
    setSavingDate(date);
    saveReview.mutate({
      memberId,
      date,
      completeness,
      note: trimmed.length > 0 ? trimmed : null,
    });
  };

  return (
    <Section
      title="Uncertain days review"
      headingAs="h3"
      count={uncertainDays.length}
      caption={
        uncertainDays.length > 0
          ? "Low or incomplete days need quick classification. Only Fasting counts as 0 kcal."
          : "Only explicit fasting counts as 0 kcal; untracked days stay blank."
      }
    >
      {uncertainDays.length === 0 ? (
        <Row align="center" gap="xs" className="py-1 text-sm text-foreground">
          <CheckIcon
            aria-hidden="true"
            className="size-3.5 shrink-0 text-positive"
          />
          <span>No uncertain days need review in this weekly window.</span>
        </Row>
      ) : (
        <Stack gap="xs">
          <ul
            aria-label="Uncertain days needing review"
            className="divide-y divide-border border-y border-border"
          >
            {uncertainDays.map((day) => {
              const noteValue = notesByDate[day.date] ?? "";
              const noteOpen = Boolean(noteOpenByDate[day.date]);
              const noteInputId = `${noteListId}-note-${day.date}`;
              const isSavingThisDay =
                saveReview.isPending && savingDate === day.date;
              const busy = saveReview.isPending;
              const foodCounts = [
                `${formatCount(day.eatenFoodCount)} eaten`,
                day.plannedFoodCount > 0
                  ? `${formatCount(day.plannedFoodCount)} planned`
                  : null,
                day.skippedFoodCount > 0
                  ? `${formatCount(day.skippedFoodCount)} skipped`
                  : null,
              ]
                .filter(Boolean)
                .join(" · ");

              return (
                <li key={day.date} className="py-2">
                  <Stack gap="xs">
                    <Row justify="between" align="baseline" gap="sm" wrap>
                      <Row align="center" gap="xs" wrap className="min-w-0">
                        <span className="text-sm font-medium text-foreground-strong">
                          {formatCalendarDay(day.date, "weekdayMonthDay")}
                        </span>
                        <span className="text-xs text-muted-foreground">
                          {day.reason
                            ? DAY_REVIEW_REASON_LABELS[day.reason]
                            : "Needs classification"}{" "}
                          · {foodCounts}
                        </span>
                        {day.completeness !== "uncertain" && (
                          <Badge variant="warning" size="xs">
                            {COMPLETENESS_LABELS[day.completeness]}
                          </Badge>
                        )}
                        {day.hasEstimates && (
                          <Badge variant="secondary" size="xs">
                            Includes estimates
                          </Badge>
                        )}
                      </Row>
                      <span className="shrink-0 font-mono text-sm text-foreground-strong tabular-nums">
                        {day.loggedKcal != null
                          ? formatKcal(day.loggedKcal)
                          : "No calories"}
                      </span>
                    </Row>

                    {isOwner && (
                      <Stack gap="xs">
                        <Row justify="between" align="center" gap="xs" wrap>
                          <fieldset
                            aria-label={`Classify ${formatCalendarDay(day.date, "dateShort")}`}
                            className="m-0 flex flex-wrap items-center gap-1 border-0 p-0"
                          >
                            {REVIEW_CHOICES.map((choice) => (
                              <Button
                                key={choice}
                                type="button"
                                size="xs"
                                variant={
                                  choice === "complete"
                                    ? "secondary"
                                    : "outline"
                                }
                                title={REVIEW_CHOICE_HINTS[choice]}
                                disabled={busy}
                                onClick={() => handleClassify(day.date, choice)}
                              >
                                {REVIEW_CHOICE_LABELS[choice]}
                              </Button>
                            ))}
                          </fieldset>
                          <Row align="center" gap="xs">
                            {isSavingThisDay && (
                              <output className="text-2xs text-muted-foreground">
                                Saving…
                              </output>
                            )}
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              disabled={busy}
                              aria-expanded={noteOpen}
                              aria-controls={noteInputId}
                              onClick={() =>
                                setNoteOpenByDate((prev) => ({
                                  ...prev,
                                  [day.date]: !prev[day.date],
                                }))
                              }
                            >
                              {noteOpen
                                ? "Hide note"
                                : noteValue.trim().length > 0
                                  ? "Edit note"
                                  : "Add note"}
                            </Button>
                          </Row>
                        </Row>

                        {noteOpen && (
                          <Input
                            id={noteInputId}
                            aria-label={`Optional note for ${formatCalendarDay(day.date, "dateShort")}`}
                            placeholder="Optional note (e.g. unlogged dinner, intentional fast)"
                            value={noteValue}
                            disabled={busy}
                            onChange={(event) =>
                              setNotesByDate((prev) => ({
                                ...prev,
                                [day.date]: event.target.value,
                              }))
                            }
                          />
                        )}
                      </Stack>
                    )}
                  </Stack>
                </li>
              );
            })}
          </ul>
          {!isOwner && (
            <Description size="xs">
              Only the profile owner can classify these days.
            </Description>
          )}
        </Stack>
      )}

      {saveReview.isError && (
        <Alert variant="destructive">
          <AlertDescription>
            Couldn’t save day review. {getErrorMessage(saveReview.error)}
          </AlertDescription>
        </Alert>
      )}
      {clearReview.isError && (
        <Alert variant="destructive">
          <AlertDescription>
            Couldn’t revert day review. {getErrorMessage(clearReview.error)}
          </AlertDescription>
        </Alert>
      )}

      <Disclosure
        summary="Inspect 14-day classifications"
        keepFolded
        open={allDaysOpen}
        onOpenChange={setAllDaysOpen}
      >
        <Stack gap="sm" className="pt-1">
          {recentDaysQuery.isLoading && (
            <output className="text-xs text-muted-foreground">
              Loading 14-day classifications…
            </output>
          )}
          {recentDaysQuery.isError && (
            <Description role="alert" size="xs">
              Couldn’t load day classifications.{" "}
              {getErrorMessage(recentDaysQuery.error)}
            </Description>
          )}
          {recentDaysQuery.data && (
            <div className="divide-y divide-border">
              {[...recentDaysQuery.data.days].reverse().map((day) => (
                <Row
                  key={day.date}
                  justify="between"
                  align="center"
                  gap="sm"
                  wrap
                  className="py-2"
                >
                  <div className="min-w-0">
                    <Row align="center" gap="sm" wrap>
                      <span className="text-sm font-medium text-foreground">
                        {formatCalendarDay(day.date, "weekdayMonthDay")}
                      </span>
                      <Badge
                        variant={
                          day.needsReview
                            ? "warning"
                            : day.review
                              ? "info"
                              : "secondary"
                        }
                        size="xs"
                      >
                        {COMPLETENESS_LABELS[day.effectiveCompleteness]}
                      </Badge>
                      <span className="font-mono text-xs text-muted-foreground tabular-nums">
                        {day.intakeKcal != null
                          ? formatKcal(day.intakeKcal)
                          : "—"}
                      </span>
                    </Row>
                    <Description size="xs">
                      {day.intakeSource
                        ? INTAKE_SOURCE_LABELS[day.intakeSource]
                        : "No intake source"}
                      {day.review
                        ? ` · Reviewed by owner${day.review.note ? `: ${day.review.note}` : ""}`
                        : " · Inferred"}
                    </Description>
                  </div>
                  {isOwner && (
                    <Row gap="xs" wrap>
                      {day.review ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          disabled={clearReview.isPending}
                          onClick={() =>
                            clearReview.mutate({ memberId, date: day.date })
                          }
                        >
                          Revert to inferred
                        </Button>
                      ) : (
                        REVIEW_CHOICES.filter(
                          (choice) => choice !== day.effectiveCompleteness,
                        ).map((choice) => (
                          <Button
                            key={choice}
                            type="button"
                            size="xs"
                            variant="outline"
                            disabled={saveReview.isPending}
                            onClick={() =>
                              saveReview.mutate({
                                memberId,
                                date: day.date,
                                completeness: choice,
                                note: null,
                              })
                            }
                          >
                            {REVIEW_CHOICE_LABELS[choice]}
                          </Button>
                        ))
                      )}
                    </Row>
                  )}
                </Row>
              ))}
            </div>
          )}
        </Stack>
      </Disclosure>
    </Section>
  );
}

function ProposalBreakdown({
  proposal,
  unit,
}: {
  proposal: CheckInProposalSnapshot;
  unit: WeightUnit;
}) {
  return (
    <Stack gap="md">
      <Row justify="between" align="center" gap="sm" wrap>
        <Row align="center" gap="xs" wrap>
          <Badge variant={proposal.isHeld ? "warning" : "secondary"} size="sm">
            {CHECK_IN_RECOMMENDATION_LABELS[proposal.recommendation]}
          </Badge>
          {proposal.isHeld && proposal.holdReason && (
            <Badge variant="warning" size="sm">
              <PausedIcon className="size-2.5" />
              Paused · {HOLD_REASON_LABELS[proposal.holdReason]}
            </Badge>
          )}
          <Badge
            variant={confidenceBadgeVariant(proposal.confidence)}
            size="sm"
            title={CONFIDENCE_DETAILS[proposal.confidence]}
          >
            {CONFIDENCE_LABELS[proposal.confidence]}
          </Badge>
        </Row>
        <span className="font-mono text-xs text-muted-foreground tabular-nums">
          {formatCalendarDay(proposal.windowFrom, "monthDay")} –{" "}
          {formatCalendarDay(proposal.windowTo, "dateShort")} ·{" "}
          {proposal.algorithmVersion}
        </span>
      </Row>

      {proposal.isHeld && proposal.holdReason && (
        <p className="flex items-start gap-1.5 rounded-well bg-warning-surface px-2.5 py-1.5 text-xs text-warning-ink">
          <PausedIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
          <span>{HOLD_REASON_DETAILS[proposal.holdReason]}</span>
        </p>
      )}

      <div className="grid gap-3 border-y border-border py-3 sm:grid-cols-3">
        <div>
          <Description size="xs">Prior daily target</Description>
          <p className="font-mono text-base text-foreground-strong tabular-nums">
            {formatKcal(proposal.previousTargetKcal)}
          </p>
        </div>
        <div>
          <Description size="xs">Proposed daily average</Description>
          <p className="font-mono text-base text-foreground-strong tabular-nums">
            {formatKcal(proposal.proposedTargetKcal)}
            {proposal.deltaKcal != null && proposal.deltaKcal !== 0 && (
              <span className="ml-1.5 text-xs text-muted-foreground">
                (
                {formatKcal(proposal.deltaKcal, {
                  signed: true,
                  withUnit: false,
                })}
                )
              </span>
            )}
          </p>
        </div>
        <div>
          <Description size="xs">Trend weight & expenditure</Description>
          <p className="font-mono text-sm text-foreground-strong tabular-nums">
            {formatWeight(proposal.trendWeightKg, unit, 1)} (
            {formatWeightVelocity(proposal.weightVelocityKgPerWeek, unit)})
          </p>
          <Description size="xs" className="font-mono tabular-nums">
            {proposal.expenditureKcal != null
              ? `${formatKcal(proposal.expenditureKcal)} ±${formatCount(Math.round(proposal.expenditureUncertaintyKcal ?? 0))}`
              : "Expenditure pending"}
          </Description>
        </div>
      </div>

      {proposal.proposedMacroTargets && (
        <Row gap="md" wrap className="text-xs text-muted-foreground">
          <span>
            Proposed daily average macros:{" "}
            <strong className="font-mono font-normal text-foreground tabular-nums">
              {formatGrams(proposal.proposedMacroTargets.average.proteinG)} P
            </strong>{" "}
            ·{" "}
            <strong className="font-mono font-normal text-foreground tabular-nums">
              {formatGrams(proposal.proposedMacroTargets.average.carbsG)} C
            </strong>{" "}
            ·{" "}
            <strong className="font-mono font-normal text-foreground tabular-nums">
              {formatGrams(proposal.proposedMacroTargets.average.fatG)} F
            </strong>
          </span>
        </Row>
      )}

      {proposal.safetyAdjustments.length > 0 && (
        <Row gap="xs" wrap align="center">
          <Description size="xs">Safety bounds applied:</Description>
          {proposal.safetyAdjustments.map((code) => (
            <Badge key={code} variant="outline" size="xs">
              {SAFETY_ADJUSTMENT_LABELS[code]}
            </Badge>
          ))}
        </Row>
      )}

      <div className="divide-y divide-border border-t border-border">
        {proposal.explanationSteps.map((step) => (
          <Row
            key={step.key}
            justify="between"
            align="start"
            gap="md"
            className="py-2"
          >
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">
                {step.title}
              </p>
              <Description size="xs">{step.detail}</Description>
            </div>
            {step.value != null && (
              <span className="shrink-0 font-mono text-xs text-foreground-strong tabular-nums">
                {formatCount(step.value, 2)}
                {step.unit ? ` ${step.unit}` : ""}
              </span>
            )}
          </Row>
        ))}
      </div>
    </Stack>
  );
}

export function WeeklyCheckInSection({
  memberId,
  isOwner,
  program,
  pendingCheckIn,
  unit,
  onDecided,
}: {
  memberId: LedgerPartyShortcode;
  isOwner: boolean;
  program: CoachingProgramOut | null;
  pendingCheckIn: CheckInProposalSnapshot | null;
  unit: WeightUnit;
  onDecided: () => void;
}) {
  const [actionMode, setActionMode] = useState<"accept" | "edit" | "skip">(
    "accept",
  );
  const [reason, setReason] = useState("");
  const [acceptNoteOpen, setAcceptNoteOpen] = useState(false);
  const [editedKcal, setEditedKcal] = useState(() =>
    pendingCheckIn?.proposedTargetKcal != null
      ? String(pendingCheckIn.proposedTargetKcal)
      : pendingCheckIn?.previousTargetKcal != null
        ? String(pendingCheckIn.previousTargetKcal)
        : "",
  );
  const [editedProteinG, setEditedProteinG] = useState(() =>
    pendingCheckIn?.proposedMacroTargets
      ? String(pendingCheckIn.proposedMacroTargets.average.proteinG)
      : "",
  );
  const [editedFatSharePct, setEditedFatSharePct] = useState(() =>
    program ? String(program.fatSharePct) : "",
  );
  const [validationError, setValidationError] = useState<string | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);

  const kcalInputId = useId();
  const proteinInputId = useId();
  const fatInputId = useId();
  const reasonInputId = useId();

  const decide = useMutation(
    coaching.decideCheckIn.mutationOptions({
      onSuccess: (saved) => {
        toast.success(
          `Check-in ${CHECK_IN_STATUS_LABELS[saved.status].toLowerCase()} for ${formatCalendarDay(saved.checkInDate, "dateShort")}`,
        );
        setReason("");
        setAcceptNoteOpen(false);
        setValidationError(null);
        onDecided();
      },
    }),
  );

  const previewQuery = useQuery({
    ...coaching.previewCheckIn.queryOptions({ memberId }),
    ...EPHEMERAL_QUERY,
    enabled: previewOpen && pendingCheckIn == null && program != null,
  });

  const calorieFloor = Math.max(
    COACHING_MIN_CALORIE_FLOOR_KCAL,
    program?.calorieFloorKcal ?? COACHING_MIN_CALORIE_FLOOR_KCAL,
  );

  const submitDecision = () => {
    if (!pendingCheckIn) return;
    setValidationError(null);
    const trimmedReason = reason.trim();

    if (actionMode === "accept") {
      decide.mutate({
        memberId,
        checkInDate: pendingCheckIn.checkInDate,
        decision: "accept",
        reason: trimmedReason.length > 0 ? trimmedReason : null,
      });
      return;
    }

    if (actionMode === "skip") {
      decide.mutate({
        memberId,
        checkInDate: pendingCheckIn.checkInDate,
        decision: "skip",
        reason: trimmedReason.length > 0 ? trimmedReason : null,
      });
      return;
    }

    const parsedKcal = Number.parseInt(editedKcal, 10);
    if (
      !Number.isFinite(parsedKcal) ||
      parsedKcal < calorieFloor ||
      parsedKcal > COACHING_MAX_CALORIE_CEILING_KCAL
    ) {
      setValidationError(
        `Edited calories must be between ${formatCount(calorieFloor)} and ${formatCount(COACHING_MAX_CALORIE_CEILING_KCAL)} kcal/day.`,
      );
      return;
    }

    const parsedProtein =
      editedProteinG.trim() === ""
        ? undefined
        : Number.parseInt(editedProteinG, 10);
    if (
      parsedProtein !== undefined &&
      (!Number.isFinite(parsedProtein) ||
        parsedProtein < 40 ||
        parsedProtein > 400)
    ) {
      setValidationError("Protein override must be between 40 and 400 g/day.");
      return;
    }

    const parsedFat =
      editedFatSharePct.trim() === ""
        ? undefined
        : Number.parseFloat(editedFatSharePct);
    if (
      parsedFat !== undefined &&
      (!Number.isFinite(parsedFat) || parsedFat < 20 || parsedFat > 60)
    ) {
      setValidationError("Fat share must be between 20% and 60%.");
      return;
    }

    decide.mutate({
      memberId,
      checkInDate: pendingCheckIn.checkInDate,
      decision: "edit",
      editedTargetKcal: parsedKcal,
      editedProteinG: parsedProtein,
      editedFatSharePct: parsedFat,
      reason: trimmedReason.length > 0 ? trimmedReason : null,
    });
  };

  return (
    <Section
      title="Weekly check-in"
      headingAs="h3"
      caption={
        program
          ? `Every ${weekdayLabelFromIndex(program.checkInWeekday)} · Uses history logged through check-in day`
          : "Configure a coaching program to receive weekly check-in proposals"
      }
    >
      {!program ? (
        <EmptyState size="inline">
          No active program yet. Weekly check-ins start once a member configures
          their program.
        </EmptyState>
      ) : !pendingCheckIn ? (
        <Stack gap="xs">
          <Row align="center" gap="xs" className="py-1 text-sm text-foreground">
            <CheckIcon
              aria-hidden="true"
              className="size-3.5 shrink-0 text-positive"
            />
            <span>
              No pending check-in. Accepted targets stay locked until your next
              check-in.
            </span>
          </Row>
          <Disclosure
            summary="Preview current week proposal"
            keepFolded
            open={previewOpen}
            onOpenChange={setPreviewOpen}
          >
            <Stack gap="sm" className="pt-2">
              {previewQuery.isLoading && (
                <output className="text-xs text-muted-foreground">
                  Computing preview…
                </output>
              )}
              {previewQuery.isError && (
                <Description role="alert" size="xs">
                  Couldn’t preview check-in.{" "}
                  {getErrorMessage(previewQuery.error)}
                </Description>
              )}
              {previewQuery.data && (
                <SunroomSheet className="p-3">
                  <Stack gap="sm">
                    {previewQuery.data.recomputedDiffersFromDecision && (
                      <Alert variant="info">
                        <AlertTitle>
                          Historical corrections updated the live estimate
                        </AlertTitle>
                        <AlertDescription>
                          Your previously accepted target stays preserved until
                          you explicitly decide again.
                        </AlertDescription>
                      </Alert>
                    )}
                    <ProposalBreakdown
                      proposal={previewQuery.data.liveProposal}
                      unit={unit}
                    />
                  </Stack>
                </SunroomSheet>
              )}
            </Stack>
          </Disclosure>
        </Stack>
      ) : (
        <SunroomSheet className="p-4">
          <Stack gap="md">
            <Row justify="between" align="center" gap="sm" wrap>
              <h4 className="text-sm font-semibold text-foreground-strong">
                Check-in for{" "}
                {formatCalendarDay(pendingCheckIn.checkInDate, "dateShort")}
              </h4>
              <Badge variant="signal" size="sm">
                Needs decision
              </Badge>
            </Row>

            {pendingCheckIn.uncertainDays.length > 0 && (
              <Alert variant="warning">
                <AlertTitle>
                  {pendingCheckIn.uncertainDays.length} uncertain{" "}
                  {pendingCheckIn.uncertainDays.length === 1 ? "day" : "days"}{" "}
                  in this window
                </AlertTitle>
                <AlertDescription>
                  Classify uncertain days first so expenditure reflects
                  complete, partial, or fasting days accurately.
                </AlertDescription>
              </Alert>
            )}

            <ProposalBreakdown proposal={pendingCheckIn} unit={unit} />

            {isOwner ? (
              <Stack gap="md" className="border-t border-border pt-3">
                <fieldset
                  aria-label="Check-in decision"
                  className="m-0 inline-flex w-fit flex-wrap items-center gap-0.5 rounded-control border-0 bg-well p-0.5"
                >
                  <Button
                    type="button"
                    size="sm"
                    variant={actionMode === "accept" ? "outline" : "ghost"}
                    aria-pressed={actionMode === "accept"}
                    onClick={() => {
                      setActionMode("accept");
                      setValidationError(null);
                    }}
                  >
                    Accept proposal
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={actionMode === "edit" ? "outline" : "ghost"}
                    aria-pressed={actionMode === "edit"}
                    onClick={() => {
                      setActionMode("edit");
                      setValidationError(null);
                    }}
                  >
                    Edit target
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={actionMode === "skip" ? "outline" : "ghost"}
                    aria-pressed={actionMode === "skip"}
                    onClick={() => {
                      setActionMode("skip");
                      setValidationError(null);
                    }}
                  >
                    Skip week
                  </Button>
                </fieldset>

                {actionMode === "edit" && (
                  <div className="grid gap-3 sm:grid-cols-3">
                    <Field>
                      <FieldLabel htmlFor={kcalInputId}>
                        Daily calories (kcal)
                      </FieldLabel>
                      <NumberInput
                        id={kcalInputId}
                        inputMode="numeric"
                        min={calorieFloor}
                        max={COACHING_MAX_CALORIE_CEILING_KCAL}
                        step={5}
                        endAdornment="kcal"
                        value={draftNumber(editedKcal)}
                        onValueChange={(value) =>
                          setEditedKcal(numberDraft(value))
                        }
                      />
                    </Field>
                    <Field>
                      <FieldLabel htmlFor={proteinInputId}>
                        Protein override (g, optional)
                      </FieldLabel>
                      <NumberInput
                        id={proteinInputId}
                        inputMode="numeric"
                        min={40}
                        max={400}
                        endAdornment="g"
                        value={draftNumber(editedProteinG)}
                        onValueChange={(value) =>
                          setEditedProteinG(numberDraft(value))
                        }
                      />
                    </Field>
                    <Field>
                      <FieldLabel htmlFor={fatInputId}>
                        Fat share (%, optional)
                      </FieldLabel>
                      <NumberInput
                        id={fatInputId}
                        inputMode="decimal"
                        min={20}
                        max={60}
                        endAdornment="%"
                        value={draftNumber(editedFatSharePct)}
                        onValueChange={(value) =>
                          setEditedFatSharePct(numberDraft(value))
                        }
                      />
                    </Field>
                  </div>
                )}

                {actionMode === "accept" &&
                !acceptNoteOpen &&
                reason.length === 0 ? (
                  <Row justify="start">
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      aria-expanded={false}
                      aria-controls={reasonInputId}
                      onClick={() => setAcceptNoteOpen(true)}
                    >
                      Add note (optional)
                    </Button>
                  </Row>
                ) : (
                  <Field>
                    <Row justify="between" align="center" gap="sm">
                      <FieldLabel htmlFor={reasonInputId}>
                        {actionMode === "accept"
                          ? "Note (optional)"
                          : actionMode === "edit"
                            ? "Reason for editing target"
                            : "Reason for skipping check-in"}
                      </FieldLabel>
                      {actionMode === "accept" && (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          aria-expanded={true}
                          aria-controls={reasonInputId}
                          onClick={() => {
                            setReason("");
                            setAcceptNoteOpen(false);
                          }}
                        >
                          Hide note
                        </Button>
                      )}
                    </Row>
                    <Textarea
                      id={reasonInputId}
                      rows={2}
                      placeholder={
                        actionMode === "accept"
                          ? "Optional context recorded alongside this decision"
                          : actionMode === "edit"
                            ? "e.g. Travel week ahead, keeping calories slightly higher"
                            : "e.g. Illness or travel week, keeping current targets unchanged"
                      }
                      value={reason}
                      onChange={(event) => setReason(event.target.value)}
                    />
                  </Field>
                )}

                {validationError && <FieldError>{validationError}</FieldError>}
                {decide.isError && (
                  <Alert variant="destructive">
                    <AlertDescription>
                      Couldn’t record check-in decision.{" "}
                      {getErrorMessage(decide.error)}
                    </AlertDescription>
                  </Alert>
                )}

                <Row justify="between" align="center" gap="sm" wrap>
                  <Description size="xs">
                    {actionMode === "accept"
                      ? pendingCheckIn.isHeld
                        ? "Records this week as held and keeps your existing target."
                        : "Applies the proposed daily calorie and macro schedule."
                      : actionMode === "edit"
                        ? `Applies your edited target (minimum ${formatCount(calorieFloor)} kcal/day safety floor) and preserves the original proposal snapshot.`
                        : "Skips this check-in and leaves your active target unchanged."}
                  </Description>
                  <Button
                    type="button"
                    disabled={decide.isPending}
                    onClick={submitDecision}
                  >
                    {decide.isPending
                      ? "Saving…"
                      : actionMode === "accept"
                        ? pendingCheckIn.isHeld
                          ? "Confirm hold"
                          : "Accept target"
                        : actionMode === "edit"
                          ? "Save edited target"
                          : "Skip check-in"}
                  </Button>
                </Row>
              </Stack>
            ) : (
              <Description size="xs" className="border-t border-border pt-2">
                Viewing shared profile — only the member who owns this profile
                can accept, edit, or skip weekly check-ins.
              </Description>
            )}
          </Stack>
        </SunroomSheet>
      )}
    </Section>
  );
}

function PastCheckInReplayNote({
  memberId,
  checkInDate,
}: {
  memberId: LedgerPartyShortcode;
  checkInDate: string;
}) {
  const preview = useQuery({
    ...coaching.previewCheckIn.queryOptions({ memberId, checkInDate }),
    ...EPHEMERAL_QUERY,
  });

  if (preview.isLoading) {
    return (
      <Description size="xs">
        Checking for historical recompute drift…
      </Description>
    );
  }
  if (preview.isError || !preview.data) return null;

  if (!preview.data.recomputedDiffersFromDecision) {
    return (
      <Description size="xs">
        Live replay matches the saved proposal from decision time.
      </Description>
    );
  }

  return (
    <Alert variant="info">
      <AlertTitle>Recomputed estimate differs from saved decision</AlertTitle>
      <AlertDescription>
        Later history edits moved the live estimate to{" "}
        <span className="font-mono tabular-nums">
          {formatKcal(preview.data.liveProposal.proposedTargetKcal)}
        </span>{" "}
        (expenditure{" "}
        <span className="font-mono tabular-nums">
          {formatKcal(preview.data.liveProposal.expenditureKcal)}
        </span>
        ). Your accepted target was preserved automatically.
      </AlertDescription>
    </Alert>
  );
}

export function CheckInHistory({
  memberId,
  checkIns,
  unit,
}: {
  memberId: LedgerPartyShortcode;
  checkIns: readonly CoachingCheckInOut[];
  unit: WeightUnit;
}) {
  const [openDate, setOpenDate] = useState<string | null>(null);

  return (
    <Section
      title="Check-in history"
      headingAs="h3"
      count={checkIns.length}
      caption="Frozen proposals, owner decisions, reasons, and algorithm version are preserved even when historical data is later corrected."
    >
      {checkIns.length === 0 ? (
        <EmptyState size="inline">No weekly check-ins recorded yet.</EmptyState>
      ) : (
        <div className="divide-y divide-border">
          {checkIns.map((item) => {
            const isOpen = openDate === item.checkInDate;
            return (
              <div key={item.checkInDate} className="py-3">
                <Disclosure
                  keepFolded
                  open={isOpen}
                  onOpenChange={(next) =>
                    setOpenDate(next ? item.checkInDate : null)
                  }
                  summary={
                    <span className="inline-flex flex-wrap items-center gap-2">
                      <span>
                        {formatCalendarDay(item.checkInDate, "dateShort")}
                      </span>
                      <Badge
                        variant={checkInStatusVariant(item.status)}
                        size="xs"
                      >
                        {CHECK_IN_STATUS_LABELS[item.status]}
                      </Badge>
                    </span>
                  }
                  meta={
                    item.acceptedTargetKcal != null
                      ? `${formatKcal(item.acceptedTargetKcal)} · ${item.algorithmVersion}`
                      : `Target unchanged · ${item.algorithmVersion}`
                  }
                >
                  <Stack gap="sm" className="pt-2">
                    <Row
                      gap="md"
                      wrap
                      className="text-xs text-muted-foreground"
                    >
                      {item.decidedAt && (
                        <span>
                          Decided{" "}
                          {formatInstant(item.decidedAt, "dateShortTime")}
                        </span>
                      )}
                      {item.editedReason && (
                        <span>Reason: “{item.editedReason}”</span>
                      )}
                    </Row>
                    <ProposalBreakdown proposal={item.proposal} unit={unit} />
                    {isOpen && (
                      <PastCheckInReplayNote
                        memberId={memberId}
                        checkInDate={item.checkInDate}
                      />
                    )}
                  </Stack>
                </Disclosure>
              </div>
            );
          })}
        </div>
      )}
    </Section>
  );
}
