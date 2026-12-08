import { NumberField } from "@base-ui/react/number-field";
import { MinusIcon } from "@phosphor-icons/react/dist/csr/Minus";
import { PlusIcon } from "@phosphor-icons/react/dist/csr/Plus";
import { cn } from "cn";
import type * as React from "react";

import { inputFrameClassName } from "./input-frame";

type Props = Omit<
  React.ComponentProps<typeof NumberField.Input>,
  "value" | "onChange" | "size" | "min" | "max" | "step"
> & {
  /** Display format; a year or an identifier passes `{ useGrouping: false }`. */
  format?: Intl.NumberFormatOptions;
  value: number | null;
  onValueChange: (value: number | null) => void;
  onValueCommitted?: (value: number | null) => void;
  min?: number;
  max?: number;
  step?: number | "any";
  size?: "default" | "sm";
  stepButtons?: boolean;
  /** A currency symbol or unit drawn inside the frame, before the digits. */
  startAdornment?: React.ReactNode;
};

export function NumberInput({
  value,
  onValueChange,
  onValueCommitted,
  min,
  max,
  step,
  size = "default",
  stepButtons = false,
  className,
  disabled,
  required,
  name,
  id,
  inputMode = "decimal",
  format,
  startAdornment,
  ...props
}: Props) {
  // Steppers draw at the control height but reach the 44px floor on phones.
  const buttonClass =
    "flex shrink-0 items-center justify-center px-2 text-muted-foreground hover:text-foreground disabled:opacity-50 max-sm:min-w-11";
  return (
    <NumberField.Root
      className={className}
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
          "flex h-(--input-height) w-full min-w-0 has-disabled:opacity-60",
          size === "sm" && "h-(--control-height-sm)",
        )}
      >
        {stepButtons && (
          <NumberField.Decrement aria-label="Decrease" className={buttonClass}>
            <MinusIcon aria-hidden className="size-4" />
          </NumberField.Decrement>
        )}
        {startAdornment != null && (
          <span className="flex shrink-0 items-center ps-2.5 font-mono text-xs text-muted-foreground select-none">
            {startAdornment}
          </span>
        )}
        <NumberField.Input
          {...props}
          data-slot="input"
          disabled={disabled}
          inputMode={inputMode}
          className={cn(
            "w-full min-w-0 bg-transparent px-2.5 py-1 font-mono text-sm tabular-nums outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed max-sm:text-lg",
            startAdornment != null && "ps-1.5",
          )}
        />
        {stepButtons && (
          <NumberField.Increment aria-label="Increase" className={buttonClass}>
            <PlusIcon aria-hidden className="size-4" />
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
