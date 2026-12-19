import type { PlacesReport } from "@cubby/schemas/plot";
import { countLabel } from "@cubby/schemas/values/pluralize";
import type { EChartsCoreOption } from "echarts/core";
import { useMemo, useState, type ReactNode } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { tooltipRowsHtml, useChartTokens } from "~/lib/chart-theme";
import { formatCount, formatDecimal } from "~/lib/number-format";
import { ChartCard, type ChartRowsDatum } from "~/ui/data-ink/chart-card";
import { EChart } from "~/ui/data-ink/echarts";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";

function formatCoords(lat: number, lng: number, precision = 3): string {
  const ns = lat >= 0 ? "N" : "S";
  const ew = lng >= 0 ? "E" : "W";
  return `${formatDecimal(Math.abs(lat), precision)}°${ns}, ${formatDecimal(Math.abs(lng), precision)}°${ew}`;
}

export interface VenueMapChartProps {
  clusters: PlacesReport["clusters"];
  unmappedCount: number;
  title?: ReactNode;
  meta?: ReactNode;
  footer?: ReactNode;
}

/**
 * Reusable Orchard geographic scatter map over recorded Place coordinates.
 * Renders colocated venue clusters with proportional bubbles on an offline
 * longitude/latitude graticule — never calls external geocoders or tile servers.
 */
export function VenueMapChart({
  clusters,
  unmappedCount,
  title = "Recorded venue map",
  meta,
  footer,
}: VenueMapChartProps) {
  const tokens = useChartTokens();
  const [selectedClusterId, setSelectedClusterId] = useState<string | null>(
    null,
  );

  const selectedCluster = useMemo(
    () => clusters.find((c) => c.clusterId === selectedClusterId) ?? null,
    [clusters, selectedClusterId],
  );

  const option = useMemo<EChartsCoreOption>(() => {
    const lats = clusters.map((c) => c.latitude);
    const lngs = clusters.map((c) => c.longitude);
    const minLat = lats.length > 0 ? Math.min(...lats) : 24;
    const maxLat = lats.length > 0 ? Math.max(...lats) : 50;
    const minLng = lngs.length > 0 ? Math.min(...lngs) : -125;
    const maxLng = lngs.length > 0 ? Math.max(...lngs) : -66;
    const meanLatRad = (((minLat + maxLat) / 2) * Math.PI) / 180;
    const cosLat = Math.max(0.25, Math.cos(meanLatRad));
    const latSpan = maxLat - minLat;
    const lngSpan = maxLng - minLng;
    const latPad = Math.max(1.2, latSpan * 0.16);
    const lngPad = Math.max(1.2 / cosLat, lngSpan * 0.16);
    const maxVisits = Math.max(1, ...clusters.map((c) => c.visitCount));

    return {
      animation: false,
      grid: { top: 18, right: 20, bottom: 32, left: 48 },
      tooltip: {
        trigger: "item",
        backgroundColor: tokens.card,
        borderColor: tokens.border,
        textStyle: {
          color: tokens.foreground,
          fontFamily: tokens.fontSans,
          fontSize: 12,
        },
        formatter: (params: {
          data?: {
            name?: string;
            visits?: number;
            sets?: number;
            lat?: number;
            lng?: number;
          };
        }) => {
          const d = params.data;
          if (!d) return "";
          return tooltipRowsHtml(
            d.name ?? null,
            [
              { label: "Visits", value: formatCount(d.visits ?? 0) },
              { label: "Sets", value: formatCount(d.sets ?? 0) },
              {
                label: "Coordinates",
                value: formatCoords(d.lat ?? 0, d.lng ?? 0, 3),
              },
            ],
            tokens,
          );
        },
      },
      xAxis: {
        type: "value",
        name: "Lng",
        nameTextStyle: { color: tokens.mutedForeground, fontSize: 11 },
        min: Math.max(-180, Math.floor((minLng - lngPad) * 10) / 10),
        max: Math.min(180, Math.ceil((maxLng + lngPad) * 10) / 10),
        axisLine: { lineStyle: { color: tokens.border } },
        splitLine: { lineStyle: { color: tokens.border, type: "dashed" } },
        axisLabel: {
          color: tokens.mutedForeground,
          fontFamily: tokens.fontMono,
          fontSize: 11,
        },
      },
      yAxis: {
        type: "value",
        name: "Lat",
        nameTextStyle: { color: tokens.mutedForeground, fontSize: 11 },
        min: Math.max(-90, Math.floor((minLat - latPad) * 10) / 10),
        max: Math.min(90, Math.ceil((maxLat + latPad) * 10) / 10),
        axisLine: { lineStyle: { color: tokens.border } },
        splitLine: { lineStyle: { color: tokens.border, type: "dashed" } },
        axisLabel: {
          color: tokens.mutedForeground,
          fontFamily: tokens.fontMono,
          fontSize: 11,
        },
      },
      series: [
        {
          name: "Venues",
          type: "scatter",
          data: clusters.map((c) => ({
            value: [c.longitude, c.latitude],
            name: c.label,
            visits: c.visitCount,
            sets: c.setCount,
            lat: c.latitude,
            lng: c.longitude,
            clusterId: c.clusterId,
            symbolSize: Math.max(
              10,
              Math.min(34, 10 + Math.sqrt(c.visitCount / maxVisits) * 24),
            ),
            itemStyle: {
              color:
                c.clusterId === selectedClusterId
                  ? (tokens.palette[1] ?? "var(--chart-2)")
                  : (tokens.palette[0] ?? "var(--chart-1)"),
              opacity: 0.85,
              borderColor: tokens.card,
              borderWidth: 1.5,
            },
          })),
          label: {
            show: clusters.length <= 16,
            position: "top",
            formatter: "{b}",
            color: tokens.foreground,
            fontFamily: tokens.fontSans,
            fontSize: 11,
          },
        },
      ],
    };
  }, [clusters, tokens, selectedClusterId]);

  const rows: ChartRowsDatum[] = useMemo(
    () =>
      clusters.map((cluster) => ({
        key: cluster.clusterId,
        label: cluster.label,
        value: cluster.visitCount,
        detail: `${formatCoords(cluster.latitude, cluster.longitude, 3)} · ${countLabel(cluster.setCount, "set")}`,
        color: tokens.palette[0],
        onSelect: () => setSelectedClusterId(cluster.clusterId),
      })),
    [clusters, tokens.palette],
  );

  return (
    <ChartCard
      title={title}
      meta={
        meta ??
        `${countLabel(clusters.length, "mapped cluster")} · ${countLabel(unmappedCount, "unmapped place")} (recorded coordinates only)`
      }
      rows={rows}
      rowsLabel="Mapped venue clusters"
      formatValue={(v) => countLabel(v, "visit")}
      hideRowsToggle={clusters.length === 0}
      footer={footer}
    >
      {clusters.length === 0 ? (
        <div className="flex h-[280px] items-center justify-center">
          <p className="text-center text-sm text-muted-foreground">
            No venues in this period have recorded coordinates yet.
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          <div className="h-[280px] w-full">
            <EChart
              option={option}
              ariaLabel={`Geographic map of ${clusters.length} venue clusters`}
              interactive
              onClick={(event) => {
                const idx =
                  typeof event.dataIndex === "number" ? event.dataIndex : -1;
                const picked = clusters[idx];
                if (picked) {
                  setSelectedClusterId((prev) =>
                    prev === picked.clusterId ? null : picked.clusterId,
                  );
                }
              }}
            />
          </div>
          {selectedCluster ? (
            <div className="rounded-well border border-border bg-well p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs font-semibold text-foreground-strong">
                  {selectedCluster.label}
                </p>
                <div className="flex items-center gap-2">
                  <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                    {formatCoords(
                      selectedCluster.latitude,
                      selectedCluster.longitude,
                      4,
                    )}
                  </span>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => setSelectedClusterId(null)}
                  >
                    Clear
                  </Button>
                </div>
              </div>
              <ul className="mt-2 space-y-1.5">
                {selectedCluster.places.map((p) => (
                  <li
                    key={p.place.id}
                    className="flex flex-wrap items-center justify-between gap-2 text-xs"
                  >
                    <span className="inline-flex items-center gap-1.5">
                      <EntityRefLink
                        entity="place"
                        id={p.place.id}
                        name={p.place.name}
                      />
                      {p.coordinatesInherited ? (
                        <Badge variant="secondary" size="xs">
                          Inherited coords
                        </Badge>
                      ) : null}
                    </span>
                    <span className="shrink-0 font-mono whitespace-nowrap text-muted-foreground tabular-nums">
                      {formatCoords(p.latitude, p.longitude, 3)} ·{" "}
                      {countLabel(p.visitCount, "visit")} ·{" "}
                      {countLabel(p.setCount, "set")}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      )}
    </ChartCard>
  );
}
