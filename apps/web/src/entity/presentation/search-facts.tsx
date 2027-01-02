import type { SearchDestination } from "@cubby/schemas/search";
import { useQueryClient } from "@tanstack/react-query";
import { cn } from "cn";
import { Suspense } from "react";

import { entitySearchFacts } from "~/entity/display/entity-display";
import { entities } from "~/entity/entities";
import { useEntityMetadata } from "~/entity/metadata";
import { Facts, FactsDensityProvider } from "~/ui/domain/facts";

function useSearchFacts(
  item: SearchDestination,
  excludeNegativeBoolean = false,
) {
  const queryClient = useQueryClient();
  useEntityMetadata(item.entityKind);
  return entitySearchFacts(
    queryClient,
    item.entityKind,
    item.fieldFacts ?? {},
  ).filter(
    (fact) =>
      fact.value !== null &&
      (!excludeNegativeBoolean || !fact.isNegativeBoolean),
  );
}

function LoadedRowFacts({
  item,
  compact = false,
}: {
  item: SearchDestination;
  compact?: boolean;
}) {
  const facts = useSearchFacts(item, compact);

  if (compact) {
    // Show at most one crisp trailing metric on compact command palette rows;
    // the preview pane displays every fact with its full label.
    const primary = facts.at(-1);
    if (!primary) return null;
    return (
      <span className="shrink-0 text-right text-xs text-muted-foreground tabular-nums">
        {primary.showLabel ? `${primary.label}: ` : null}
        <span className="text-foreground">{primary.value}</span>
      </span>
    );
  }
  if (facts.length === 0) return null;

  return (
    <div className="flex shrink-0 flex-wrap items-baseline justify-end gap-x-3 gap-y-0.5 text-xs tabular-nums">
      {facts.map((fact) => {
        const valueTitle =
          typeof fact.value === "string" || typeof fact.value === "number"
            ? `${fact.label}: ${fact.value}`
            : fact.label;
        return (
          <span
            key={fact.key}
            className="inline-flex max-w-44 items-baseline gap-1 truncate"
            title={valueTitle}
          >
            {fact.showLabel ? (
              <span className="text-muted-foreground">{fact.label}:</span>
            ) : null}
            <span className="truncate text-foreground">{fact.value}</span>
          </span>
        );
      })}
    </div>
  );
}

/**
 * Compact facts rendered beside a search row. Sizes to content without forcing
 * a wide empty grid or inheriting table-cell flex stacking rules.
 */
export function SearchFacts({
  item,
  compact = false,
  className,
}: {
  item: SearchDestination;
  compact?: boolean;
  className?: string;
}) {
  if (!item.fieldFacts || Object.keys(item.fieldFacts).length === 0)
    return null;
  return (
    <div className={cn("min-w-0 shrink-0", className)}>
      <FactsDensityProvider density="compact">
        <Suspense fallback={null}>
          <LoadedRowFacts item={item} compact={compact} />
        </Suspense>
      </FactsDensityProvider>
    </div>
  );
}

function LoadedPreviewFacts({ item }: { item: SearchDestination }) {
  const facts = useSearchFacts(item);
  if (facts.length === 0) return null;

  return (
    <Facts
      layout="list"
      facts={facts.map(({ key, label, value }) => ({ id: key, label, value }))}
    />
  );
}

/** Full labeled key-value facts for the command palette live preview pane. */
export function SearchPreviewFacts({ item }: { item: SearchDestination }) {
  if (!item.fieldFacts || Object.keys(item.fieldFacts).length === 0)
    return null;
  return (
    <FactsDensityProvider density="compact">
      <Suspense fallback={null}>
        <LoadedPreviewFacts item={item} />
      </Suspense>
    </FactsDensityProvider>
  );
}

/** Non-interactive shortcode badge safe inside both `role="option"` and links. */
export function SearchShortcode({
  item,
  className,
}: {
  item: SearchDestination;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "shrink-0 font-mono text-2xs text-muted-foreground tabular-nums",
        className,
      )}
      title={`${entities[item.entityKind].label} · ${item.id}`}
    >
      {item.id}
    </span>
  );
}
