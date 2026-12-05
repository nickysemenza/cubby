import type { NocTopologyData } from "@cubby/schemas/observability";
import { cn } from "cn";

import { formatDuration } from "~/lib/format-duration";
import { formatCount } from "~/lib/number-format";

const QUIET_HATCH =
  "repeating-linear-gradient(135deg, color-mix(in oklab, var(--muted-foreground) 22%, transparent) 0 1px, transparent 1px 5px)";

const hourLabel = (hour: number) => `${String(hour).padStart(2, "0")}:00`;

/**
 * All 24 Pacific hours on one hairline strip: the 23:00–07:00 quiet band is
 * hatched, each hour's Neon wakes draw as a bar, and a wake inside quiet
 * hours that nothing scheduled is flagged red.
 */
export function NocNeonTimeline({
  timeline,
  observed,
}: {
  timeline: NocTopologyData["neonTimeline"];
  observed: boolean;
}) {
  const peak = Math.max(1, ...timeline.map((hour) => hour.wakes));
  const unexpected = timeline.filter((hour) => hour.unexpectedQuietWake);
  const total = timeline.reduce((sum, hour) => sum + hour.wakes, 0);
  return (
    <section
      aria-label="Neon wakes by Pacific hour"
      data-noc-timeline=""
      className="flex shrink-0 items-center gap-3 border-b border-border bg-card px-3 py-1"
    >
      <div className="flex w-36 shrink-0 flex-col text-xs leading-4">
        <span className="font-medium">Neon wakes · 24h PT</span>
        <span className="font-mono text-muted-foreground tabular-nums">
          {observed ? `${formatCount(total)} wakes` : "Not observed"}
          {unexpected.length ? (
            <span className="text-destructive">
              {" "}
              · {formatCount(unexpected.length)} unexpected
            </span>
          ) : null}
        </span>
      </div>
      <ol className="grid min-w-0 flex-1 grid-cols-24 gap-px">
        {timeline.map((hour) => {
          const detail = [
            `${hourLabel(hour.hourPacific)} PT`,
            `${formatCount(hour.wakes)} ${hour.wakes === 1 ? "wake" : "wakes"}`,
            hour.maxAcquireMs
              ? `slowest acquire ${formatDuration(hour.maxAcquireMs)}`
              : null,
            hour.quietHour ? "quiet hours" : null,
            hour.quietNoProgressClaims
              ? `${formatCount(hour.quietNoProgressClaims)} quiet no-progress ${hour.quietNoProgressClaims === 1 ? "claim" : "claims"}`
              : null,
            hour.unexpectedQuietWake ? "unexpected quiet-hour wake" : null,
          ]
            .filter(Boolean)
            .join(" · ");
          return (
            <li
              key={hour.hourPacific}
              title={detail}
              data-quiet={hour.quietHour}
              data-unexpected={hour.unexpectedQuietWake}
              className="flex min-w-0 flex-col gap-0.5"
            >
              <span
                className="relative flex h-5 items-end overflow-hidden rounded-[2px] border-b border-border"
                style={
                  hour.quietHour ? { backgroundImage: QUIET_HATCH } : undefined
                }
              >
                {hour.wakes ? (
                  <span
                    aria-hidden
                    className={cn(
                      "w-full rounded-t-[1px]",
                      hour.unexpectedQuietWake
                        ? "bg-destructive"
                        : "bg-running",
                    )}
                    style={{
                      height: `${Math.max(15, (100 * hour.wakes) / peak)}%`,
                    }}
                  />
                ) : null}
              </span>
              <span
                aria-hidden
                className={cn(
                  "h-3.5 font-mono text-xs leading-3.5 text-muted-foreground tabular-nums",
                  hour.hourPacific % 6 !== 0 && "invisible",
                )}
              >
                {String(hour.hourPacific).padStart(2, "0")}
              </span>
              <span className="sr-only">{detail}</span>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
