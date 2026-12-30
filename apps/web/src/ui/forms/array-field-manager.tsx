import { cn } from "cn";
import pluralize from "pluralize";
import { type ReactNode, useEffect, useRef } from "react";
import { type Control, type FieldValues, useFieldArray } from "react-hook-form";

import { RemoveButton } from "~/ui/forms/remove-button";
import { AddIcon } from "~/ui/icons/add.gen";
import { Button } from "~/ui/primitives/button";

/** Generic array field manager for react-hook-form. */
interface ArrayFieldManagerProps<
  T,
  TFieldValues extends FieldValues = FieldValues,
> {
  form: {
    control: Control<TFieldValues>;
  };
  name: string;
  title: string;
  addButtonText: string;
  emptyValue: T;
  children: (item: T, index: number) => ReactNode;
  itemClassName?: string;
  /** Overrides the remove button's whole label stem ("Remove step"). */
  removeButtonLabel?: string;
  /** Singular noun for one row ("step"), used in the remove label. */
  itemLabel?: string;
}

export const ArrayFieldManager = <
  T,
  TFieldValues extends FieldValues = FieldValues,
>({
  form,
  name,
  title,
  addButtonText,
  emptyValue,
  children,
  itemClassName,
  removeButtonLabel,
  itemLabel,
}: ArrayFieldManagerProps<T, TFieldValues>) => {
  const rowsRef = useRef<HTMLDivElement>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  // Where focus lands after the row list re-renders: the new row, or the row
  // that slid into a removed row's place.
  const pendingFocus = useRef<
    { kind: "added" } | { kind: "removed"; index: number } | null
  >(null);
  const { fields, append, remove } = useFieldArray({
    control: form.control,
    // SAFETY: each caller supplies the name of an array field in its
    // TFieldValues; the reusable component keeps that path open because form
    // schemas vary.
    name: name as Parameters<typeof useFieldArray<TFieldValues>>["0"]["name"],
  });

  const handleAdd = () => {
    pendingFocus.current = { kind: "added" };
    // SAFETY: emptyValue is the exact element contract for the caller's named
    // array field, even though the generic field path is intentionally open.
    append(emptyValue as Parameters<typeof append>[0], { shouldFocus: false });
  };

  const handleRemove = (index: number) => {
    pendingFocus.current = { kind: "removed", index };
    remove(index);
  };

  useEffect(() => {
    const pending = pendingFocus.current;
    if (!pending) return;
    pendingFocus.current = null;
    const rowElements = rowsRef.current?.querySelectorAll<HTMLElement>(
      ":scope > [data-array-row]",
    );
    const count = rowElements?.length ?? 0;
    const focusable =
      'input:not([type="hidden"]), textarea, select, button, [role="combobox"], [tabindex]:not([tabindex="-1"])';
    if (pending.kind === "added") {
      const candidates =
        rowElements?.[count - 1]?.querySelectorAll<HTMLElement>(focusable) ??
        [];
      const target = Array.from(candidates).find(
        (control) =>
          !control.matches(':disabled, [aria-disabled="true"]') &&
          !control.closest('[hidden], [inert], [aria-hidden="true"]') &&
          control.getClientRects().length > 0 &&
          getComputedStyle(control).visibility === "visible",
      );
      (target ?? addButtonRef.current)?.focus();
      return;
    }
    const row =
      count > 0 ? rowElements?.[Math.min(pending.index, count - 1)] : null;
    const target =
      row?.querySelector<HTMLElement>("[data-array-remove]") ??
      addButtonRef.current;
    target?.focus();
  }, [fields.length]);

  // A real singular ("Categories" → "category"), never a chopped plural; a
  // title that is not a plural noun falls back to "item".
  const singular = pluralize.isPlural(title)
    ? pluralize.singular(title).toLowerCase()
    : null;
  const removeLabel = (index: number) =>
    removeButtonLabel
      ? `${removeButtonLabel} ${index + 1}`
      : `Remove ${itemLabel?.toLowerCase() ?? singular ?? "item"} ${index + 1}`;

  const renderField = (field: (typeof fields)[number], index: number) => {
    // SAFETY: useFieldArray fields preserve the caller-declared row shape and
    // only add its bookkeeping id.
    return children(field as T, index);
  };

  const emptyLabel = (
    <div className="text-sm text-muted-foreground italic">
      No {title.toLowerCase()} added yet
    </div>
  );

  // Ledger rows: dashed rules between entries instead of boxed cards.
  const rows = (
    <div ref={rowsRef} className="divide-y divide-dashed divide-border">
      {fields.map((field, index) => (
        <div
          key={field.id}
          data-array-row=""
          className={cn("flex items-start gap-2 py-2", itemClassName)}
        >
          {/* The fields take the row; the remove button never wraps under them. */}
          <div className="flex min-w-0 flex-1 flex-wrap items-end gap-2">
            {renderField(field, index)}
          </div>
          <RemoveButton
            type="button"
            size="icon-sm"
            data-array-remove=""
            aria-label={removeLabel(index)}
            onClick={() => handleRemove(index)}
          />
        </div>
      ))}
    </div>
  );

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <h3 className="my-0 text-xs font-medium text-muted-foreground">
          {title}
        </h3>
        <Button
          ref={addButtonRef}
          type="button"
          variant="ghost"
          size="sm"
          onClick={handleAdd}
        >
          <AddIcon aria-hidden className="size-3.5" />
          {addButtonText}
        </Button>
      </div>
      {fields.length === 0 && emptyLabel}
      {rows}
    </div>
  );
};
