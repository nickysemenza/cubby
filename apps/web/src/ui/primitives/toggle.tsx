import { cva } from "class-variance-authority"
const toggleVariants = cva(
  "text-muted-foreground aria-pressed:text-foreground data-[state=on]:text-foreground group/toggle inline-flex items-center justify-center gap-1.5 rounded-control text-xs font-medium whitespace-nowrap transition-colors duration-(--brand-motion-fast) ease-cozy outline-none hover:bg-fill-2 hover:text-foreground focus-visible:border-ring focus-visible:ring-[2px] focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-destructive/25 aria-pressed:bg-fill-2 data-[state=on]:bg-fill-2 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5",
  {
    variants: {
      variant: {
        default: "bg-transparent",
        outline: "border border-input bg-transparent hover:bg-fill-2",
        pill: "rounded-full bg-transparent text-muted-foreground hover:bg-transparent hover:text-foreground aria-pressed:bg-sheet aria-pressed:text-foreground-strong aria-pressed:shadow-xs data-[state=on]:bg-sheet data-[state=on]:text-foreground-strong data-[state=on]:shadow-xs",
      },
      size: {
        default:
          "h-(--control-height) min-w-(--control-height) px-2.5 has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5",
        sm: "h-(--control-height-sm) min-w-(--control-height-sm) px-2.5 has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5",
        lg: "h-10 min-w-10 px-3 text-sm has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

export { toggleVariants }
