import { type Entity, entitySchema } from "@cubby/schemas/entity";
import { kernelStageLabel } from "@cubby/schemas/field-envelope-presentation";
import type { NeedsYouPage } from "@cubby/schemas/kernel/work";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { entityLabel, entityPluralLabel } from "~/entity/entities";
import { useMachineryActions } from "~/entity/machinery/record-machinery";
import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { formatCount } from "~/lib/number-format";
import { EmptyState } from "~/ui/feedback/empty-state";
import { ErrorDisplay } from "~/ui/feedback/error-display";
import { Disclosure } from "~/ui/layout/disclosure";
import { Row } from "~/ui/layout/row";
import { Section } from "~/ui/layout/section";
import { Stack } from "~/ui/layout/stack";
import { Button } from "~/ui/primitives/button";
import { Skeleton } from "~/ui/primitives/skeleton";
import { RecordPillHost } from "~/ui/records/record-pill";

const PAGE_SIZE = 50;

type NeedsYouItem = NeedsYouPage["items"][number];

type GapGroup = NonNullable<NeedsYouPage["groups"]>[number];

const sentenceCase = (text: string) =>
  text.charAt(0).toUpperCase() + text.slice(1);

function kindCount(group: GapGroup, entity: Entity | undefined) {
  const label = entity
    ? group.count === 1
      ? entityLabel(entity)
      : entityPluralLabel(entity)
    : group.entity;
  return `${formatCount(group.count)} ${label}`;
}

/**
 * One cluster: its oldest record and, when the gap offers one or two actions,
 * each as one answer for every record in the cluster.
 */
function NeedsYouCluster({
  entity,
  item,
}: {
  entity: Entity;
  item: NeedsYouItem;
}) {
  const actions = useMachineryActions({ entity, id: item.shortcode });
  const cluster = useMutation(machinery.decideCluster.mutationOptions());
  const offered = item.actions.length <= 2 ? item.actions : [];
  // A Drift approval approves one exact proposal: never a whole cluster. A
  // purchaser answer always goes through the cluster, which offers it.
  const many =
    (item.cluster.count > 1 ||
      offered.some((action) => action.field === "purchaser")) &&
    !offered.some((action) => action.field === "approval");
  const decided = many
    ? cluster.isSuccess && cluster.data.applied > 0
    : actions.decided;
  const error = many ? cluster.error : actions.error;
  return (
    <li className="py-1">
      <Row wrap align="center" gap="sm" className="min-h-8 gap-y-1">
        <EntityRefLink entity={entity} id={item.shortcode} />
        {item.cluster.count > 1 ? (
          <span className="text-xs text-muted-foreground tabular-nums">
            and {formatCount(item.cluster.count - 1)} more
          </span>
        ) : null}
        {item.stage !== "needs_you" ? (
          <span className="text-xs text-muted-foreground">
            {kernelStageLabel(item.stage)}
          </span>
        ) : null}
        {!decided
          ? offered.map((action) => (
              <Button
                key={`${action.channel}:${action.kind}:${action.label}`}
                size="xs"
                variant="outline"
                disabled={actions.pending || cluster.isPending}
                onClick={() =>
                  many
                    ? cluster.mutate({
                        cluster: item.cluster.key,
                        action: {
                          channel: action.channel,
                          kind: action.kind,
                          field: action.field,
                          label: action.label,
                        },
                      })
                    : actions.act(action)
                }
              >
                {many && item.cluster.count > 1
                  ? `${action.label} · all ${formatCount(item.cluster.count)}`
                  : action.label}
              </Button>
            ))
          : null}
        <output className="text-xs text-muted-foreground">
          {decided
            ? many
              ? `Answered ${formatCount(cluster.data?.applied ?? 0)}`
              : actions.notice
            : null}
        </output>
      </Row>
      {error ? (
        <ErrorDisplay
          error={error}
          title="this decision"
          onRetry={
            many
              ? () => cluster.variables && cluster.mutate(cluster.variables)
              : actions.retry
          }
        />
      ) : null}
    </li>
  );
}

function GapRecords({ group, entity }: { group: GapGroup; entity?: Entity }) {
  const [offset, setOffset] = useState(0);
  const read = useQuery(
    machinery.needsYou.queryOptions({
      group: { entity: group.entity, firstGap: group.firstGap },
      limit: PAGE_SIZE,
      offset,
    }),
  );

  if (read.isPending)
    return <Skeleton aria-label="Loading records" className="h-7 w-full" />;
  if (read.isError) {
    return (
      <ErrorDisplay
        error={read.error}
        title="these records"
        onRetry={() => void read.refetch()}
      />
    );
  }

  // Each row is a cluster; page through clusters, not records.
  const { items, clusterCount: count } = read.data;
  return (
    <Stack gap="xs">
      {items.length === 0 ? (
        <EmptyState size="inline">No records on this page.</EmptyState>
      ) : entity ? (
        <RecordPillHost host="prose">
          <ul>
            {items.map((item) => (
              <NeedsYouCluster
                key={item.shortcode}
                entity={entity}
                item={item}
              />
            ))}
          </ul>
        </RecordPillHost>
      ) : (
        <p className="font-mono text-xs break-words text-muted-foreground">
          {items.map((item) => item.shortcode).join(", ")}
        </p>
      )}
      {count > items.length || offset > 0 ? (
        <Row wrap align="center" gap="sm">
          {items.length > 0 ? (
            <p className="text-xs text-muted-foreground tabular-nums">
              Records {formatCount(offset + 1)}–
              {formatCount(offset + items.length)} of {formatCount(count)}
            </p>
          ) : null}
          <Button
            size="xs"
            variant="outline"
            disabled={offset === 0}
            onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
          >
            Previous
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={offset + items.length >= count}
            onClick={() => setOffset(offset + PAGE_SIZE)}
          >
            Next
          </Button>
        </Row>
      ) : null}
    </Stack>
  );
}

function GapLine({ group }: { group: GapGroup }) {
  const entity = entitySchema.safeParse(group.entity).data;
  return (
    <li className="border-b border-hairline-soft py-1.5 last:border-b-0">
      <Disclosure
        summary={sentenceCase(group.firstGap)}
        meta={kindCount(group, entity)}
      >
        <GapRecords group={group} entity={entity} />
      </Disclosure>
    </li>
  );
}

export function NeedsYou() {
  const read = useQuery(machinery.needsYou.queryOptions({ summary: true }));
  return (
    <Section
      headingAs="h2"
      title="Needs you"
      count={read.data ? formatCount(read.data.count) : undefined}
    >
      {read.isPending ? (
        <Stack gap="xs" aria-busy="true" aria-label="Loading Needs you">
          <Skeleton className="h-7 w-full" />
          <Skeleton className="h-7 w-full" />
          <Skeleton className="h-7 w-2/3" />
        </Stack>
      ) : read.isError ? (
        <ErrorDisplay
          error={read.error}
          title="Needs you"
          onRetry={() => void read.refetch()}
        />
      ) : read.data.count === 0 ? (
        <EmptyState size="inline">Nothing needs you.</EmptyState>
      ) : (
        <ul>
          {read.data.groups?.map((group) => (
            <GapLine
              key={JSON.stringify([group.entity, group.firstGap])}
              group={group}
            />
          ))}
        </ul>
      )}
    </Section>
  );
}
