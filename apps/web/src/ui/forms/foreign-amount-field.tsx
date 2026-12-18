import {
  currencyMinorDigits,
  sourceMajorToMinor,
  sourceMinorToMajor,
} from "@cubby/schemas/values/money";
import { useState } from "react";

import { NumberInput } from "~/ui/forms/number-input";

const CURRENCY_PREFIX: Record<string, string> = {
  EUR: "€",
  GBP: "£",
  JPY: "¥",
  KRW: "₩",
  CAD: "CA$",
  AUD: "A$",
  NZD: "NZ$",
  HKD: "HK$",
  SGD: "S$",
  MXN: "MX$",
};

export const COMMON_FOREIGN_CURRENCY_OPTIONS = [
  { value: "EUR", label: "EUR — Euro (€)" },
  { value: "JPY", label: "JPY — Japanese Yen (¥)" },
  { value: "GBP", label: "GBP — British Pound (£)" },
  { value: "CAD", label: "CAD — Canadian Dollar (CA$)" },
  { value: "CHF", label: "CHF — Swiss Franc" },
  { value: "AUD", label: "AUD — Australian Dollar (A$)" },
  { value: "MXN", label: "MXN — Mexican Peso (MX$)" },
  { value: "KRW", label: "KRW — South Korean Won (₩)" },
  { value: "SGD", label: "SGD — Singapore Dollar (S$)" },
  { value: "HKD", label: "HKD — Hong Kong Dollar (HK$)" },
  { value: "NZD", label: "NZD — New Zealand Dollar (NZ$)" },
  { value: "SEK", label: "SEK — Swedish Krona" },
  { value: "NOK", label: "NOK — Norwegian Krone" },
  { value: "DKK", label: "DKK — Danish Krone" },
  { value: "PLN", label: "PLN — Polish Zloty" },
  { value: "CZK", label: "CZK — Czech Koruna" },
  { value: "HUF", label: "HUF — Hungarian Forint" },
  { value: "ISK", label: "ISK — Icelandic Krona" },
  { value: "INR", label: "INR — Indian Rupee" },
  { value: "THB", label: "THB — Thai Baht" },
  { value: "CNY", label: "CNY — Chinese Yuan" },
  { value: "BRL", label: "BRL — Brazilian Real" },
  { value: "TRY", label: "TRY — Turkish Lira" },
  { value: "ZAR", label: "ZAR — South African Rand" },
  { value: "ILS", label: "ILS — Israeli Shekel" },
  { value: "IDR", label: "IDR — Indonesian Rupiah" },
  { value: "MYR", label: "MYR — Malaysian Ringgit" },
  { value: "PHP", label: "PHP — Philippine Peso" },
  { value: "RON", label: "RON — Romanian Leu" },
  { value: "BGN", label: "BGN — Bulgarian Lev" },
] as const;

/**
 * Major-unit numeric input backed by an integer minor-unit form value
 * (`sourceStatedTotalMinor` / `sourceCostMinor`). Displays `563.50` for EUR
 * (`56350`) and `37280` for JPY (`37280`).
 */
export function ForeignAmountInput({
  id,
  name,
  currency,
  minorValue,
  onMinorChange,
  onBlur,
  disabled,
  placeholder,
  ariaInvalid,
  ariaDescribedBy,
  "aria-label": ariaLabel,
  "aria-invalid": ariaInvalidAttr,
  "aria-describedby": ariaDescribedByAttr,
}: {
  id?: string;
  name?: string;
  currency: string | null | undefined;
  minorValue: number | null | undefined;
  onMinorChange: (nextMinor: number | null) => void;
  onBlur?: () => void;
  disabled?: boolean;
  placeholder?: string;
  /** Alias of `aria-invalid`; the standard attribute wins when both are set. */
  ariaInvalid?: boolean;
  /** Alias of `aria-describedby`; the standard attribute wins when both are set. */
  ariaDescribedBy?: string;
  "aria-label"?: string;
  "aria-invalid"?: boolean;
  "aria-describedby"?: string;
}) {
  const code = currency?.trim().toUpperCase() || null;
  const digits = code ? currencyMinorDigits(code) : 2;
  const step = digits === 0 ? 1 : digits === 3 ? 0.001 : 0.01;
  const prefix = code ? (CURRENCY_PREFIX[code] ?? code) : undefined;
  const majorFromProp =
    code && minorValue != null ? sourceMinorToMajor(minorValue, code) : null;

  const [draftMajor, setDraftMajor] = useState<number | null>(majorFromProp);
  // A new value from the owner replaces the draft during render.
  const [syncedMajor, setSyncedMajor] = useState(majorFromProp);
  if (!Object.is(syncedMajor, majorFromProp)) {
    setSyncedMajor(majorFromProp);
    setDraftMajor(majorFromProp);
  }

  return (
    <NumberInput
      id={id}
      name={name}
      startAdornment={prefix}
      value={draftMajor}
      disabled={disabled || !code}
      step={step}
      format={{
        minimumFractionDigits: digits,
        maximumFractionDigits: digits,
      }}
      placeholder={
        placeholder ??
        (!code
          ? "Select currency first"
          : digits === 0
            ? "0"
            : digits === 3
              ? "0.000"
              : "0.00")
      }
      onBlur={onBlur}
      onValueChange={(nextMajor) => {
        setDraftMajor(nextMajor);
        if (nextMajor == null || !code) {
          onMinorChange(null);
          return;
        }
        try {
          onMinorChange(sourceMajorToMinor(nextMajor, code));
        } catch {
          // SILENT: keep draft editable while the user types intermediate decimal precision.
        }
      }}
      aria-label={ariaLabel}
      aria-invalid={ariaInvalidAttr ?? ariaInvalid}
      aria-describedby={ariaDescribedByAttr ?? ariaDescribedBy}
    />
  );
}
