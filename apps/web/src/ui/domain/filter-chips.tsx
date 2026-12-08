import { CheckIcon } from "@phosphor-icons/react/dist/csr/Check";
import { cn } from "cn";
import type { ReactNode } from "react";

import { Button } from "~/ui/primitives/button";
import { Row } from "~/ui/surfaces/row";

/**
 * `FilterChipGroup`: the multi-select toggle-chip row behind activity
 * timeline filters. These are *toggle* chips (click to add/remove a filter
 * condition), not *removable* chips (an already-applied filter with a
 * dismiss affordance) — the list Filters bar's chips are a different
 * surface. They use the shared Button primitive so their pressed,
 * focus, and phone touch-target behavior cannot drift from the rest of Cubby.
 */

interface ChipProps {
  label: string;
  active: boolean;
  onClick: () => void;
}

/**
 * The visible label is the whole accessible name (WCAG 2.5.3); the group's
 * `<legend>` supplies "Status" and `aria-pressed` the on/off state. An active
 * chip carries a check as well as the link tint, so state never rests on
 * colour alone.
 */
function ToggleChip({ label, active, onClick }: ChipProps) {
  return (
    <Button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      variant="outline"
      size="sm"
      className={cn(
        active &&
          "border-link/40 bg-link-surface font-medium text-link hover:border-link/60 hover:bg-link-surface hover:text-link",
      )}
    >
      {active ? <CheckIcon aria-hidden className="size-3" /> : null}
      {label}
    </Button>
  );
}

function ChipRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Row as="fieldset" align="center" wrap gap="sm">
      <legend className="text-xs font-medium text-muted-foreground">
        {label}:
      </legend>
      {children}
    </Row>
  );
}

/** Multi-select chip row — any number of options may be active at once. */
export function FilterChipGroup<Value extends string>({
  label,
  options,
  selected,
  onToggle,
  formatLabel = (v) => v,
}: {
  label: string;
  options: readonly Value[];
  selected: ReadonlySet<Value>;
  onToggle: (value: Value) => void;
  /** Human-facing label for a raw option value — defaults to identity. */
  formatLabel?: (value: Value) => string;
}) {
  if (options.length === 0) return null;

  return (
    <ChipRow label={label}>
      {options.map((option) => (
        <ToggleChip
          key={option}
          label={formatLabel(option)}
          active={selected.has(option)}
          onClick={() => onToggle(option)}
        />
      ))}
    </ChipRow>
  );
}
