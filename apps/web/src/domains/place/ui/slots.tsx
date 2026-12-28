import {
  OUTING_KIND_LABELS,
  PLACE_KIND_LABELS,
  type OutingKind,
  type PlaceKind,
} from "@cubby/schemas/outing-fields";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { outing } from "~/integrations/tanstack-query/generated/domains/outing.gen";
import { formatPlainDate } from "~/lib/date-format";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { EmptyState } from "~/ui/primitives/empty-state";
import { InlineLoadFailure } from "~/ui/primitives/inline-load-failure";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

function placeKindLabel(value: string): string {
  return value in PLACE_KIND_LABELS
    ? PLACE_KIND_LABELS[value as PlaceKind]
    : value;
}

function outingKindLabel(value: string): string {
  return value in OUTING_KIND_LABELS
    ? OUTING_KIND_LABELS[value as OutingKind]
    : value;
}

function formatOutingDates(startDate: string, endDate: string | null): string {
  const start = formatPlainDate(startDate);
  if (!endDate || endDate === startDate) return start;
  return `${start} – ${formatPlainDate(endDate)}`;
}

export const PlaceOutingsSlot: DetailSlotComponent<"place"> = ({
  record: place,
}) => {
  const [includeDescendants, setIncludeDescendants] = useState(true);
  const placeOutingsQuery = useQuery(
    outing.placeOutings.queryOptions({
      placeId: place.id,
      includeDescendants,
    }),
  );
  const data = placeOutingsQuery.data;
  const hasSubPlaces = (data?.childPlaces.length ?? 0) > 0;

  return (
    <Stack gap="sm">
      {place.ancestors.length > 1 && (
        <Panel tone="muted" title="Place hierarchy" headingAs="h3">
          <Row align="center" wrap gap="xs">
            {[...place.ancestors].reverse().map((ancestor, index) => (
              <Row key={ancestor.id} align="center" gap="xs">
                {index > 0 && (
                  <span aria-hidden className="text-xs text-muted-foreground">
                    /
                  </span>
                )}
                <EntityRefLink
                  entity="place"
                  id={ancestor.id}
                  name={ancestor.name}
                  qualifier={placeKindLabel(ancestor.kind)}
                />
              </Row>
            ))}
          </Row>
        </Panel>
      )}

      {hasSubPlaces && (
        <Row align="center" justify="between" gap="xs">
          <Description size="xs">
            {data ? countLabel(data.outings.length, "outing") : null}
          </Description>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            aria-pressed={includeDescendants}
            onClick={() => setIncludeDescendants((value) => !value)}
            className="text-xs text-link aria-pressed:bg-well aria-pressed:text-foreground"
          >
            Include sub-places
          </Button>
        </Row>
      )}

      {placeOutingsQuery.isPending ? (
        <LoadingLine label="Loading outings…" />
      ) : placeOutingsQuery.isError ? (
        <InlineLoadFailure
          what="outings"
          error={placeOutingsQuery.error}
          onRetry={() => {
            void placeOutingsQuery.refetch();
          }}
        />
      ) : !data || data.outings.length === 0 ? (
        <EmptyState size="inline">
          No outings recorded at this place
          {includeDescendants && hasSubPlaces ? " or its sub-places" : ""} yet.
        </EmptyState>
      ) : (
        <Stack as="ul" gap="xs">
          {data.outings.map((item) => (
            <li
              key={item.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-border/60 bg-sheet px-2.5 py-1.5 text-sm"
            >
              <Row align="center" wrap gap="xs">
                <span className="font-mono text-xs text-muted-foreground">
                  {formatOutingDates(item.startDate, item.endDate)}
                </span>
                <EntityRefLink entity="outing" id={item.id} name={item.name} />
                {item.placeName && item.placeName !== place.name && (
                  <Badge variant="outline" size="xs">
                    {item.placeName}
                  </Badge>
                )}
              </Row>
              <Badge variant="secondary" size="xs">
                {outingKindLabel(item.kind)}
              </Badge>
            </li>
          ))}
        </Stack>
      )}
    </Stack>
  );
};
