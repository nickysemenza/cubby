import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { TaskFilters } from "@cubby/schemas/project";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { FieldEnumValue } from "~/domains/fields/ui/field-enum-value";
import { SubtaskProgress } from "~/domains/task/ui/subtask-progress";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import {
  entityDisplayImageKey,
  type EntityDisplayImageMap,
  useEntityDisplayImages,
} from "~/entity/entity-media/entity-display-images";
import { task } from "~/integrations/tanstack-query/generated/domains/task.gen";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { ForwardIcon } from "~/ui/icons/forward.gen";
import { Badge } from "~/ui/primitives/badge";
import { Description } from "~/ui/primitives/description";
import { EmptyState } from "~/ui/primitives/empty-state";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { NoneValue } from "~/ui/primitives/none-value";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

type ActionableTasksOut = Awaited<ReturnType<typeof task.listActionable.call>>;
type ActionableTaskOut = ActionableTasksOut["next"][number];
type BlockedTaskOut = ActionableTasksOut["blocked"][number];

const lookupDisplayImage = (
  displayImages: EntityDisplayImageMap,
  entityKind: "task" | "project",
  entityId: string,
) => displayImages[entityDisplayImageKey({ entityKind, entityId })] ?? null;

/** A single chain node (task or project) as a linked breadcrumb chip. */
function ChainNodeLink({
  node,
  displayImages,
}: {
  // A blocked-reason chain node names its entity by public id only — `id` IS
  // the shortcode, so it serves both the link target and the preview fetch.
  node: {
    id: string;
    name: string;
    type: "task" | "project";
  };
  displayImages: EntityDisplayImageMap;
}) {
  return (
    <EntityRefLink
      displayImage={lookupDisplayImage(displayImages, node.type, node.id)}
      entity={node.type}
      id={node.id}
      name={node.name}
    />
  );
}

/** One blocked reason: a "marked blocked" badge (manual) or a chain of breadcrumb chips. */
function BlockedReasonChips({
  reason,
  displayImages,
}: {
  reason: BlockedTaskOut["reasons"][number];
  displayImages: EntityDisplayImageMap;
}) {
  if (reason.kind === "manual") {
    return <Badge variant="destructive">marked blocked</Badge>;
  }
  return (
    <Row gap="xs" align="center" wrap>
      {reason.chain.map((node, i) => (
        <Row key={`${node.type}:${node.id}`} gap="xs" align="center">
          {i > 0 && (
            <ForwardIcon
              aria-hidden
              className="size-3 shrink-0 text-muted-foreground"
            />
          )}
          <ChainNodeLink node={node} displayImages={displayImages} />
        </Row>
      ))}
    </Row>
  );
}

/** Actionable tasks arrive pre-sorted by task.listActionable; this report
 * preserves that server order without paging or client sorting. */
function TaskRows({
  rows,
  displayImages,
}: {
  rows: ActionableTaskOut[];
  displayImages: EntityDisplayImageMap;
}) {
  return (
    <StaticTable
      rows={rows}
      rowKey={(t) => t.id}
      columns={[
        {
          id: "column-0",
          header: "Task",
          headClassName: "w-64",
          cell: (t) => (
            <Row align="center" gap="xs" className="min-w-0">
              <EntityRefLink
                displayImage={lookupDisplayImage(displayImages, "task", t.id)}
                entity="task"
                data={{ id: t.id, name: t.name }}
              />
              <SubtaskProgress
                done={t.doneSubtaskCount}
                total={t.subtaskCount}
              />
            </Row>
          ),
        },
        {
          id: "column-1",
          header: "Status",
          headClassName: "w-32",
          cell: (t) => (
            <FieldEnumValue entity="task" field="status" value={t.status} />
          ),
        },
        {
          id: "column-2",
          header: "Project",
          headClassName: "w-40",
          cell: (t) => {
            const projectId = fieldValueOf(t.fields.projectId);
            return projectId && t.projectName ? (
              <EntityRefLink
                displayImage={lookupDisplayImage(
                  displayImages,
                  "project",
                  projectId,
                )}
                entity="project"
                data={{
                  id: projectId,
                  name: t.projectName,
                }}
              />
            ) : (
              <NoneValue />
            );
          },
        },
        {
          id: "column-3",
          header: "Due",
          headClassName: "w-28",
          cell: (t) => (
            <DateDisplay
              start={t.due?.start ?? null}
              end={t.due?.end ?? null}
            />
          ),
        },
      ]}
    />
  );
}

/** The `/tasks?view=next` surface: Next / Someday / Blocked, from `task.listActionable`. */
export function NextTasks({ filters }: { filters: TaskFilters }) {
  const { data, isLoading, isError, error, refetch } = useQuery(
    task.listActionable.queryOptions(filters),
  );

  if (isError) {
    return (
      <InlineLoadFailure
        error={error}
        title="tasks"
        onRetry={() => void refetch()}
      />
    );
  }

  if (isLoading || !data) {
    return <LoadingLine align="center" label="Loading tasks…" />;
  }

  return <NextTasksBody data={data} />;
}

function NextTasksBody({ data }: { data: ActionableTasksOut }) {
  const imageRefs = useMemo(
    () => [
      ...[...data.next, ...data.later].flatMap((task) => {
        const projectId = fieldValueOf(task.fields.projectId);
        return [
          { entityKind: "task" as const, entityId: task.id },
          ...(projectId
            ? [{ entityKind: "project" as const, entityId: projectId }]
            : []),
        ];
      }),
      ...data.blocked.flatMap((blocked) => [
        { entityKind: "task" as const, entityId: blocked.task.id },
        ...blocked.reasons.flatMap((reason) =>
          reason.kind !== "manual"
            ? reason.chain.map((node) => ({
                entityKind: node.type,
                entityId: node.id,
              }))
            : [],
        ),
      ]),
    ],
    [data],
  );
  const displayImages = useEntityDisplayImages(imageRefs);

  return (
    <Stack gap="lg">
      <Description size="xs">
        Next is an actionable-work renderer: it includes open top-level tasks
        and explains blockers. Compatible project, trade, search, and due-date
        filters are applied by the server.
      </Description>
      <Section
        headingAs="h2"
        title="Next"
        caption="Unblocked tasks you can act on now."
      >
        {data.next.length === 0 ? (
          <EmptyState size="inline">
            Nothing next right now — everything open is blocked or set aside.
            Clear active filters or unblock a task below.
          </EmptyState>
        ) : (
          <TaskRows rows={data.next} displayImages={displayImages} />
        )}
      </Section>

      {data.later.length > 0 && (
        <Disclosure summary="Someday" meta={data.later.length}>
          <TaskRows rows={data.later} displayImages={displayImages} />
        </Disclosure>
      )}

      <Section
        headingAs="h2"
        title="Blocked"
        caption="Open tasks waiting on something else, with the chain of why."
      >
        {data.blocked.length === 0 ? (
          <EmptyState size="inline">Nothing is blocked.</EmptyState>
        ) : (
          <Stack gap="md">
            {data.blocked.map((bt) => (
              <Stack key={bt.task.id} gap="xs">
                <Row gap="sm" align="center">
                  <EntityRefLink
                    displayImage={lookupDisplayImage(
                      displayImages,
                      "task",
                      bt.task.id,
                    )}
                    entity="task"
                    data={{
                      id: bt.task.id,
                      name: bt.task.name,
                    }}
                  />
                  <FieldEnumValue
                    entity="task"
                    field="status"
                    value={bt.task.status}
                  />
                  <SubtaskProgress
                    done={bt.task.doneSubtaskCount}
                    total={bt.task.subtaskCount}
                  />
                </Row>
                <Stack gap="tight" className="pl-6">
                  {bt.reasons.map((reason) => (
                    <BlockedReasonChips
                      key={`${reason.kind}:${reason.chain.map(({ id }) => id).join(":")}`}
                      reason={reason}
                      displayImages={displayImages}
                    />
                  ))}
                </Stack>
              </Stack>
            ))}
          </Stack>
        )}
      </Section>
    </Stack>
  );
}
