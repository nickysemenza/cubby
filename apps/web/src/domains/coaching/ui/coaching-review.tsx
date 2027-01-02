import { COACHING_COVERAGE_WINDOW_DAYS } from "@cubby/schemas/coaching";
import {
  CHECK_IN_RECOMMENDATION_LABELS,
  CHECK_IN_STATUS_LABELS,
  COMPLETENESS_LABELS,
  CONFIDENCE_DETAILS,
  CONFIDENCE_LABELS,
  DAY_REVIEW_REASON_LABELS,
  HOLD_REASON_LABELS,
  INTAKE_SOURCE_LABELS,
  REVIEW_CHOICE_HINTS,
  REVIEW_CHOICE_LABELS,
  SAFETY_ADJUSTMENT_LABELS,
  COACHING_MAX_CALORIE_CEILING_KCAL,
  COACHING_MIN_CALORIE_FLOOR_KCAL,
  type CheckInProposalSnapshot,
  type CoachingCheckInOut,
  type CoachingProgramOut,
  type CoachingUncertainDay,
  type DayCompletenessReview,
} from "@cubby/schemas/coaching";
import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { toast } from "sonner";

import { coaching } from "~/integrations/tanstack-query/generated/domains/coaching.gen";
import {
  formatKcal,
  formatWeight,
  weekdayLabelFromIndex,
} from "~/lib/coaching-format";
import { formatCalendarDay, formatInstant } from "~/lib/date-format";
import { shiftPlainDate } from "~/lib/household-date";
import { formatCount } from "~/lib/number-format";
import { NumberInput, draftNumber, numberDraft } from "~/ui/forms/number-input";
import { Picker } from "~/ui/forms/picker";
import type { Icon } from "~/ui/icon";
import { CaloriesIcon } from "~/ui/icons/calories.gen";
import { CarbsIcon } from "~/ui/icons/carbs.gen";
import { CheckIcon } from "~/ui/icons/check.gen";
import { CoachingIcon } from "~/ui/icons/coaching.gen";
import { FatIcon } from "~/ui/icons/fat.gen";
import { PausedIcon } from "~/ui/icons/paused.gen";
import { ProteinIcon } from "~/ui/icons/protein.gen";
import { WeightIcon } from "~/ui/icons/weight.gen";
import { Alert, AlertDescription, AlertTitle } from "~/ui/primitives/alert";
import { Badge, type BadgeVariant } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { EmptyState } from "~/ui/primitives/empty-state";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { Field, FieldError, FieldLabel } from "~/ui/primitives/field";
import { Input } from "~/ui/primitives/input";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Textarea } from "~/ui/primitives/textarea";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import {
  confidenceBadgeVariant,
  formatGrams,
  formatWeightVelocity,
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

  const listFrom = shiftPlainDate(asOfDate, 1 - COACHING_COVERAGE_WINDOW_DAYS);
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
        summary={`Inspect ${COACHING_COVERAGE_WINDOW_DAYS}-day classifications`}
        keepFolded
        open={allDaysOpen}
        onOpenChange={setAllDaysOpen}
      >
        <Stack gap="sm" className="pt-1">
          {recentDaysQuery.isLoading && (
            <LoadingLine
              label={`Loading ${COACHING_COVERAGE_WINDOW_DAYS}-day classifications…`}
            />
          )}
          {recentDaysQuery.isError && (
            <InlineLoadFailure
              title="day classifications"
              error={recentDaysQuery.error}
              isRetrying={recentDaysQuery.isFetching}
              onRetry={() => void recentDaysQuery.refetch()}
            />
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

/** A glyph set in a macro text run, keeping the line's baseline. */
const INLINE_GLYPH = "mr-0.5 inline size-3 align-[-0.125em]";
const LABEL_GLYPH = "size-3.5 shrink-0 text-muted-foreground";

/** A proposal figure's caption led by the glyph of what it measures. */
function GlyphCaption({
  icon: GlyphIcon,
  children,
}: {
  icon: Icon;
  children: string;
}) {
  return (
    <Description size="xs" className="flex items-center gap-1">
      <GlyphIcon className="size-3 shrink-0" aria-hidden />
      {children}
    </Description>
  );
}

function ProposalBreakdown({
  proposal,
}: {
  proposal: CheckInProposalSnapshot;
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

      <div className="grid gap-3 border-y border-border py-3 sm:grid-cols-3">
        <div>
          <GlyphCaption icon={CaloriesIcon}>Prior daily target</GlyphCaption>
          <p className="font-mono text-base text-foreground-strong tabular-nums">
            {formatKcal(proposal.previousTargetKcal)}
          </p>
        </div>
        <div>
          <GlyphCaption icon={CoachingIcon}>
            Proposed daily average
          </GlyphCaption>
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
          <GlyphCaption icon={WeightIcon}>
            Trend weight & expenditure
          </GlyphCaption>
          <p className="font-mono text-sm text-foreground-strong tabular-nums">
            {formatWeight(proposal.trendWeightKg, 1)} (
            {formatWeightVelocity(proposal.weightVelocityKgPerWeek)})
          </p>
          <Description size="xs" className="font-mono tabular-nums">
            {proposal.expenditureKcal != null
              ? `${formatKcal(proposal.expenditureKcal)}${proposal.expenditureUncertaintyKcal != null ? ` · Heuristic uncertainty ±${formatKcal(proposal.expenditureUncertaintyKcal)}` : ""}`
              : "Expenditure pending"}
          </Description>
        </div>
      </div>

      {proposal.proposedMacroTargets && (
        <Row gap="md" wrap className="text-xs text-muted-foreground">
          <span>
            Proposed daily average macros:{" "}
            <ProteinIcon className={INLINE_GLYPH} aria-hidden />
            <strong className="font-mono font-normal text-foreground tabular-nums">
              {formatGrams(proposal.proposedMacroTargets.average.proteinG)} P
            </strong>{" "}
            · <CarbsIcon className={INLINE_GLYPH} aria-hidden />
            <strong className="font-mono font-normal text-foreground tabular-nums">
              {formatGrams(proposal.proposedMacroTargets.average.carbsG)} C
            </strong>{" "}
            · <FatIcon className={INLINE_GLYPH} aria-hidden />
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

type CheckInActionMode = "accept" | "edit" | "skip";

const CHECK_IN_REASON_COPY: Record<
  CheckInActionMode,
  { label: string; placeholder: string }
> = {
  accept: {
    label: "Note (optional)",
    placeholder: "Optional context recorded alongside this decision",
  },
  edit: {
    label: "Reason for editing target",
    placeholder: "e.g. Travel week ahead, keeping calories slightly higher",
  },
  skip: {
    label: "Reason for skipping check-in",
    placeholder:
      "e.g. Illness or travel week, keeping current targets unchanged",
  },
};

function validateEditedCheckInInputs(args: {
  editedKcal: string;
  editedProteinG: string;
  editedFatSharePct: string;
  calorieFloor: number;
}):
  | {
      ok: true;
      editedTargetKcal: number;
      editedProteinG: number | undefined;
      editedFatSharePct: number | undefined;
    }
  | { ok: false; error: string } {
  const parsedKcal = Number.parseInt(args.editedKcal, 10);
  if (
    !Number.isFinite(parsedKcal) ||
    parsedKcal < args.calorieFloor ||
    parsedKcal > COACHING_MAX_CALORIE_CEILING_KCAL
  ) {
    return {
      ok: false,
      error: `Edited calories must be between ${formatCount(args.calorieFloor)} and ${formatCount(COACHING_MAX_CALORIE_CEILING_KCAL)} kcal/day.`,
    };
  }
  const parsedProtein =
    args.editedProteinG.trim() === ""
      ? undefined
      : Number.parseInt(args.editedProteinG, 10);
  if (
    parsedProtein !== undefined &&
    (!Number.isFinite(parsedProtein) ||
      parsedProtein < 40 ||
      parsedProtein > 400)
  ) {
    return {
      ok: false,
      error: "Protein override must be between 40 and 400 g/day.",
    };
  }
  const parsedFat =
    args.editedFatSharePct.trim() === ""
      ? undefined
      : Number.parseFloat(args.editedFatSharePct);
  if (
    parsedFat !== undefined &&
    (!Number.isFinite(parsedFat) || parsedFat < 20 || parsedFat > 60)
  ) {
    return { ok: false, error: "Fat share must be between 20% and 60%." };
  }
  return {
    ok: true,
    editedTargetKcal: parsedKcal,
    editedProteinG: parsedProtein,
    editedFatSharePct: parsedFat,
  };
}

function checkInActionSummary(
  actionMode: CheckInActionMode,
  isHeld: boolean,
  calorieFloor: number,
  isPending: boolean,
) {
  if (actionMode === "accept") {
    return {
      description: isHeld
        ? "Records this week as held and keeps your existing target."
        : "Applies the proposed daily calorie and macro schedule.",
      buttonLabel: isPending
        ? "Saving…"
        : isHeld
          ? "Confirm hold"
          : "Accept target",
    };
  }
  if (actionMode === "edit") {
    return {
      description: `Applies your edited target (minimum ${formatCount(calorieFloor)} kcal/day safety floor) and preserves the original proposal snapshot.`,
      buttonLabel: isPending ? "Saving…" : "Save edited target",
    };
  }
  return {
    description: "Skips this check-in and leaves your active target unchanged.",
    buttonLabel: isPending ? "Saving…" : "Skip check-in",
  };
}

function NoPendingCheckInPanel({
  memberId,
  program,
}: {
  memberId: LedgerPartyShortcode;
  program: CoachingProgramOut;
}) {
  const [previewOpen, setPreviewOpen] = useState(false);
  const previewQuery = useQuery({
    ...coaching.previewCheckIn.queryOptions({ memberId }),
    ...EPHEMERAL_QUERY,
    enabled: previewOpen && program != null,
  });

  return (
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
          {previewQuery.isLoading && <LoadingLine label="Computing preview…" />}
          {previewQuery.isError && (
            <InlineLoadFailure
              title="check-in preview"
              error={previewQuery.error}
              isRetrying={previewQuery.isFetching}
              onRetry={() => void previewQuery.refetch()}
            />
          )}
          {previewQuery.data && (
            <Panel tone="default" flush className="p-3">
              <ProposalBreakdown
                proposal={
                  previewQuery.data.existingDecision?.proposal ??
                  previewQuery.data.liveProposal
                }
              />
            </Panel>
          )}
        </Stack>
      </Disclosure>
    </Stack>
  );
}

function CheckInEditTargetFields({
  calorieFloor,
  editedKcal,
  setEditedKcal,
  editedProteinG,
  setEditedProteinG,
  editedFatSharePct,
  setEditedFatSharePct,
}: {
  calorieFloor: number;
  editedKcal: string;
  setEditedKcal: (value: string) => void;
  editedProteinG: string;
  setEditedProteinG: (value: string) => void;
  editedFatSharePct: string;
  setEditedFatSharePct: (value: string) => void;
}) {
  const kcalInputId = useId();
  const proteinInputId = useId();
  const fatInputId = useId();

  return (
    <div className="grid gap-3 sm:grid-cols-3">
      <Field>
        <FieldLabel htmlFor={kcalInputId} className="gap-1.5">
          <CaloriesIcon className={LABEL_GLYPH} aria-hidden />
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
          onValueChange={(value) => setEditedKcal(numberDraft(value))}
        />
      </Field>
      <Field>
        <FieldLabel htmlFor={proteinInputId} className="gap-1.5">
          <ProteinIcon className={LABEL_GLYPH} aria-hidden />
          Protein override (g, optional)
        </FieldLabel>
        <NumberInput
          id={proteinInputId}
          inputMode="numeric"
          min={40}
          max={400}
          endAdornment="g"
          value={draftNumber(editedProteinG)}
          onValueChange={(value) => setEditedProteinG(numberDraft(value))}
        />
      </Field>
      <Field>
        <FieldLabel htmlFor={fatInputId} className="gap-1.5">
          <FatIcon className={LABEL_GLYPH} aria-hidden />
          Fat share (%, optional)
        </FieldLabel>
        <NumberInput
          id={fatInputId}
          inputMode="decimal"
          min={20}
          max={60}
          endAdornment="%"
          value={draftNumber(editedFatSharePct)}
          onValueChange={(value) => setEditedFatSharePct(numberDraft(value))}
        />
      </Field>
    </div>
  );
}

function CheckInOwnerDecisionForm({
  memberId,
  program,
  pendingCheckIn,
  activeProposal,
  expectedPreviewFingerprint,
  previewLoading,
  onDecided,
  onDecideError,
}: {
  memberId: LedgerPartyShortcode;
  program: CoachingProgramOut;
  pendingCheckIn: CheckInProposalSnapshot;
  activeProposal: CheckInProposalSnapshot;
  expectedPreviewFingerprint: string | undefined;
  previewLoading: boolean;
  onDecided: () => void;
  onDecideError: () => void;
}) {
  const [actionMode, setActionMode] = useState<CheckInActionMode>("accept");
  const [reason, setReason] = useState("");
  const [acceptNoteOpen, setAcceptNoteOpen] = useState(false);
  const [editedKcal, setEditedKcal] = useState(() =>
    pendingCheckIn.proposedTargetKcal != null
      ? String(pendingCheckIn.proposedTargetKcal)
      : pendingCheckIn.previousTargetKcal != null
        ? String(pendingCheckIn.previousTargetKcal)
        : "",
  );
  const [editedProteinG, setEditedProteinG] = useState(() =>
    pendingCheckIn.proposedMacroTargets
      ? String(pendingCheckIn.proposedMacroTargets.average.proteinG)
      : "",
  );
  const [editedFatSharePct, setEditedFatSharePct] = useState(() =>
    String(program.fatSharePct),
  );
  const [validationError, setValidationError] = useState<string | null>(null);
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
      onError: onDecideError,
    }),
  );

  const calorieFloor = Math.max(
    COACHING_MIN_CALORIE_FLOOR_KCAL,
    program.calorieFloorKcal ?? COACHING_MIN_CALORIE_FLOOR_KCAL,
  );

  const submitDecision = () => {
    setValidationError(null);
    const trimmedReason = reason.trim();
    const shared = {
      memberId,
      checkInDate: activeProposal.checkInDate,
      reason: trimmedReason.length > 0 ? trimmedReason : null,
      ...(expectedPreviewFingerprint !== undefined
        ? { expectedPreviewFingerprint }
        : {}),
    };

    if (actionMode === "accept" || actionMode === "skip") {
      decide.mutate({ ...shared, decision: actionMode });
      return;
    }

    const validated = validateEditedCheckInInputs({
      editedKcal,
      editedProteinG,
      editedFatSharePct,
      calorieFloor,
    });
    if (!validated.ok) {
      setValidationError(validated.error);
      return;
    }
    decide.mutate({
      ...shared,
      decision: "edit",
      editedTargetKcal: validated.editedTargetKcal,
      editedProteinG: validated.editedProteinG,
      editedFatSharePct: validated.editedFatSharePct,
    });
  };

  const reasonCopy = CHECK_IN_REASON_COPY[actionMode];
  const actionSummary = checkInActionSummary(
    actionMode,
    activeProposal.isHeld,
    calorieFloor,
    decide.isPending,
  );
  const showAddNoteButton =
    actionMode === "accept" && !acceptNoteOpen && reason.length === 0;

  return (
    <Stack gap="md" className="border-t border-border pt-3">
      <Picker
        mode="segmented"
        label="Check-in decision"
        options={[
          { value: "accept", label: "Accept proposal" },
          { value: "edit", label: "Edit target" },
          { value: "skip", label: "Skip week" },
        ]}
        value={actionMode}
        onValueChange={(value) => {
          if (value === "accept" || value === "edit" || value === "skip") {
            setActionMode(value);
            setValidationError(null);
          }
        }}
      />

      {actionMode === "edit" && (
        <CheckInEditTargetFields
          calorieFloor={calorieFloor}
          editedKcal={editedKcal}
          setEditedKcal={setEditedKcal}
          editedProteinG={editedProteinG}
          setEditedProteinG={setEditedProteinG}
          editedFatSharePct={editedFatSharePct}
          setEditedFatSharePct={setEditedFatSharePct}
        />
      )}

      {showAddNoteButton ? (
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
            <FieldLabel htmlFor={reasonInputId}>{reasonCopy.label}</FieldLabel>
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
            placeholder={reasonCopy.placeholder}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
          />
        </Field>
      )}

      {validationError && <FieldError>{validationError}</FieldError>}
      {decide.isError && (
        <Alert variant="destructive">
          <AlertDescription>
            Couldn’t record check-in decision. {getErrorMessage(decide.error)}
          </AlertDescription>
        </Alert>
      )}

      <Row justify="between" align="center" gap="sm" wrap>
        <Description size="xs">{actionSummary.description}</Description>
        <Button
          type="button"
          disabled={decide.isPending || previewLoading}
          onClick={submitDecision}
        >
          {actionSummary.buttonLabel}
        </Button>
      </Row>
    </Stack>
  );
}

export function WeeklyCheckInSection({
  memberId,
  isOwner,
  program,
  pendingCheckIn,
  onDecided,
}: {
  memberId: LedgerPartyShortcode;
  isOwner: boolean;
  program: CoachingProgramOut | null;
  pendingCheckIn: CheckInProposalSnapshot | null;
  onDecided: () => void;
}) {
  const pendingPreviewQuery = useQuery({
    ...coaching.previewCheckIn.queryOptions({
      memberId,
      checkInDate: pendingCheckIn?.checkInDate,
    }),
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    enabled: isOwner && pendingCheckIn != null && program != null,
  });

  const activeProposal =
    pendingCheckIn != null
      ? (pendingPreviewQuery.data?.liveProposal ?? pendingCheckIn)
      : null;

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
      ) : !pendingCheckIn || !activeProposal ? (
        <NoPendingCheckInPanel memberId={memberId} program={program} />
      ) : (
        <Panel tone="default" flush className="p-4">
          <Stack gap="md">
            <Row justify="between" align="center" gap="sm" wrap>
              <h4 className="text-sm font-semibold text-foreground-strong">
                Check-in for{" "}
                {formatCalendarDay(activeProposal.checkInDate, "dateShort")}
              </h4>
              <Badge variant="signal" size="sm">
                Needs decision
              </Badge>
            </Row>

            {activeProposal.uncertainDays.length > 0 && (
              <Alert variant="warning">
                <AlertTitle>
                  {activeProposal.uncertainDays.length} uncertain{" "}
                  {activeProposal.uncertainDays.length === 1 ? "day" : "days"}{" "}
                  in this window
                </AlertTitle>
                <AlertDescription>
                  Classify uncertain days first so expenditure reflects
                  complete, partial, or fasting days accurately.
                </AlertDescription>
              </Alert>
            )}

            <ProposalBreakdown proposal={activeProposal} />

            {isOwner ? (
              <CheckInOwnerDecisionForm
                memberId={memberId}
                program={program}
                pendingCheckIn={pendingCheckIn}
                activeProposal={activeProposal}
                expectedPreviewFingerprint={
                  pendingPreviewQuery.data?.previewFingerprint
                }
                previewLoading={pendingPreviewQuery.isLoading}
                onDecided={onDecided}
                onDecideError={() => {
                  void pendingPreviewQuery.refetch();
                }}
              />
            ) : (
              <Description size="xs" className="border-t border-border pt-2">
                Viewing shared profile — only the member who owns this profile
                can accept, edit, or skip weekly check-ins.
              </Description>
            )}
          </Stack>
        </Panel>
      )}
    </Section>
  );
}

export function CheckInHistory({
  checkIns,
}: {
  checkIns: readonly CoachingCheckInOut[];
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
                    <ProposalBreakdown proposal={item.proposal} />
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
