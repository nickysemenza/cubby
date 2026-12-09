import type { NeedsYouQuestionWire } from "@cubby/schemas/needs-you";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { NeedsYouCard } from "~/entity/machinery/needs-you-card";
import { useNeedsYouDecision } from "~/entity/machinery/needs-you-triage";
import { Picker } from "~/entity/picker/picker";
import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { formatCount } from "~/lib/number-format";
import { Button } from "~/ui/primitives/button";
import { Checkbox } from "~/ui/primitives/checkbox";
import { EmptyState } from "~/ui/primitives/empty-state";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

const PAGE_SIZE = 50;

/** Bulk answers apply to one-record questions only; pairs stay per-pair. */
const bulkable = (item: NeedsYouQuestionWire) =>
  item.kind !== "duplicate_or_conflict";

/**
 * One Needs you cluster's open questions, oldest first. Each question answers
 * on its own card; one-record questions can also be selected and answered
 * together with an action every selected question offers.
 */
export function ClusterRecords({ cluster }: { cluster: string }) {
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [choice, setChoice] = useState("");
  const decision = useNeedsYouDecision();
  const bulk = useMutation(machinery.decideCluster.mutationOptions());
  const read = useQuery(
    machinery.needsYou.queryOptions({
      clusterKey: cluster,
      limit: PAGE_SIZE,
      offset,
    }),
  );
  const reset = () => {
    setSelected(new Set());
    setChoice("");
  };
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
  const items = read.data.items.filter(
    (item) => !decision.answered.has(item.id),
  );
  const count = read.data.groups[0]?.count ?? items.length;
  if (items.length === 0)
    return (
      <Stack gap="xs">
        <EmptyState size="inline">
          Nothing left in this review group.
        </EmptyState>
        {offset > 0 ? (
          <Button
            size="xs"
            variant="outline"
            onClick={() => {
              reset();
              setOffset(0);
            }}
          >
            First page
          </Button>
        ) : null}
      </Stack>
    );
  const chosen = items.filter((item) => selected.has(item.id));
  // Offer only the answers every selected question shares, by action id.
  const options = (chosen[0]?.actions ?? []).filter((action) =>
    chosen.every((item) =>
      item.actions.some((candidate) => candidate.id === action.id),
    ),
  );
  const action = options.find((option) => option.id === choice);
  return (
    <Stack gap="xs">
      {chosen.length ? (
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!action) return;
            bulk.mutate(
              {
                clusterKey: cluster,
                actionId: action.id,
                questionIds: chosen.map((item) => item.id),
              },
              {
                onSettled: () => {
                  reset();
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
            onValueChange={(value) => setChoice(value ?? "")}
            options={options.map((option) => ({
              value: option.id,
              label: option.label,
            }))}
          />
          <Button
            type="submit"
            size="xs"
            variant="outline"
            disabled={!action || bulk.isPending}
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
      <ul aria-label="Individual decisions" className="grid gap-2">
        {items.map((item) => (
          <li key={item.id} className="flex min-w-0 items-start gap-2">
            {bulkable(item) ? (
              <Checkbox
                aria-label={`Select ${item.primaryRef.id}`}
                className="mt-3"
                checked={selected.has(item.id)}
                onCheckedChange={(checked) => {
                  setSelected((previous) => {
                    const next = new Set(previous);
                    if (checked) next.add(item.id);
                    else next.delete(item.id);
                    return next;
                  });
                  setChoice("");
                }}
              />
            ) : null}
            <div className="min-w-0 flex-1">
              <NeedsYouCard
                item={item}
                showClusterReview={false}
                pending={decision.pendingKey === item.id}
                onAnswer={(answer) => decision.apply(item, answer)}
              />
            </div>
          </li>
        ))}
      </ul>
      {count > PAGE_SIZE || offset > 0 ? (
        <Row gap="sm" align="center">
          <span className="text-xs text-muted-foreground">
            Records {formatCount(offset + 1)}–
            {formatCount(offset + read.data.items.length)} of{" "}
            {formatCount(count)}
          </span>
          <Button
            size="xs"
            variant="outline"
            disabled={offset === 0}
            onClick={() => {
              reset();
              setOffset(Math.max(0, offset - PAGE_SIZE));
            }}
          >
            Previous
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={offset + read.data.items.length >= count}
            onClick={() => {
              reset();
              setOffset(offset + PAGE_SIZE);
            }}
          >
            Next
          </Button>
        </Row>
      ) : null}
    </Stack>
  );
}
