import { cn } from "cn";
import type { ReactNode } from "react";

function Kbd({ className, ...props }: React.ComponentProps<"kbd">) {
  return (
    // oxlint-disable-next-line react/forbid-elements -- Kbd primitive owns the raw <kbd> element.
    <kbd
      data-slot="kbd"
      className={cn(
        "pointer-events-none inline-flex h-5 w-fit min-w-5 items-center justify-center gap-1 rounded-chip border border-border bg-fill-2 px-1 font-mono text-2xs font-medium text-muted-foreground select-none in-data-[slot=tooltip-content]:border-background/20 in-data-[slot=tooltip-content]:bg-background/15 in-data-[slot=tooltip-content]:text-background [&_svg:not([class*='size-'])]:size-3",
        className,
      )}
      {...props}
    />
  );
}

function KbdGroup({ className, ...props }: React.ComponentProps<"kbd">) {
  return (
    // oxlint-disable-next-line react/forbid-elements -- KbdGroup primitive owns the raw <kbd> grouping element.
    <kbd
      data-slot="kbd-group"
      className={cn("inline-flex items-center gap-1", className)}
      {...props}
    />
  );
}

function KeyHint({
  keys,
  children,
}: {
  keys: string[];
  children: ReactNode;
}) {
  return (
    <span>
      <KbdGroup>
        {keys.map((key) => (
          <Kbd key={key}>{key}</Kbd>
        ))}
      </KbdGroup>{" "}
      {children}
    </span>
  );
}

export { Kbd, KbdGroup, KeyHint };
