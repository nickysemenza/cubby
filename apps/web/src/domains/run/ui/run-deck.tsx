import { cn } from "cn";

import { Badge } from "~/ui/primitives/badge";

import type { AnnunciatorTile, AnnunciatorTileId } from "./run-annunciator";

const TILE_TONE: Record<AnnunciatorTile["severity"], string> = {
  quiet: "border-border bg-card text-muted-foreground",
  info: "border-info/35 bg-info-surface text-foreground",
  warning: "border-warning/45 bg-warning-surface text-warning-ink",
  fault: "border-destructive/50 bg-destructive-surface text-destructive",
};

/** Summary shows alerts only. Telemetry lists all readings and marks the first issue. */
export function AnnunciatorStrip({
  tiles,
  mode = "full",
  onSelectTile,
}: {
  tiles: readonly AnnunciatorTile[];
  /** `compact` shows only lit/fault tiles as crisp pills; `full` renders the 8-tile control band. */
  mode?: "compact" | "full";
  onSelectTile?: (id: AnnunciatorTileId) => void;
}) {
  if (mode === "compact") {
    const lit = tiles.filter(
      (tile) =>
        (tile.id !== "state" || tile.firstOut) &&
        (tile.firstOut ||
          tile.severity === "fault" ||
          tile.severity === "warning"),
    );
    if (lit.length === 0) return null;
    return (
      <div
        className="flex flex-wrap items-center gap-1.5"
        aria-label="Active run alerts"
      >
        {lit.map((tile) => (
          <button
            key={tile.id}
            type="button"
            onClick={() => onSelectTile?.(tile.id)}
            title={tile.detail ?? `${tile.label}: ${tile.value}`}
            className={cn(
              "inline-flex min-w-0 flex-wrap items-center gap-1.5 rounded-chip border px-2 py-0.5 text-left text-2xs font-medium wrap-anywhere tabular-nums transition-colors",
              TILE_TONE[tile.severity],
              onSelectTile && "cursor-pointer hover:brightness-95",
            )}
          >
            {tile.firstOut ? (
              <Badge variant="warning" size="xs">
                First issue
              </Badge>
            ) : null}
            <span className="text-xs">{tile.label}</span>
            <span className="font-medium">{tile.value}</span>
            {tile.detail ? (
              <span className="min-w-0 opacity-85">· {tile.detail}</span>
            ) : null}
          </button>
        ))}
      </div>
    );
  }

  return (
    <div
      className="grid grid-cols-2 gap-x-4 @[36rem]/telemetry:grid-cols-4"
      aria-label="Run health"
      data-testid="run-annunciator-band"
    >
      {tiles.map((tile) => (
        <button
          key={tile.id}
          type="button"
          onClick={() => onSelectTile?.(tile.id)}
          className={cn(
            "flex min-w-0 flex-col gap-1 border-t border-border px-1 py-2.5 text-left transition-colors",
            onSelectTile && "cursor-pointer hover:bg-well",
          )}
        >
          <div className="flex flex-wrap items-center gap-1">
            <span className="min-w-0 text-xs wrap-anywhere text-muted-foreground">
              {tile.label}
            </span>
            {tile.firstOut ? (
              <Badge variant="warning" size="xs">
                First issue
              </Badge>
            ) : null}
          </div>
          <span
            className={cn(
              "text-sm font-medium wrap-anywhere tabular-nums",
              tile.severity === "fault" && "text-destructive",
              tile.severity === "warning" && "text-warning-ink",
              tile.severity === "info" && "text-link",
            )}
          >
            {tile.value}
          </span>
          {tile.detail ? (
            <span className="text-xs wrap-anywhere text-muted-foreground">
              {tile.detail}
            </span>
          ) : null}
          {tile.ratio !== undefined ? (
            <span
              aria-hidden="true"
              className="mt-0.5 block h-1 w-full overflow-hidden rounded-full bg-well"
            >
              <span
                className={cn(
                  "block h-full rounded-full transition-[width] duration-300",
                  tile.severity === "fault"
                    ? "bg-destructive"
                    : tile.severity === "warning"
                      ? "bg-warning"
                      : "bg-running",
                )}
                style={{ width: `${Math.round(tile.ratio * 100)}%` }}
              />
            </span>
          ) : null}
        </button>
      ))}
    </div>
  );
}
