import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import { entityRoster } from "@cubby/schemas/entity-roster";
import { suggestionListFamily } from "@cubby/schemas/suggestion-list";
import type {
  SuggestionImpact,
  SuggestionListRow,
  SuggestionRecordRef,
} from "@cubby/schemas/suggestion-list";
import { suggestionReviewFamilies } from "@cubby/schemas/suggestion-review-family";
import type { TransferPairJudgment } from "@cubby/schemas/transfer-pair-suggestion";
import { mapRecord } from "@cubby/shared";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { cn } from "cn";
import { match } from "ts-pattern";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { renderSuggestedListFieldValue } from "~/entity/display/entity-display";
import { entityMetadata, useEntityMetadata } from "~/entity/metadata";
import { formatCurrency } from "~/lib/number-format";
import { ChipCluster } from "~/ui/records/chip-cluster";
import { Badge } from "~/ui/reui/badge";
import { NoneValue } from "~/ui/text/none-value";

/** Older saved projections retain their original provider observation. */

export const FAMILY_LABEL = mapRecord(
  suggestionListFamily.options,
  (family) => suggestionReviewFamilies[family].label,
);

/** DESIGN.md action channel: create blue, attach graphite inset, change ochre, remove destructive. */

/** What accepting restores or risks, each as its server-worded label. */
/** Impact chips; cautions lead so the "+N" never hides one. */
export function ImpactLabels({ impact }: { impact: SuggestionImpact[] }) {
  if (!impact.length) return <NoneValue />;
  const ordered = [
    ...impact.filter((item) => item.kind === "caution"),
    ...impact.filter((item) => item.kind !== "caution"),
  ];
  // One line: the first label, then "+N" naming the rest. Wrapped badges were
  // clipped mid-line by the 32px row.
  return (
    <ChipCluster
      lines={1}
      limit={1}
      items={ordered.map((item) => ({
        key: `${item.kind}:${item.label}`,
        label: item.label,
        node: (
          <Badge
            className="max-w-full min-w-0 shrink"
            variant={item.kind === "caution" ? "warning" : "outline"}
          >
            <span className="truncate">{item.label}</span>
          </Badge>
        ),
      }))}
    />
  );
}

/** A record by shortcode, always as its named link with the entity's mark. */
export function RecordLink({
  record,
  name,
}: {
  record: SuggestionRecordRef;
  wrap?: boolean;
  name?: string | null;
}) {
  return <EntityRefLink entity={record.entity} id={record.id} name={name} />;
}

const fieldLabel = (
  queryClient: QueryClient,
  entity: ShortcodeEntity,
  field: string,
) =>
  entityMetadata(queryClient, entity).fields.fields.find(
    (candidate) => candidate.key === field,
  )?.label ?? field;

function FieldSummary({
  entity,
  field,
}: {
  entity: ShortcodeEntity;
  field: string;
}) {
  const queryClient = useQueryClient();
  useEntityMetadata(entity);
  return (
    <>
      {entityRoster[entity].singular} · {fieldLabel(queryClient, entity, field)}
    </>
  );
}

/**
 * A stored or proposed field value as its list cell renders it: a category
 * as its full-path pill, a reference as its record link, an enum by label.
 * `suggested` gives the value the quiet dashed suggestion boundary.
 */
export function FieldValue({
  entity,
  recordId = "",
  field,
  value,
  suggested = false,
}: {
  entity: ShortcodeEntity;
  recordId?: string;
  field: string;
  value: unknown;
  suggested?: boolean;
}) {
  const queryClient = useQueryClient();
  useEntityMetadata(entity);
  if (value === null || value === undefined || value === "")
    return <NoneValue />;
  return (
    <span
      className={cn(
        "inline-flex min-w-0",
        suggested &&
          "[&_.border]:border-dashed [&_.border]:border-muted-foreground/40",
      )}
    >
      {renderSuggestedListFieldValue(
        queryClient,
        entity,
        { id: recordId },
        field,
        // SAFETY: a stored field value is JSON by the evidence schema.
        value as Parameters<typeof renderSuggestedListFieldValue>[4],
      )}
    </span>
  );
}

/** What accepting a pair writes: the legs it creates, then the pairing. */
function transferPairChange({ outflow, inflow }: TransferPairJudgment) {
  const missing = [outflow, inflow].filter((leg) => !leg.transactionId);
  const cash = missing.some((leg) => leg.origin === "cash");
  if (missing.length === 2)
    return cash
      ? "Create 2 legs (full-amount cash) and pair with"
      : "Create 2 legs and pair with";
  if (missing.length === 1)
    return cash
      ? "Create full-amount cash leg and pair with"
      : "Create missing leg and pair with";
  return "Pair with";
}

/** The change one Suggestion makes, in its family's own words. */
export function WhatChanges({ row }: { row: SuggestionListRow }) {
  return match(row)
    .with({ family: "field" }, ({ evidence }) => (
      <span className="inline-flex min-w-0 items-center gap-1.5">
        <span className="shrink-0 text-muted-foreground">
          <FieldSummary entity={evidence.entity} field={evidence.field} />
        </span>
        {evidence.kind === "correction" ? (
          <>
            <FieldValue
              entity={evidence.entity}
              recordId={evidence.recordId}
              field={evidence.field}
              value={evidence.currentValue}
            />
            <span aria-label="becomes" className="text-muted-foreground">
              →
            </span>
          </>
        ) : null}
        <FieldValue
          entity={evidence.entity}
          recordId={evidence.recordId}
          field={evidence.field}
          value={evidence.suggestedValue}
          suggested
        />
      </span>
    ))
    .with({ family: "recommendation" }, ({ evidence }) => (
      <span className="inline-flex max-w-full min-w-0 items-center gap-1.5">
        <span
          className="min-w-0 truncate text-muted-foreground"
          title={"kind" in evidence ? evidence.description : evidence.label}
        >
          {"kind" in evidence ? evidence.description : evidence.label}
        </span>
        {row.other ? (
          <RecordLink record={row.other} name={evidenceName(row, "other")} />
        ) : null}
      </span>
    ))
    .with({ family: "transfer_pair" }, ({ evidence }) => (
      <span className="inline-flex min-w-0 items-center gap-1.5">
        <span className="tabular-nums">{formatCurrency(evidence.amount)}</span>
        <span className="text-muted-foreground">
          {transferPairChange(evidence)}
        </span>
        {row.other ? <RecordLink record={row.other} /> : null}
      </span>
    ))
    .otherwise(({ evidence }) => <span>{evidence.description}</span>);
}

/**
 * The name a row's evidence already carries for its own record or the other
 * side, so the cell renders without a per-row title read.
 */
const evidenceName = (row: SuggestionListRow, side: "record" | "other") =>
  row.family === "recommendation" && !("kind" in row.evidence)
    ? side === "record"
      ? row.evidence.sourceName
      : row.evidence.targetName
    : undefined;
