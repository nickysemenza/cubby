"use client";

import { Toggle as TogglePrimitive } from "@base-ui/react/toggle";
import { ToggleGroup as ToggleGroupPrimitive } from "@base-ui/react/toggle-group";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "cn";
import * as React from "react";

const toggleVariants = cva(
  "text-muted-foreground aria-pressed:text-foreground data-[state=on]:text-foreground group/toggle inline-flex items-center justify-center gap-1 rounded-control text-xs font-medium whitespace-nowrap transition-colors duration-(--brand-motion-fast) ease-cozy outline-none hover:bg-fill-2 hover:text-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-destructive/25 aria-pressed:bg-fill-2 data-[state=on]:bg-fill-2 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5",
  {
    variants: {
      variant: {
        default: "bg-transparent",
        outline: "border border-input bg-transparent hover:bg-fill-2",
        pill: "rounded-full bg-transparent text-muted-foreground hover:bg-transparent hover:text-foreground aria-pressed:bg-sheet aria-pressed:text-foreground-strong aria-pressed:shadow-sheet data-[state=on]:bg-sheet data-[state=on]:text-foreground-strong data-[state=on]:shadow-sheet",
      },
      size: {
        default:
          "h-(--control-height) min-w-(--control-height) px-2 has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5",
        sm: "h-(--control-height-sm) min-w-(--control-height-sm) px-2 has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5",
        lg: "h-10 min-w-10 px-3 text-sm has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

const ToggleGroupContext = React.createContext<
  VariantProps<typeof toggleVariants> & {
    spacing?: number;
    hasIndicator?: boolean;
  }
>({
  size: "default",
  variant: "default",
  spacing: 0,
  hasIndicator: false,
});

function ToggleGroup({
  className,
  variant,
  size,
  spacing = 0,
  orientation = "horizontal",
  children,
  style,
  ...props
}: ToggleGroupPrimitive.Props &
  VariantProps<typeof toggleVariants> & {
    spacing?: number;
    orientation?: "horizontal" | "vertical";
  }) {
  const rootRef = React.useRef<HTMLDivElement>(null);
  const pillHorizontal = variant === "pill" && orientation === "horizontal";
  const [indicator, setIndicator] = React.useState<{
    left: number;
    right: number;
    animate: boolean;
  } | null>(null);
  const hasMeasuredRef = React.useRef(false);

  const valueKey = Array.isArray(props.value)
    ? props.value.join("\0")
    : Array.isArray(props.defaultValue)
      ? props.defaultValue.join("\0")
      : "";

  React.useLayoutEffect(() => {
    if (!pillHorizontal) {
      setIndicator(null);
      hasMeasuredRef.current = false;
      return;
    }
    const root = rootRef.current;
    if (!root) return;
    const measure = () => {
      const activeItems = root.querySelectorAll<HTMLElement>(
        '[data-slot="toggle-group-item"][aria-pressed="true"], [data-slot="toggle-group-item"][data-pressed]',
      );
      if (activeItems.length !== 1) {
        setIndicator(null);
        return;
      }
      const active = activeItems[0];
      if (!active || active.offsetWidth <= 0) {
        setIndicator(null);
        return;
      }
      const left = active.offsetLeft;
      const right = Math.max(
        0,
        root.clientWidth - (active.offsetLeft + active.offsetWidth),
      );
      const animate = hasMeasuredRef.current;
      hasMeasuredRef.current = true;
      setIndicator((prev) =>
        prev && prev.left === left && prev.right === right
          ? prev
          : { left, right, animate },
      );
    };
    measure();
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    const observeItems = () => {
      if (!resize) return;
      resize.disconnect();
      resize.observe(root);
      for (const item of root.querySelectorAll('[data-slot="toggle-group-item"]'))
        resize.observe(item);
    };
    observeItems();
    const mutations = new MutationObserver((records) => {
      if (records.some((record) => record.type === "childList")) observeItems();
      measure();
    });
    mutations.observe(root, {
      attributes: true,
      attributeFilter: ["aria-pressed", "data-pressed"],
      childList: true,
      subtree: true,
    });
    return () => {
      resize?.disconnect();
      mutations.disconnect();
    };
  }, [pillHorizontal, valueKey, children]);

  const contextValue = React.useMemo(
    () => ({
      variant,
      size,
      spacing,
      hasIndicator: pillHorizontal && indicator !== null,
    }),
    [variant, size, spacing, pillHorizontal, indicator],
  );

  return (
    <ToggleGroupPrimitive
      ref={rootRef}
      data-slot="toggle-group"
      data-variant={variant}
      data-size={size}
      data-spacing={spacing}
      orientation={orientation}
      data-orientation={orientation}
      style={
        typeof style === "function"
          ? (state) => ({ "--gap": spacing, ...style(state) })
          : ({ "--gap": spacing, ...style } as React.CSSProperties)
      }
      className={cn(
        "group/toggle-group relative flex w-fit max-w-full flex-row items-center gap-[--spacing(var(--gap))] overflow-x-auto [scrollbar-width:none] data-[spacing=0]:rounded-control data-[spacing=0]:data-[variant=outline]:border data-[spacing=0]:data-[variant=outline]:border-border data-[variant=pill]:gap-0.5 data-[variant=pill]:rounded-full data-[variant=pill]:bg-fill-2 data-[variant=pill]:p-0.5 data-vertical:flex-col data-vertical:items-stretch",
        className,
      )}
      {...props}
    >
      {pillHorizontal && indicator ? (
        <span
          aria-hidden="true"
          data-slot="toggle-group-indicator"
          className={cn(
            "pointer-events-none absolute inset-y-0.5 inset-x-0 z-0 rounded-full bg-sheet shadow-sheet",
            indicator.animate &&
              "transition-[clip-path] duration-(--brand-motion-standard) ease-move motion-reduce:transition-none",
          )}
          style={{
            clipPath: `inset(0 ${indicator.right}px 0 ${indicator.left}px round 9999px)`,
          }}
        />
      ) : null}
      <ToggleGroupContext.Provider value={contextValue}>
        {children}
      </ToggleGroupContext.Provider>
    </ToggleGroupPrimitive>
  );
}

function ToggleGroupItem({
  className,
  children,
  variant = "default",
  size = "default",
  ...props
}: TogglePrimitive.Props & VariantProps<typeof toggleVariants>) {
  const context = React.useContext(ToggleGroupContext);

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
        "relative z-10 shrink-0 focus:z-20 focus-visible:z-20 group-data-[variant=pill]/toggle-group:h-[calc(var(--control-height-sm)-4px)] group-data-[variant=pill]/toggle-group:rounded-full group-data-[variant=pill]/toggle-group:px-2.5 group-data-[spacing=0]/toggle-group:not-group-data-[variant=pill]/toggle-group:rounded-none group-data-horizontal/toggle-group:data-[spacing=0]:not-group-data-[variant=pill]/toggle-group:first:rounded-l-control group-data-horizontal/toggle-group:data-[spacing=0]:not-group-data-[variant=pill]/toggle-group:last:rounded-r-control group-data-vertical/toggle-group:data-[spacing=0]:not-group-data-[variant=pill]/toggle-group:first:rounded-t-control group-data-vertical/toggle-group:data-[spacing=0]:not-group-data-[variant=pill]/toggle-group:last:rounded-b-control group-data-[spacing=0]/toggle-group:data-[variant=outline]:border-0 group-data-horizontal/toggle-group:data-[spacing=0]:data-[variant=outline]:border-l group-data-horizontal/toggle-group:data-[spacing=0]:data-[variant=outline]:first:border-l-0 group-data-vertical/toggle-group:data-[spacing=0]:data-[variant=outline]:border-t group-data-vertical/toggle-group:data-[spacing=0]:data-[variant=outline]:first:border-t-0",
        context.hasIndicator &&
          "aria-pressed:bg-transparent aria-pressed:shadow-none data-[state=on]:bg-transparent data-[state=on]:shadow-none",
        className,
      )}
      {...props}
    >
      {children}
    </TogglePrimitive>
  );
}

export { ToggleGroup, ToggleGroupItem, toggleVariants };
