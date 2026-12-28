import type { EntityFieldModel } from "@cubby/schemas/entity-fields";
import { reportSlot } from "@cubby/schemas/entity-report-slots";
import type { ResolvedFigure } from "@cubby/schemas/record-page";
import { useQueryClient } from "@tanstack/react-query";

import { detailFieldRenderersFor } from "~/entity/display/detail-field-renderers";
import { renderDetailFieldValue } from "~/entity/display/field-value-renderers";
import { entityMetadata } from "~/entity/metadata";
import { formatCount } from "~/lib/number-format";
import { type KeyNumber, KeyNumbers } from "~/ui/domain/key-numbers";
import { Skeleton } from "~/ui/primitives/skeleton";

import type { DetailRecordOf, GenericDetailEntity } from "../detail-record";
import type { ReadLoad } from "../plan/plan-detail-page";
import { RecordsFigure, ReportFigure, SpendFigure } from "../record-signals";

type Field = EntityFieldModel["fields"][number];

/** A record's key figures, each opening the section with its whole story. */
export function PageFigures<E extends GenericDetailEntity>({
  entity,
  record,
  title,
  figures,
  loadOf,
  onJump,
}: {
  entity: E;
  record: DetailRecordOf<E>;
  title: string;
  figures: readonly ResolvedFigure[];
  loadOf: (output: ResolvedFigure["output"]) => ReadLoad | undefined;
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
        return {
          value:
            load?.state === "ready" ? (
              formatCount(load.count ?? 0)
            ) : load?.state === "error" ? (
              "—"
            ) : (
              <Skeleton className="h-5 w-8" />
            ),
        };
      }
      case "records": {
        const slot = {
          kind: "records" as const,
          id: output,
          title: label,
          viewKey: key,
        };
        return {
          value: (
            <RecordsFigure entity={entity} id={id} slot={slot} part="figure" />
          ),
        };
      }
      case "chart": {
        const slot = {
          kind: "chart" as const,
          id: output,
          title: label,
          viewKey: key,
        };
        const part = (name: "figure" | "spark" | "context") => (
          <SpendFigure entity={entity} id={id} slot={slot} part={name} />
        );
        return {
          money: true,
          value: loadOf(output)?.state === "error" ? "—" : part("figure"),
          spark: part("spark"),
          context: part("context"),
        };
      }
      case "report": {
        const slot = {
          kind: "report" as const,
          id: output,
          title: label,
          slot: reportSlot.parse(key),
        };
        return {
          value: (
            <ReportFigure id={id} slot={slot} slots={reports} part="figure" />
          ),
          context: (
            <ReportFigure id={id} slot={slot} slots={reports} part="context" />
          ),
        };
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
        return {
          id: figure.output,
          label: figure.title,
          qualifier: figure.qualifier ?? undefined,
          onSelect: jump === null ? undefined : () => onJump(jump),
          ...drawn(figure.output, figure.title),
        };
      })}
    />
  );
}
