import type {
  NeedsYouDomain,
  NeedsYouQuestionWire,
} from "@cubby/schemas/needs-you";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";

import { DuplicateCompareBatchProvider } from "~/entity/machinery/duplicate-compare-data";
import { useActionLabels } from "~/entity/machinery/needs-you-action-label";
import { NeedsYouCard } from "~/entity/machinery/needs-you-card";
import { comparedRefs } from "~/entity/machinery/needs-you-parts";
import {
  clusterBulkable,
  clusterDecisionNotice,
  useNeedsYouClusterDecision,
  useNeedsYouDecision,
} from "~/entity/machinery/needs-you-triage";
import { Picker } from "~/entity/picker/picker";
import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { formatCount } from "~/lib/number-format";
import { Button } from "~/ui/primitives/button";
import { Checkbox } from "~/ui/primitives/checkbox";
import { EmptyState } from "~/ui/primitives/empty-state";
import { ErrorDisplay, QueryError } from "~/ui/primitives/error-display";
import { Input } from "~/ui/primitives/input";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

const PAGE_SIZE = 50;

/** Whether a question offers any answer the server accepts for a group. */
const bulkable = (item: NeedsYouQuestionWire) =>
  item.actions.some((action) => clusterBulkable(item, action));

/**
 * What a question asks, so a selection stands only while that is unchanged.
 * Cluster counts move with every answer and don't count.
 */
const askedBy = (item: NeedsYouQuestionWire) =>
  JSON.stringify([
    item.prompt,
    item.primaryRef,
    comparedRefs(item),
    item.actions,
    item.missingFact,
    item.anomaly,
  ]);

/** The bulk answers every listed question offers, by action id. */
function sharedActions(items: readonly NeedsYouQuestionWire[]) {
  return (items[0]?.actions ?? []).filter((action) =>
    items.every((item) =>
      item.actions.some(
        (candidate) =>
          candidate.id === action.id &&
          candidate.kind === action.kind &&
          clusterBulkable(item, candidate),
      ),
    ),
  );
}

/**
 * One Needs you cluster's open questions, oldest first. Each question answers
 * on its own card; visible questions on the current page can also be selected
 * and answered together with an action they all offer. A classification answer
 * can save the matching standing rule as a separate explicit choice.
 */
export function ClusterRecords({
  cluster,
  domain,
}: {
  cluster: string;
  domain?: NeedsYouDomain;
}) {
  const [offset, setOffset] = useState(0);
  /** Each selected question's id with what it asked when selected. */
  const [selected, setSelected] = useState<ReadonlyMap<string, string>>(
    new Map(),
  );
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
      ...(domain ? { domain } : {}),
    }),
  );
  const reset = () => {
    setSelected(new Map());
    setChoice("");
    setSaveRule(false);
    setRuleLabel("");
  };
  const isSelected = (item: NeedsYouQuestionWire) =>
    selected.has(item.id) && selected.get(item.id) === askedBy(item);
  // Shared answers carry one action id, so they name the same records on
  // every question; the first selected one's refs name them all.
  const labelFor = useActionLabels(
    read.data?.items.find(
      (item) =>
        !decision.answered.has(item.id) && bulkable(item) && isSelected(item),
    ),
  );
  if (read.isPending)
    return <Skeleton aria-label="Loading records" className="h-7 w-full" />;
  if (read.isError) return <QueryError query={read} title="these records" />;
  const items = read.data.items.filter(
    (item) => !decision.answered.has(item.id),
  );
  const count = read.data.groups[0]?.count ?? items.length;
  // Later questions move up as earlier ones close, so an emptied later page
  // says nothing about the pages before it.
  if (items.length === 0 && offset > 0) {
    setOffset(Math.max(0, offset - PAGE_SIZE));
    return <Skeleton aria-label="Loading records" className="h-7 w-full" />;
  }
  if (items.length === 0)
    return (
      <Stack gap="xs">
        {bulk.result ? (
          <output className="text-xs text-muted-foreground tabular-nums">
            {clusterDecisionNotice(bulk.result)}
          </output>
        ) : null}
        <EmptyState size="inline">
          Nothing left in this review group.
        </EmptyState>
      </Stack>
    );
  const selectable = items.filter(bulkable);
  const chosen = selectable.filter(isSelected);
  if (chosen.length < selected.size) {
    // A question that closed or now asks something else needs a fresh choice,
    // and so does a rule meant for the selection that included it.
    setSelected(new Map(chosen.map((item) => [item.id, askedBy(item)])));
    setSaveRule(false);
  }
  const allOnPage =
    selectable.length > 0 && chosen.length === selectable.length;
  const options = sharedActions(chosen);
  const action = options.find((option) => option.id === choice);
  const canSaveRule = action?.kind === "classify_kind";
  // The server drafts the rule from the first question the answer applies to,
  // and uses the AI's proposal only when the AI picked this same answer.
  const suggestion = chosen[0]?.aiSuggestion;
  const suggestedLabel =
    suggestion && suggestion.actionId === action?.id
      ? suggestion.proposedRule?.label
      : undefined;
  return (
    <Stack gap="xs">
      {selectable.length ? (
        <form
          aria-label="Answer selected records"
          className="flex flex-wrap items-center gap-x-3 gap-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!action || chosen.length === 0) return;
            bulk.apply(
              {
                clusterKey: cluster,
                actionId: action.id,
                questionIds: chosen.map((item) => item.id),
                ...(domain ? { domain } : {}),
                saveAsStandingRule: canSaveRule && saveRule,
                ruleLabel,
              },
              {
                onSuccess: () => {
                  reset();
                },
                onSettled: () => {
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
              onCheckedChange={(checked) => {
                setSelected(
                  checked
                    ? new Map(
                        selectable.map((item) => [item.id, askedBy(item)]),
                      )
                    : new Map(),
                );
                setSaveRule(false);
                if (!checked) {
                  setChoice("");
                }
              }}
            />
            <label htmlFor={`${ids}-all`}>Select all on page</label>
          </span>
          <span className="text-xs text-muted-foreground tabular-nums">
            {formatCount(chosen.length)} of {formatCount(selectable.length)}{" "}
            selected on this page
            {count > read.data.items.length
              ? ` · ${formatCount(count)} in group`
              : ""}
          </span>
          {chosen.length > 0 ? (
            <>
              <Picker
                mode="choose"
                compact
                label="Answer for selected records"
                placeholder="Choose an answer"
                value={action ? choice : ""}
                onValueChange={(value) => {
                  setChoice(value ?? "");
                  setSaveRule(false);
                  setRuleLabel("");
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
                disabled={!action || chosen.length === 0 || bulk.pending}
              >
                {bulk.pending
                  ? "Applying…"
                  : `Apply to ${countLabel(chosen.length, "selected question", { formatted: true })}`}
              </Button>
            </>
          ) : null}
        </form>
      ) : null}
      {bulk.result && !bulk.error ? (
        <output className="text-xs text-muted-foreground tabular-nums">
          {clusterDecisionNotice(bulk.result)}
        </output>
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
                  checked={isSelected(item)}
                  onCheckedChange={(checked) => {
                    setSelected((previous) => {
                      const next = new Map(previous);
                      if (checked) next.set(item.id, askedBy(item));
                      else next.delete(item.id);
                      return next;
                    });
                    setSaveRule(false);
                  }}
                />
              ) : null}
              <div className="min-w-0 flex-1">
                <NeedsYouCard
                  item={item}
                  domain={domain}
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
          <span className="text-xs text-muted-foreground tabular-nums">
            Records {formatCount(offset + 1)}–
            {formatCount(offset + read.data.items.length)} of{" "}
            {formatCount(count)}
          </span>
          <Button
            size="xs"
            variant="outline"
            disabled={offset === 0}
            onClick={() => {
              bulk.reset();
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
              bulk.reset();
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
