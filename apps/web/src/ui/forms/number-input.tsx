import { NumberField } from "@base-ui/react/number-field";
import { cn } from "cn";
import type * as React from "react";

import { AddIcon } from "~/ui/icons/add.gen";
import { DecrementIcon } from "~/ui/icons/decrement.gen";

import { inputFrameClassName } from "./input-frame";

type Props = Omit<
  React.ComponentProps<typeof NumberField.Input>,
  "value" | "onChange" | "size" | "min" | "max" | "step"
> & {
  /** Display format; a year or an identifier passes `{ useGrouping: false }`. */
  format?: Intl.NumberFormatOptions;
  value: number | null;
  onValueChange: NonNullable<NumberField.Root.Props["onValueChange"]>;
  onValueCommitted?: (value: number | null) => void;
  min?: number;
  max?: number;
  step?: number | "any";
  size?: "default" | "sm" | "xs";
  /** Text alignment inside the input; `"right"` keeps compact numeric tables aligned. */
  align?: "left" | "right";
  stepButtons?: boolean;
  /** A currency symbol or unit drawn inside the frame, before the digits. */
  startAdornment?: React.ReactNode;
  /** A unit or suffix drawn inside the frame, after the digits (e.g. "×" or "g"). */
  endAdornment?: React.ReactNode;
  /** Optional class override for the inner `<input>` element. */
  inputClassName?: string;
};

const ROOT_HEIGHT_CLASS: Record<NonNullable<Props["size"]>, string> = {
  default: "h-(--input-height)",
  sm: "h-(--control-height-sm)",
  xs: "h-7",
};

export function NumberInput({
  value,
  onValueChange,
  onValueCommitted,
  min,
  max,
  step,
  size = "default",
  align = "left",
  stepButtons = false,
  className,
  inputClassName,
  disabled,
  required,
  name,
  id,
  inputMode = "decimal",
  format,
  startAdornment,
  endAdornment,
  ...props
}: Props) {
  const isXs = size === "xs";
  // Steppers draw at the control height but reach the 44px floor on phones
  // for non-compact inputs.
  const buttonClass = cn(
    "flex h-full shrink-0 items-center justify-center text-muted-foreground hover:text-foreground disabled:opacity-50 pointer-coarse:min-w-11",
    isXs ? "px-1.5" : "px-2 max-sm:min-w-11",
  );
  const iconClass = isXs ? "size-3" : "size-4";
  return (
    <NumberField.Root
      className={cn(
        ROOT_HEIGHT_CLASS[size],
        "pointer-coarse:min-h-11",
        className,
      )}
      value={value}
      onValueChange={onValueChange}
      onValueCommitted={onValueCommitted}
      min={min}
      max={max}
      step={step}
      format={format}
      disabled={disabled}
      required={required}
      name={name}
      id={id}
    >
      <NumberField.Group
        data-composite-input=""
        className={cn(
          inputFrameClassName,
          "flex h-full w-full min-w-0 items-center has-disabled:opacity-60",
        )}
      >
        {stepButtons && (
          <NumberField.Decrement aria-label="Decrease" className={buttonClass}>
            <DecrementIcon aria-hidden className={iconClass} />
          </NumberField.Decrement>
        )}
        {startAdornment != null && (
          <span
            className={cn(
              "flex shrink-0 items-center font-mono text-muted-foreground select-none",
              isXs ? "ps-1.5 text-2xs" : "ps-2.5 text-xs",
            )}
          >
            {startAdornment}
          </span>
        )}
        <NumberField.Input
          {...props}
          data-slot="input"
          disabled={disabled}
          inputMode={inputMode}
          className={cn(
            "h-full w-full min-w-0 bg-transparent font-mono tabular-nums outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed",
            isXs ? "px-1.5 py-0 text-xs" : "px-2.5 py-1 text-sm max-sm:text-lg",
            align === "right" && "text-right",
            startAdornment != null && (isXs ? "ps-1" : "ps-1.5"),
            endAdornment != null && (isXs ? "pe-1" : "pe-1.5"),
            inputClassName,
          )}
        />
        {endAdornment != null && (
          <span
            className={cn(
              "flex shrink-0 items-center font-mono text-muted-foreground select-none",
              isXs ? "pe-1.5 text-2xs" : "pe-2.5 text-xs",
            )}
          >
            {endAdornment}
          </span>
        )}
        {stepButtons && (
          <NumberField.Increment aria-label="Increase" className={buttonClass}>
            <AddIcon aria-hidden className={iconClass} />
          </NumberField.Increment>
        )}
      </NumberField.Group>
    </NumberField.Root>
  );
}

/** A text draft as NumberInput's value: blank or unparsable is `null`. */
export function draftNumber(draft: string): number | null {
  if (draft.trim() === "") return null;
  const value = Number(draft);
  return Number.isFinite(value) ? value : null;
}

/** NumberInput's value as a text draft, for forms that validate strings. */
export function numberDraft(value: number | null): string {
  return value === null ? "" : String(value);
}
