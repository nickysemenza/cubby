import {
  activeSizeScaleChip,
  applySizeScaleChip,
  SIZE_SCALE_CHIPS,
} from "@cubby/schemas/size";
import { cn } from "cn";
import { useWatch } from "react-hook-form";

import type { SpecializedIntentRendererProps } from "~/entity/editing/entity-primitive-fields";
import { UnifiedTextField } from "~/ui/forms/form-utils";
import { Button } from "~/ui/primitives/button";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

/**
 * Quiet Tag chip for a Product's stored size label (e.g. `IT 38`, `US 7.5`, `M`,
 * or compound tags like `DE 34 / FR 36 / IT 38 / US 2 / UK 6`).
 */
export function SizeLabel({
  value,
  size = "md",
  className,
}: {
  value: string;
  size?: "sm" | "md";
  className?: string;
}) {
  return (
    <span
      data-slot="size-label"
      className={cn(
        "inline-flex max-w-full items-center rounded-chip border border-hairline-soft bg-well font-mono font-medium break-words whitespace-normal text-foreground-strong tabular-nums",
        size === "sm"
          ? "px-1.5 py-0.5 text-2xs leading-tight"
          : "px-2 py-0.5 text-xs leading-tight",
        className,
      )}
    >
      {value}
    </span>
  );
}

/** Six one-tap leading scale chips that prefix/swap/toggle without losing widths or fractions. */
export function SizeScaleChips({
  value,
  onChange,
  disabled = false,
}: {
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
}) {
  const active = activeSizeScaleChip(value);
  return (
    <Row as="fieldset" align="center" wrap gap="xs">
      <legend className="sr-only">Size scale prefix</legend>
      {SIZE_SCALE_CHIPS.map((scale) => {
        const pressed = active === scale;
        return (
          <Button
            key={scale}
            type="button"
            variant="outline"
            size="xs"
            mobileSize="touch"
            disabled={disabled}
            aria-pressed={pressed}
            onClick={() => onChange(applySizeScaleChip(value, scale))}
            className={cn(
              "font-mono tabular-nums",
              pressed &&
                "border-link/40 bg-link-surface font-medium text-link hover:border-link/60 hover:bg-link-surface hover:text-link",
            )}
          >
            {scale}
          </Button>
        );
      })}
    </Row>
  );
}

/** `product.size`: plain label input paired with six one-tap leading scale chips. */
export function ProductSizeField({
  form,
  field,
}: SpecializedIntentRendererProps) {
  const raw = useWatch({ control: form.control, name: field.key });
  const current = typeof raw === "string" ? raw : "";

  return (
    <Stack gap="xs">
      <UnifiedTextField
        form={form}
        name={field.key}
        label={field.label}
        placeholder="e.g. M, US 7.5, IT 38, 32x30"
        nullable
      />
      <SizeScaleChips
        value={current}
        onChange={(next) =>
          form.setValue(field.key, next || null, {
            shouldDirty: true,
            shouldTouch: true,
          })
        }
      />
    </Stack>
  );
}
