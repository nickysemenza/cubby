import { PlusIcon } from "@phosphor-icons/react/dist/csr/Plus";
import { cn } from "cn";
import pluralize from "pluralize";
import { type ReactNode, useEffect, useRef } from "react";
import { type Control, type FieldValues, useFieldArray } from "react-hook-form";

import { RemoveButton } from "~/ui/forms/remove-button";
import { Button } from "~/ui/primitives/button";
import { Section } from "~/ui/surfaces/section";

/**
 * Generic array field manager for react-hook-form.
 *
 * Note on typing: This component uses `as unknown` casts for react-hook-form interop.
 * react-hook-form's useFieldArray expects ArrayPath<TFieldValues> which requires
 * compile-time verification that `name` maps to an array field. Since this is a
 * generic reusable component, we can't enforce that constraint at the type level
 * without losing flexibility. The runtime behavior is correct - consumers are
 * responsible for passing valid array field names.
 */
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
  children: (
    item: T,
    index: number,
    remove: (index: number) => void,
  ) => ReactNode;
  className?: string;
  titleClassName?: string;
  itemClassName?: string;
  showRemoveButton?: boolean;
  /** Overrides the remove button's whole label stem ("Remove step"). */
  removeButtonLabel?: string;
  /** Singular noun for one row ("step"), used in the remove label. */
  itemLabel?: string;
  maxItems?: number;
  /**
   * Tabular mode: one header row of the given column labels above the
   * visually unlabeled row controls (`children` retains associated, visually
   * hidden field labels and owns each row's actual
   * fields), and the title + "+ Add" button move into `Section`'s own
   * header slot instead of this component's plain title row. `className`
   * on a column aligns its header label with the matching row control's own
   * width class; omit it to fall back to `flex-1`, matching a row control
   * with no explicit width of its own.
   */
  columns?: readonly { label: string; className?: string }[];
}

/** 28px, no dashed border — the shared "+ Add" affordance for every array
 * field, tabular or not (DESIGN.md: ghost buttons are quiet at rest). */
function AddRowButton({
  addButtonText,
  onClick,
  disabled,
}: {
  addButtonText: string;
  onClick: () => void;
  disabled: boolean;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      onClick={onClick}
      disabled={disabled}
    >
      <PlusIcon aria-hidden className="size-3.5" />
      {addButtonText}
    </Button>
  );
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
  className,
  titleClassName,
  itemClassName,
  showRemoveButton = true,
  removeButtonLabel,
  itemLabel,
  maxItems,
  columns,
}: ArrayFieldManagerProps<T, TFieldValues>) => {
  const rowsRef = useRef<HTMLDivElement>(null);
  const addButtonRef = useRef<HTMLDivElement>(null);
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
    if (maxItems && fields.length >= maxItems) return;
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
      rowElements?.[count - 1]?.querySelector<HTMLElement>(focusable)?.focus();
      return;
    }
    const row =
      count > 0 ? rowElements?.[Math.min(pending.index, count - 1)] : null;
    const target =
      row?.querySelector<HTMLElement>("[data-array-remove]") ??
      addButtonRef.current?.querySelector<HTMLElement>("button");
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
    return children(field as T, index, handleRemove);
  };

  const canAdd = !maxItems || fields.length < maxItems;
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
          {showRemoveButton && (
            <RemoveButton
              type="button"
              size="icon-sm"
              data-array-remove=""
              aria-label={removeLabel(index)}
              onClick={() => handleRemove(index)}
            />
          )}
        </div>
      ))}
    </div>
  );

  if (columns) {
    return (
      <Section
        className="mt-3!"
        headingAs="h4"
        title={title}
        actions={
          <div ref={addButtonRef} className="contents">
            <AddRowButton
              addButtonText={addButtonText}
              onClick={handleAdd}
              disabled={!canAdd}
            />
          </div>
        }
      >
        <div className={cn("space-y-2", className)}>
          {fields.length === 0 ? (
            emptyLabel
          ) : (
            <div className="flex flex-wrap gap-2 text-xs font-medium text-muted-foreground">
              {columns.map((column) => (
                <span
                  key={column.label}
                  className={column.className ?? "flex-1"}
                >
                  {column.label}
                </span>
              ))}
              {/* Reserves the trailing ✕ column's width so labels line up
                  with their row controls, not the remove button. */}
              {showRemoveButton && (
                <span className="w-7 shrink-0" aria-hidden />
              )}
            </div>
          )}
          {rows}
        </div>
      </Section>
    );
  }

  return (
    <div className={cn("space-y-2", className)}>
      <div className="flex items-center justify-between">
        <h3
          className={cn(
            "my-0 text-xs font-medium text-muted-foreground",
            titleClassName,
          )}
        >
          {title}
        </h3>
        <div ref={addButtonRef} className="contents">
          <AddRowButton
            addButtonText={addButtonText}
            onClick={handleAdd}
            disabled={!canAdd}
          />
        </div>
      </div>
      {fields.length === 0 && emptyLabel}
      {rows}
    </div>
  );
};
