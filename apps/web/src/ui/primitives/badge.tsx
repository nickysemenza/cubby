// Sunroom Hybrid badge: compact chip geometry from `pillVariants`.
import { mergeProps } from "@base-ui/react/merge-props"
import { useRender } from "@base-ui/react/use-render"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "cn"
import { pillVariants } from "~/ui/primitives/pill"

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
        // Sunroom grammar: tone fills sit on their own `*-surface` token with
        // the matching ink, so light and Warm Dark resolve without `dark:`.
        default: "border-primary/25 bg-action-create-surface text-primary [a]:hover:border-primary/45",
        outline: "border-border bg-sheet text-foreground [a]:hover:bg-well",
        secondary: "border-border bg-well text-foreground-secondary [a]:hover:bg-tray",
        info: "border-info/25 bg-info-surface text-info [a]:hover:border-info/45",
        warning: "border-warning/25 bg-warning-surface text-warning-ink [a]:hover:border-warning/45",
        destructive: "border-destructive/25 bg-destructive-surface text-destructive [a]:hover:border-destructive/45 focus-visible:ring-destructive/25",
        positive: "border-positive/25 bg-positive-surface text-positive [a]:hover:border-positive/45",
        plum: "border-plum/25 bg-domain-plan-surface text-plum [a]:hover:border-plum/45",
        slate: "border-border bg-well text-slate [a]:hover:bg-tray",
        /** Attention = Citron: Needs You badges and live counts only. */
        signal: "border-transparent bg-signal text-signal-ink font-semibold",
        /** Urgency = Terracotta: overdue, low-stock countdowns, "now". */
        urgency: "border-urgency/25 bg-urgency-surface text-urgency [a]:hover:border-urgency/45",
      },
      size: {
        xs: "px-1 py-0.25 text-2xs leading-none h-4 min-w-4 gap-1 [&_svg:not([class*=size-])]:size-2.5",
        sm: "px-1 py-0.25 text-2xs leading-none h-4.5 min-w-4.5 gap-1 [&_svg:not([class*=size-])]:size-2.5",
        default: "",
        lg: "px-1.5 py-0.5 text-xs h-5.5 min-w-5.5 gap-1 [&_svg:not([class*=size-])]:size-3",
        xl: "px-2 py-0.75 text-sm h-6 min-w-6 gap-1.5 [&_svg:not([class*=size-])]:size-3.5",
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


export { Badge, badgeVariants, type BadgeProps }