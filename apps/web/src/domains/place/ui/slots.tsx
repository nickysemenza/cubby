import {
  OUTING_KIND_LABELS,
  PLACE_KIND_LABELS,
  type OutingKind,
  type PlaceKind,
} from "@cubby/schemas/outing-fields";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { outing } from "~/integrations/tanstack-query/generated/domains/outing.gen";
import { formatPlainDate } from "~/lib/date-format";
import { Badge } from "~/ui/primitives/badge";
import { Description } from "~/ui/primitives/description";
import { EmptyState } from "~/ui/primitives/empty-state";
import { Label } from "~/ui/primitives/label";
import { Spinner } from "~/ui/primitives/spinner";
import { Switch } from "~/ui/primitives/switch";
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
  const toggleId = useId();
  const placeOutingsQuery = useQuery(
    outing.placeOutings.queryOptions({
      placeId: place.id,
      includeDescendants,
    }),
  );
  const data = placeOutingsQuery.data;

  return (
    <Stack gap="md">
      {place.ancestors.length > 0 && (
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

      {data && data.childPlaces.length > 0 && (
        <Panel
          tone="record"
          title="Sub-places"
          headingAs="h3"
          caption={countLabel(data.childPlaces.length, "nested place")}
        >
          <Row wrap gap="xs">
            {data.childPlaces.map((child) => (
              <EntityRefLink
                key={child.id}
                entity="place"
                id={child.id}
                name={child.name}
                qualifier={
                  child.locality
                    ? `${placeKindLabel(child.kind)} · ${child.locality}`
                    : placeKindLabel(child.kind)
                }
              />
            ))}
          </Row>
        </Panel>
      )}

      <Panel
        tone="record"
        title="Outings"
        headingAs="h3"
        caption={data ? countLabel(data.outings.length, "outing") : undefined}
        actions={
          <Label htmlFor={toggleId} className="cursor-pointer">
            <Switch
              id={toggleId}
              size="sm"
              checked={includeDescendants}
              onCheckedChange={setIncludeDescendants}
            />
            <span>Include sub-places</span>
          </Label>
        }
      >
        {placeOutingsQuery.isPending ? (
          <Row align="center" gap="xs">
            <Spinner />
            <Description size="xs">Loading outings…</Description>
          </Row>
        ) : !data || data.outings.length === 0 ? (
          <EmptyState size="inline">
            No outings recorded at this place
            {includeDescendants ? " or its sub-places" : ""} yet.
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
                <Badge variant="secondary" size="xs">
                  {outingKindLabel(item.kind)}
                </Badge>
              </li>
            ))}
          </Stack>
        )}
      </Panel>
    </Stack>
  );
};
