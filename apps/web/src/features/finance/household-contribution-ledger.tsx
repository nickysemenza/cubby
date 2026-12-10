import { type HouseholdContributionLedgerOut } from "@cubby/schemas/household-contribution";
import { countLabel } from "@cubby/shared/pluralize";
import { ArrowsLeftRightIcon } from "@phosphor-icons/react/dist/csr/ArrowsLeftRight";
import { CheckCircleIcon } from "@phosphor-icons/react/dist/csr/CheckCircle";
import { XCircleIcon } from "@phosphor-icons/react/dist/csr/XCircle";
import { hashKey, useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useId, useState } from "react";

import { FieldEnumValue } from "~/features/fields/field-enum-value";
import { ContributionGapsTable } from "~/features/finance/household-contribution-format";
import { householdContribution } from "~/integrations/tanstack-query/generated/domains/householdContribution.gen";
import { formatCurrency } from "~/lib/number-format";
import { DatePickerInput } from "~/ui/data-ink/date-picker-input";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { Alert, AlertDescription, AlertTitle } from "~/ui/primitives/alert";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { QuerySection } from "~/ui/primitives/query-section";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

function CheckMark({ ok }: { ok: boolean }) {
  return ok ? (
    <CheckCircleIcon className="size-3.5 text-positive" aria-hidden="true" />
  ) : (
    <XCircleIcon className="size-3.5 text-warning-ink" aria-hidden="true" />
  );
}

function AccountingChecks({ data }: { data: HouseholdContributionLedgerOut }) {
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
  const checks = [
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

  return (
    <StaticTable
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
              <span>{check.label}</span>
            </Row>
          ),
        },
        {
          id: "column-1",
          header: "Result",
          headClassName: "w-64 text-right",
          cellClassName: "text-right font-mono text-2xs tabular-nums",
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
  const id = useId();
  const partyHeadingId = `${id}-parties`;
  const checksHeadingId = `${id}-checks`;
  const gapsHeadingId = `${id}-gaps`;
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
          },
          {
            label: "Attributed consumption",
            value: formatCurrency(data.checks.consumedTotal),
            money: true,
          },
          {
            label: "Initial outlays",
            value: formatCurrency(data.checks.fundedTotal),
            money: true,
          },
          {
            label: "Net position",
            value: formatCurrency(data.checks.positionNet),
            money: true,
          },
        ]}
      />

      <section aria-labelledby={partyHeadingId}>
        <div className="mb-2 flex items-baseline justify-between gap-2 border-b border-foreground pb-1">
          <h2 id={partyHeadingId} className="my-0 eyebrow">
            Household contribution by party
          </h2>
          <Row align="center" gap="sm">
            {/* This report is the numbers; the records behind them live on
                their own pages. */}
            <Link
              to="/ledger-parties"
              className="text-2xs text-primary hover:underline"
            >
              Parties
            </Link>
            <Link
              to="/ledger-transfers"
              className="text-2xs text-primary hover:underline"
            >
              Transfers
            </Link>
            <span className="font-mono text-2xs text-muted-foreground">
              {data.parties.length} parties
            </span>
          </Row>
        </div>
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
                  <span className="truncate font-medium" title={row.party.name}>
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
              cellClassName: "text-right font-mono text-xs tabular-nums",
              cell: (row) =>
                row.consumed === undefined
                  ? null
                  : formatCurrency(row.consumed, 2, { fixedCents: true }),
            },
            {
              id: "column-2",
              header: "Initial outlay",
              headClassName: "w-32 text-right",
              cellClassName: "text-right font-mono text-xs tabular-nums",
              cell: (row) =>
                row.initiallyOutlaid === undefined
                  ? null
                  : formatCurrency(row.initiallyOutlaid, 2, {
                      fixedCents: true,
                    }),
            },
            {
              id: "column-3",
              header: "Sent",
              headClassName: "w-24 text-right",
              cellClassName: "text-right font-mono text-xs tabular-nums",
              cell: (row) =>
                row.transfersSent === undefined
                  ? null
                  : formatCurrency(row.transfersSent, 2, { fixedCents: true }),
            },
            {
              id: "column-4",
              header: "Received",
              headClassName: "w-24 text-right",
              cellClassName: "text-right font-mono text-xs tabular-nums",
              cell: (row) =>
                row.transfersReceived === undefined
                  ? null
                  : formatCurrency(row.transfersReceived, 2, {
                      fixedCents: true,
                    }),
            },
            {
              id: "column-5",
              header: "Contribution",
              headClassName: "w-32 text-right",
              cellClassName:
                "text-right font-mono text-xs tabular-nums font-semibold text-foreground",
              cell: (row) =>
                row.netContribution === undefined
                  ? null
                  : formatCurrency(row.netContribution, 2, {
                      fixedCents: true,
                    }),
            },
            {
              id: "column-6",
              header: "Position",
              headClassName: "w-28 text-right",
              cellClassName:
                "text-right font-mono text-xs tabular-nums font-semibold text-foreground",
              cell: (row) =>
                row.position === undefined
                  ? null
                  : formatCurrency(row.position, 2, { fixedCents: true }),
            },
          ]}
        />
      </section>

      <section aria-labelledby={checksHeadingId}>
        <div className="mb-2 border-b border-foreground pb-1">
          <h2 id={checksHeadingId} className="my-0 eyebrow">
            Accounting checks
          </h2>
        </div>
        <AccountingChecks data={data} />
      </section>

      <section aria-labelledby={gapsHeadingId}>
        <div className="mb-2 flex items-baseline justify-between gap-2 border-b border-foreground pb-1">
          <h2 id={gapsHeadingId} className="my-0 eyebrow">
            Reconciliation gaps
          </h2>
          {data.gapsTruncated && (
            <Badge variant="warning">First 200 shown</Badge>
          )}
        </div>
        {data.gaps.length === 0 ? (
          <Alert>
            <CheckCircleIcon className="size-3.5 text-positive" />
            <AlertTitle>Nothing needs reconciliation</AlertTitle>
            <AlertDescription>
              Every recorded gap category is clear as of {data.asOf}.
            </AlertDescription>
          </Alert>
        ) : (
          <ContributionGapsTable gaps={data.gaps} />
        )}
      </section>
    </Stack>
  );
}

/** The household-wide report, streamed beneath its as-of control. */
export function HouseholdContributionLedger() {
  const asOfId = useId();
  const [asOf, setAsOf] = useState<string | null>(null);
  const options = householdContribution.ledger.queryOptions(
    asOf ? { asOf } : {},
  );

  return (
    <Stack gap="lg">
      <Row align="end" wrap gap="sm" className="border-b border-border pb-2">
        <label className="grid gap-1 text-xs" htmlFor={asOfId}>
          <span className="eyebrow">As of</span>
          <DatePickerInput
            id={asOfId}
            value={asOf}
            onChange={setAsOf}
            clearable={false}
            placeholder="Today"
          />
        </label>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => setAsOf(null)}
          disabled={asOf === null}
        >
          <ArrowsLeftRightIcon className="size-3" />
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
      <p className="my-0 font-mono text-2xs text-muted-foreground">
        Reporting through {data.asOf}
      </p>
      <HouseholdContributionLedgerReport data={data} />
    </Stack>
  );
}

const LEDGER_SECTIONS = [
  "Household contribution by party",
  "Accounting checks",
  "Reconciliation gaps",
];

/** The report's figures and section rules, with static boxes for its rows. */
function LedgerSkeleton() {
  return (
    <Stack
      gap="sm"
      aria-busy="true"
      aria-label="Loading household contribution ledger"
    >
      <Skeleton className="h-3 w-40" />
      <Stack gap="lg">
        <KeyNumbers
          layout="strip"
          label="Contribution totals"
          items={[]}
          loadingCount={4}
        />
        {LEDGER_SECTIONS.map((title, index) => (
          <section key={title} aria-label={title}>
            <div className="mb-2 border-b border-foreground pb-1">
              <h2 className="my-0 eyebrow">{title}</h2>
            </div>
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
          </section>
        ))}
      </Stack>
    </Stack>
  );
}
