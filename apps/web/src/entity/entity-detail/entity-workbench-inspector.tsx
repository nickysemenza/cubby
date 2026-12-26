import { displayImagesField } from "@cubby/schemas/display-images";
import type { Entity } from "@cubby/schemas/entity";
import { isAuditableEntity } from "@cubby/schemas/entity-manifest";
import { fieldEnvelopeFor, fieldValueOf } from "@cubby/schemas/field-envelope";
import { type ReactNode, useCallback, useEffect, useState } from "react";

import {
  EntityActionButtons,
  type EntityActionRow,
} from "~/entity/actions/entity-actions";
import { AuditLogList } from "~/entity/audit-log/audit-log-list";
import { EntityIdentityMark } from "~/entity/components/entity-identity-mark";
import {
  DockedEditorHostProvider,
  useCreateDockedEditorHost,
  useDockedEditorHost,
} from "~/entity/editing/docked-editor-guard";
import { useEntityDisplayImage } from "~/entity/entity-media/entity-display-images";
import {
  detailEntities,
  type DetailEntity,
} from "~/entity/model/detail-contracts";
import { setInspectedRecord } from "~/entity/preview/inspected-record";
import { QuerySection } from "~/ui/primitives/query-section";

import { EntityPreviewContent } from "../components/entity-preview-content";
import {
  EntityRelations,
  supportsEntityGraph,
} from "../relationships/entity-relations";
import { EntityRelationshipPreview } from "../relationships/entity-relationship-preview";
import { EntityInspectorFrame, type InspectorTab } from "./inspector-frame";
import { InspectorRecord } from "./inspector-record";

type EntityWorkbenchInspectorProps = {
  entity: Entity;
  id: string;
  onClose?: () => void;
  overviewSupplement?: ReactNode;
  /** The name the list row already holds, shown until the record loads. */
  seedName?: string;
};

const recordEntities = new Set<Entity>(detailEntities);
const isDetailEntity = (entity: Entity): entity is DetailEntity =>
  recordEntities.has(entity);
function recordImages(record: unknown) {
  const envelope = fieldEnvelopeFor(record, "displayImages");
  return envelope
    ? (displayImagesField.nullable().parse(fieldValueOf(envelope)) ?? [])
    : [];
}

/** The inspector shares record fields and mutations without mounting the full route. */
export function EntityWorkbenchInspector({
  entity,
  id,
  onClose,
  overviewSupplement,
  seedName,
}: EntityWorkbenchInspectorProps) {
  useEffect(() => setInspectedRecord(entity, id), [entity, id]);
  const outerHost = useDockedEditorHost();
  const { host: localHost, guardAction } = useCreateDockedEditorHost();
  const guardedClose = useCallback(() => {
    if (!onClose) return;
    if (outerHost) onClose();
    else guardAction(onClose);
  }, [guardAction, onClose, outerHost]);
  const content = (
    <QuerySection
      title="record inspector"
      resetKey={`${entity}:${id}`}
      fallback={<output>Loading record…</output>}
    >
      <EntityWorkbenchInspectorContent
        key={`${entity}:${id}`}
        entity={entity}
        id={id}
        onClose={onClose ? guardedClose : undefined}
        overviewSupplement={overviewSupplement}
        seedName={seedName}
      />
    </QuerySection>
  );
  if (outerHost) return content;
  return (
    <DockedEditorHostProvider value={localHost}>
      {content}
    </DockedEditorHostProvider>
  );
}

function EntityWorkbenchInspectorContent({
  entity,
  id,
  onClose,
  overviewSupplement,
  seedName,
}: EntityWorkbenchInspectorProps) {
  const [activeTab, setActiveTab] = useState<InspectorTab>("overview");
  const [resolvedName, setResolvedName] = useState<string | undefined>();
  const [settled, setSettled] = useState(false);
  const [editSlot, setEditSlot] = useState<HTMLElement | null>(null);
  const [resolvedRecord, setResolvedRecord] = useState<
    EntityActionRow | undefined
  >();
  // A record with a sheet carries its Relations and Activity bands itself.
  const sheet = isDetailEntity(entity);
  const hasRelations = !sheet && supportsEntityGraph(entity);
  const hasActivity = !sheet && isAuditableEntity(entity);
  const handleNameResolved = useCallback((name: string) => {
    setResolvedName((current) => (current === name ? current : name));
  }, []);
  const handleRecordResolved = useCallback(
    (record: EntityActionRow | undefined) => {
      setResolvedRecord((current) => (current === record ? current : record));
    },
    [],
  );

  const recordImage = recordImages(resolvedRecord)[0] ?? undefined;
  const displayImage = useEntityDisplayImage(
    { entityKind: entity, entityId: id },
    recordImage,
  );

  return (
    <EntityInspectorFrame
      entity={entity}
      id={id}
      name={resolvedName ?? seedName}
      resolving={!settled && resolvedName === undefined}
      headerActions={
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5 empty:hidden">
          {resolvedRecord ? (
            <EntityActionButtons
              entity={entity}
              record={resolvedRecord}
              surface="inspector"
            />
          ) : null}
          <div ref={setEditSlot} className="contents" />
        </div>
      }
      leading={
        <EntityIdentityMark
          entity={entity}
          id={id}
          name={resolvedName ?? seedName}
          displayImage={displayImage}
          pixels={28}
          preview
        />
      }
      activeTab={activeTab}
      onTabChange={setActiveTab}
      onClose={onClose}
      overview={
        <div>
          {overviewSupplement}
          <div className="px-4 py-2">
            {isDetailEntity(entity) ? (
              <InspectorRecord
                entity={entity}
                id={id}
                editSlot={editSlot}
                onSettled={() => setSettled(true)}
                onNameResolved={handleNameResolved}
                onRecordResolved={handleRecordResolved}
              />
            ) : entity === "usda-food" ? (
              <EntityPreviewContent
                entity={entity}
                id={id}
                density="rich"
                showOpenAction={false}
                showIdentityHeader={false}
                onNameResolved={handleNameResolved}
                onRecordResolved={handleRecordResolved}
              />
            ) : null}
          </div>
          {hasRelations ? (
            <div className="px-4">
              <EntityRelationshipPreview
                entity={entity}
                sourceId={id}
                name={resolvedName}
                onViewAll={() => setActiveTab("relations")}
              />
            </div>
          ) : null}
        </div>
      }
      relations={
        hasRelations ? (
          <div className="px-4 py-3">
            <EntityRelations entity={entity} sourceId={id} placement="detail" />
          </div>
        ) : undefined
      }
      activity={
        hasActivity ? (
          <div className="px-4 py-3">
            <AuditLogList
              entityKind={entity}
              entityId={id}
              showEntityLink={false}
            />
          </div>
        ) : undefined
      }
    />
  );
}
