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
import { RecordList, RecordRow } from "~/ui/domain/record-list";
import { Badge } from "~/ui/primitives/badge";
import { Description } from "~/ui/primitives/description";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

function setTypeLabel(value: string): string {
  return Object.hasOwn(OUTING_SET_TYPE_LABELS, value)
    ? OUTING_SET_TYPE_LABELS[value as OutingSetType]
    : value;
}

function outingKindLabel(value: string): string {
  return Object.hasOwn(OUTING_KIND_LABELS, value)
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

  const setCountSummary =
    activity && activity.totalCreditedSetCount > 0
      ? activity.totalCreditedSetCount === activity.directSetCount
        ? null
        : `${countLabel(activity.directSetCount, "direct set")} · ${countLabel(activity.totalCreditedSetCount, "total credited set")} including groups`
      : null;

  return (
    <Stack gap="md">
      {(artist.groups.length > 0 || artist.members.length > 0) && (
        <Stack gap="sm">
          {artist.groups.length > 0 && (
            <Stack gap="xs">
              <h3 className="text-xs font-medium text-muted-foreground">
                Member of
              </h3>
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
              <h3 className="text-xs font-medium text-muted-foreground">
                Members
              </h3>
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
      )}

      <Stack gap="xs">
        {setCountSummary && (
          <Description size="xs">{setCountSummary}</Description>
        )}
        {activityQuery.isPending ? (
          <LoadingLine label="Loading sets…" />
        ) : activityQuery.isError ? (
          <InlineLoadFailure
            title="sets"
            error={activityQuery.error}
            onRetry={() => {
              void activityQuery.refetch();
            }}
          />
        ) : !activity || activity.sets.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No sets credited to this artist yet.
          </p>
        ) : (
          <RecordList aria-label="Sets">
            {activity.sets.map((set) => (
              <RecordRow
                key={set.setId}
                primary={
                  <Row align="center" wrap gap="xs">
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
                }
                secondary={
                  <span className="font-mono text-xs text-muted-foreground tabular-nums">
                    {formatPlainDate(set.date)}
                  </span>
                }
                trailing={
                  <Row align="center" gap="xs">
                    <Badge variant="secondary" size="xs">
                      {setTypeLabel(set.setType)}
                    </Badge>
                    <Badge variant="outline" size="xs">
                      {outingKindLabel(set.outingKind)}
                    </Badge>
                    {!set.direct && (
                      <Badge variant="plum" size="xs">
                        Via group
                      </Badge>
                    )}
                  </Row>
                }
                clip={false}
              />
            ))}
          </RecordList>
        )}
      </Stack>

      {artist.linkedProducts.length > 0 && (
        <Stack gap="xs">
          <h3 className="text-xs font-medium text-muted-foreground">
            Linked merch & products
          </h3>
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
        </Stack>
      )}
    </Stack>
  );
};
