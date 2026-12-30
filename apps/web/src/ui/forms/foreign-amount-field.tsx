import {
  currencyMinorDigits,
  sourceMajorToMinor,
  sourceMinorToMajor,
} from "@cubby/schemas/values/money";
import {
  type RefCallback,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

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
  ref,
  currency,
  minorValue,
  onMinorChange,
  onDraftErrorChange,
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
  ref?: RefCallback<HTMLInputElement>;
  currency: string | null | undefined;
  minorValue: number | null | undefined;
  onMinorChange: (nextMinor: number | null) => void;
  /** For callers that submit outside a native form. */
  onDraftErrorChange?: (message: string | null) => void;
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

  const inputRef = useRef<HTMLInputElement>(null);
  const unparsedInput = useRef<Event | null>(null);
  const draftErrorId = useId();
  const [draftError, setDraftError] = useState<string | null>(null);
  const [owner, setOwner] = useState({ code, major: majorFromProp });

  if (owner.code !== code || !Object.is(owner.major, majorFromProp)) {
    setOwner({ code, major: majorFromProp });
    setDraftError(null);
  }

  const activeError = disabled || !code ? null : draftError;
  const errorListener = useRef(onDraftErrorChange);
  useLayoutEffect(() => {
    errorListener.current = onDraftErrorChange;
  }, [onDraftErrorChange]);
  useLayoutEffect(() => {
    inputRef.current?.setCustomValidity(activeError ?? "");
    errorListener.current?.(activeError);
  }, [activeError, code]);

  const describedBy =
    [ariaDescribedByAttr ?? ariaDescribedBy, activeError ? draftErrorId : null]
      .filter(Boolean)
      .join(" ") || undefined;

  return (
    <>
      <NumberInput
        key={code}
        ref={(input) => {
          inputRef.current = input;
          return ref?.(input);
        }}
        id={id}
        name={name}
        startAdornment={prefix}
        value={majorFromProp}
        disabled={disabled || !code}
        step={step}
        format={{
          minimumFractionDigits: digits,
          // Keep input precision through NumberField's rounding. The minor-unit
          // conversion below decides which amounts are valid.
          maximumFractionDigits: 20,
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
        onChangeCapture={(event) => {
          // NumberField keeps partial text (such as a sign on its own) without
          // emitting a value change. Check after its synchronous input handler.
          const input = event.currentTarget;
          const text = input.value;
          const change = event.nativeEvent;
          unparsedInput.current = change;
          queueMicrotask(() => {
            if (unparsedInput.current !== change) return;
            unparsedInput.current = null;
            if (
              inputRef.current === input &&
              input.value === text &&
              text.trim()
            ) {
              setDraftError("Enter a complete amount.");
            }
          });
        }}
        onValueChange={(nextMajor, details) => {
          unparsedInput.current = null;
          if (details.reason === "input-blur" && draftError) {
            // Formatting on blur can round the invalid draft to a new amount.
            // Keep the text and wait for an explicit correction.
            details.cancel();
            return;
          }
          let nextMinor = null;
          try {
            if (nextMajor != null && code) {
              nextMinor = sourceMajorToMinor(nextMajor, code);
            }
          } catch (error) {
            details.cancel();
            setDraftError(
              error instanceof RangeError
                ? error.message
                : "Enter a valid amount.",
            );
            return;
          }
          setDraftError(null);
          onMinorChange(nextMinor);
        }}
        aria-label={ariaLabel}
        aria-invalid={activeError ? true : (ariaInvalidAttr ?? ariaInvalid)}
        aria-describedby={describedBy}
      />
      {activeError ? (
        <p id={draftErrorId} role="alert" className="text-xs text-destructive">
          {activeError}
        </p>
      ) : null}
    </>
  );
}
