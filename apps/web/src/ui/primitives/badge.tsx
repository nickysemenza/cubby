// Orchard badge: compact chip geometry from `pillVariants`; tone fills carry
// no border (the transparent border keeps chip sizes stable).
import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "cn";
import type { ReactNode } from "react";

import { AddIcon } from "~/ui/icons/add.gen";
import { EditIcon } from "~/ui/icons/edit.gen";
import { LinkIcon } from "~/ui/icons/link.gen";
import { RemoveIcon } from "~/ui/icons/remove.gen";
import { pillVariants } from "~/ui/primitives/pill";

const badgeVariants = cva(
  [
    pillVariants({ mode: "value" }),
    "transition-[color,background-color,border-color,box-shadow] duration-(--brand-motion-fast) ease-cozy has-data-[icon=inline-end]:pr-1 has-data-[icon=inline-start]:pl-1 relative inline-flex shrink-0 items-center justify-center w-fit border border-transparent font-medium whitespace-nowrap outline-none",
    "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-50",
    "[&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*=size-])]:size-3",
  ],
  {
    variants: {
      variant: {
        // Orchard: tone fills sit on their own `*-surface` token with
        // the matching ink, so light and dark resolve without `dark:`.
        default: "bg-action-create-surface text-primary [a]:hover:underline",
        outline: "border-border bg-sheet text-foreground [a]:hover:bg-fill-1",
        secondary: "bg-fill-2 text-foreground-secondary [a]:hover:bg-fill-3",
        info: "bg-info-surface text-info [a]:hover:underline",
        warning: "bg-warning-surface text-warning-ink [a]:hover:underline",
        destructive: "bg-destructive-surface text-destructive [a]:hover:underline focus-visible:ring-destructive",
        positive: "bg-positive-surface text-positive [a]:hover:underline",
        plum: "bg-domain-plan-surface text-plum [a]:hover:underline",
        slate: "bg-fill-2 text-slate [a]:hover:bg-fill-3",
        /** Attention = Persimmon: Needs You badges and live counts only. */
        signal: "bg-signal text-signal-ink font-semibold",
        /** Urgency = Persimmon-terracotta: overdue, low-stock countdowns, "now". */
        urgency: "bg-urgency-surface text-urgency [a]:hover:underline",
      },
      size: {
        xs: "px-1 py-0.5 text-2xs leading-none h-4 min-w-4 gap-1 [&_svg:not([class*=size-])]:size-3",
        sm: "px-1 py-0.5 text-2xs leading-none h-4.5 min-w-4.5 gap-1 [&_svg:not([class*=size-])]:size-3",
        default: "h-5.5",
      },
      /** `default`: active style radius. `full`: pill radius. */
      radius: {
        default: "",
        full: "rounded-full",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
      radius: "default",
    },
  }
)

interface BadgeProps extends useRender.ComponentProps<"span"> {
  variant?: VariantProps<typeof badgeVariants>["variant"]
  size?: VariantProps<typeof badgeVariants>["size"]
  radius?: VariantProps<typeof badgeVariants>["radius"]
}

function Badge({
  className,
  variant,
  size,
  radius,
  render,
  ...props
}: BadgeProps) {
  const defaultProps = {
    "data-slot": "badge",
    className: cn(badgeVariants({ variant, size, radius, className })),
  }

  return useRender({
    defaultTagName: "span",
    render,
    props: mergeProps<"span">(defaultProps, props),
    state: { slot: "badge", variant: variant ?? "default" },
  })
}

/** The tone names accepted by `<Badge variant>` — reuse for per-enum tone maps. */
export type BadgeVariant =
  | "default"
  | "secondary"
  | "destructive"
  | "positive"
  | "warning"
  | "info"
  | "plum"
  | "slate"
  | "outline"
  | "signal"
  | "urgency";

/**
 * The same tone, as the tint for `<EnumPill color>`.
 *
 * Exists so a table cell can render an enum as a quiet tinted pill while
 * reusing the tone map its Badge already had. The alternative was re-picking a
 * colour per enum by hand, which would have let the list and the detail page
 * drift apart on the same value.
 *
 * `secondary` and `outline` carry no tone of their own, so they land on the
 * neutral ink: a roster where every option is untoned gets uniform pills by
 * design, and the label carries the distinction.
 */
export const badgeVariantColor: Record<BadgeVariant, string> = {
  default: "var(--primary)",
  secondary: "var(--slate)",
  destructive: "var(--destructive)",
  positive: "var(--positive)",
  warning: "var(--warning)",
  info: "var(--info)",
  plum: "var(--plum)",
  slate: "var(--slate)",
  outline: "var(--slate)",
  signal: "var(--signal)",
  urgency: "var(--urgency)",
};


/** What confirming a pending decision does to a record. */
export type ActionOutcome = "create" | "link" | "change" | "remove";

const ACTION_OUTCOMES = {
  create: {
    Icon: AddIcon,
    ink: "text-action-create",
    surface: "bg-action-create-surface",
  },
  link: {
    Icon: LinkIcon,
    ink: "text-action-link",
    surface: "bg-fill-2",
  },
  change: {
    Icon: EditIcon,
    ink: "text-action-change",
    surface: "bg-action-change-surface",
  },
  remove: {
    Icon: RemoveIcon,
    ink: "text-action-remove",
    surface: "bg-destructive-surface",
  },
} as const;

/** A decorative outcome mark; the words beside it carry the meaning. */
export function ActionGlyph({
  outcome,
  className,
}: {
  outcome: ActionOutcome;
  className?: string;
}) {
  const { Icon, ink } = ACTION_OUTCOMES[outcome];
  return (
    <Icon
      aria-hidden
      data-action-outcome={outcome}
      className={cn("size-3 shrink-0", ink, className)}
    />
  );
}

/** The value or verb a pending decision would apply, in its action colour. */
export function ActionChip({
  outcome,
  children,
  className,
}: {
  outcome: ActionOutcome;
  children: ReactNode;
  className?: string;
}) {
  const { ink, surface } = ACTION_OUTCOMES[outcome];
  return (
    <Badge
      variant="secondary"
      className={cn("max-w-full min-w-0 shrink gap-1", surface, ink, className)}
    >
      <ActionGlyph outcome={outcome} />
      <span className="min-w-0 truncate">{children}</span>
    </Badge>
  );
}

export { Badge, badgeVariants };