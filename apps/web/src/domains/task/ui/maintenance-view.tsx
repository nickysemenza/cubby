import type { TaskFilters } from "@cubby/schemas/project";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";

import { ExpenseLedgerSummary } from "~/domains/expense/ui/list-columns";
import { resolveMaintenanceScope } from "~/domains/task/maintenance-scope";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { taskCaptureRequest } from "~/entity/editing/editor-requests";
import type { EntityEditDialogRequest } from "~/entity/editing/entity-edit-dialog";
import { RequestedEntityDialog } from "~/entity/editing/requested-entity-dialog";
import { EmbeddedEntityList } from "~/entity/entity-list/generic-entity-list";
import type { ListSlotProps } from "~/entity/entity-list/list-slot-types";
import { task } from "~/integrations/tanstack-query/generated/domains/task.gen";
import { householdLocalDate } from "~/lib/household-date";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { RecordList, RecordRow } from "~/ui/domain/record-list";
import { draftNumber, NumberInput, numberDraft } from "~/ui/forms/number-input";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { EmptyState } from "~/ui/primitives/empty-state";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { Label } from "~/ui/primitives/label";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

const taskColumnVisibility = {
  dataQuality: false,
  "related:task.blockedBy": false,
};

/** Disambiguate duplicate same-day completions without array-index keys. */
function keyedCompletedDates(dates: readonly string[]) {
  const seen = new Map<string, number>();
  return dates.map((date) => {
    const occurrence = (seen.get(date) ?? 0) + 1;
    seen.set(date, occurrence);
    return {
      date,
      key: occurrence === 1 ? date : `${date}#${occurrence}`,
    };
  });
}

/** Spending's year never narrows the cross-year completion evidence. */
export function MaintenanceView({
  search,
  navigate,
  filters,
}: ListSlotProps & { filters: TaskFilters }) {
  const scope = resolveMaintenanceScope(filters).taskFilters;
  const [logRequest, setLogRequest] = useState<EntityEditDialogRequest | null>(
    null,
  );
  const history = useQuery(task.maintenanceHistory.queryOptions(scope));
  // Declared slot-only search keys use the generated urlStringParam codec.
  const requestedYear =
    typeof search.maintenanceYear === "string"
      ? Number(search.maintenanceYear)
      : NaN;
  const year = isValidYear(requestedYear)
    ? requestedYear
    : Number(householdLocalDate().slice(0, 4));
  const projectIds = history.data?.projectIds ?? [];
  const datedGroups =
    history.data?.groups.filter((group) => group.completedDates.length > 0) ??
    [];
  const undatedCount =
    history.data?.groups.reduce(
      (count, group) => count + group.undatedCompletions,
      0,
    ) ?? 0;
  const expenseFilters = {
    projectId: projectIds,
    dateFrom: `${year}-01-01`,
    dateTo: `${year}-12-31`,
  };
  const logCompletion = (
    defaults?: Pick<
      NonNullable<Parameters<typeof taskCaptureRequest>[0]>,
      "name" | "subjectProductId"
    >,
  ) =>
    setLogRequest(
      taskCaptureRequest({
        ...defaults,
        status: "done",
        completedOn: householdLocalDate(),
        projectId: projectIds.length === 1 ? projectIds[0] : undefined,
      }),
    );

  return (
    <Stack gap="lg">
      <Description>
        Household upkeep, completion history, and project spending.
      </Description>
      <Section title="Planned work" headingAs="h2">
        <EmbeddedEntityList
          entity="task"
          pageSize={10}
          initialColumnVisibility={taskColumnVisibility}
          sort={[{ id: "dueDate", desc: false }]}
          filters={{
            ...scope,
            status: ["not_started", "in_progress", "later", "blocked"],
          }}
          columns={[
            "name",
            "status",
            "dueDate",
            "subjectProductId",
            "projectId",
          ]}
        />
      </Section>
      <Section
        title="Observed cadence"
        headingAs="h2"
        caption="Based on recorded work dates across all years. Similar task names stay separate; log each recurring occurrence as its own dated task."
        actions={
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={() => logCompletion()}
          >
            Log completion…
          </Button>
        }
      >
        {history.isPending ? (
          <LoadingLine align="center" />
        ) : history.isError ? (
          <InlineLoadFailure
            title="maintenance history"
            error={history.error}
            onRetry={() => void history.refetch()}
            isRetrying={history.isFetching}
          />
        ) : (
          <>
            {datedGroups.length > 0 ? (
              <RecordList
                aria-label="Recorded maintenance cadence"
                columns={[
                  { id: "last", label: "Last completed" },
                  { id: "interval", label: "Time between completions" },
                  { id: "history", label: "History" },
                ]}
              >
                {datedGroups.map((group) => (
                  <RecordRow
                    key={JSON.stringify([group.name, group.subjectProductId])}
                    primary={<span className="break-words">{group.name}</span>}
                    secondary={
                      group.subjectProductId ? (
                        <EntityRefLink
                          entity="product"
                          data={{
                            id: group.subjectProductId,
                            name:
                              group.subjectProductName ??
                              group.subjectProductId,
                          }}
                        />
                      ) : undefined
                    }
                    clip={false}
                    facts={[
                      {
                        id: "last",
                        label: "Last completed",
                        value: (
                          <DateDisplay start={group.completedDates.at(-1)!} />
                        ),
                      },
                      {
                        id: "interval",
                        label: "Time between completions",
                        value:
                          group.medianIntervalDays === null ? (
                            <span className="text-muted-foreground">
                              Insufficient history
                            </span>
                          ) : group.completedDates.length === 2 ? (
                            `${countLabel(group.medianIntervalDays, "day")} (1 observed interval)`
                          ) : (
                            `Median ${countLabel(group.medianIntervalDays, "day")} across ${countLabel(group.completedDates.length - 1, "interval")}`
                          ),
                      },
                      {
                        id: "history",
                        label: "History",
                        value: (
                          <Disclosure
                            summary={countLabel(
                              group.completedDates.length,
                              "dated completion",
                            )}
                          >
                            <Stack gap="xs">
                              <span>
                                {group.completedDates.length < 2
                                  ? "No interval yet"
                                  : countLabel(
                                      group.completedDates.length - 1,
                                      "recorded interval",
                                    )}
                              </span>
                              {keyedCompletedDates(group.completedDates).map(
                                ({ date, key }) => (
                                  <DateDisplay key={key} start={date} />
                                ),
                              )}
                              {group.undatedCompletions > 0 && (
                                <span>
                                  {countLabel(
                                    group.undatedCompletions,
                                    "undated completion",
                                  )}{" "}
                                  excluded
                                </span>
                              )}
                              <div>
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="xs"
                                  onClick={() =>
                                    logCompletion({
                                      name: group.name,
                                      subjectProductId: group.subjectProductId,
                                    })
                                  }
                                >
                                  Log new date…
                                </Button>
                              </div>
                            </Stack>
                          </Disclosure>
                        ),
                      },
                    ]}
                  />
                ))}
              </RecordList>
            ) : (
              <Description>
                Insufficient history. Record a completion date to start building
                a work history; two dates are needed to observe an interval.
              </Description>
            )}
            {undatedCount > 0 && (
              <Description>
                {countLabel(undatedCount, "completed task")} without a work
                date. These remain in Completed work and are excluded from
                cadence.
              </Description>
            )}
          </>
        )}
      </Section>
      <Section
        title="Completed work"
        headingAs="h2"
        caption="All years. Open a task to record its Completed on date; deadlines stay separate."
      >
        <EmbeddedEntityList
          entity="task"
          pageSize={8}
          initialColumnVisibility={taskColumnVisibility}
          sort={[{ id: "completedOn", desc: true }]}
          filters={{ ...scope, status: ["done"] }}
          columns={["name", "completedOn", "subjectProductId", "projectId"]}
        />
      </Section>
      <Section
        title="Purchase spending"
        headingAs="h2"
        caption="Allocated project shares. Purchases record spending, not completed work."
        actions={
          <SpendingYearField
            key={year}
            year={year}
            onCommit={(value) => navigate({ maintenanceYear: String(value) })}
          />
        }
      >
        {history.isPending ? (
          <LoadingLine label="Loading maintenance projects…" />
        ) : history.isError ? (
          <InlineLoadFailure
            title="maintenance projects"
            error={history.error}
            onRetry={() => void history.refetch()}
            isRetrying={history.isFetching}
          />
        ) : projectIds.length > 0 ? (
          <>
            <ExpenseLedgerSummary filters={expenseFilters} wrap />
            <EmbeddedEntityList
              entity="expense"
              initialColumnVisibility={{ dataQuality: false }}
              pageSize={8}
              sort={[{ id: "date", desc: true }]}
              filters={expenseFilters}
              columns={[
                "name",
                "cost",
                "date",
                "purchaseId",
                "projectId",
                "productId",
              ]}
            />
          </>
        ) : (
          <EmptyState size="inline">
            No maintenance projects yet. Link upkeep tasks to a project to track
            spending here.
          </EmptyState>
        )}
      </Section>
      <Section
        title="Maintenance projects"
        headingAs="h2"
        count={projectIds.length}
        disclosure={{}}
      >
        {history.isPending ? (
          <LoadingLine label="Loading maintenance projects…" />
        ) : history.isError ? (
          <InlineLoadFailure
            title="maintenance projects"
            error={history.error}
            onRetry={() => void history.refetch()}
            isRetrying={history.isFetching}
          />
        ) : projectIds.length > 0 ? (
          <EmbeddedEntityList
            entity="project"
            pageSize={10}
            filters={{ ids: projectIds }}
          />
        ) : (
          <EmptyState size="inline">No maintenance projects yet.</EmptyState>
        )}
      </Section>
      <RequestedEntityDialog request={logRequest} setRequest={setLogRequest} />
    </Stack>
  );
}

const MIN_YEAR = 1900;
const MAX_YEAR = 9999;

const isValidYear = (value: number): boolean =>
  Number.isInteger(value) && value >= MIN_YEAR && value <= MAX_YEAR;

function SpendingYearField({
  year,
  onCommit,
}: {
  year: number;
  onCommit: (year: number) => void;
}) {
  const inputId = useId();
  const [draft, setDraft] = useState(String(year));
  const commit = () => {
    const value = Number(draft);
    if (isValidYear(value)) onCommit(value);
    else setDraft(String(year));
  };
  return (
    <Row gap="sm" align="center">
      <Label htmlFor={inputId}>Spending year</Label>
      <NumberInput
        id={inputId}
        min={MIN_YEAR}
        max={MAX_YEAR}
        step={1}
        inputMode="numeric"
        // A year reads as 2026, not 2,026.
        format={{ useGrouping: false }}
        value={draftNumber(draft)}
        onValueChange={(value) => setDraft(numberDraft(value))}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.currentTarget.blur();
        }}
        className="w-24"
      />
    </Row>
  );
}
