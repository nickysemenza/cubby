import { cn } from "cn";
import { useId } from "react";

import { draftNumber, numberDraft, NumberInput } from "~/ui/forms/number-input";
import { Input } from "~/ui/primitives/input";
import { Label } from "~/ui/primitives/label";

import { MEAL_MEASURE_ICONS } from "./meal-measurement";

export const DRAFT_MACROS = [
  { key: "kcal", label: "kcal" },
  { key: "protein", label: "Protein (g)" },
  { key: "carbs", label: "Carbs (g)" },
  { key: "fat", label: "Fat (g)" },
] as const;
export const MEAL_MACROS = [
  { ...DRAFT_MACROS[0], label: "Calories (kcal)" },
  ...DRAFT_MACROS.slice(1),
] as const;
export const QUICK_MACROS = [
  { ...DRAFT_MACROS[0], label: "Calories (kcal)", placeholder: "e.g. 520" },
  ...DRAFT_MACROS.slice(1),
  { key: "fiber", label: "Fiber (g)", placeholder: "Optional" },
] as const;

export type MacroKey = (typeof QUICK_MACROS)[number]["key"];

export function FoodNameField({
  label,
  value,
  onChange,
  placeholder,
  className,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  className?: string;
}) {
  const id = useId();
  return (
    <div className={cn("grid gap-2", className)}>
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
      />
    </div>
  );
}

/** One number field per macro; `led` puts its glyph first, so a quick entry scans by shape. */
export function ManualFoodMacroFields({
  values,
  onChange,
  fields,
  variant,
}: {
  values: Partial<Record<MacroKey, string>>;
  onChange: (patch: Partial<Record<MacroKey, string>>) => void;
  fields: readonly {
    key: MacroKey;
    label: string;
    placeholder?: string;
  }[];
  variant: "meal" | "quick" | "capture";
}) {
  const id = useId();
  const led = variant !== "capture";
  return fields.map(({ key, label, placeholder = led ? "0" : "—" }) => {
    const MacroIcon = MEAL_MEASURE_ICONS[key];
    const wide = variant === "quick" && key === "kcal";
    return (
      <div
        key={key}
        className={cn(
          wide && "col-span-2",
          "grid",
          led ? "gap-1.5" : "gap-1",
          wide && "sm:col-span-3",
        )}
      >
        <Label
          htmlFor={`${id}-${key}`}
          className={led ? "gap-1.5" : "text-2xs text-muted-foreground"}
        >
          {led ? (
            <MacroIcon
              className="size-3.5 shrink-0 text-muted-foreground"
              aria-hidden
            />
          ) : null}
          {label}
        </Label>
        {variant === "meal" ? (
          <Input
            id={`${id}-${key}`}
            className="min-h-11"
            type="number"
            inputMode="decimal"
            min={0}
            step="any"
            value={values[key] ?? ""}
            onChange={(event) => onChange({ [key]: event.target.value })}
          />
        ) : (
          <NumberInput
            id={`${id}-${key}`}
            size={led ? undefined : "sm"}
            min={0}
            step="any"
            placeholder={placeholder}
            inputClassName={wide ? "text-base" : undefined}
            value={draftNumber(values[key] ?? "")}
            onValueChange={(next) => onChange({ [key]: numberDraft(next) })}
          />
        )}
      </div>
    );
  });
}
