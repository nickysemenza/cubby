"use client"

import * as React from "react"
import { Toggle as TogglePrimitive } from "@base-ui/react/toggle"
import { ToggleGroup as ToggleGroupPrimitive } from "@base-ui/react/toggle-group"
import { type VariantProps } from "class-variance-authority"
import { cn } from "cn"

import { toggleVariants } from "~/ui/primitives/toggle"

const ToggleGroupContext = React.createContext<
  VariantProps<typeof toggleVariants> & {
    spacing?: number
    orientation?: "horizontal" | "vertical"
  }
>({
  size: "default",
  variant: "default",
  spacing: 0,
  orientation: "horizontal",
})

function ToggleGroup({
  className,
  variant,
  size,
  spacing = 0,
  orientation = "horizontal",
  children,
  ...props
}: ToggleGroupPrimitive.Props &
  VariantProps<typeof toggleVariants> & {
    spacing?: number
    orientation?: "horizontal" | "vertical"
  }) {
  const contextValue = React.useMemo(
    () => ({ variant, size, spacing, orientation }),
    [variant, size, spacing, orientation],
  );
  return (
    <ToggleGroupPrimitive
      data-slot="toggle-group"
      data-variant={variant}
      data-size={size}
      data-spacing={spacing}
      data-orientation={orientation}
      style={{ "--gap": spacing } as React.CSSProperties}
      className={cn(
        "group/toggle-group flex w-fit flex-row items-center gap-[--spacing(var(--gap))] data-[spacing=0]:rounded-control data-[spacing=0]:data-[variant=outline]:border data-[spacing=0]:data-[variant=outline]:border-border data-[variant=pill]:gap-0.5 data-[variant=pill]:rounded-full data-[variant=pill]:bg-fill-2 data-[variant=pill]:p-0.5 data-vertical:flex-col data-vertical:items-stretch",
        className,
      )}
      {...props}
    >
      <ToggleGroupContext.Provider value={contextValue}>
        {children}
      </ToggleGroupContext.Provider>
    </ToggleGroupPrimitive>
  )
}

function ToggleGroupItem({
  className,
  children,
  variant = "default",
  size = "default",
  ...props
}: TogglePrimitive.Props & VariantProps<typeof toggleVariants>) {
  const context = React.useContext(ToggleGroupContext)

  return (
    <TogglePrimitive
      data-slot="toggle-group-item"
      data-variant={context.variant || variant}
      data-size={context.size || size}
      data-spacing={context.spacing}
      className={cn(
        toggleVariants({
          variant: context.variant || variant,
          size: context.size || size,
        }),
        "shrink-0 focus:z-10 focus-visible:z-10 group-data-[variant=pill]/toggle-group:h-[calc(var(--control-height-sm)-4px)] group-data-[variant=pill]/toggle-group:rounded-full group-data-[variant=pill]/toggle-group:px-2.5 group-data-[spacing=0]/toggle-group:not-group-data-[variant=pill]/toggle-group:rounded-none group-data-horizontal/toggle-group:data-[spacing=0]:not-group-data-[variant=pill]/toggle-group:first:rounded-l-control group-data-horizontal/toggle-group:data-[spacing=0]:not-group-data-[variant=pill]/toggle-group:last:rounded-r-control group-data-vertical/toggle-group:data-[spacing=0]:not-group-data-[variant=pill]/toggle-group:first:rounded-t-control group-data-vertical/toggle-group:data-[spacing=0]:not-group-data-[variant=pill]/toggle-group:last:rounded-b-control group-data-[spacing=0]/toggle-group:data-[variant=outline]:border-0 group-data-horizontal/toggle-group:data-[spacing=0]:data-[variant=outline]:border-l group-data-horizontal/toggle-group:data-[spacing=0]:data-[variant=outline]:first:border-l-0 group-data-vertical/toggle-group:data-[spacing=0]:data-[variant=outline]:border-t group-data-vertical/toggle-group:data-[spacing=0]:data-[variant=outline]:first:border-t-0",
        className
      )}
      {...props}
    >
      {children}
    </TogglePrimitive>
  )
}

export { ToggleGroup, ToggleGroupItem }
