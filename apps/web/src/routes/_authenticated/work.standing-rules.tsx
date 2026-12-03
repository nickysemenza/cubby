import { useMutation, useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { Page } from "~/entity/page/page";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { pageTitle } from "~/lib/page-title";
import { ErrorDisplay } from "~/ui/feedback/error-display";
import { QuerySection } from "~/ui/feedback/query-section";
import { Button } from "~/ui/primitives/button";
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
      ) : null}
      {Object.entries(titles).map(([kind, title]) => {
        const items = rules.data.rules.filter((rule) => rule.entity === kind);
        if (items.length === 0) return null;
        return (
          <section key={kind} className="grid gap-2 py-3">
            <h2 className="text-sm font-semibold">{title}</h2>
            <RecordList aria-label={title}>
              {items.map((rule) => (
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
                      {rule.entity === "vendorAccount"
                        ? `Order mail from this Vendor in ${rule.coverage}’s mailbox`
                        : rule.source
                          ? `${rule.source} · ${rule.coverage}`
                          : rule.coverage}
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
                      disabled={remove.isPending}
                      aria-label={`Remove rule for ${rule.coverage}`}
                      onClick={() =>
                        remove.mutate({
                          entity: rule.entity,
                          target: rule.target,
                          key: rule.key,
                        })
                      }
                    >
                      Remove
                    </Button>
                  }
                />
              ))}
            </RecordList>
          </section>
        );
      })}
    </>
  );
}
