import {
  dataCheck,
  dataExceptionReasonLabel,
  setDataExceptionInput,
} from "@cubby/schemas/data-quality";
import type { FieldExplanationOutput } from "@cubby/schemas/field-explanation";
import { SHARED_COPY } from "@cubby/schemas/values/shared-copy";
import { lazy, Suspense, useId, useMemo, useState } from "react";

import { useInspectorDraft } from "~/entity/fields/explanation/inspector-draft";
import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import { dataQuality } from "~/integrations/tanstack-query/generated/domains/dataQuality.gen";
import { formatInstant } from "~/lib/date-format";
import { FormFieldGroup } from "~/ui/forms/form-field-group";
import { Picker } from "~/ui/forms/picker";
import type { PickerOption } from "~/ui/forms/picker-option";
import { Button } from "~/ui/primitives/button";
import { Input } from "~/ui/primitives/input";

const MarkdownText = lazy(() =>
  import("~/entity/prose/markdown").then((module) => ({
    default: module.MarkdownText,
  })),
);

type ExplainedCheck = NonNullable<
  FieldExplanationOutput["qualityBreakdown"]
>["checks"][number];

/**
 * Evidence-bound accept/clear for one explained check. The reason list comes
 * from the server per check, so a check that forbids exceptions has an empty
 * list and no action; operational Problems and aggregate rules never reach
 * here because they are not breakdown checks.
 */
export function ExceptionControls({
  entityId,
  check,
  counts,
}: {
  counts?: NonNullable<FieldExplanationOutput["qualityBreakdown"]>;
  entityId: string;
  check: ExplainedCheck;
}) {
  const fieldId = useId();
  const [accepting, setAccepting] = useState(false);
  useInspectorDraft(accepting);
  const [reason, setReason] = useState(check.exceptionReasons[0]?.reason);
  const [note, setNote] = useState("");
  const reasonOptions = useMemo<PickerOption[]>(
    () =>
      check.exceptionReasons.map((option) => ({
        value: option.reason,
        label: option.label,
      })),
    [check.exceptionReasons],
  );
  const set = useActionMutation({
    mutationFn: dataQuality.setException.mutationOptions,
    success: "Exception recorded",
    onSuccess: () => setAccepting(false),
  });
  const clear = useActionMutation({
    mutationFn: dataQuality.clearException.mutationOptions,
    success: "Exception cleared",
  });
  // Only exceptions-enabled entities parse; any other record has no action.
  const parsedTarget = setDataExceptionInput.shape.entityId.safeParse(entityId);
  const parsedCheck = dataCheck.safeParse(check.check);
  if (!parsedTarget.success || !parsedCheck.success) return null;
  const target = parsedTarget.data;
  const checkId = parsedCheck.data;

  if (check.exception) {
    return (
      <div
        data-ledger-expanded
        className="flex basis-full flex-wrap items-baseline gap-x-2 gap-y-1 text-xs text-muted-foreground"
      >
        <div className="min-w-0 flex-1 basis-40 leading-5">
          {check.exception.state === "stale"
            ? "Evidence changed since this exception was recorded: "
            : "Recorded as "}
          {dataExceptionReasonLabel[check.exception.reason]}
          {check.exception.recordedAt && (
            <span>
              {" "}
              · {formatInstant(check.exception.recordedAt, "timestampExact")}
            </span>
          )}
          <Suspense fallback={check.exception.note}>
            <MarkdownText className="text-xs">
              {check.exception.note}
            </MarkdownText>
          </Suspense>
        </div>
        <Button
          size="xs"
          variant="outline"
          disabled={clear.isPending}
          onClick={() => clear.mutate({ entityId: target, check: checkId })}
        >
          {check.state === "excepted"
            ? SHARED_COPY.qualityException.reopenCheck
            : SHARED_COPY.qualityException.clear}
        </Button>
      </div>
    );
  }
  if (check.state !== "gap" || check.exceptionReasons.length === 0 || !reason) {
    return null;
  }
  if (!accepting) {
    return (
      <Button size="xs" variant="ghost" onClick={() => setAccepting(true)}>
        {SHARED_COPY.qualityException.exempt}
      </Button>
    );
  }
  return (
    <form
      className="grid w-full basis-full gap-2 border-t border-border pt-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (!note.trim()) return;
        set.mutate({
          entityId: target,
          check: checkId,
          reason,
          note: note.trim(),
        });
      }}
    >
      {counts &&
        (check.scoreAfterExemption !== undefined ||
          (check.weight > 0 && counts.missing > 0)) && (
          <p className="text-xs">
            {check.scoreAfterExemption === null ||
            (check.scoreAfterExemption === undefined &&
              counts.passed + counts.missing === 1)
              ? "All checks would be exempt. No score would be shown."
              : check.scoreAfterExemption !== undefined
                ? `After exemption · ${check.scoreAfterExemption}/100.`
                : `After exemption · ${counts.passed} of ${counts.passed + counts.missing - 1}.`}{" "}
            Applies only to this check on this record.
          </p>
        )}
      <div className="grid gap-1 text-xs">
        <label htmlFor={`${fieldId}-reason`}>
          {SHARED_COPY.qualityException.reason}
        </label>
        <Picker
          mode="choose"
          label={SHARED_COPY.qualityException.reason}
          inputId={`${fieldId}-reason`}
          options={reasonOptions}
          value={reason}
          onValueChange={(value) => {
            const next = check.exceptionReasons.find(
              (option) => option.reason === value,
            );
            if (next) setReason(next.reason);
          }}
        />
      </div>
      <FormFieldGroup
        label={SHARED_COPY.qualityException.note}
        required
        description="Required to accept this exception."
      >
        {({ controlId, describedBy }) => (
          <Input
            id={controlId}
            aria-describedby={describedBy}
            aria-required="true"
            value={note}
            required
            placeholder={SHARED_COPY.qualityException.notePlaceholder}
            onChange={(event) => setNote(event.target.value)}
          />
        )}
      </FormFieldGroup>
      <div className="flex flex-wrap gap-2">
        <Button
          size="xs"
          type="submit"
          disabled={set.isPending || !note.trim()}
        >
          {SHARED_COPY.qualityException.accept}
        </Button>
        <Button
          size="xs"
          type="button"
          variant="ghost"
          onClick={() => setAccepting(false)}
        >
          Cancel
        </Button>
      </div>
    </form>
  );
}
