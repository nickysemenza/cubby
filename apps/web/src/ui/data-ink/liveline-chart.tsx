import { cn } from "cn";
import type {
  HoverPoint,
  Liveline,
  LivelinePoint,
  ReferenceLine,
} from "liveline";
import { useSyncExternalStore, type ComponentProps } from "react";

import { useChartTokens } from "~/lib/chart-theme";
import { useColorScheme } from "~/lib/hooks/use-appearance";
import { browserOnlyLazy } from "~/ui/primitives/browser-only-lazy";

export type { HoverPoint, LivelinePoint, ReferenceLine } from "liveline";

function LiveBox() {
  return <div style={{ width: "100%", height: "100%" }} />;
}

/** Client-only: Liveline paints a 60fps canvas the server never sees. */
const LazyLiveline = browserOnlyLazy<ComponentProps<typeof Liveline>>(
  import.meta.env.SSR
    ? null
    : () => import("liveline").then((module) => ({ default: module.Liveline })),
  LiveBox,
);

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

function subscribeReducedMotion(onChange: () => void) {
  const media = window.matchMedia?.(REDUCED_MOTION);
  media?.addEventListener?.("change", onChange);
  return () => media?.removeEventListener?.("change", onChange);
}

function usePrefersReducedMotion() {
  return useSyncExternalStore(
    subscribeReducedMotion,
    () => window.matchMedia?.(REDUCED_MOTION).matches ?? false,
    () => false,
  );
}

export interface LivelineCardProps {
  data: LivelinePoint[];
  /** The latest value; Liveline eases the line toward it. */
  value: number;
  /** CSS color; defaults to `--chart-1`. */
  color?: string;
  /** Force a theme; the Run Telemetry Deck cockpit passes `dark`. */
  theme?: "light" | "dark";
  /** Visible window in seconds. */
  window?: number;
  paused?: boolean;
  loading?: boolean;
  emptyText?: string;
  referenceLine?: ReferenceLine;
  formatValue?: (value: number) => string;
  formatTime?: (time: number) => string;
  onHover?: (point: HoverPoint | null) => void;
  /** Accessible summary of what streams, such as "Context tokens, live". */
  ariaLabel: string;
  /** Plot height in px. */
  height?: number;
  className?: string;
}

/**
 * Real-time streaming telemetry (live context tokens, tool latency) on a
 * Liveline canvas in Orchard chrome: grid, minimal badge, scrub, reference
 * line. Reduced motion turns off the pulse and snaps instead of easing.
 */
export function LivelineCard({
  data,
  value,
  color,
  theme,
  window: windowSecs,
  paused,
  loading,
  emptyText,
  referenceLine,
  formatValue,
  formatTime,
  onHover,
  ariaLabel,
  height = 120,
  className,
}: LivelineCardProps) {
  const tokens = useChartTokens();
  const scheme = useColorScheme();
  const reducedMotion = usePrefersReducedMotion();
  return (
    <div
      data-slot="liveline-card"
      className={cn("min-w-0", className)}
      style={{ height }}
    >
      <span className="sr-only">{ariaLabel}</span>
      <LazyLiveline
        data={data}
        value={value}
        theme={theme ?? scheme}
        color={tokens.resolveColor(color ?? "var(--chart-1)")}
        window={windowSecs}
        grid
        badge
        badgeVariant="minimal"
        momentum={false}
        scrub
        paused={paused}
        loading={loading}
        emptyText={emptyText}
        referenceLine={referenceLine}
        formatValue={formatValue}
        formatTime={formatTime}
        onHover={onHover}
        pulse={!reducedMotion}
        lerpSpeed={reducedMotion ? 1 : undefined}
        style={{ width: "100%", height: "100%" }}
      />
    </div>
  );
}
