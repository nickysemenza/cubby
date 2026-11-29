import { type Entity, entitySchema } from "@cubby/schemas/entity";
import { kernelStageLabel } from "@cubby/schemas/field-envelope-presentation";
import { type KernelStage, kernelStage } from "@cubby/schemas/kernel/stage";
import type { NeedsYouPage } from "@cubby/schemas/kernel/work";
import { useQuery } from "@tanstack/react-query";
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

/** One gap on one record kind: the line the member scans before opening it. */
interface GapGroup {
  key: string;
  stage: KernelStage;
  entity: Entity | null;
  kind: string;
  gap: string;
  items: NeedsYouItem[];
}

const sentenceCase = (text: string) =>
  text.charAt(0).toUpperCase() + text.slice(1);

/** Groups the loaded page; the endpoint pages records, not gaps. */
function groupByGap(items: readonly NeedsYouItem[]): GapGroup[] {
  const groups = new Map<string, GapGroup>();
  for (const item of items) {
    const key = JSON.stringify([item.stage, item.entity, item.firstGap]);
    const group = groups.get(key);
    if (group) group.items.push(item);
    else
      groups.set(key, {
        key,
        stage: item.stage,
        entity: entitySchema.safeParse(item.entity).data ?? null,
        kind: item.entity,
        gap: sentenceCase(item.firstGap),
        items: [item],
      });
  }
  return [...groups.values()].sort(
    (a, b) =>
      kernelStage.options.indexOf(a.stage) -
        kernelStage.options.indexOf(b.stage) ||
      b.items.length - a.items.length ||
      a.gap.localeCompare(b.gap),
  );
}

function kindCount(group: GapGroup) {
  const count = group.items.length;
  const label = group.entity
    ? count === 1
      ? entityLabel(group.entity)
      : entityPluralLabel(group.entity)
    : group.kind;
  return `${formatCount(count)} ${label}`;
}

/** A record and, when its gap offers exactly one action, that decision beside it. */
function NeedsYouRecord({
  entity,
  item,
}: {
  entity: Entity;
  item: NeedsYouItem;
}) {
  const actions = useMachineryActions({ entity, id: item.shortcode });
  const action = item.actions.length === 1 ? item.actions[0] : null;
  return (
    <li className="py-1">
      <Row wrap align="center" gap="sm" className="min-h-8 gap-y-1">
        <EntityRefLink entity={entity} id={item.shortcode} />
        {action && !actions.decided ? (
          <Button
            size="xs"
            variant="outline"
            disabled={actions.pending}
            onClick={() => actions.act(action)}
          >
            {action.label}
          </Button>
        ) : null}
        <output className="text-xs text-muted-foreground">
          {actions.decided ? actions.notice : null}
        </output>
      </Row>
      {actions.error ? (
        <ErrorDisplay
          error={actions.error}
          title="this decision"
          onRetry={actions.retry}
        />
      ) : null}
    </li>
  );
}

function GapLine({ group }: { group: GapGroup }) {
  const entity = group.entity;
  return (
    <li className="border-b border-hairline-soft py-1.5 last:border-b-0">
      <Disclosure
        summary={
          <>
            {group.gap}
            <span className="font-normal text-muted-foreground tabular-nums">
              {" · "}
              {kindCount(group)}
            </span>
          </>
        }
      >
        {entity ? (
          <RecordPillHost host="prose">
            <ul className="pb-1">
              {group.items.map((item) => (
                <NeedsYouRecord
                  key={item.shortcode}
                  entity={entity}
                  item={item}
                />
              ))}
            </ul>
          </RecordPillHost>
        ) : (
          <p className="font-mono text-xs break-words text-muted-foreground">
            {group.items.map((item) => item.shortcode).join(", ")}
          </p>
        )}
      </Disclosure>
    </li>
  );
}

function GapLines({ groups }: { groups: readonly GapGroup[] }) {
  return (
    <ul>
      {groups.map((group) => (
        <GapLine key={group.key} group={group} />
      ))}
    </ul>
  );
}

/**
 * The kernel's member gaps, one line per gap and record kind; a line opens in
 * place to its records. Needs-you-stage lines lead without a subheading, since
 * the section title already names them; other stages follow under their own.
 */
export function NeedsYou() {
  const [offset, setOffset] = useState(0);
  const read = useQuery(
    machinery.needsYou.queryOptions(
      offset === 0 ? {} : { limit: PAGE_SIZE, offset },
    ),
  );
  const groups = read.data ? groupByGap(read.data.items) : [];
  const otherStages = kernelStage.options.filter(
    (stage) =>
      stage !== "needs_you" && groups.some((group) => group.stage === stage),
  );
  const ownGroups = groups.filter((group) => group.stage === "needs_you");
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
        <Stack gap="sm">
          {ownGroups.length ? <GapLines groups={ownGroups} /> : null}
          {otherStages.map((stage) => (
            <Section
              key={stage}
              headingAs="h3"
              compact
              title={kernelStageLabel(stage)}
            >
              <GapLines
                groups={groups.filter((group) => group.stage === stage)}
              />
            </Section>
          ))}
          {read.data.count > read.data.items.length || offset > 0 ? (
            <Row wrap align="center" gap="sm">
              <p className="text-xs text-muted-foreground tabular-nums">
                Records {formatCount(offset + 1)}–
                {formatCount(offset + read.data.items.length)} of{" "}
                {formatCount(read.data.count)}
              </p>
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
                disabled={offset + read.data.items.length >= read.data.count}
                onClick={() => setOffset(offset + PAGE_SIZE)}
              >
                Next
              </Button>
            </Row>
          ) : null}
        </Stack>
      )}
    </Section>
  );
}
