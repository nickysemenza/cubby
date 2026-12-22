import type { NeedsYouQuestionWire } from "@cubby/schemas/needs-you";
import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";

import { DuplicateCompareBatchProvider } from "~/entity/machinery/duplicate-compare-data";
import { useActionLabels } from "~/entity/machinery/needs-you-action-label";
import { NeedsYouCard } from "~/entity/machinery/needs-you-card";
import {
  clusterBulkable,
  useNeedsYouClusterDecision,
  useNeedsYouDecision,
} from "~/entity/machinery/needs-you-triage";
import { Picker } from "~/entity/picker/picker";
import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { formatCount } from "~/lib/number-format";
import { Button } from "~/ui/primitives/button";
import { Checkbox } from "~/ui/primitives/checkbox";
import { EmptyState } from "~/ui/primitives/empty-state";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { Input } from "~/ui/primitives/input";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

const PAGE_SIZE = 50;
/** `decideCluster` answers at most this many questions per call. */
const CLUSTER_BATCH = 100;

/**
 * Every question here can join a bulk answer; a duplicate or conflict card
 * only through a uniform keep-distinct or dismiss, never a merge, and a
 * world anomaly through Acknowledge or Dismiss.
 */
const bulkable = (item: NeedsYouQuestionWire) =>
  item.actions.some(clusterBulkable);

/** The bulk answers every listed question offers, by action id. */
function sharedActions(items: readonly NeedsYouQuestionWire[]) {
  return (items[0]?.actions ?? []).filter(
    (action) =>
      clusterBulkable(action) &&
      items.every((item) =>
        item.actions.some((candidate) => candidate.id === action.id),
      ),
  );
}

/**
 * One Needs you cluster's open questions, oldest first. Each question answers
 * on its own card; questions can also be selected (or the whole group taken)
 * and answered together with an action they all offer. A classification
 * answer can save the matching standing rule in the same step.
 */
export function ClusterRecords({ cluster }: { cluster: string }) {
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [wholeCluster, setWholeCluster] = useState(false);
  const [choice, setChoice] = useState("");
  const [saveRule, setSaveRule] = useState(false);
  const [ruleLabel, setRuleLabel] = useState("");
  const ids = useId();
  const decision = useNeedsYouDecision();
  const bulk = useNeedsYouClusterDecision();
  const read = useQuery(
    machinery.needsYou.queryOptions({
      clusterKey: cluster,
      limit: PAGE_SIZE,
      offset,
    }),
  );
  const reset = () => {
    setSelected(new Set());
    setWholeCluster(false);
    setChoice("");
    setSaveRule(false);
    setRuleLabel("");
  };
  // Shared answers carry one action id, so they name the same records on
  // every question; the first one's refs name them all.
  const labelFor = useActionLabels(
    read.data?.items.find(
      (item) =>
        !decision.answered.has(item.id) &&
        (wholeCluster ? bulkable(item) : selected.has(item.id)),
    ),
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
  const selectable = items.filter(bulkable);
  const chosen = items.filter((item) => selected.has(item.id));
  const allOnPage =
    selectable.length > 0 && selectable.every((item) => selected.has(item.id));
  // The whole group answers with what this page's questions share; a
  // selection answers with what the selected questions share.
  const basis = wholeCluster ? selectable : chosen;
  const options = sharedActions(basis);
  const action = options.find((option) => option.id === choice);
  const canSaveRule = action?.kind === "classify_kind";
  const suggestedLabel = items.find((item) => item.aiSuggestion?.proposedRule)
    ?.aiSuggestion?.proposedRule?.label;
  const targetCount = wholeCluster
    ? Math.min(count, CLUSTER_BATCH)
    : chosen.length;
  return (
    <Stack gap="xs">
      {selectable.length ? (
        <form
          aria-label="Answer several records"
          className="flex flex-wrap items-center gap-x-3 gap-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!action || targetCount === 0) return;
            bulk.apply(
              {
                clusterKey: cluster,
                actionId: action.id,
                questionIds: wholeCluster
                  ? undefined
                  : chosen.map((item) => item.id),
                saveAsStandingRule: canSaveRule && saveRule,
                ruleLabel,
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
          <span className="flex items-center gap-1.5 text-xs">
            <Checkbox
              id={`${ids}-all`}
              checked={allOnPage}
              indeterminate={!allOnPage && chosen.length > 0}
              disabled={wholeCluster}
              onCheckedChange={(checked) => {
                setSelected(
                  checked
                    ? new Set(selectable.map((item) => item.id))
                    : new Set(),
                );
                setChoice("");
              }}
            />
            <label htmlFor={`${ids}-all`}>Select all on page</label>
          </span>
          <span className="flex items-center gap-1.5 text-xs">
            <Checkbox
              id={`${ids}-group`}
              checked={wholeCluster}
              onCheckedChange={(checked) => {
                setWholeCluster(checked);
                setChoice("");
              }}
            />
            <label htmlFor={`${ids}-group`}>
              Apply to entire group
              {count > CLUSTER_BATCH
                ? ` (oldest ${formatCount(CLUSTER_BATCH)})`
                : ""}
            </label>
          </span>
          <span className="text-xs text-muted-foreground tabular-nums">
            {wholeCluster
              ? `${formatCount(targetCount)} in this group`
              : `${formatCount(chosen.length)} selected on this page`}
          </span>
          {basis.length ? (
            <>
              <Picker
                mode="choose"
                compact
                label="Answer for these records"
                placeholder="Choose an answer"
                value={choice}
                onValueChange={(value) => {
                  setChoice(value ?? "");
                  setSaveRule(false);
                }}
                options={options.map((option) => ({
                  value: option.id,
                  label: labelFor(option),
                }))}
              />
              {canSaveRule ? (
                <>
                  <span className="flex items-center gap-1.5 text-xs">
                    <Checkbox
                      id={`${ids}-save-rule`}
                      checked={saveRule}
                      onCheckedChange={(checked) => setSaveRule(checked)}
                    />
                    <label htmlFor={`${ids}-save-rule`}>
                      Save as standing rule
                    </label>
                  </span>
                  {saveRule ? (
                    <span className="flex items-center gap-1.5 text-xs">
                      <label htmlFor={`${ids}-rule-label`}>Rule name</label>
                      <Input
                        id={`${ids}-rule-label`}
                        className="h-7 w-56 max-sm:w-full"
                        maxLength={200}
                        placeholder={suggestedLabel ?? "Optional"}
                        value={ruleLabel}
                        onChange={(event) => setRuleLabel(event.target.value)}
                      />
                    </span>
                  ) : null}
                </>
              ) : null}
              <Button
                type="submit"
                size="xs"
                variant="outline"
                disabled={!action || targetCount === 0 || bulk.pending}
              >
                {bulk.pending
                  ? "Applying…"
                  : wholeCluster
                    ? "Apply to group"
                    : "Apply to selected"}
              </Button>
            </>
          ) : null}
        </form>
      ) : null}
      {bulk.error ? (
        <ErrorDisplay
          error={bulk.error}
          title="these decisions"
          onRetry={() => {
            bulk.reset();
            void read.refetch();
          }}
        />
      ) : null}
      <DuplicateCompareBatchProvider items={items}>
        <ul aria-label="Individual decisions" className="grid gap-2">
          {items.map((item) => (
            <li key={item.id} className="flex min-w-0 items-start gap-2">
              {bulkable(item) ? (
                <Checkbox
                  aria-label={`Select ${item.primaryRef.id}`}
                  className="mt-3"
                  disabled={wholeCluster}
                  checked={wholeCluster || selected.has(item.id)}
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
                  onAnswer={(...answer) => decision.apply(item, ...answer)}
                />
              </div>
            </li>
          ))}
        </ul>
      </DuplicateCompareBatchProvider>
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
