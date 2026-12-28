import {
  OUTING_KIND_LABELS,
  OUTING_SET_TYPE_LABELS,
  type OutingKind,
  type OutingSetType,
} from "@cubby/schemas/outing-fields";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQuery } from "@tanstack/react-query";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { outing } from "~/integrations/tanstack-query/generated/domains/outing.gen";
import { formatPlainDate } from "~/lib/date-format";
import { Badge } from "~/ui/primitives/badge";
import { Description } from "~/ui/primitives/description";
import { EmptyState } from "~/ui/primitives/empty-state";
import { InlineLoadFailure } from "~/ui/primitives/inline-load-failure";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

function setTypeLabel(value: string): string {
  return value in OUTING_SET_TYPE_LABELS
    ? OUTING_SET_TYPE_LABELS[value as OutingSetType]
    : value;
}

function outingKindLabel(value: string): string {
  return value in OUTING_KIND_LABELS
    ? OUTING_KIND_LABELS[value as OutingKind]
    : value;
}

export const ArtistActivitySlot: DetailSlotComponent<"artist"> = ({
  record: artist,
}) => {
  const activityQuery = useQuery(
    outing.artistActivity.queryOptions({ artistId: artist.id }),
  );
  const activity = activityQuery.data;

  return (
    <Stack gap="md">
      {(artist.groups.length > 0 || artist.members.length > 0) && (
        <Panel tone="muted" title="Group & member hierarchy" headingAs="h3">
          <Stack gap="sm">
            {artist.groups.length > 0 && (
              <Stack gap="xs">
                <Description size="xs">Member of</Description>
                <Row wrap gap="xs">
                  {artist.groups.map((group) => (
                    <EntityRefLink
                      key={group.id}
                      entity="artist"
                      id={group.id}
                      name={group.name}
                    />
                  ))}
                </Row>
              </Stack>
            )}
            {artist.members.length > 0 && (
              <Stack gap="xs">
                <Description size="xs">Members</Description>
                <Row wrap gap="xs">
                  {artist.members.map((member) => (
                    <EntityRefLink
                      key={member.id}
                      entity="artist"
                      id={member.id}
                      name={member.name}
                    />
                  ))}
                </Row>
              </Stack>
            )}
          </Stack>
        </Panel>
      )}

      <Panel
        tone="record"
        title="Sets seen"
        headingAs="h3"
        caption={
          activity
            ? activity.totalCreditedSetCount === activity.directSetCount
              ? countLabel(activity.directSetCount, "direct set")
              : `${countLabel(activity.directSetCount, "direct set")} · ${countLabel(activity.totalCreditedSetCount, "total credited set")} including groups`
            : undefined
        }
      >
        {activityQuery.isPending ? (
          <LoadingLine label="Loading sets…" />
        ) : activityQuery.isError ? (
          <InlineLoadFailure
            what="sets"
            error={activityQuery.error}
            onRetry={() => {
              void activityQuery.refetch();
            }}
          />
        ) : !activity || activity.sets.length === 0 ? (
          <EmptyState size="inline">
            No sets credited to this artist yet.
          </EmptyState>
        ) : (
          <Stack as="ul" gap="xs">
            {activity.sets.map((set) => (
              <li
                key={set.setId}
                className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-border/60 bg-sheet px-2.5 py-1.5 text-sm"
              >
                <Row align="center" wrap gap="xs">
                  <span className="font-mono text-xs text-muted-foreground">
                    {formatPlainDate(set.date)}
                  </span>
                  <EntityRefLink
                    entity="outing"
                    id={set.outingId}
                    name={set.outingName}
                  />
                  {set.placeName && (
                    <Description as="span" size="xs">
                      @ {set.placeName}
                    </Description>
                  )}
                  {set.stage && (
                    <Badge variant="outline" size="xs">
                      {set.stage}
                    </Badge>
                  )}
                </Row>
                <Row align="center" gap="xs">
                  <Badge variant="secondary" size="xs">
                    {setTypeLabel(set.setType)}
                  </Badge>
                  <Badge variant="outline" size="xs">
                    {outingKindLabel(set.outingKind)}
                  </Badge>
                  {!set.direct && (
                    <Badge variant="plum" size="xs">
                      via group
                    </Badge>
                  )}
                </Row>
              </li>
            ))}
          </Stack>
        )}
      </Panel>

      <Panel tone="record" title="Linked merch & products" headingAs="h3">
        {artist.linkedProducts.length === 0 ? (
          <EmptyState size="inline">
            No merch, vinyl, or catalog products linked to this artist yet.
          </EmptyState>
        ) : (
          <Row wrap gap="xs">
            {artist.linkedProducts.map((item) => (
              <EntityRefLink
                key={item.id}
                entity="product"
                id={item.id}
                name={item.name}
              />
            ))}
          </Row>
        )}
      </Panel>
    </Stack>
  );
};
