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
        {lit.map((tile) => {
          const content = (
            <>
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
            </>
          );
          const className = cn(
            "inline-flex min-w-0 flex-wrap items-center gap-1.5 rounded-chip border px-2 py-0.5 text-left text-2xs font-medium wrap-anywhere tabular-nums transition-colors",
            TILE_TONE[tile.severity],
            onSelectTile &&
              "cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:hover)]:hover:brightness-95",
          );
          const title = tile.detail ?? `${tile.label}: ${tile.value}`;
          return onSelectTile ? (
            <button
              key={tile.id}
              type="button"
              onClick={() => onSelectTile(tile.id)}
              title={title}
              className={className}
            >
              {content}
            </button>
          ) : (
            <div key={tile.id} title={title} className={className}>
              {content}
            </div>
          );
        })}
      </div>
    );
  }

  return (
    <div
      className="grid grid-cols-2 gap-x-4 @[36rem]/telemetry:grid-cols-4"
      aria-label="Run health"
      data-testid="run-annunciator-band"
    >
      {tiles.map((tile) => {
        const ratio =
          tile.ratio !== undefined
            ? Math.max(0, Math.min(1, tile.ratio))
            : undefined;
        const content = (
          <>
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
            {ratio !== undefined ? (
              <span
                aria-hidden="true"
                className="mt-0.5 block h-1 w-full overflow-hidden rounded-full bg-well"
              >
                <span
                  className={cn(
                    "block h-full w-full origin-left rounded-full transition-transform duration-(--brand-motion-standard) ease-cozy motion-reduce:transition-none",
                    tile.severity === "fault"
                      ? "bg-destructive"
                      : tile.severity === "warning"
                        ? "bg-warning"
                        : "bg-running",
                  )}
                  style={{ transform: `scaleX(${ratio})` }}
                />
              </span>
            ) : null}
          </>
        );
        const className = cn(
          "flex min-w-0 flex-col gap-1 border-t border-border px-1 py-2.5 text-left transition-colors",
          onSelectTile &&
            "cursor-pointer rounded-chip outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:hover)]:hover:bg-fill-2",
        );
        return onSelectTile ? (
          <button
            key={tile.id}
            type="button"
            onClick={() => onSelectTile(tile.id)}
            className={className}
          >
            {content}
          </button>
        ) : (
          <div key={tile.id} className={className}>
            {content}
          </div>
        );
      })}
    </div>
  );
}
