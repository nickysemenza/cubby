import { formatCount } from "~/lib/number-format";
import { Tabs as TabsPrimitive } from "@base-ui/react/tabs"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "cn"

function Tabs({
  className,
  orientation = "horizontal",
  ...props
}: TabsPrimitive.Root.Props) {
  return (
    <TabsPrimitive.Root
      data-slot="tabs"
      data-orientation={orientation}
      orientation={orientation}
      className={cn(
        "group/tabs flex gap-2 data-horizontal:flex-col",
        className
      )}
      {...props}
    />
  )
}

const tabsListVariants = cva(
  "group/tabs-list inline-flex w-fit max-w-full items-center justify-start rounded-control p-0.5 text-foreground-secondary group-data-horizontal/tabs:h-(--control-height) group-data-horizontal/tabs:scroll-px-0.5 group-data-horizontal/tabs:overflow-x-auto group-data-horizontal/tabs:[scrollbar-width:none] max-md:group-data-horizontal/tabs:h-auto max-md:group-data-horizontal/tabs:min-h-11 group-data-vertical/tabs:h-fit group-data-vertical/tabs:flex-col data-[variant=line]:rounded-none",
  {
    variants: {
      variant: {
        default: "bg-fill-2",
        pill: "rounded-full bg-fill-2",
        line: "gap-1 border-b border-border bg-transparent",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  },
);

function TabsList({
  className,
  variant = "default",
  children,
  ...props
}: TabsPrimitive.List.Props & VariantProps<typeof tabsListVariants>) {
  return (
    <TabsPrimitive.List
      data-slot="tabs-list"
      data-variant={variant}
      className={cn(tabsListVariants({ variant }), "relative", className)}
      {...props}
    >
      {variant !== "line" && (
        <TabsPrimitive.Indicator
          aria-hidden="true"
          className={cn(
            "pointer-events-none absolute top-0 left-0 z-0 h-(--active-tab-height) w-(--active-tab-width) translate-x-(--active-tab-left) translate-y-(--active-tab-top) bg-sheet shadow-sheet transition-[translate,width,height] duration-(--brand-motion-standard) ease-cozy group-data-vertical/tabs:hidden",
            variant === "pill" ? "rounded-full" : "rounded-inner-control",
          )}
        />
      )}
      {children}
      {variant === "line" && (
        <TabsPrimitive.Indicator className="absolute bottom-0 left-0 h-0.5 w-(--active-tab-width) translate-x-(--active-tab-left) rounded-full bg-primary transition-[translate,width] duration-(--brand-motion-standard) ease-move group-data-vertical/tabs:hidden" />
      )}
    </TabsPrimitive.List>
  );
}

/**
 * A tab trigger. Pass `count` for Sunroom counted tabs
 * (`Overview · Recipes 12 · Purchases 4`): the figure renders in SF Mono
 * tabular numerals after the label, and `0` stays drawn (dimmed)
 * so the tab row never reflows as counts arrive. Leave `count` undefined for
 * uncounted tabs such as "Overview".
 *
 * A trigger is as wide as its label and never shrinks; the list scrolls when
 * they don't all fit. A caller that wants equal widths across a full-width list
 * lays the list out as a grid of `minmax(max-content, 1fr)` columns.
 */
function TabsTrigger({
  className,
  count,
  children,
  ...props
}: TabsPrimitive.Tab.Props & { count?: number }) {
  return (
    <TabsPrimitive.Tab
      data-slot="tabs-trigger"
      className={cn(
        "relative z-10 inline-flex h-[calc(100%-1px)] min-h-11 min-w-11 flex-none items-center justify-center gap-1 rounded-inner-control border border-transparent px-2 py-1 text-sm font-medium whitespace-nowrap text-foreground-secondary transition-colors duration-(--brand-motion-fast) ease-cozy outline-none md:min-h-0 md:min-w-auto group-data-vertical/tabs:w-full group-data-vertical/tabs:justify-start group-data-vertical/tabs:py-1 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:pointer-events-none disabled:opacity-50 has-data-[icon=inline-end]:pr-1 has-data-[icon=inline-start]:pl-1 aria-disabled:pointer-events-none aria-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        "group-data-[variant=pill]/tabs-list:rounded-full",
        "group-data-[variant=line]/tabs-list:rounded-none group-data-[variant=line]/tabs-list:bg-transparent group-data-[variant=line]/tabs-list:data-active:border-transparent group-data-[variant=line]/tabs-list:data-active:bg-transparent group-data-[variant=line]/tabs-list:data-active:shadow-none",
        "data-active:text-foreground-strong group-data-vertical/tabs:data-active:bg-sheet group-data-vertical/tabs:data-active:shadow-sheet",
        className,
      )}
      {...props}
    >
      {children}
      {count !== undefined && (
        <span
          data-slot="tabs-count"
          className={cn(
            "font-mono text-xs font-normal tabular-nums text-muted-foreground",
            count === 0 && "opacity-55"
          )}
        >
          {formatCount(count)}
        </span>
      )}
    </TabsPrimitive.Tab>
  )
}

function TabsContent({ className, ...props }: TabsPrimitive.Panel.Props) {
  return (
    <TabsPrimitive.Panel
      data-slot="tabs-content"
      className={cn("flex-1 text-sm outline-none", className)}
      {...props}
    />
  )
}

export { Tabs, TabsList, TabsTrigger, TabsContent }
