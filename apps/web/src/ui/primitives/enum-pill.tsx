import type { RecordStage } from "~/ui/primitives/record-stage";
import type { EnumIcon } from "@cubby/schemas/values/enum-palette";
import { CheckIcon } from "~/ui/icons/check.gen";
import { cn } from "cn";
import {
  useContext,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
} from "react";

import { OptionGlyph, optionGlyphName } from "~/ui/domain/option-glyph";
import { LazyTooltip } from "~/ui/primitives/tooltip";
import { STAGE_PRESENTATION } from "~/ui/domain/state-badge";
import { NONE_VALUE_TONE, NoneValue } from "~/ui/primitives/none-value";
import { Pill } from "~/ui/primitives/pill";
import { DenseCellContext } from "~/ui/data-ink/stacked-value";

/**
 * Shared chip geometry for both roles. `border-transparent` keeps the 1px
 * box so a suggestion's dashed boundary can paint without shifting the value.
 */
const CHIP = "overflow-hidden border-transparent whitespace-nowrap";

/**
 * A declared stage draws from `StateBadge`'s one stage table: the exception
 * stages fill, every other stage reads in its label tone.
 */
const stageTone = (stage: RecordStage) => {
  const { fill, tone } = STAGE_PRESENTATION[stage];
  return cn(fill, tone);
};

/**
 * An explicit condition tone on a status pill with no declared stage. Known
 * semantic tones use their surface pair; any other color tints the chip.
 */
const STATUS_TONES: Record<string, string> = {
  "var(--warning)": "bg-warning-surface text-warning-ink",
  "var(--destructive)": "bg-destructive-surface text-destructive",
  "var(--positive)": "bg-positive-surface text-positive",
  "var(--info)": "bg-info-surface text-info",
  "var(--signal)": "bg-signal text-signal-ink",
  "var(--urgency)": "bg-urgency-surface text-urgency",
  "var(--neutral-status)": STAGE_PRESENTATION.waiting.tone,
  "var(--plum)": "bg-domain-plan-surface text-domain-plan",
  "var(--domain-plan)": "bg-domain-plan-surface text-domain-plan",
  "var(--brand-domain-plan)": "bg-domain-plan-surface text-domain-plan",
  "var(--domain-cook)": "bg-domain-cook-surface text-domain-cook",
  "var(--brand-domain-cook)": "bg-domain-cook-surface text-domain-cook",
  "var(--domain-pantry)": "bg-domain-pantry-surface text-domain-pantry",
  "var(--brand-domain-pantry)": "bg-domain-pantry-surface text-domain-pantry",
  "var(--domain-garden)": "bg-domain-garden-surface text-domain-garden",
  "var(--brand-domain-garden)": "bg-domain-garden-surface text-domain-garden",
  "var(--domain-house)": "bg-domain-house-surface text-domain-house",
  "var(--brand-domain-house)": "bg-domain-house-surface text-domain-house",
  "var(--domain-purchases)": "bg-domain-purchases-surface text-domain-purchases",
  "var(--brand-domain-purchases)":
    "bg-domain-purchases-surface text-domain-purchases",
  "var(--domain-finance)": "bg-domain-finance-surface text-domain-finance",
  "var(--brand-domain-finance)": "bg-domain-finance-surface text-domain-finance",
};

function statusTone(stage: RecordStage | undefined, color: string | undefined) {
  if (stage) return { className: stageTone(stage) };
  if (color === undefined) return { className: stageTone("waiting") };
  const known = STATUS_TONES[color];
  if (known) return { className: known };
  return { className: "text-foreground", backgroundColor: optionTint(color) };
}

function optionTint(color: string) {
  return `color-mix(in srgb, ${color} 12%, var(--background))`;
}

type ValueProps = {
  stage?: RecordStage;
  /** Option color: a condition tone for status, a category tint otherwise. */
  color?: string;
  /** The option's compiled glyph (icon name). */
  glyph?: EnumIcon | null;
  /** A caller-drawn leading mark; a declared `glyph` wins over it. */
  icon?: ReactNode;
  /** The option's meaning, shown as a tooltip. */
  description?: string;
  children: ReactNode;
  className?: string;
};

function withDescription(node: ReactElement, description?: string) {
  if (!description) return node;
  return <LazyTooltip content={description}>{node}</LazyTooltip>;
}

function Lead({
  glyph,
  icon,
  color,
}: {
  glyph?: EnumIcon | null;
  icon?: ReactNode;
  color?: string;
}) {
  const name = optionGlyphName(glyph);
  if (name) return <OptionGlyph name={name} color={color} />;
  if (!icon) return null;
  return (
    <span aria-hidden className="flex shrink-0 items-center [&>svg]:size-3!">
      {icon}
    </span>
  );
}

/** Render supplied presentation; raw unrecognized values stay neutral and readable. */
export function EnumPill({
  optionRole = "category",
  stage,
  value: _value,
  color: explicitColor,
  glyph,
  icon,
  description,
  children,
  className,
}: ValueProps & { optionRole?: string | null; value?: string }) {
  const color = explicitColor ?? "var(--neutral-status)";
  const status = optionRole === "status";
  // A declared stage wins; else an explicit tone; grey only when neither is given.
  const tone = status ? statusTone(stage, explicitColor) : undefined;
  const exception =
    status &&
    ((stage !== undefined && STAGE_PRESENTATION[stage].fill !== null) ||
      (!stage &&
        (explicitColor === "var(--warning)" ||
          explicitColor === "var(--destructive)")));
  return withDescription(
    <Pill
      data-enum-role={optionRole ?? "category"}
      data-enum-tone={exception ? "exception" : "quiet"}
      className={cn(CHIP, tone ? tone.className : "text-foreground", className)}
      // SAFETY: CSSProperties has no index signature for the --enum-color custom property.
      style={
        {
          // A quiet table cell draws this as its dot: an explicit tone keeps it.
          "--enum-color":
            status && (stage || explicitColor === undefined)
              ? "currentColor"
              : color,
          ...(tone?.backgroundColor
            ? { backgroundColor: tone.backgroundColor }
            : !tone
              ? { backgroundColor: optionTint(color) }
              : {}),
        } as CSSProperties
      }
    >
      <span data-enum-lead="" className="contents">
        <Lead
          glyph={glyph}
          icon={icon}
          color={status ? "currentColor" : color}
        />
      </span>
      <span className="min-w-0 truncate">{children}</span>
    </Pill>,
    description,
  );
}

/**
 * A stored boolean: a text-size check for yes; no is the shared empty mark
 * (blank in a table cell). No pill — two states need no chip. `null` stays
 * the caller's unknown mark.
 */
export function BooleanValue({
  value,
  trueLabel = "Yes",
  falseLabel = "No",
}: {
  value: boolean;
  trueLabel?: string;
  falseLabel?: string;
}) {
  // A No in a table cell is a faint dash, so the column never reads as a
  // missing value; it is a value, so it never offers "Add…".
  const inCell = useContext(DenseCellContext) !== null;
  return value ? (
    <span className="inline-flex items-center gap-1 text-positive">
      <CheckIcon aria-hidden className="size-3" />
      <span className="sr-only">{trueLabel}</span>
    </span>
  ) : (
    <span className="inline-flex items-center">
      {inCell ? (
        <span aria-hidden className={cn(NONE_VALUE_TONE, "select-none")}>
          —
        </span>
      ) : (
        <NoneValue />
      )}
      <span className="sr-only">{falseLabel}</span>
    </span>
  );
}
