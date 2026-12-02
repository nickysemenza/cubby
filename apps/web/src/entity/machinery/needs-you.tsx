import { type Entity, entitySchema } from "@cubby/schemas/entity";
import { kernelStageLabel } from "@cubby/schemas/field-envelope-presentation";
import { GROUP_ANSWER_FIELD } from "@cubby/schemas/kernel/stage";
import type { NeedsYouPage } from "@cubby/schemas/kernel/work";
import { useInfiniteQuery, useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { entityLabel, entityPluralLabel } from "~/entity/entities";
import {
  RecordMachinery,
  useMachineryActions,
} from "~/entity/machinery/record-machinery";
import { Picker } from "~/entity/picker/picker";
import { cursorQueryOptions } from "~/integrations/tanstack-query/cursor-query-options";
import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { formatCount } from "~/lib/number-format";
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-table/static-table";
import { EmptyState } from "~/ui/feedback/empty-state";
import { ErrorDisplay } from "~/ui/feedback/error-display";
import { Disclosure } from "~/ui/layout/disclosure";
import { Row } from "~/ui/layout/row";
import { Section } from "~/ui/layout/section";
import { Stack } from "~/ui/layout/stack";
import { Button } from "~/ui/primitives/button";
import { Checkbox } from "~/ui/primitives/checkbox";
import { Skeleton } from "~/ui/primitives/skeleton";
import { RecordPillHost } from "~/ui/records/record-pill";
import { DateDisplay } from "~/ui/values/date-display";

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

// Discard a draft answer when refreshed evidence changes the displayed question.
function questionKey(item: NeedsYouItem) {
  return JSON.stringify([
    item.shortcode,
    item.firstGap,
    item.since,
    item.actions,
  ]);
}

function NeedsYouCluster({
  entity,
  item,
  individual = false,
  onRefresh,
}: {
  entity: Entity;
  item: NeedsYouItem;
  individual?: boolean;
  onRefresh?: () => void;
}) {
  const actions = useMachineryActions({ entity, id: item.shortcode });
  const decision = useMutation(machinery.decide.mutationOptions());
  const [choice, setChoice] = useState("");
  const groupActions = item.actions.filter(
    (action) => action.field === GROUP_ANSWER_FIELD,
  );
  const offered =
    individual || item.actions.length <= 2 ? item.actions : groupActions;
  // A Drift approval approves one exact proposal: never a whole cluster.
  const many =
    !individual &&
    item.cluster.count > 1 &&
    !groupActions.length &&
    !offered.some((action) => action.field === "approval");
  const inline =
    !many &&
    offered.length > 0 &&
    offered.every((action) => action.field !== "approval");
  const decided = inline ? decision.isSuccess : actions.decided;
  const error = inline ? decision.error : actions.error;
  const Wrapper = individual ? "div" : "li";
  return (
    <Wrapper className="py-1">
      <Row wrap align="center" gap="sm" className="min-h-8 gap-y-1">
        {!individual ? (
          <EntityRefLink entity={entity} id={item.shortcode} />
        ) : null}
        {!individual && item.descendantCount !== null ? (
          <span className="text-xs text-muted-foreground tabular-nums">
            Covers {formatCount(item.descendantCount)}{" "}
            {item.descendantCount === 1 ? "record" : "records"}
          </span>
        ) : !individual && item.cluster.count > 1 ? (
          <span className="text-xs text-muted-foreground tabular-nums">
            and {formatCount(item.cluster.count - 1)} more
          </span>
        ) : null}
        {item.stage !== "needs_you" ? (
          <span className="text-xs text-muted-foreground">
            {kernelStageLabel(item.stage)}
          </span>
        ) : null}
        {!decided && inline ? (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              const action = offered[Number(choice)];
              if (choice === "" || !action) return;
              const form = event.currentTarget;
              decision.mutate(
                {
                  entity,
                  id: item.shortcode,
                  decisions: [
                    {
                      channel: action.channel,
                      kind: action.kind,
                      subject: action.subject,
                      field: action.field,
                      ...(action.value === undefined
                        ? {}
                        : { value: action.value }),
                    },
                  ],
                  basis: {
                    input: item.firstGap,
                    since: item.since,
                    actions: item.actions,
                  },
                },
                {
                  onSuccess: () => {
                    form
                      .closest(individual ? "tr" : "li")
                      ?.nextElementSibling?.querySelector<HTMLElement>("button")
                      ?.focus();
                  },
                  onError: () => {
                    setChoice("");
                    onRefresh?.();
                  },
                },
              );
            }}
            className="inline-flex items-center gap-2"
          >
            <Picker
              mode="choose"
              compact
              label={`Answer for ${item.shortcode}`}
              placeholder="Choose an answer"
              value={choice}
              onValueChange={(value) => setChoice(value ?? "")}
              options={offered.map((action, index) => ({
                value: String(index),
                label: action.label,
              }))}
            />
            <Button
              type="submit"
              size="xs"
              variant="outline"
              disabled={choice === "" || decision.isPending}
            >
              Apply
            </Button>
          </form>
        ) : !decided && !many ? (
          offered.map((action) => (
            <Button
              key={`${action.channel}:${action.kind}:${action.label}`}
              size="xs"
              variant="outline"
              disabled={actions.pending}
              onClick={() => actions.act(action)}
            >
              {action.label}
            </Button>
          ))
        ) : null}
        <output className="text-xs text-muted-foreground">
          {decided ? (inline ? "Answered" : actions.notice) : null}
        </output>
      </Row>
      {error ? (
        <ErrorDisplay
          error={error}
          title="this decision"
          onRetry={
            inline
              ? () => {
                  decision.reset();
                  onRefresh?.();
                }
              : actions.retry
          }
        />
      ) : null}
      {!individual && item.cluster.count > 1 ? (
        <Disclosure summary="Review individual records">
          <Link
            to="/work"
            search={{ cluster: item.cluster.key }}
            className="text-link hover:underline"
          >
            Open this review group
          </Link>
          <ClusterRecords cluster={item.cluster.key} />
        </Disclosure>
      ) : null}
    </Wrapper>
  );
}

export function ClusterRecords({ cluster }: { cluster: string }) {
  const [pages, setPages] = useState<string[]>([]);
  const offset = pages.length * PAGE_SIZE;
  const cursor = pages.at(-1);
  const [selected, setSelected] = useState<NeedsYouItem[]>([]);
  const [choice, setChoice] = useState("");
  const bulk = useMutation(machinery.decideCluster.mutationOptions());
  const read = useQuery(
    machinery.needsYou.queryOptions({ cluster, limit: PAGE_SIZE, cursor }),
  );
  if (read.isPending)
    return <Skeleton aria-label="Loading records" className="h-7 w-full" />;
  if (read.isError)
    return (
      <ErrorDisplay
        error={read.error}
        title="these records"
        onRetry={() => void read.refetch()}
      />
    );
  const entity = entitySchema.safeParse(read.data.items[0]?.entity).data;
  if (!entity)
    return (
      <Stack gap="xs">
        <EmptyState size="inline">No records on this page.</EmptyState>
        {offset > 0 ? (
          <Button
            size="xs"
            variant="outline"
            onClick={() => {
              setSelected([]);
              setChoice("");
              setPages([]);
            }}
          >
            First page
          </Button>
        ) : null}
      </Stack>
    );
  const chosen = selected;
  const options =
    (chosen[0]?.actions.length ?? 0) <= 2
      ? (chosen[0]?.actions ?? []).filter(
          (action) =>
            action.field !== "approval" && action.field !== GROUP_ANSWER_FIELD,
        )
      : [];
  const action = choice === "" ? undefined : options[Number(choice)];
  const compatible =
    action &&
    chosen.every(
      (item) =>
        item.actions.length <= 2 &&
        item.actions.some(
          (candidate) =>
            candidate.channel === action.channel &&
            candidate.kind === action.kind &&
            candidate.field === action.field &&
            candidate.label === action.label,
        ),
    );
  return (
    <Stack gap="xs">
      {chosen.length ? (
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (choice === "" || !action || !compatible) return;
            bulk.mutate(
              {
                cluster,
                action: {
                  channel: action.channel,
                  kind: action.kind,
                  field: action.field,
                  label: action.label,
                },
                selected: chosen.map((item) => ({
                  entity,
                  id: item.shortcode,
                  basis: {
                    input: item.firstGap,
                    since: item.since,
                    actions: item.actions,
                  },
                })),
              },
              {
                onSuccess: () => {
                  setSelected([]);
                  setChoice("");
                  void read.refetch();
                },
                onError: () => {
                  setSelected([]);
                  setChoice("");
                  void read.refetch();
                },
              },
            );
          }}
        >
          <span className="text-xs">
            {formatCount(chosen.length)} selected on this page
          </span>
          <Picker
            mode="choose"
            compact
            label="Answer selected records"
            placeholder="Choose an answer"
            value={choice}
            onValueChange={(value) => {
              setChoice(value ?? "");
            }}
            options={options.map((item, index) => ({
              value: String(index),
              label: item.label,
            }))}
          />
          <Button
            type="submit"
            size="xs"
            variant="outline"
            disabled={!compatible || bulk.isPending}
          >
            Apply to selected
          </Button>
        </form>
      ) : null}
      {bulk.error ? (
        <ErrorDisplay
          error={bulk.error}
          title="selected decisions"
          onRetry={() => {
            bulk.reset();
            void read.refetch();
          }}
        />
      ) : null}
      <StaticTable
        aria-label="Individual decisions"
        rows={read.data.items}
        rowKey={(item) => item.shortcode}
        columns={
          [
            {
              id: "select",
              header: "Select",
              cell: (item) => (
                <Checkbox
                  aria-label={`Select ${item.shortcode}`}
                  disabled={
                    item.holdKind === "paid_spend" ||
                    item.actions.some(
                      (action) => action.field === GROUP_ANSWER_FIELD,
                    )
                  }
                  checked={selected.some(
                    (row) => row.shortcode === item.shortcode,
                  )}
                  onCheckedChange={(checked) => {
                    setSelected((previous) =>
                      checked
                        ? [...previous, item]
                        : previous.filter(
                            (row) => row.shortcode !== item.shortcode,
                          ),
                    );
                    setChoice("");
                  }}
                />
              ),
            },
            {
              id: "record",
              header: "Record",
              rowHeader: true,
              cell: (item) => (
                <EntityRefLink entity={entity} id={item.shortcode} />
              ),
            },
            {
              id: "reason",
              header: "Evidence / reason",
              cellClassName: "whitespace-normal",
              cell: (item) => item.firstGap,
            },
            {
              id: "effect",
              header: "Effect",
              cellClassName: "whitespace-normal",
              cell: (item) => (
                <Disclosure summary="Inspect evidence and effects">
                  <div className="grid min-w-0 gap-2 text-xs">
                    <RecordMachinery entity={entity} id={item.shortcode} />
                  </div>
                </Disclosure>
              ),
            },
            {
              id: "answer",
              header: "Answer",
              cell: (item) => (
                <NeedsYouCluster
                  key={questionKey(item)}
                  entity={entity}
                  item={item}
                  individual
                  onRefresh={() => void read.refetch()}
                />
              ),
            },
          ] satisfies StaticTableColumn<NeedsYouItem>[]
        }
      />
      {read.data.count > PAGE_SIZE || offset > 0 ? (
        <Row gap="sm" align="center">
          <span className="text-xs text-muted-foreground">
            Records {formatCount(offset + 1)}–
            {formatCount(offset + read.data.items.length)} of{" "}
            {formatCount(read.data.count)}
          </span>
          <Button
            size="xs"
            variant="outline"
            disabled={offset === 0}
            onClick={() => {
              setSelected([]);
              setChoice("");
              setPages(pages.slice(0, -1));
            }}
          >
            Previous
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={!read.data.nextCursor}
            onClick={() => {
              setSelected([]);
              setChoice("");
              if (read.data.nextCursor)
                setPages([...pages, read.data.nextCursor]);
            }}
          >
            Next
          </Button>
        </Row>
      ) : null}
    </Stack>
  );
}

function GapRecords({ group, entity }: { group: GapGroup; entity?: Entity }) {
  const [pages, setPages] = useState<string[]>([]);
  const offset = pages.length * PAGE_SIZE;
  const cursor = pages.at(-1);
  const read = useQuery(
    machinery.needsYou.queryOptions({
      group: { key: group.key },
      limit: PAGE_SIZE,
      cursor,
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
                key={questionKey(item)}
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
              Groups {formatCount(offset + 1)}–
              {formatCount(offset + items.length)} of {formatCount(count)}
            </p>
          ) : null}
          <Button
            size="xs"
            variant="outline"
            disabled={offset === 0}
            onClick={() => setPages(pages.slice(0, -1))}
          >
            Previous
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={!read.data.nextCursor}
            onClick={() =>
              read.data?.nextCursor &&
              setPages([...pages, read.data.nextCursor])
            }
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
        meta={
          <>
            {kindCount(group, entity)} · {group.reconciler} · {group.gapKind}
            {group.holdKind
              ? ` · ${group.holdKind.replaceAll("_", " ")}`
              : null}
            {" · Since "}
            <DateDisplay timestamp={group.since} clock="day" />
          </>
        }
      >
        <GapRecords group={group} entity={entity} />
      </Disclosure>
    </li>
  );
}

export function NeedsYou() {
  const read = useInfiniteQuery(
    cursorQueryOptions(
      machinery.needsYou,
      { summary: true },
      (page) => page.nextCursor ?? undefined,
    ),
  );
  const first = read.data?.pages[0];
  return (
    <Section
      headingAs="h2"
      title="Needs you"
      count={first ? formatCount(first.recordCount ?? first.count) : undefined}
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
      ) : first?.count === 0 ? (
        <EmptyState size="inline">Nothing needs you.</EmptyState>
      ) : (
        <>
          <ul>
            {read.data.pages
              .flatMap((page) => page.groups ?? [])
              .map((group) => (
                <GapLine key={group.key} group={group} />
              ))}
          </ul>
          {read.hasNextPage && (
            <Button
              variant="outline"
              disabled={read.isFetchingNextPage}
              onClick={() => void read.fetchNextPage()}
            >
              Load more groups
            </Button>
          )}
        </>
      )}
    </Section>
  );
}
