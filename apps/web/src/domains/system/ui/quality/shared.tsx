import type { QualityOverview } from "@cubby/schemas/observability";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { cn } from "cn";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { isBrowserRoutedEntity } from "~/entity/entities";
import { formatCount, formatPercent } from "~/lib/number-format";
import { WarningIcon } from "~/ui/icons/warning.gen";

export type QualityData = NonNullable<QualityOverview["data"]>;

export const MONO = "font-mono tabular-nums whitespace-nowrap";
export const NUM_HEAD = "text-right";
export const NUM_CELL = `${MONO} text-right`;

const DASH = <span className="text-muted-foreground">—</span>;

/** A count; zero reads muted so the eye lands on the non-zero cells. */
export function Count({ value, tone }: { value: number; tone?: "warning" }) {
  const warn = value > 0 && tone === "warning";
  return (
    <span
      className={cn(
        "inline-flex items-center justify-end gap-1",
        value === 0 && "text-muted-foreground",
        warn && "text-warning-ink",
      )}
    >
      {warn ? <WarningIcon aria-hidden className="size-3 shrink-0" /> : null}
      {formatCount(value)}
    </span>
  );
}

/** A 0–100 percentage from the server; `null` (no population) is a dash. */
export function Pct({ value }: { value: number | null }) {
  return value === null ? DASH : <>{formatPercent(value / 100)}</>;
}

/** `part` of `whole` as a 0–100 percentage, or null when there is no whole. */
export function share(part: number, whole: number): number | null {
  return whole > 0 ? (100 * part) / whole : null;
}

/** A record shortcode as its link; unknown or unrouted codes stay plain text. */
export function CodeLink({
  code,
  name,
}: {
  code: string | null;
  name?: string;
}) {
  if (!code) return DASH;
  const parsed = parseShortcode(code);
  if (!parsed || !isBrowserRoutedEntity(parsed.type))
    return name ? (
      <span>
        {name}{" "}
        <span className={cn(MONO, "text-xs text-muted-foreground")}>
          {code}
        </span>
      </span>
    ) : (
      <span className={MONO}>{code}</span>
    );
  return (
    <EntityRefLink entity={parsed.type} id={parsed.shortcode} name={name} />
  );
}

/** Entity labels as the scorecard names them, falling back to the raw kind. */
export function entityLabels(data: QualityData) {
  const labels = new Map(
    data.entityScorecard.map((row) => [row.entityType, row.label]),
  );
  return (entityType: string) => labels.get(entityType) ?? entityType;
}
