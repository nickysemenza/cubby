import { Checkbox as CheckboxPrimitive } from "@base-ui/react/checkbox"
import { cn } from "cn"
import { CheckIcon } from "@phosphor-icons/react/dist/csr/Check"
import { MinusIcon } from "@phosphor-icons/react/dist/csr/Minus"

/** The checkbox box; table rows draw it on a plain button with the same look. */
export const checkboxClassName =
  "peer relative flex size-4 shrink-0 items-center justify-center rounded-[4px] border border-checkbox-border bg-sheet transition-colors duration-(--brand-motion-fast) ease-cozy outline-none group-has-disabled/field:opacity-50 group-has-[:focus-visible]/field-label:ring-0 group-has-[:focus-visible]/field-label:not-data-checked:border-input-border [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:-inset-3.5 focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:ring-destructive/25 aria-invalid:aria-checked:border-primary data-checked:border-primary data-checked:bg-primary data-checked:text-primary-foreground group-has-[:focus-visible]/field-label:data-checked:border-primary"

export const checkboxIndicatorClassName =
  "grid place-content-center text-current transition-none [&>svg]:size-3.5"

function Checkbox({ className, ...props }: CheckboxPrimitive.Root.Props) {
  return (
    <CheckboxPrimitive.Root
      data-slot="checkbox"
      className={cn(checkboxClassName, className)}
      {...props}
    >
      <CheckboxPrimitive.Indicator
        data-slot="checkbox-indicator"
        className={checkboxIndicatorClassName}
      >
        {/* Indeterminate is always a prop, so one glyph is enough. */}
        {props.indeterminate ? <MinusIcon /> : <CheckIcon />}
      </CheckboxPrimitive.Indicator>
    </CheckboxPrimitive.Root>
  )
}

export { Checkbox }
