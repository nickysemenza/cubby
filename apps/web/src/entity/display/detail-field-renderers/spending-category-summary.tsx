import {
  SUGGESTED_CATEGORY_LABEL,
  spendingCategorySummaryLabels,
  type SpendingCategorySummary,
} from "@cubby/schemas/spending-classification";

import { SpendingCategoryLabel } from "~/entity/presentation/spending-category-label";
import { formatCurrency } from "~/lib/number-format";
import { ChipCluster } from "~/ui/domain/chip-cluster";
import { Badge } from "~/ui/primitives/badge";
import { Description } from "~/ui/primitives/description";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

const compactSummaryLabels = {
  ...spendingCategorySummaryLabels,
  partial: "Partial",
} satisfies Record<SpendingCategorySummary["state"], string>;

function SummaryCategory({
  category,
}: {
  category: SpendingCategorySummary["categories"][number];
}) {
  const label = <SpendingCategoryLabel id={category.id} name={category.name} />;
  if (!category.suggested) return label;
  return (
    <span className="inline-flex max-w-full min-w-0 items-center gap-1">
      {label}
      <Badge
        variant="outline"
        size="xs"
        className="shrink-0 font-normal text-muted-foreground"
      >
        {SUGGESTED_CATEGORY_LABEL}
      </Badge>
    </span>
  );
}

export function SpendingCategorySummaryValue({
  summary,
  contextOnly = false,
  compact = false,
}: {
  summary: SpendingCategorySummary;
  contextOnly?: boolean;
  compact?: boolean;
}) {
  if (compact)
    // Dense list rows: the chips are the value. Chips need no state word when
    // they say it themselves (one category, or several: mixed); a muted state
    // names what the chips cannot (partial, unclassified, not applicable).
    return (
      <ChipCluster
        leading={
          summary.state === "single" || summary.state === "mixed"
            ? undefined
            : compactSummaryLabels[summary.state]
        }
        items={summary.categories.map((category) => ({
          key: category.id,
          label: category.name,
          node: <SummaryCategory category={category} />,
        }))}
      />
    );
  return (
    <Stack gap="xs" className="min-w-0">
      <span className="text-sm font-medium">
        {spendingCategorySummaryLabels[summary.state]}
      </span>
      {summary.state !== "not_applicable" && (
        <p className="text-xs text-muted-foreground">
          {summary.lineCount === 0
            ? "No linked expense lines."
            : `${summary.categorizedLineCount} of ${summary.lineCount} expense lines classified.`}
        </p>
      )}
      {summary.categories.map((category) => (
        <Row key={category.id} justify="between" gap="sm">
          <SummaryCategory category={category} />
          {!contextOnly && category.amount !== null && (
            <span className="shrink-0 tabular-nums">
              {formatCurrency(category.amount)}
            </span>
          )}
        </Row>
      ))}
      {summary.categories.length > 0 && contextOnly && (
        <Description size="xs">
          Categories describe linked expenses. Settlement amounts are not
          attributed to categories.
        </Description>
      )}
      {summary.categories.length > 0 &&
        !contextOnly &&
        !summary.amountsKnown && (
          <Description size="xs">Some expense amounts are unknown.</Description>
        )}
    </Stack>
  );
}

export const renderSpendingCategorySummary = (
  summary: SpendingCategorySummary | null,
  contextOnly = false,
) =>
  summary ? (
    <SpendingCategorySummaryValue summary={summary} contextOnly={contextOnly} />
  ) : null;
