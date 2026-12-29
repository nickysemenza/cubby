import {
  OUTING_KIND_LABELS,
  PLACE_KIND_LABELS,
  type OutingKind,
  type PlaceKind,
} from "@cubby/schemas/outing-fields";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { outing } from "~/integrations/tanstack-query/generated/domains/outing.gen";
import { formatPlainDate } from "~/lib/date-format";
import { RecordList, RecordRow } from "~/ui/domain/record-list";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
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
  const [knownSubPlaces, setKnownSubPlaces] = useState<{
    placeId: string;
    has: boolean;
  }>({ placeId: place.id, has: false });

  const placeOutingsQuery = useQuery({
    ...outing.placeOutings.queryOptions({
      placeId: place.id,
      includeDescendants,
    }),
    placeholderData: (previous) =>
      previous?.placeId === place.id ? previous : undefined,
  });
  const data = placeOutingsQuery.data;
  const loadedHasSubPlaces = (data?.childPlaces.length ?? 0) > 0;

  useEffect(() => {
    if (loadedHasSubPlaces) {
      setKnownSubPlaces((prev) =>
        prev.placeId === place.id && prev.has
          ? prev
          : { placeId: place.id, has: true },
      );
    }
  }, [loadedHasSubPlaces, place.id]);

  const hasSubPlaces =
    loadedHasSubPlaces ||
    (knownSubPlaces.placeId === place.id && knownSubPlaces.has);

  return (
    <Stack gap="sm">
      {place.ancestors.length > 1 && (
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
      )}

      {hasSubPlaces && (
        <Row align="center" justify="between" gap="xs">
          <Description size="xs">
            {data && data.outings.length > 0
              ? countLabel(data.outings.length, "outing")
              : null}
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
          title="outings"
          error={placeOutingsQuery.error}
          onRetry={() => {
            void placeOutingsQuery.refetch();
          }}
        />
      ) : !data || data.outings.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No outings recorded at this place
          {includeDescendants && hasSubPlaces ? " or its sub-places" : ""} yet.
        </p>
      ) : (
        <RecordList aria-label="Outings">
          {data.outings.map((item) => (
            <RecordRow
              key={item.id}
              primary={
                <Row align="center" wrap gap="xs">
                  <EntityRefLink
                    entity="outing"
                    id={item.id}
                    name={item.name}
                  />
                  {item.placeName && item.placeName !== place.name && (
                    <Badge variant="outline" size="xs">
                      {item.placeName}
                    </Badge>
                  )}
                </Row>
              }
              secondary={
                <span className="font-mono text-xs text-muted-foreground tabular-nums">
                  {formatOutingDates(item.startDate, item.endDate)}
                </span>
              }
              trailing={
                <Badge variant="secondary" size="xs">
                  {outingKindLabel(item.kind)}
                </Badge>
              }
              clip={false}
            />
          ))}
        </RecordList>
      )}
    </Stack>
  );
};
