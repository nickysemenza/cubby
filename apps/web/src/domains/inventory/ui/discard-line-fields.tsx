import type {
  FieldPathByValue,
  FieldValues,
  UseFormReturn,
} from "react-hook-form";

import { PlainDateField, UnifiedTextField } from "~/ui/forms/form-utils";

export interface DiscardLineFieldValues extends FieldValues {
  date: string | null;
  reason: string;
}

export function DiscardLineFields<TFieldValues extends DiscardLineFieldValues>({
  form,
}: {
  form: UseFormReturn<TFieldValues>;
}) {
  // SAFETY: `TFieldValues extends DiscardLineFieldValues` guarantees `date`
  // is a `string | null` path; the generic form helpers can't see that from
  // a type parameter, only from a concrete one.
  const dateName = "date" as FieldPathByValue<
    TFieldValues,
    string | null | undefined
  >;
  // SAFETY: same relationship as `dateName` above — `reason` is a `string`
  // path on `DiscardLineFieldValues`.
  const reasonName = "reason" as FieldPathByValue<
    TFieldValues,
    string | null | undefined
  >;
  return (
    <>
      <PlainDateField
        form={form}
        name={dateName}
        label="Date"
        clearLabel="Date unknown"
        namedClear
      />
      <UnifiedTextField
        form={form}
        name={reasonName}
        label="Reason"
        placeholder="Broke, worn out, given away…"
      />
    </>
  );
}
