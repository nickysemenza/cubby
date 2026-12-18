import { type HouseholdContributionLedgerOut } from "@cubby/schemas/household-contribution";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { hashKey, useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useId, useState } from "react";

import { FieldEnumValue } from "~/domains/fields/ui/field-enum-value";
import { ContributionGapsTable } from "~/domains/finance/ui/household-contribution-format";
import { householdContribution } from "~/integrations/tanstack-query/generated/domains/householdContribution.gen";
import { formatCurrency } from "~/lib/number-format";
import { ChartRows } from "~/ui/data-ink/chart-card";
import { DatePickerInput } from "~/ui/data-ink/date-picker-input";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { FailureIcon } from "~/ui/icons/failure.gen";
import { SuccessIcon } from "~/ui/icons/success.gen";
import { TransferIcon } from "~/ui/icons/transfer.gen";
import { Alert, AlertDescription, AlertTitle } from "~/ui/primitives/alert";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { QuerySection } from "~/ui/primitives/query-section";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

function CheckMark({ ok }: { ok: boolean }) {
  return ok ? (
    <SuccessIcon className="size-3.5 text-positive" aria-hidden="true" />
  ) : (
    <FailureIcon className="size-3.5 text-warning-ink" aria-hidden="true" />
  );
}

/** The report's frame: the Insights page's gutter, wide enough for seven columns. */
const FRAME = "mx-auto w-full max-w-6xl px-4 py-4 md:px-6";

const AMOUNT_CELL = "text-right font-mono text-xs tabular-nums";

/** A ledger column figure: blank when unknown, quiet at zero so movement stands out. */
function ledgerAmount(value: number | undefined) {
  if (value === undefined) return null;
  const text = formatCurrency(value, 2, { fixedCents: true });
  return Math.round(value * 100) === 0 ? (
    <span className="text-muted-foreground">{text}</span>
  ) : (
    text
  );
}

type AccountingCheck = { label: string; ok: boolean; value: string };

function accountingChecks(
  data: HouseholdContributionLedgerOut,
): AccountingCheck[] {
  const consumptionComplete =
    Math.round(
      (data.checks.consumedTotal + data.unattributed.consumption) * 100,
    ) === Math.round(data.checks.expenseTotal * 100);
  const fundingComplete =
    Math.round((data.checks.fundedTotal + data.unattributed.funding) * 100) ===
    Math.round(data.checks.expenseTotal * 100);
  const transfersNet = Math.round(data.checks.transferNet * 100) === 0;
  const positionMatches =
    Math.round(data.checks.positionNet * 100) ===
    Math.round((data.checks.fundedTotal - data.checks.consumedTotal) * 100);
  return [
    {
      label: "Consumption allocation",
      ok: consumptionComplete,
      value: `${formatCurrency(data.checks.consumedTotal)} attributed · ${formatCurrency(data.unattributed.consumption)} unknown`,
    },
    {
      label: "Initial funding allocation",
      ok: fundingComplete,
      value: `${formatCurrency(data.checks.fundedTotal)} attributed · ${formatCurrency(data.unattributed.funding)} unknown`,
    },
    {
      label: "Transfer net",
      ok: transfersNet,
      value: formatCurrency(data.checks.transferNet),
    },
    {
      label: "Positions reconcile",
      ok: positionMatches,
      value: `${formatCurrency(data.checks.positionNet)} net position`,
    },
  ];
}

function AccountingChecks({ checks }: { checks: readonly AccountingCheck[] }) {
  return (
    <StaticTable
      containerClassName="border border-border"
      rows={checks}
      rowKey={(check) => check.label}
      columns={[
        {
          id: "column-0",
          header: "Check",
          headClassName: "w-48",
          cell: (check) => (
            <Row align="center" gap="xs">
              <CheckMark ok={check.ok} />
              <span className={check.ok ? undefined : "text-warning-ink"}>
                {check.label}
              </span>
            </Row>
          ),
        },
        {
          id: "column-1",
          header: "Result",
          headClassName: "w-64 text-right",
          cellClassName: "text-right font-mono text-xs tabular-nums",
          cell: (check) => check.value,
        },
      ]}
    />
  );
}

function HouseholdContributionLedgerReport({
  data,
}: {
  data: HouseholdContributionLedgerOut;
}) {
  const checks = accountingChecks(data);
  const passing = checks.filter((check) => check.ok).length;
  return (
    <Stack gap="lg">
      <KeyNumbers
        layout="strip"
        label="Contribution totals"
        items={[
          {
            label: "Whole-group cost",
            value: formatCurrency(data.checks.expenseTotal),
            money: true,
            context: data.since
              ? `${data.since} – ${data.asOf}`
              : `Through ${data.asOf}`,
          },
          {
            label: "Attributed consumption",
            value: formatCurrency(data.checks.consumedTotal),
            money: true,
            context: `${formatCurrency(data.unattributed.consumption)} unattributed`,
          },
          {
            label: "Initial outlays",
            value: formatCurrency(data.checks.fundedTotal),
            money: true,
            context: `${formatCurrency(data.unattributed.funding)} unattributed`,
          },
          {
            label: "Net position",
            value: formatCurrency(data.checks.positionNet),
            money: true,
            context: `Across ${countLabel(data.parties.length, "party")}`,
          },
        ]}
      />

      <Section
        headingAs="h2"
        title="Contribution by party"
        count={data.parties.length}
        caption="Consumption, funding and transfers determine each party’s position."
        actions={
          // This report is the numbers; the records behind them live on
          // their own pages.
          <>
            <Link to="/ledger-parties">Parties</Link>
            <Link to="/ledger-transfers">Transfers</Link>
          </>
        }
      >
        <StaticTable
          containerClassName="border border-border"
          rows={data.parties}
          rowKey={(row) => row.party.id}
          columns={[
            {
              id: "column-0",
              header: "Party",
              headClassName: "w-40",
              cell: (row) => (
                <Stack gap="tight" className="min-w-0">
                  <span
                    className="truncate font-medium text-foreground-strong"
                    title={row.party.name}
                  >
                    {row.party.name}
                  </span>
                  <FieldEnumValue
                    entity="ledgerParty"
                    field="kind"
                    value={row.party.kind}
                  />
                  {row.internalMoves.count > 0 && (
                    <span className="text-2xs text-muted-foreground tabular-nums">
                      {countLabel(row.internalMoves.count, "internal move")} ·{" "}
                      {formatCurrency(row.internalMoves.amount)}
                    </span>
                  )}
                </Stack>
              ),
            },
            {
              id: "column-1",
              header: "Consumed",
              headClassName: "w-28 text-right",
              cellClassName: AMOUNT_CELL,
              cell: (row) => ledgerAmount(row.consumed),
            },
            {
              id: "column-2",
              header: "Initial outlay",
              headClassName: "w-32 text-right",
              cellClassName: AMOUNT_CELL,
              cell: (row) => ledgerAmount(row.initiallyOutlaid),
            },
            {
              id: "column-3",
              header: "Sent",
              headClassName: "w-24 text-right",
              cellClassName: AMOUNT_CELL,
              cell: (row) => ledgerAmount(row.transfersSent),
            },
            {
              id: "column-4",
              header: "Received",
              headClassName: "w-24 text-right",
              cellClassName: AMOUNT_CELL,
              cell: (row) => ledgerAmount(row.transfersReceived),
            },
            {
              id: "column-5",
              header: "Contribution",
              // A hairline sets the derived figures apart from their inputs.
              headClassName: "w-32 border-s border-border text-right",
              cellClassName: `${AMOUNT_CELL} border-s border-border font-semibold text-foreground-strong`,
              cell: (row) => ledgerAmount(row.netContribution),
            },
            {
              id: "column-6",
              header: "Position",
              headClassName: "w-28 text-right",
              cellClassName: `${AMOUNT_CELL} font-semibold text-foreground-strong`,
              cell: (row) => ledgerAmount(row.position),
            },
          ]}
        />
        {data.parties.some((row) => Math.round(row.position * 100) !== 0) ? (
          <figure className="m-0 mt-3 border border-border py-1">
            <figcaption className="px-2.5 pt-1.5 text-xs text-muted-foreground">
              Position: right of zero paid more than consumed, left of zero
              consumed more than paid.
            </figcaption>
            <ChartRows
              label="Net position by party"
              polarity="cashflow"
              formatValue={(value) =>
                formatCurrency(value, 2, { fixedCents: true })
              }
              total={data.checks.positionNet}
              totalLabel="Net of all positions"
              rows={[...data.parties]
                .sort((a, b) => b.position - a.position)
                .map((row) => ({
                  key: row.party.id,
                  label: row.party.name,
                  value: row.position,
                  color:
                    row.position < 0
                      ? "var(--chart-negative)"
                      : "var(--chart-positive)",
                }))}
            />
          </figure>
        ) : null}
      </Section>

      <Section
        headingAs="h2"
        title="Accounting checks"
        count={`${passing}/${checks.length} pass`}
        caption="Check attribution, transfers and the sum of all positions."
      >
        <AccountingChecks checks={checks} />
      </Section>

      <Section
        headingAs="h2"
        title="Reconciliation gaps"
        count={data.gaps.length}
        actions={
          data.gapsTruncated ? (
            <Badge variant="warning">First 200 shown</Badge>
          ) : undefined
        }
      >
        {data.gaps.length === 0 ? (
          <Alert>
            <SuccessIcon className="size-3.5 text-positive" />
            <AlertTitle>Nothing needs reconciliation</AlertTitle>
            <AlertDescription>
              {data.since
                ? `Every recorded gap category is clear from ${data.since} through ${data.asOf}.`
                : `Every recorded gap category is clear as of ${data.asOf}.`}
            </AlertDescription>
          </Alert>
        ) : (
          <ContributionGapsTable gaps={data.gaps} />
        )}
      </Section>
    </Stack>
  );
}

/** The household-wide report, streamed beneath its date-range controls. */
export function HouseholdContributionLedger({
  since: controlledSince,
  asOf: controlledAsOf,
  onRangeChange,
}: {
  since?: string | null;
  asOf?: string | null;
  onRangeChange?: (next: {
    since?: string | null;
    asOf?: string | null;
  }) => void;
} = {}) {
  const sinceId = useId();
  const asOfId = useId();
  const [localSince, setLocalSince] = useState<string | null>(null);
  const [localAsOf, setLocalAsOf] = useState<string | null>(null);
  const since = onRangeChange ? (controlledSince ?? null) : localSince;
  const asOf = onRangeChange ? (controlledAsOf ?? null) : localAsOf;

  const updateRange = (next: {
    since?: string | null;
    asOf?: string | null;
  }) => {
    if (onRangeChange) {
      onRangeChange(next);
      return;
    }
    if (next.since !== undefined) setLocalSince(next.since);
    if (next.asOf !== undefined) setLocalAsOf(next.asOf);
  };

  const handleSinceChange = (nextSince: string | null) => {
    if (nextSince && asOf && nextSince > asOf) {
      updateRange({ since: nextSince, asOf: nextSince });
    } else {
      updateRange({ since: nextSince });
    }
  };

  const handleAsOfChange = (nextAsOf: string | null) => {
    if (nextAsOf && since && nextAsOf < since) {
      updateRange({ since: nextAsOf, asOf: nextAsOf });
    } else {
      updateRange({ asOf: nextAsOf });
    }
  };

  const options = householdContribution.ledger.queryOptions({
    ...(since ? { since } : {}),
    ...(asOf ? { asOf } : {}),
  });

  return (
    <Stack gap="lg" className={FRAME}>
      <Row align="end" wrap gap="sm" className="border-b border-border pb-3">
        <label className="grid gap-1 text-xs" htmlFor={sinceId}>
          <span className="text-muted-foreground">From</span>
          <DatePickerInput
            id={sinceId}
            value={since}
            onChange={handleSinceChange}
            clearable
            placeholder="All time"
          />
        </label>
        <label className="grid gap-1 text-xs" htmlFor={asOfId}>
          <span className="text-muted-foreground">As of</span>
          <DatePickerInput
            id={asOfId}
            value={asOf}
            onChange={handleAsOfChange}
            clearable={false}
            placeholder="Today"
          />
        </label>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => updateRange({ since: null })}
          disabled={since === null}
        >
          All time
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => updateRange({ asOf: null })}
          disabled={asOf === null}
        >
          <TransferIcon className="size-3" />
          Today
        </Button>
      </Row>

      <QuerySection
        key={hashKey(options.queryKey)}
        title="the contribution ledger"
        fallback={<LedgerSkeleton />}
      >
        <LedgerRead options={options} />
      </QuerySection>
    </Stack>
  );
}

function LedgerRead({
  options,
}: {
  options: ReturnType<typeof householdContribution.ledger.queryOptions>;
}) {
  const { data, isError, error, refetch } = useSuspenseQuery(options);
  return (
    <Stack gap="sm">
      {isError && (
        <ErrorDisplay
          error={error}
          title="the contribution ledger"
          onRetry={() => void refetch()}
        />
      )}
      <HouseholdContributionLedgerReport data={data} />
    </Stack>
  );
}

const LEDGER_SECTIONS = [
  "Contribution by party",
  "Accounting checks",
  "Reconciliation gaps",
];

/** The report's figures and section rules, with static boxes for its rows. */
function LedgerSkeleton() {
  return (
    <Stack
      gap="lg"
      aria-busy="true"
      aria-label="Loading household contribution ledger"
    >
      <KeyNumbers
        layout="strip"
        label="Contribution totals"
        items={[]}
        loadingCount={4}
      />
      {LEDGER_SECTIONS.map((title, index) => (
        <Section key={title} headingAs="h2" title={title}>
          <div className="border border-border px-3">
            {Array.from({ length: index === 1 ? 4 : 3 }, (_, row) => (
              <div
                key={row}
                className="grid grid-cols-[minmax(0,1fr)_6rem] items-center gap-4 border-b border-border py-2.5 last:border-b-0"
              >
                <Skeleton className={row % 2 ? "h-3 w-2/5" : "h-3 w-3/5"} />
                <Skeleton className="h-3 w-full" />
              </div>
            ))}
          </div>
        </Section>
      ))}
    </Stack>
  );
}
