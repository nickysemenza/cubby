import { ledgerAttributions } from "@cubby/schemas/ledger-party";
import { useDebouncedValue } from "@tanstack/react-pacer";
import { useQuery } from "@tanstack/react-query";
import { isEqual } from "es-toolkit";
import { useEffect, useId, useRef, useState } from "react";
import {
  Controller,
  type FieldValues,
  type UseFormReturn,
  useWatch,
} from "react-hook-form";
import { z } from "zod";

import { Picker } from "~/entity/picker/picker";
import { useEntityListSource } from "~/entity/picker/with-search-hook";
import { expense } from "~/integrations/tanstack-query/generated/domains/expense.gen";
import { NumberInput } from "~/ui/forms/number-input";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";

type LedgerAttributionRow = ReturnType<typeof ledgerAttributions.parse>[number];

/**
 * One share's party picker + weight + remove — extracted so
 * `useEntityListSource` (a hook) is called once per row's own component
 * instance rather than inside the parent's `rows.map`.
 */
function LedgerAttributionRowFields({
  row,
  index,
  rows,
  label,
  onChangeRows,
  disabled,
}: {
  row: LedgerAttributionRow;
  index: number;
  rows: readonly LedgerAttributionRow[];
  label: string;
  onChangeRows: (rows: LedgerAttributionRow[]) => void;
  disabled?: boolean;
}) {
  const { dialog, items, onSearchChange, isLoading, onOpenChange, ...paging } =
    useEntityListSource("ledgerParty");
  const [weightHint, setWeightHint] = useState<string | null>(null);
  const pickedPartyIds = new Set<string>(
    rows
      .filter((_, at) => at !== index)
      .map((other) => other.partyId)
      .filter((id) => id !== null),
  );
  const availableItems = items.filter((item) => !pickedPartyIds.has(item.id));
  const partyName = row.partyId
    ? (items.find((item) => item.id === row.partyId)?.name ?? row.partyId)
    : null;
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-2">
        {dialog}
        <Picker
          entity="ledgerParty"
          label={`${label} party`}
          disabled={disabled}
          placeholder="Unattributed share"
          items={availableItems}
          {...paging}
          onSearchChange={onSearchChange}
          isLoading={isLoading}
          onOpenChange={onOpenChange}
          value={
            row.partyId
              ? (items.find((item) => item.id === row.partyId) ?? {
                  id: row.partyId,
                  name: row.partyId,
                })
              : null
          }
          setValue={(item) => {
            if (
              rows.some(
                (other, at) =>
                  at !== index && other.partyId === (item?.id ?? null),
              )
            )
              return;
            onChangeRows(
              rows.map((other, at) =>
                at === index ? { ...other, partyId: item?.id ?? null } : other,
              ),
            );
          }}
        />
        <NumberInput
          className="w-20"
          min={1}
          step={1}
          aria-label={`${label} relative weight`}
          disabled={disabled}
          value={row.weight}
          onValueChange={(weight) => {
            if (weight != null && Number.isSafeInteger(weight) && weight > 0) {
              setWeightHint(null);
              onChangeRows(
                rows.map((other, at) =>
                  at === index ? { ...other, weight } : other,
                ),
              );
            } else {
              setWeightHint("Weight must be a whole number of at least 1.");
            }
          }}
        />
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={disabled}
          aria-label={`Remove ${partyName ?? "unattributed share"}`}
          onClick={() => onChangeRows(rows.filter((_, at) => at !== index))}
        >
          Remove
        </Button>
      </div>
      {weightHint ? (
        <p role="alert" className="text-xs text-destructive">
          {weightHint}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Create-mode expense prefill: fills this role from the last attributed charge
 * with the same vendor. It only writes while the field is empty or still holds
 * the value this hook last wrote, so anything the user entered is never
 * overwritten and changing the vendor re-prefills an untouched field.
 */
function useVendorAttributionPrefill(
  form: UseFormReturn<FieldValues>,
  name: string,
  enabled: boolean,
) {
  const vendor: unknown = useWatch({ control: form.control, name: "vendor" });
  // The vendor field is typed into, so wait for it to settle before querying.
  const currentVendor = z.string().catch("").parse(vendor).trim();
  const [vendorName] = useDebouncedValue(currentVendor, { wait: 400 });
  const { data } = useQuery({
    ...expense.vendorAttributionDefaults.queryOptions({ vendor: vendorName }),
    enabled: enabled && vendorName.length > 0,
  });
  const edited = useRef(false);
  const lastWritten = useRef<
    { vendor: string; rows: LedgerAttributionRow[] } | undefined
  >(undefined);
  useEffect(() => {
    if (!enabled || edited.current) return;
    const current: unknown = form.getValues(name);
    const prior = lastWritten.current;
    const matchesPrior = prior && isEqual(current, prior.rows);
    if (Array.isArray(current) && current.length > 0 && !matchesPrior) return;

    // A submit during the debounce must not carry the previous vendor's shares.
    if (matchesPrior && prior.vendor !== currentVendor) {
      lastWritten.current = undefined;
      form.setValue(name, [], { shouldDirty: true });
    }
    if (currentVendor !== vendorName || !vendorName) return;
    const suggested = name === "funders" ? data?.funders : data?.beneficiaries;
    if (!suggested?.length || isEqual(current, suggested)) return;
    lastWritten.current = { vendor: vendorName, rows: suggested };
    form.setValue(name, suggested, { shouldDirty: true });
  }, [currentVendor, data, enabled, form, name, vendorName]);
  return edited;
}

/** Weights are relative shares; an explicit null party preserves an unattributed share. */
export function LedgerAttributionsField({
  form,
  name,
  label,
  prefillFromVendor = false,
}: {
  form: UseFormReturn<FieldValues>;
  name: string;
  label: string;
  /** Expense create only: default from the last set used with the form's `vendor`. */
  prefillFromVendor?: boolean;
}) {
  const edited = useVendorAttributionPrefill(form, name, prefillFromVendor);
  const errorId = useId();
  return (
    <Controller
      control={form.control}
      name={name}
      render={({ field, fieldState }) => {
        const rows = ledgerAttributions.parse(field.value ?? []);
        const errorMessage = fieldState.error?.message;
        return (
          <>
            <LedgerAttributionsEditor
              rows={rows}
              label={label}
              describedBy={errorMessage ? errorId : undefined}
              onChangeRows={(next) => {
                edited.current = true;
                field.onChange(next);
              }}
              disabled={field.disabled}
            />
            {errorMessage ? (
              <p id={errorId} role="alert" className="text-xs text-destructive">
                {errorMessage}
              </p>
            ) : null}
          </>
        );
      }}
    />
  );
}

/** The same relative-share editor serves generic forms and reviewed aggregate booking. */
function LedgerAttributionsEditor({
  rows,
  label,
  describedBy,
  onChangeRows,
  disabled,
}: {
  rows: readonly LedgerAttributionRow[];
  label: string;
  describedBy?: string;
  onChangeRows: (rows: LedgerAttributionRow[]) => void;
  disabled?: boolean;
}) {
  return (
    <fieldset aria-describedby={describedBy} className="space-y-2">
      <legend className="text-sm font-medium">{label}</legend>
      {rows.map((row, index) => (
        <LedgerAttributionRowFields
          key={row.partyId ?? "unattributed"}
          row={row}
          index={index}
          rows={rows}
          label={label}
          onChangeRows={onChangeRows}
          disabled={disabled}
        />
      ))}
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={disabled || rows.some((row) => row.partyId === null)}
        onClick={() => onChangeRows([...rows, { partyId: null, weight: 1 }])}
      >
        Add share
      </Button>
      <Description size="xs">
        Weights specify relative shares. Beneficiaries and funders are
        independent.
      </Description>
    </fieldset>
  );
}

/** Review drafts keep omitted defaults distinct from an explicit empty or unknown share. */
export function ReviewedBeneficiariesField({
  value,
  onChange,
  disabled,
}: {
  value: LedgerAttributionRow[] | undefined;
  onChange: (value: LedgerAttributionRow[] | undefined) => void;
  disabled?: boolean;
}) {
  return (
    <>
      <LedgerAttributionsEditor
        label="Beneficiaries for a new Expense"
        rows={value ?? []}
        disabled={disabled}
        onChangeRows={onChange}
      />
      {value !== undefined ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={disabled}
          onClick={() => onChange(undefined)}
        >
          Use default beneficiaries
        </Button>
      ) : null}
    </>
  );
}
