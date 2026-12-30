import type { RelatednessOut } from "@cubby/schemas/relatedness";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { useEntityDisplayImage } from "~/entity/entity-media/entity-display-images";
import { formatPercent } from "~/lib/number-format";
import { RecordRow } from "~/ui/domain/record-list";
import { RecordPillHost } from "~/ui/domain/record-pill";

export function RelatedRecordRow({
  item,
}: {
  item: RelatednessOut["items"][number];
}) {
  const displayImage = useEntityDisplayImage({
    entityKind: item.entity,
    entityId: item.shortcode,
  });
  const formattedScore =
    item.score > 0
      ? formatPercent(item.score, { maximumFractionDigits: 0 })
      : null;
  return (
    <RecordRow
      primary={
        <RecordPillHost host="mixed">
          <EntityRefLink
            entity={item.entity}
            id={item.shortcode}
            name={item.title}
            displayImage={displayImage}
          />
        </RecordPillHost>
      }
      secondary={item.evidence
        .map((evidence) =>
          evidence.detail
            ? `${evidence.signal}: ${evidence.detail}`
            : evidence.signal,
        )
        .join(" · ")}
      trailing={
        formattedScore ? (
          <span
            className="font-mono text-xs tabular-nums"
            aria-label={`Relatedness score ${formattedScore}`}
          >
            {formattedScore}
          </span>
        ) : null
      }
    />
  );
}
