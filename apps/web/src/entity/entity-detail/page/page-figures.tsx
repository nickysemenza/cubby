import type { EntityFieldModel } from "@cubby/schemas/entity-fields";
import { reportSlot } from "@cubby/schemas/entity-report-slots";
import type { OutputKey, ResolvedFigure } from "@cubby/schemas/record-page";
import { useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";

import { detailFieldRenderersFor } from "~/entity/display/detail-field-renderers";
import { renderDetailFieldValue } from "~/entity/display/field-value-renderers";
import { entityMetadata } from "~/entity/metadata";
import { formatCount } from "~/lib/number-format";
import { type KeyNumber, KeyNumbers } from "~/ui/domain/key-numbers";
import { Button } from "~/ui/primitives/button";
import { Skeleton } from "~/ui/primitives/skeleton";

import type { DetailRecordOf, GenericDetailEntity } from "../detail-record";
import type { ReadLoad } from "../plan/plan-detail-page";
import { RecordsFigure, ReportFigure, SpendFigure } from "../record-signals";
import {
  purchaseExpensePricing,
  purchaseExpensePricingNote,
} from "./purchase-receipt";

type Field = EntityFieldModel["fields"][number];

function FigureRetry({
  label,
  stale,
  onRetry,
}: {
  label: string;
  stale: boolean;
  onRetry: () => void;
}) {
  return (
    <output className="relative z-10 inline-flex items-center gap-1.5 text-destructive">
      <span>{stale ? "Refresh failed" : "Couldn't load"}</span>
      <Button
        type="button"
        variant="ghost"
        size="xs"
        aria-label={`Retry ${label.toLocaleLowerCase()}`}
        onClick={(event) => {
          event.stopPropagation();
          onRetry();
        }}
        className="h-auto px-1 py-0 text-xs text-link underline underline-offset-2"
      >
        Retry
      </Button>
    </output>
  );
}

/** A record's key figures, each opening the section with its whole story. */
export function PageFigures<E extends GenericDetailEntity>({
  entity,
  record,
  title,
  figures,
  loadOf,
  failureOf,
  onJump,
}: {
  entity: E;
  record: DetailRecordOf<E>;
  title: string;
  figures: readonly ResolvedFigure[];
  loadOf: (output: ResolvedFigure["output"]) => ReadLoad | undefined;
  failureOf: (
    outputs: readonly OutputKey[],
  ) => { error: unknown; onRetry: () => void } | null;
  onJump: (section: string) => void;
}) {
  const queryClient = useQueryClient();
  const fields: readonly Field[] = entityMetadata(queryClient, entity).fields
    .fields;
  const renderers = detailFieldRenderersFor(queryClient, entity) ?? {};
  const { id } = record;
  const reports = figures.flatMap(({ output }) =>
    output.startsWith("report:")
      ? [reportSlot.parse(output.slice("report:".length))]
      : [],
  );
  const withFailure = (
    output: ResolvedFigure["output"],
    label: string,
    base: Pick<KeyNumber, "value" | "spark" | "context" | "money">,
  ): Pick<KeyNumber, "value" | "spark" | "context" | "money"> => {
    const load = loadOf(output);
    const failure = failureOf([output]);
    if (!failure) return base;
    const stale = load?.state === "ready";
    const retry: ReactNode = (
      <FigureRetry label={label} stale={stale} onRetry={failure.onRetry} />
    );
    if (!stale) {
      return { ...base, value: "—", spark: undefined, context: retry };
    }
    return {
      ...base,
      context: (
        <span className="inline-flex flex-wrap items-center justify-end gap-x-2 gap-y-0.5">
          {base.context}
          {retry}
        </span>
      ),
    };
  };
  const drawn = (
    output: ResolvedFigure["output"],
    label: string,
  ): Pick<KeyNumber, "value" | "spark" | "context" | "money"> => {
    const key = output.slice(output.indexOf(":") + 1);
    switch (output.slice(0, output.indexOf(":"))) {
      case "field": {
        const field = fields.find((candidate) => candidate.key === key);
        const render = field ? renderers[field.key] : undefined;
        const rendered = render ? render(record as never, queryClient) : null;
        return {
          value: rendered
            ? rendered.value
            : field
              ? renderDetailFieldValue(queryClient, entity, record, field)
              : null,
        };
      }
      case "relation": {
        const load = loadOf(output);
        return withFailure(output, label, {
          value:
            load?.state === "ready" ? (
              // An unknown count is never drawn as none.
              load.count === undefined ? (
                "—"
              ) : (
                formatCount(load.count)
              )
            ) : load?.state === "error" ? (
              "—"
            ) : (
              <Skeleton className="h-5 w-8" />
            ),
        });
      }
      case "records": {
        return withFailure(output, label, {
          value: (
            <RecordsFigure
              entity={entity}
              id={id}
              viewKey={key}
              part="figure"
            />
          ),
        });
      }
      case "chart": {
        const part = (name: "figure" | "spark" | "context") => (
          <SpendFigure
            entity={entity}
            id={id}
            title={label}
            viewKey={key}
            part={name}
          />
        );
        return withFailure(output, label, {
          money: true,
          value: part("figure"),
          spark: part("spark"),
          context: part("context"),
        });
      }
      case "report": {
        const slot = reportSlot.parse(key);
        return withFailure(output, label, {
          value: (
            <ReportFigure id={id} slot={slot} slots={reports} part="figure" />
          ),
          context: (
            <ReportFigure id={id} slot={slot} slots={reports} part="context" />
          ),
        });
      }
      default:
        return { value: null };
    }
  };
  return (
    <KeyNumbers
      layout="column"
      label={title}
      items={figures.map((figure) => {
        const { jump } = figure;
        const pricing =
          entity === "purchase" && figure.output === "field:expenseTotal"
            ? purchaseExpensePricing(record)
            : "priced";
        const pricingNote = purchaseExpensePricingNote(pricing);
        return {
          id: figure.output,
          label:
            pricing === "partial" ? "Priced expense subtotal" : figure.title,
          qualifier: figure.qualifier ?? undefined,
          onSelect: jump === null ? undefined : () => onJump(jump),
          ...(pricingNote
            ? { value: "—", context: pricingNote }
            : drawn(figure.output, figure.title)),
        };
      })}
    />
  );
}
