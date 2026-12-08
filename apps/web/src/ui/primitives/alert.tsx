// Sunroom Hybrid alert: a Sheet-radius notice whose tone sits on its `*-surface` token.
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "cn"

const alertVariants = cva(
  [
    "group/alert relative w-full text-sm/relaxed border grid-cols-[1fr] has-[>svg]:grid-cols-[auto_1fr] has-data-[slot=alert-action]:sm:grid-cols-[1fr_auto] has-[>svg]:has-data-[slot=alert-action]:sm:grid-cols-[auto_1fr_auto] grid gap-y-0.5 items-center [&>svg:not([class*=size-])]:size-4",
    "has-[>[data-slot=alert-title]+[data-slot=alert-description]]:[&_[data-slot=alert-action]]:sm:row-end-3",
    "has-[>[data-slot=alert-title]+[data-slot=alert-description]]:items-start",
    "has-[>[data-slot=alert-title]+[data-slot=alert-description]]:[&_svg]:translate-y-0.5",
    "rounded-sheet",
    "px-3",
    "py-2.5",
    "has-[>svg]:gap-x-2.5",
  ],
  {
    variants: {
      variant: {
        default: "border-border bg-sheet text-foreground [&>svg]:text-foreground-secondary",
        destructive:
          "border-destructive/25 bg-destructive-surface text-destructive *:data-[slot=alert-description]:text-destructive/90 [&>svg]:text-current",
        info: "border-info/25 bg-info-surface text-foreground [&>svg]:text-info",
        success: "border-positive/25 bg-positive-surface text-foreground [&>svg]:text-positive",
        warning: "border-warning/25 bg-warning-surface text-foreground [&>svg]:text-warning-ink",
        /** Attention = Citron: the household has something waiting on them. */
        signal: "border-transparent bg-signal text-signal-ink *:data-[slot=alert-description]:text-signal-ink/80",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  }
)

/**
 * Only `destructive` interrupts a screen reader (`role="alert"`); every other
 * tone is a static notice. Pass `role="status"` for a polite live update.
 */
function Alert({
  className,
  variant,
  ...props
}: React.ComponentProps<"div"> & VariantProps<typeof alertVariants>) {
  return (
    <div
      data-slot="alert"
      role={variant === "destructive" ? "alert" : undefined}
      className={cn(alertVariants({ variant }), className)}
      {...props}
    />
  )
}

function AlertTitle({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="alert-title"
      className={cn(
        "min-w-0 font-semibold group-has-[>svg]/alert:col-start-2",
        className
      )}
      {...props}
    />
  )
}

function AlertDescription({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="alert-description"
      className={cn(
        "text-foreground-secondary min-w-0 text-sm/relaxed group-has-[>svg]/alert:col-start-2 [&_p]:leading-relaxed",
        className
      )}
      {...props}
    />
  )
}

function AlertAction({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="alert-action"
      className={cn(
        "flex gap-1.5 max-sm:col-start-1 group-has-[>svg]/alert:max-sm:col-start-2 max-sm:mt-2 max-sm:justify-start sm:col-start-2 group-has-[>svg]/alert:sm:col-start-3 sm:row-start-1 sm:justify-end sm:self-center",
        className
      )}
      {...props}
    />
  )
}

export { Alert, AlertTitle, AlertDescription, AlertAction }