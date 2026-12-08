import { dataQuality } from "@cubby/schemas/data-quality";
import { displayImagesField } from "@cubby/schemas/display-images";
import type { Entity } from "@cubby/schemas/entity";
import { entityRoster } from "@cubby/schemas/entity-roster";
import { fieldEnvelopeFor, fieldValueOf } from "@cubby/schemas/field-envelope";
import { countLabel } from "@cubby/shared/pluralize";
import { useCallback, useState } from "react";

import type { EntityActionRow } from "~/entity/actions/entity-actions";
import { EntityCover } from "~/entity/components/entity-cover";
import { EntityPreviewContent } from "~/entity/components/entity-preview-content";
import { entityLabel } from "~/entity/entities";
import { readRecordField } from "~/entity/entity-references";
import {
  hoverPreviewEntities,
  type HoverPreviewEntity,
} from "~/entity/preview/preview-entities";
import { dataQualityStatusLabel } from "~/lib/data-quality-options";
import { CopyableShortcode } from "~/ui/data-ink/copyable-shortcode";
import { PeekPopover } from "~/ui/surfaces/peek-popover";
import { useTableRowStep } from "~/ui/surfaces/side-panel";
import { MonogramTile, Well } from "~/ui/surfaces/sunroom";

const previewable = new Set<Entity>(hoverPreviewEntities);
const isPreviewable = (entity: Entity): entity is HoverPreviewEntity =>
  previewable.has(entity);

function recordCover(record: unknown) {
  const envelope = fieldEnvelopeFor(record, "displayImages");
  return envelope
    ? (displayImagesField
        .nullable()
        .catch(null)
        .parse(fieldValueOf(envelope)) ?? [])
    : [];
}

/**
 * The record's own quality read, as the peek's provenance line: its status
 * and open gaps, straight from the detail projection. Nothing is shown for an
 * entity whose records carry no assessment.
 */
function PeekQualityLine({ record }: { record: EntityActionRow }) {
  const quality = readRecordField(record, "dataQuality", dataQuality.nullish());
  if (!quality) return null;
  const gaps = quality.gaps.length;
  return (
    <Well className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-xs text-foreground-secondary">
      <span>
        Data quality ·{" "}
        <span className="font-medium text-foreground">
          {dataQualityStatusLabel(quality.status)}
        </span>
      </span>
      <span
        className={
          gaps > 0
            ? "font-mono font-semibold text-warning-ink"
            : "font-mono text-positive"
        }
      >
        {gaps > 0 ? countLabel(gaps, "gap") : "No gaps"}
      </span>
    </Well>
  );
}

/**
 * Level 1 of a list's detail continuum: the inspected row's identity, its
 * declared preview facts from the existing detail read, and its quality line.
 * J/K step the list's current row; Enter expands to the Nested Sheet.
 */
export function EntityPeek({
  entity,
  id,
  seedName,
  onClose,
  onExpand,
  onOpenFull,
}: {
  entity: Entity;
  id: string;
  /** The row's copy of the record's name, shown until the record loads. */
  seedName?: string;
  onClose: () => void;
  onExpand: () => void;
  onOpenFull?: () => void;
}) {
  const step = useTableRowStep();
  const [name, setName] = useState<string | undefined>();
  const [record, setRecord] = useState<EntityActionRow | undefined>();
  const onNameResolved = useCallback(
    (next: string) => setName((current) => (current === next ? current : next)),
    [],
  );
  const onRecordResolved = useCallback(
    (next: EntityActionRow | undefined) =>
      setRecord((current) => (current === next ? current : next)),
    [],
  );
  const label = entityLabel(entity);
  const title = name ?? seedName ?? label;
  const domain = entityRoster[entity].domain ?? undefined;
  return (
    <PeekPopover
      label={`${label} peek`}
      leading={
        <EntityCover
          entity={entity}
          images={recordCover(record)}
          size={36}
          // Decorative: the record's title is printed right beside it.
          alt=""
          fallback={<MonogramTile label={title} domain={domain} size="md" />}
        />
      }
      title={title}
      subtitle={
        <>
          <CopyableShortcode code={id} />
          <span aria-hidden>·</span>
          <span className="truncate font-sans">{label}</span>
        </>
      }
      onClose={onClose}
      onPrev={() => void step(-1)}
      onNext={() => void step(1)}
      onExpand={onExpand}
      onOpenFull={onOpenFull}
    >
      <div className="grid min-w-0 gap-2">
        {isPreviewable(entity) ? (
          <EntityPreviewContent
            key={`${entity}:${id}`}
            entity={entity}
            id={id}
            showOpenAction={false}
            showIdentityHeader={false}
            onNameResolved={onNameResolved}
            onRecordResolved={onRecordResolved}
          />
        ) : null}
        {record ? <PeekQualityLine record={record} /> : null}
      </div>
    </PeekPopover>
  );
}
