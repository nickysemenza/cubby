import { Button as ButtonPrimitive } from "@base-ui/react/button";
import { cn } from "cn";
import { cva, type VariantProps } from "class-variance-authority";

// Coarse-pointer targets keep the 44px floor.
const ruled = "border-border active:opacity-90";

const buttonVariants = cva(
  "focus-visible:border-ring focus-visible:ring-ring aria-invalid:ring-destructive/25 aria-invalid:border-destructive rounded-control border border-transparent bg-clip-padding text-sm font-medium focus-visible:ring-[2px] aria-invalid:ring-[2px] [&_svg:not([class*='size-'])]:size-4 inline-flex items-center justify-center whitespace-nowrap transition-colors duration-(--brand-motion-fast) ease-cozy disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none shrink-0 [&_svg]:shrink-0 outline-none group/button select-none",
  {
    variants: {
      variant: {
        default:
          "bg-primary text-primary-foreground hover:bg-primary-hover active:opacity-90 focus-visible:ring-offset-1 focus-visible:ring-offset-background",
        outline: `bg-sheet hover:bg-fill-1 hover:border-hairline-strong hover:text-foreground aria-expanded:bg-fill-1 aria-expanded:text-foreground aria-pressed:bg-fill-2 aria-pressed:border-hairline-strong aria-pressed:text-foreground-strong ${ruled}`,
        secondary:
          "bg-fill-2 text-foreground hover:bg-fill-3 aria-expanded:bg-fill-3 aria-expanded:text-foreground active:opacity-90",
        ghost:
          "text-foreground-secondary hover:bg-fill-2 hover:text-foreground aria-expanded:bg-fill-2 aria-expanded:text-foreground aria-pressed:bg-fill-2 aria-pressed:text-foreground active:bg-fill-3 active:opacity-90",
        destructive: `${ruled} border-destructive/30 bg-destructive-surface text-destructive hover:border-destructive/60 focus-visible:ring-destructive`,
        link: "text-link underline-offset-4 hover:underline",
      },
      size: {
        // `default`/`lg` are the only sizes with spatial press feedback
        // (DESIGN.md: "Motion is immediate for high-frequency table
        // operations") — the scale+opacity transition here supersedes the
        // variant strings' plain `active:opacity-90` (twMerge keeps the
        // later, more specific declaration); reduced motion falls back to
        // that same opacity dim with no transform. Compact table controls
        // (`sm`, `xs`, `icon-*`) keep the immediate opacity-only feedback.
        default:
          "h-(--control-height) gap-1 px-2 text-sm has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2 [&_svg:not([class*='size-'])]:size-4 transition-[color,background-color,border-color,transform,opacity] duration-(--brand-motion-fast) ease-cozy enabled:active:scale-[0.98] aria-disabled:active:scale-100 active:opacity-100 motion-reduce:active:scale-100 motion-reduce:active:opacity-90",
        xs: "h-(--control-height-xs) gap-1 px-1 text-2xs has-data-[icon=inline-end]:pr-1 has-data-[icon=inline-start]:pl-1 [&_svg:not([class*='size-'])]:size-3",
        sm: "h-(--control-height-sm) gap-1 px-2 text-sm has-data-[icon=inline-end]:pr-1 has-data-[icon=inline-start]:pl-1 [&_svg:not([class*='size-'])]:size-3",
        lg: "h-10 gap-2 px-3 text-base [&_svg:not([class*='size-'])]:size-4 transition-[color,background-color,border-color,transform,opacity] duration-(--brand-motion-fast) ease-cozy enabled:active:scale-[0.98] aria-disabled:active:scale-100 active:opacity-100 motion-reduce:active:scale-100 motion-reduce:active:opacity-90",
        icon: "size-(--control-height) [&_svg:not([class*='size-'])]:size-4",
        "icon-xs": "size-(--control-height-xs) [&_svg:not([class*='size-'])]:size-3",
        "icon-sm": "size-(--control-height-sm) [&_svg:not([class*='size-'])]:size-3",
        "icon-lg": "size-10 [&_svg:not([class*='size-'])]:size-4",
      },
      /**
       * Web is desktop-first. On coarse pointers `touch` extends the hit target
       * to the 44px floor with a centred `::after` (the `checkbox.tsx` pattern),
       * so an icon control keeps its drawn size and a dense row does not wrap.
       * `relative` anchors the target; a caller's `absolute`/`fixed`/`sticky`
       * replaces it and still contains it.
       *
       * `compact` is only for a composite whose enclosing interactive target
       * already supplies at least 44×44px (or desktop-only chrome). Document
       * that enclosing target at the call site; never use this just to fit more
       * actions into a phone row.
       */
      mobileSize: {
        touch:
          "relative [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:top-1/2 [@media(pointer:coarse)]:after:left-1/2 [@media(pointer:coarse)]:after:h-[max(100%,2.75rem)] [@media(pointer:coarse)]:after:w-[max(100%,2.75rem)] [@media(pointer:coarse)]:after:-translate-x-1/2 [@media(pointer:coarse)]:after:-translate-y-1/2",
        compact: "",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
      mobileSize: "touch",
    },
  },
);

function Button({
  className,
  variant = "default",
  size = "default",
  mobileSize = "touch",
  ...props
}: ButtonPrimitive.Props & VariantProps<typeof buttonVariants>) {
  return (
    <ButtonPrimitive
      data-slot="button"
      data-variant={variant}
      className={cn(buttonVariants({ variant, size, mobileSize }), className)}
      {...props}
    />
  );
}

export { Button, buttonVariants };
