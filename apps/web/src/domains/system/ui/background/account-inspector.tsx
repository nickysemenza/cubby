import type { VendorAccountOverview } from "@cubby/schemas/background-overview";
import type { VendorAccountShortcode } from "@cubby/schemas/identifiers";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { formatInstant } from "~/lib/date-format";
import { formatCurrency } from "~/lib/number-format";
import { Facts } from "~/ui/domain/facts";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { ExternalLinkIcon } from "~/ui/icons/external-link.gen";
import { LockIcon } from "~/ui/icons/lock.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Badge } from "~/ui/primitives/badge";
import { buttonVariants } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { QueryError } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Panel } from "~/ui/surfaces/panel";
import { SidePanel, SidePanelSection } from "~/ui/surfaces/side-panel";
import { Stack } from "~/ui/surfaces/stack";

import { GoalProgressCell, GoalStateBadge } from "./goal-progress";

function ChromeStatusBanner({
  status,
}: {
  status: NonNullable<VendorAccountOverview["chromeStatus"]>;
}) {
  if (!status.redirectBackoffActive && !status.storeStopActive) return null;
  return (
    <Panel tone="warning" className="mx-4 my-3 space-y-2">
      <div className="flex items-start gap-2 text-xs text-foreground">
        <WarningIcon
          aria-hidden
          className="mt-0.5 size-4 shrink-0 text-warning-ink"
        />
        <div className="min-w-0 flex-1 space-y-1">
          {status.redirectBackoffActive ? (
            <p>
              Unattended Chrome reads are backed off
              {status.redirectOrigin ? (
                <>
                  {" "}
                  after redirect to{" "}
                  <span className="font-mono">{status.redirectOrigin}</span>
                </>
              ) : null}
              {status.redirectBackoffUntil
                ? ` until ${formatInstant(status.redirectBackoffUntil, "dateShortTime")}`
                : ""}
              .
            </p>
          ) : null}
          {status.storeStopActive ? (
            <p>
              Store sign-in stop active
              {status.storeStopKind ? ` (${status.storeStopKind})` : ""}
              {status.storeStopAt
                ? ` since ${formatInstant(status.storeStopAt, "dateShortTime")}`
                : ""}
              .
            </p>
          ) : null}
          <RecordPillHost host="prose">
            <div className="flex flex-wrap items-center gap-2 pt-1">
              {status.redirectRunId ? (
                <EntityRefLink entity="run" id={status.redirectRunId} />
              ) : null}
              {status.storeStopRunId &&
              status.storeStopRunId !== status.redirectRunId ? (
                <EntityRefLink entity="run" id={status.storeStopRunId} />
              ) : null}
            </div>
          </RecordPillHost>
        </div>
      </div>
    </Panel>
  );
}

function AccountOverviewBody({ data }: { data: VendorAccountOverview }) {
  const { account, accessScope, sharedBrandNote, chromeStatus, goals, runs } =
    data;

  return (
    <div data-testid="account-inspector-body" className="flex flex-col pb-4">
      {accessScope === "restricted" ? (
        <Panel
          tone="muted"
          className="mx-4 my-3 flex items-start gap-2 text-xs text-foreground-secondary"
        >
          <LockIcon
            aria-hidden
            className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
          />
          <p>
            Private mail, Chrome status, and private Runs for this account
            belong to {account.memberName}. Household purchase, payment, and
            product totals stay visible below.
          </p>
        </Panel>
      ) : null}

      {sharedBrandNote ? (
        <Panel
          tone="muted"
          className="mx-4 my-2 text-xs text-foreground-secondary"
        >
          {sharedBrandNote}
        </Panel>
      ) : null}

      {chromeStatus ? <ChromeStatusBanner status={chromeStatus} /> : null}

      <div className="px-4 py-3">
        <RecordPillHost host="prose">
          <Facts
            layout="list"
            facts={[
              {
                label: "Account",
                value: (
                  <EntityRefLink
                    entity="vendorAccount"
                    id={account.id}
                    name={account.label}
                  />
                ),
              },
              {
                label: "Vendor",
                value: (
                  <EntityRefLink
                    entity="vendor"
                    id={account.vendorId}
                    name={account.vendorName}
                  />
                ),
              },
              {
                label: "Owner",
                value: (
                  <EntityRefLink
                    entity="ledgerParty"
                    id={account.memberShortcode}
                    name={account.memberName}
                  />
                ),
              },
              ...(account.website
                ? [{ label: "Website", value: account.website }]
                : []),
              ...(account.browserDomains.length > 0
                ? [
                    {
                      label: "Browser domains",
                      value: account.browserDomains.join(", "),
                      className: "font-mono text-xs",
                    },
                  ]
                : []),
              ...(data.payments.unmatchedChargeCount > 0
                ? [
                    {
                      label: "Unmatched spend",
                      value: formatCurrency(
                        data.payments.unmatchedTotalCents / 100,
                      ),
                      className: "font-mono tabular-nums",
                    },
                  ]
                : []),
              {
                label: "Observed",
                value: formatInstant(data.observedAt, "dateShortTime"),
                className: "font-mono tabular-nums",
              },
            ]}
          />
        </RecordPillHost>
      </div>

      <SidePanelSection title="Across goals">
        <ul className="divide-y divide-border px-4">
          {goals.map((entry) => (
            <li key={entry.goalId} className="space-y-1.5 py-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex flex-wrap items-center gap-1.5 text-sm font-medium text-foreground">
                  <span>{entry.goalLabel}</span>
                  {entry.countsShared ? (
                    <Badge variant="outline" size="xs">
                      Shared
                    </Badge>
                  ) : null}
                </span>
                <GoalStateBadge state={entry.state} label={entry.stateLabel} />
              </div>
              <GoalProgressCell
                progress={entry.progress}
                state={entry.state}
                compact
              />
              <p className="text-xs text-foreground-secondary">
                {entry.reason}
              </p>
              {entry.blocker ? (
                <p className="text-xs font-medium text-warning-ink">
                  {entry.blocker}
                </p>
              ) : null}
              <p className="text-2xs text-muted-foreground">
                {entry.nextItemRule}
              </p>
            </li>
          ))}
        </ul>
      </SidePanelSection>

      {accessScope === "owner" ? (
        <SidePanelSection title="Recent Runs">
          {runs.length === 0 ? (
            <div className="px-4 py-3">
              <EmptyState size="inline">
                No recent Runs recorded for this account.
              </EmptyState>
            </div>
          ) : (
            <RecordPillHost host="prose">
              <ul className="divide-y divide-border px-4">
                {runs.map((run) => (
                  <li key={run.runId} className="space-y-1 py-3 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <EntityRefLink
                        entity="run"
                        id={run.runId}
                        name={run.subject}
                      />
                      <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                        {run.endedAt
                          ? formatInstant(run.endedAt, "dateShortTime")
                          : run.startedAt
                            ? formatInstant(run.startedAt, "dateShortTime")
                            : run.status}
                      </span>
                    </div>
                    <div className="text-muted-foreground">
                      {run.goalLabel} · {run.status}
                    </div>
                    {run.reason ? (
                      <p className="text-foreground-secondary">{run.reason}</p>
                    ) : null}
                    {run.outcome ? (
                      <p className="text-foreground">{run.outcome}</p>
                    ) : null}
                    {run.predecessorRunId ? (
                      <div className="flex items-center gap-1 text-muted-foreground">
                        <span>Retry of</span>
                        <EntityRefLink entity="run" id={run.predecessorRunId} />
                      </div>
                    ) : null}
                    {run.matchedWithoutVendorAccountId ? (
                      <p className="text-2xs text-muted-foreground">
                        Matched via vendor and member mail scope.
                      </p>
                    ) : null}
                  </li>
                ))}
              </ul>
            </RecordPillHost>
          )}
        </SidePanelSection>
      ) : null}

      <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-border px-4 pt-3">
        <Link
          to="/$shortcode"
          params={{ shortcode: account.id }}
          className={buttonVariants({
            variant: "default",
            size: "sm",
            mobileSize: "touch",
          })}
        >
          <span>Account record</span>
          <ExternalLinkIcon aria-hidden className="size-3.5" />
        </Link>
        {accessScope === "owner" ? (
          <Link
            to="/system/background"
            search={{ view: "mail", account: account.id }}
            className={buttonVariants({
              variant: "outline",
              size: "sm",
              mobileSize: "touch",
            })}
          >
            Mail coverage
          </Link>
        ) : null}
      </div>
    </div>
  );
}

export function AccountInspector({
  vendorAccountId,
  onClose,
  onPrev,
  onNext,
}: {
  vendorAccountId: VendorAccountShortcode;
  onClose: () => void;
  onPrev?: () => void;
  onNext?: () => void;
}) {
  const query = useQuery(
    observability.vendorAccountOverview.queryOptions({ vendorAccountId }),
  );
  const data = query.data;

  return (
    <SidePanel
      label={
        data
          ? `${data.account.label} background work`
          : "Retailer account inspector"
      }
      eyebrow={
        data
          ? `${data.account.memberName} · Retailer account`
          : "Retailer account"
      }
      title={data ? data.account.vendorName : "Account overview"}
      code={vendorAccountId}
      onClose={onClose}
      onPrev={onPrev}
      onNext={onNext}
    >
      {query.isError ? (
        <div className="p-4">
          <QueryError query={query} title="account overview" />
        </div>
      ) : !data ? (
        <Stack gap="sm" className="p-4">
          <LoadingLine label="Loading account overview…" />
        </Stack>
      ) : (
        <AccountOverviewBody data={data} />
      )}
    </SidePanel>
  );
}
