import { useMemo } from "react";
import { z } from "zod";

import { formatCount } from "~/lib/number-format";
import { Description } from "~/ui/primitives/description";
import { Disclosure } from "~/ui/surfaces/disclosure";

const details = z.object({
  locations: z.array(z.object({ lat: z.number(), lon: z.number() })).optional(),
  categoryLabel: z.string().optional(),
  classification: z.string().optional(),
  displayName: z.string().optional(),
  labels: z.array(z.string()).optional(),
  averageHeartRateBPM: z.number().optional(),
});
function parse(data: string) {
  try {
    return details.safeParse(JSON.parse(data)).data;
  } catch {
    return undefined;
  }
}

export function Trace({
  points,
  label,
  route = false,
}: {
  points: { x: number; y: number }[];
  label: string;
  route?: boolean;
}) {
  if (points.length < 2) return null;
  let left = Infinity,
    right = -Infinity,
    top = -Infinity,
    bottom = Infinity;
  for (const { x, y } of points) {
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.max(top, y);
    bottom = Math.min(bottom, y);
  }
  const width = right - left || 1;
  const height = top - bottom || 1;
  const scale = route ? Math.min(540 / width, 152 / height) : undefined;
  const sx = scale ?? 540 / width;
  const sy = scale ?? 152 / height;
  const path = points
    .map(
      ({ x, y }) =>
        (280 + (x - (left + right) / 2) * sx).toFixed(2) +
        "," +
        (86 - (y - (top + bottom) / 2) * sy).toFixed(2),
    )
    .join(" ");
  return (
    <figure>
      <svg
        viewBox="0 0 560 172"
        className="w-full text-primary"
        role="img"
        aria-label={label}
      >
        <polyline
          fill="none"
          stroke="currentColor"
          strokeLinejoin="round"
          strokeWidth={route ? 2.5 : 1.5}
          points={path}
        />
      </svg>
      <figcaption className="text-sm text-muted-foreground">{label}</figcaption>
    </figure>
  );
}

export function Reading({ data }: { data: string }) {
  const record = useMemo(() => parse(data), [data]);
  const locations = record?.locations;
  const latitude = locations?.[0]?.lat ?? 0;
  const summary = [
    record?.displayName,
    record?.classification,
    record?.categoryLabel,
    ...(record?.labels ?? []),
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <>
      {summary && <strong>{summary}</strong>}
      {record?.averageHeartRateBPM != null && (
        <Description>
          Average heart rate · {formatCount(record.averageHeartRateBPM, 1)} bpm
        </Description>
      )}
      {locations && (
        <Trace
          route
          label={"Workout route · " + formatCount(locations.length) + " points"}
          points={locations.map(({ lat, lon }) => ({
            x: lon * Math.cos((latitude * Math.PI) / 180),
            y: lat,
          }))}
        />
      )}
      <Disclosure summary="Source details" keepFolded>
        <pre className="max-h-72 overflow-auto text-xs break-all whitespace-pre-wrap">
          {data}
        </pre>
      </Disclosure>
    </>
  );
}
