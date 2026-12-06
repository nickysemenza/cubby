import { useMutation, useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useDeferredValue, useState } from "react";
import type { z } from "zod";

import type { standingRule } from "~/contracts/work-queue.contract";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { Page } from "~/entity/page/page";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { formatCount } from "~/lib/number-format";
import { pageTitle } from "~/lib/page-title";
import { ErrorDisplay } from "~/ui/feedback/error-display";
import { QuerySection } from "~/ui/feedback/query-section";
import { Row } from "~/ui/layout/row";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "~/ui/primitives/alert-dialog";
import { Button } from "~/ui/primitives/button";
import { Input } from "~/ui/primitives/input";
import { RecordList, RecordRow } from "~/ui/records/record-list";
import { DateDisplay } from "~/ui/values/date-display";

export const Route = createFileRoute("/_authenticated/work/standing-rules")({
  loader: ({ context }) => {
    void context.queryClient.prefetchQuery(
      workQueue.standingRules.queryOptions({}),
    );
  },
  head: () => ({ meta: [{ title: pageTitle("Standing rules") }] }),
  component: StandingRulesPage,
});

const titles = {
  financialAccount: "Account source aliases",
  vendor: "Vendor aliases",
  vendorAccount: "Standing mail purchasers",
} as const;

type StandingRule = z.infer<typeof standingRule>;

/** Rows per section page; households carry well over a thousand aliases. */
const PAGE_SIZE = 50;

function ruleDescription(rule: StandingRule) {
  return rule.entity === "vendorAccount"
    ? `Order mail from this Vendor in ${rule.coverage}’s mailbox`
    : rule.source
      ? `${rule.source} · ${rule.coverage}`
      : rule.coverage;
}

function ruleMatches(rule: StandingRule, query: string) {
  return [rule.name, rule.coverage, rule.source, rule.setBy].some((value) =>
    value?.toLocaleLowerCase().includes(query),
  );
}

function StandingRulesPage() {
  return (
    <Page
      variant="list"
      title="Standing rules"
      layout="full"
      bodyGutter="standard"
    >
      <p className="max-w-prose text-sm text-muted-foreground">
        Removing a rule leaves settled records alone and applies to future
        questions.
      </p>
      <QuerySection
        title="standing rules"
        fallback={<RecordList state={{ status: "pending" }} />}
      >
        <StandingRules />
      </QuerySection>
    </Page>
  );
}

function StandingRules() {
  const rules = useSuspenseQuery(workQueue.standingRules.queryOptions({}));
  const remove = useMutation(workQueue.removeStandingRule.mutationOptions());
  const [query, setQuery] = useState("");
  const [confirming, setConfirming] = useState<StandingRule | null>(null);
  const needle = useDeferredValue(query).trim().toLocaleLowerCase();
  const shown = needle
    ? rules.data.rules.filter((rule) => ruleMatches(rule, needle))
    : rules.data.rules;
  return (
    <>
      {rules.isError ? (
        <ErrorDisplay
          live="alert"
          error={rules.error}
          title="standing rules"
          onRetry={() => void rules.refetch()}
        />
      ) : null}
      {remove.isSuccess ? (
        <output className="text-sm text-muted-foreground">
          {remove.data.removed ? "Rule removed." : "Rule already removed."}
        </output>
      ) : null}
      {remove.isError ? (
        <ErrorDisplay live="alert" error={remove.error} title="this rule" />
      ) : null}
      {rules.data.rules.length === 0 ? (
        <p className="text-sm text-muted-foreground">No standing rules.</p>
      ) : (
        <Input
          type="search"
          aria-label="Filter standing rules"
          placeholder="Name, source, mailbox or member"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          className="mt-2 w-72 max-sm:w-full"
        />
      )}
      {rules.data.rules.length > 0 && shown.length === 0 ? (
        <p className="py-3 text-sm text-muted-foreground">
          No standing rules match this filter.
        </p>
      ) : null}
      {Object.entries(titles).map(([kind, title]) => {
        const items = shown.filter((rule) => rule.entity === kind);
        if (items.length === 0) return null;
        return (
          <StandingRuleSection
            // A new filter starts each section back on its first page.
            key={`${kind}:${needle}`}
            title={title}
            items={items}
            removing={remove.isPending}
            onRemove={setConfirming}
          />
        );
      })}
      <AlertDialog
        open={confirming !== null}
        onOpenChange={(open) => {
          if (!open) setConfirming(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove this standing rule?</AlertDialogTitle>
            <AlertDialogDescription>
              {confirming
                ? `${confirming.name}: ${ruleDescription(confirming)}. `
                : null}
              Settled records stay as they are; future questions will ask again.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={remove.isPending}
              onClick={() => {
                if (!confirming) return;
                remove.mutate(
                  {
                    entity: confirming.entity,
                    target: confirming.target,
                    key: confirming.key,
                  },
                  { onSettled: () => setConfirming(null) },
                );
              }}
            >
              {remove.isPending ? "Removing…" : "Remove rule"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

function StandingRuleSection({
  title,
  items,
  removing,
  onRemove,
}: {
  title: string;
  items: StandingRule[];
  removing: boolean;
  onRemove: (rule: StandingRule) => void;
}) {
  const [offset, setOffset] = useState(0);
  // Removing the last rule on the final page steps back a page.
  const start = Math.min(
    offset,
    Math.max(0, Math.floor((items.length - 1) / PAGE_SIZE) * PAGE_SIZE),
  );
  const page = items.slice(start, start + PAGE_SIZE);
  return (
    <section className="grid gap-2 py-3">
      <h2 className="text-sm font-semibold">
        {title}{" "}
        <span className="font-normal text-muted-foreground tabular-nums">
          {formatCount(items.length)}
        </span>
      </h2>
      <RecordList aria-label={title}>
        {page.map((rule) => (
          <RecordRow
            key={`${rule.target}:${rule.key}`}
            stacked
            clip={false}
            primary={
              <EntityRefLink
                entity={rule.entity}
                id={rule.target}
                name={rule.name}
              />
            }
            secondary={
              <div className="break-words">
                {ruleDescription(rule)}
                {rule.setAt ? (
                  <p>
                    {rule.setBy ? `Set by ${rule.setBy} · ` : "Set "}
                    <DateDisplay timestamp={rule.setAt} />
                  </p>
                ) : null}
              </div>
            }
            actions={
              <Button
                variant="outline"
                size="sm"
                disabled={removing}
                aria-label={`Remove rule for ${rule.coverage}`}
                onClick={() => onRemove(rule)}
              >
                Remove
              </Button>
            }
          />
        ))}
      </RecordList>
      {items.length > PAGE_SIZE ? (
        <Row gap="sm" align="center">
          <span className="text-xs text-muted-foreground tabular-nums">
            {formatCount(start + 1)}–{formatCount(start + page.length)} of{" "}
            {formatCount(items.length)}
          </span>
          <Button
            size="xs"
            variant="outline"
            disabled={start === 0}
            onClick={() => setOffset(Math.max(0, start - PAGE_SIZE))}
          >
            Previous
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={start + PAGE_SIZE >= items.length}
            onClick={() => setOffset(start + PAGE_SIZE)}
          >
            Next
          </Button>
        </Row>
      ) : null}
    </section>
  );
}
