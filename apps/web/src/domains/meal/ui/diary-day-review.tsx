import {
  dayCompletenessReviewSchema,
  type DayCompletenessReview,
} from "@cubby/schemas/coaching";
import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";

import {
  COMPLETENESS_LABELS,
  DAY_REVIEW_REASON_LABELS,
  REVIEW_CHOICE_LABELS,
} from "~/domains/coaching/ui/coaching-model";
import { coaching } from "~/integrations/tanstack-query/generated/domains/coaching.gen";
import { Button } from "~/ui/primitives/button";
import { Input } from "~/ui/primitives/input";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Disclosure } from "~/ui/surfaces/disclosure";

import { useInvalidateMeals } from "./use-meal-mutations";

export function DiaryDayReview({
  date,
  memberId,
}: {
  date: string;
  memberId: LedgerPartyShortcode;
}) {
  const invalidate = useInvalidateMeals();
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState<string>();
  const reviews = useQuery({
    ...coaching.listDayReviews.queryOptions({ memberId, from: date, to: date }),
    enabled: open,
  });
  const day = reviews.data?.days.find((entry) => entry.date === date);
  const refresh = () => {
    setNote(undefined);
    invalidate();
    void reviews.refetch();
  };
  const save = useMutation(
    coaching.saveDayReview.mutationOptions({
      onSuccess: () => {
        toast.success("Day review saved");
        refresh();
      },
    }),
  );
  const clear = useMutation(
    coaching.clearDayReview.mutationOptions({
      onSuccess: () => {
        toast.success("Day review reverted");
        refresh();
      },
    }),
  );
  const busy = save.isPending || clear.isPending;
  const error = save.error ?? clear.error ?? reviews.error;
  const noteValue = note ?? day?.review?.note ?? "";
  const classify = (completeness: DayCompletenessReview) => {
    clear.reset();
    save.mutate({
      memberId,
      date,
      completeness,
      note: noteValue.trim() || null,
    });
  };

  return (
    <Disclosure
      summary={
        day
          ? `Review day · ${COMPLETENESS_LABELS[day.effectiveCompleteness]}`
          : "Review day"
      }
      open={open}
      onOpenChange={setOpen}
      className="border-t border-border py-2 text-xs"
    >
      <div className="mt-2 grid gap-2">
        {reviews.isLoading ? <LoadingLine label="Loading day review…" /> : null}
        {error ? (
          <p role="alert" className="text-xs text-destructive">
            {getErrorMessage(error)}
          </p>
        ) : null}
        {reviews.error ? (
          <Button
            size="xs"
            variant="outline"
            className="justify-self-start"
            onClick={() => void reviews.refetch()}
          >
            Retry
          </Button>
        ) : null}
        {reviews.isSuccess ? (
          <>
            {day?.reviewReason ? (
              <p className="text-xs text-muted-foreground">
                {DAY_REVIEW_REASON_LABELS[day.reviewReason]}
              </p>
            ) : null}
            <Input
              aria-label="Day review note"
              placeholder="Optional note"
              value={noteValue}
              maxLength={500}
              disabled={busy}
              onChange={(event) => setNote(event.target.value)}
            />
            <div className="flex flex-wrap gap-1.5">
              {dayCompletenessReviewSchema.options.map((choice) => (
                <Button
                  key={choice}
                  type="button"
                  size="xs"
                  variant={
                    day?.review?.completeness === choice
                      ? "secondary"
                      : "outline"
                  }
                  aria-pressed={day?.review?.completeness === choice}
                  disabled={busy}
                  onClick={() => classify(choice)}
                >
                  {REVIEW_CHOICE_LABELS[choice]}
                </Button>
              ))}
              {day?.review ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={busy}
                  onClick={() => {
                    save.reset();
                    clear.mutate({ memberId, date });
                  }}
                >
                  Revert review
                </Button>
              ) : null}
            </div>
          </>
        ) : null}
      </div>
    </Disclosure>
  );
}
