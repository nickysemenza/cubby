import { useMutation, useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useDeferredValue, useState } from "react";
import type { z } from "zod";

import {
  OpenClustersPreview,
  TriageRulesSection,
} from "~/domains/work-queue/ui/triage-rules";
import type { standingRule } from "~/domains/work-queue/work-queue.contract";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { Page } from "~/entity/page/page";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { formatCount } from "~/lib/number-format";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { RecordList, RecordRow } from "~/ui/domain/record-list";
import { SearchField } from "~/ui/forms/search-field";
import { Button } from "~/ui/primitives/button";
import { ErrorDisplay, QueryError } from "~/ui/primitives/error-display";
import { QuerySection } from "~/ui/primitives/query-section";
import { ConfirmDialog } from "~/ui/surfaces/confirm-dialog";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";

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

const standingRulesRoute = getRouteApi("/_authenticated/work/standing-rules");

export function StandingRulesPage() {
  const { domain } = standingRulesRoute.useSearch();
  const navigate = standingRulesRoute.useNavigate();
  return (
    <Page
      variant="list"
      title="Standing rules"
      layout="full"
      bodyGutter="standard"
    >
      <TriageRulesSection
        domain={domain ?? null}
        onDomainChange={(next) =>
          void navigate({
            search: { domain: next ?? undefined },
          })
        }
      />
      <Disclosure summary="Preview open clusters" className="text-sm">
        <div className="grid gap-2 pt-1">
          <p className="max-w-prose text-muted-foreground">
            Held statement rows grouped by account, descriptor and direction,
            largest first, with the rule that would claim each group.
          </p>
          <OpenClustersPreview />
        </div>
      </Disclosure>
      <section aria-labelledby="alias-rules" className="grid gap-1 pt-4">
        <h2 id="alias-rules" className="text-sm font-semibold">
          Entity &amp; account aliases
        </h2>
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
      </section>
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
        <QueryError query={rules} live="alert" title="standing rules" />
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
        <SearchField
          label="Filter standing rules"
          placeholder="Name, source, mailbox or member"
          value={query}
          onChange={setQuery}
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
      <ConfirmDialog
        irreversible
        title="Remove this standing rule?"
        description={
          <>
            {confirming
              ? `${confirming.name}: ${ruleDescription(confirming)}. `
              : null}
            Settled records stay as they are; future questions will ask again.
          </>
        }
        action="Remove rule"
        pendingAction="Removing…"
        pending={remove.isPending}
        open={confirming !== null}
        onOpenChange={(open) => {
          if (!open) setConfirming(null);
        }}
        onConfirm={() => {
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
      />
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
      <h3 className="text-sm font-semibold">
        {title}{" "}
        <span className="font-normal text-muted-foreground tabular-nums">
          {formatCount(items.length)}
        </span>
      </h3>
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
