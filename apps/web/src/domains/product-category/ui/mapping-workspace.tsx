import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { ExpenseAnalyzeReadyOut } from "@cubby/schemas/project";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMemo, useState } from "react";

import { unpricedExpensesText } from "~/domains/expense/ui/expense-summary-metrics";
import { ProductCategoryClassification } from "~/domains/finance/ui/spending-classification-review";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { RecordBucketLabel } from "~/entity/components/record-labels";
import type { ListRowOf } from "~/entity/display/list-renderer-types";
import { entityDetailFor } from "~/entity/entity-detail";
import { compileEntityListInput } from "~/entity/entity-list";
import { useEntityMetadata } from "~/entity/metadata";
import { expense } from "~/integrations/tanstack-query/generated/domains/expense.gen";
import { formatCount, formatCurrency } from "~/lib/number-format";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { QueryError } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

type CategoryRow = ListRowOf<"productCategory">;

export function MappingSourceText({
  mapping,
  emptyLabel,
  blockedFallback = "Blocked",
}: {
  mapping: CategoryRow["spendingCategoryMapping"];
  emptyLabel: string;
  blockedFallback?: string;
}) {
  if (mapping?.state === "direct") return <>Direct</>;
  if (mapping?.source)
    return (
      <>
        {mapping.state === "blocked" ? "Blocked at" : "Inherited from"}{" "}
        <EntityRefLink
          entity="productCategory"
          id={mapping.source.id}
          name={mapping.source.name}
        />
      </>
    );
  return <>{mapping?.state === "blocked" ? blockedFallback : emptyLabel}</>;
}

function netSpendingColumn(
  cells: ExpenseAnalyzeReadyOut["cells"],
  searchFor: (
    row: ExpenseAnalyzeReadyOut["rows"][number],
  ) => Record<string, string>,
) {
  const byRowKey = new Map(cells.map((cell) => [cell.rowKey, cell.current]));
  return {
    id: "net",
    header: "Net",
    headClassName: "text-right",
    cellClassName: "text-right tabular-nums",
    cell: (row: ExpenseAnalyzeReadyOut["rows"][number]) => {
      const current = byRowKey.get(row.key);
      const unpricedNote = current?.unpricedCount
        ? unpricedExpensesText({
            actual: 0,
            committed: 0,
            credits: 0,
            net: current.net,
            unpricedCount: current.unpricedCount,
          })
        : null;
      return (
        <Link
          className="underline underline-offset-4"
          to="/finance/expenses"
          search={searchFor(row)}
          title={unpricedNote ?? undefined}
        >
          {formatCurrency(current?.net ?? 0, 2, { fixedCents: true })}
          {current?.unpricedCount
            ? ` (${countLabel(current.unpricedCount, "unpriced expense", { formatted: true })})`
            : ""}
        </Link>
      );
    },
  };
}

export function ProductCategoryConnections({ id }: { id: CategoryRow["id"] }) {
  const [destination, setDestination] = useState<
    ExpenseAnalyzeReadyOut["rows"][number] | null
  >(null);
  const record = useQuery(entityDetailFor("productCategory").queryOptions(id));
  const analysisInput = useMemo(
    () => ({
      filters: { productCategoryId: [id], includeSubProductCategories: true },
      rowDimension: "spendingCategory" as const,
      spendingCategoryRollup: "root" as const,
    }),
    [id],
  );
  const analysis = useQuery(expense.analyze.queryOptions(analysisInput));
  const data = analysis.data?.status === "ready" ? analysis.data : undefined;
  const mapping = record.data?.spendingCategoryMapping;
  return (
    <Stack gap="md">
      {record.isPending && <LoadingLine label="Loading category mapping…" />}
      {record.data && (
        <Section title="Configured mapping" headingAs="h3">
          <dl className="space-y-2 text-sm">
            <div>
              <dt className="text-muted-foreground">Effective spending</dt>
              <dd>
                {mapping?.category ? (
                  <EntityRefLink
                    entity="spendingCategory"
                    id={mapping.category.id}
                    name={mapping.category.name}
                  />
                ) : mapping?.state === "blocked" ? (
                  "Blocked"
                ) : (
                  "Missing"
                )}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Mapping source</dt>
              <dd>
                <MappingSourceText
                  mapping={mapping}
                  emptyLabel="No mapping in this branch"
                  blockedFallback="No mapping in this branch"
                />
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Products in this branch</dt>
              <dd className="tabular-nums">
                <Link
                  className="underline underline-offset-4"
                  to="/products"
                  search={{ category: id, includeSubProductCategories: "true" }}
                >
                  {formatCount(
                    fieldValueOf(record.data.fields.productCount) ?? 0,
                  )}
                </Link>
              </dd>
            </div>
          </dl>
        </Section>
      )}
      <Section
        headingAs="h3"
        title="Where this branch's money lands"
        caption="All history, including planned. Actual allocations can differ from the configured mapping."
      >
        {analysis.error && <QueryError query={analysis} />}
        {analysis.isPending && (
          <LoadingLine label="Loading spending allocations…" />
        )}
        {analysis.data?.status === "too_large" && (
          <Description>
            This branch exceeds the report limit. Select a narrower category.
          </Description>
        )}
        {data && (
          <StaticTable
            rows={data.rows}
            rowKey={(row) => row.key}
            columns={(col) => [
              col.text("Spending category", (row) => (
                <Button
                  variant="link"
                  className="h-auto justify-start px-0 py-0.5 text-start font-normal whitespace-normal"
                  onClick={() => setDestination(row)}
                >
                  {row.label}
                </Button>
              )),
              netSpendingColumn(data.cells, (row) => ({
                productCategory: id,
                includeSubProductCategories: "true",
                ...row.filter,
                view: "table",
              })),
            ]}
          />
        )}
      </Section>
      {destination && <ContributingCategories bucket={destination} />}
      <Description>
        Historical review always includes all history, including planned. Table
        filters do not narrow the changes being reviewed.
      </Description>
      <Section title="Review mapping or parent change" headingAs="h3">
        {record.error && <QueryError query={record} />}
        {record.data && <ProductCategoryClassification record={record.data} />}
      </Section>
    </Stack>
  );
}

export function ContributingCategories({
  bucket,
}: {
  bucket: Pick<ExpenseAnalyzeReadyOut["rows"][number], "label" | "filter">;
}) {
  const client = useQueryClient();
  useEntityMetadata("expense");
  const input = useMemo(() => {
    return {
      filters: compileEntityListInput(client, "expense", bucket.filter).filters,
      rowDimension: "productCategory" as const,
    };
  }, [bucket.filter, client]);
  const query = useQuery(expense.analyze.queryOptions(input));
  const data = query.data?.status === "ready" ? query.data : undefined;
  return (
    <Section
      headingAs="h3"
      title={`Contributing branches · ${bucket.label}`}
      caption="All product branches for this spending category, including entries without product detail."
    >
      {query.error && <QueryError query={query} />}
      {query.isPending && (
        <LoadingLine label="Loading contributing branches…" />
      )}
      {query.data?.status === "too_large" && (
        <Description>
          Contributing branches are unavailable because this report exceeds its
          limit.{" "}
          <Link
            className="underline underline-offset-4"
            to="/finance/expenses"
            search={{ ...bucket.filter, view: "table" }}
          >
            Open this spending category in the Ledger.
          </Link>
        </Description>
      )}
      {data?.rows.length === 0 && (
        <Description>No booked spending in this scope.</Description>
      )}
      {data && data.rows.length > 0 && (
        <StaticTable
          rows={data.rows}
          rowKey={(row) => row.key}
          columns={(col) => [
            col.text("Product category", (row) => (
              <RecordBucketLabel
                entity="productCategory"
                id={row.key}
                emoji={row.emoji}
              >
                {row.label}
              </RecordBucketLabel>
            )),
            netSpendingColumn(data.cells, (row) => ({
              ...bucket.filter,
              ...row.filter,
              view: "table",
            })),
          ]}
        />
      )}
    </Section>
  );
}
