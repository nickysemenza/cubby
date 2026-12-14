import { displayImagesField } from "@cubby/schemas/display-images";
import type { Entity } from "@cubby/schemas/entity";
import { entityRoster } from "@cubby/schemas/entity-roster";
import { fieldEnvelopeFor, fieldValueOf } from "@cubby/schemas/field-envelope";
import { useCallback, useState } from "react";

import type { EntityActionRow } from "~/entity/actions/entity-actions";
import { EntityIdentityMark } from "~/entity/components/entity-identity-mark";
import { EntityPreviewContent } from "~/entity/components/entity-preview-content";
import { entityLabel } from "~/entity/entities";
import { useEntityDisplayImage } from "~/entity/entity-media/entity-display-images";
import { isHoverPreviewEntity } from "~/entity/preview/preview-entities";
import { CopyableShortcode } from "~/ui/data-ink/copyable-shortcode";
import { InspectorResizeHandle } from "~/ui/surfaces/floating-inspector";
import { PeekPopover } from "~/ui/surfaces/peek-popover";
import { useTableRowStep } from "~/ui/surfaces/side-panel";
import { MonogramTile } from "~/ui/surfaces/sunroom";

function recordCoverImage(record: unknown) {
  const envelope = fieldEnvelopeFor(record, "displayImages");
  const list = envelope
    ? (displayImagesField
        .nullable()
        .catch(null)
        .parse(fieldValueOf(envelope)) ?? [])
    : [];
  return list[0] ?? undefined;
}

/**
 * Level 1 of a list's detail continuum: the inspected row's identity, its
 * rich unified preview body (facts, inline related records, and quality).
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
  const displayImage = useEntityDisplayImage(
    { entityKind: entity, entityId: id },
    recordCoverImage(record),
  );
  return (
    <PeekPopover
      label={`${label} peek`}
      style={{ width: "min(var(--side-panel-width), 60vw)" }}
      resizeHandle={<InspectorResizeHandle />}
      leading={
        <EntityIdentityMark
          entity={entity}
          id={id}
          name={title}
          displayImage={displayImage}
          pixels={36}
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
        {isHoverPreviewEntity(entity) ? (
          <EntityPreviewContent
            key={`${entity}:${id}`}
            entity={entity}
            id={id}
            density="rich"
            showOpenAction={false}
            showIdentityHeader={false}
            onNameResolved={onNameResolved}
            onRecordResolved={onRecordResolved}
          />
        ) : null}
      </div>
    </PeekPopover>
  );
}
