import {
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { z } from "zod";

import type { EntityActionRow } from "~/entity/actions/entity-actions";
import { useDockedEditorHost } from "~/entity/editing/docked-editor-guard";
import { detailEditRequest } from "~/entity/editing/editor-requests";
import {
  EntityEditDialog,
  type EntityEditDialogRequest,
} from "~/entity/editing/entity-edit-dialog";
import type { EditableEntity } from "~/entity/editing/types";
import { isGeneratedBrowserCrudEntity } from "~/entity/entity-contracts";
import { entityDetailFor } from "~/entity/entity-detail";
import { readRecordField } from "~/entity/entity-references";
import { entityMetadata, useEntityMetadata } from "~/entity/metadata";
import { PreviewQuery } from "~/entity/preview/preview-query";
import { Button } from "~/ui/primitives/button";

import { detailEditOverrideFor } from "./detail-edit-overrides";
import type { DetailRecordOf, GenericDetailEntity } from "./detail-record";
import { permittedEdit } from "./page/page-actions";
import { RecordPageBody } from "./page/record-page-body";

function presentationEditable(
  queryClient: QueryClient,
  entity: GenericDetailEntity,
  hasOverride: boolean,
) {
  const actions: readonly string[] = entityMetadata(queryClient, entity).summary
    .detail.hero.actions;
  return (
    actions.includes("edit") &&
    (hasOverride || isGeneratedBrowserCrudEntity(entity))
  );
}

function ResolvedInspectorRecord<E extends GenericDetailEntity>({
  entity,
  record,
  editSlot,
  onRecordResolved,
  onNameResolved,
}: {
  entity: E;
  record: DetailRecordOf<E>;
  editSlot: HTMLElement | null;
  onRecordResolved: (record: EntityActionRow | undefined) => void;
  onNameResolved: (name: string) => void;
}) {
  const queryClient = useQueryClient();
  useEntityMetadata(entity);
  const dockedHost = useDockedEditorHost();
  const [localEditing, setLocalEditing] = useState(false);
  const editButtonRef = useRef<HTMLButtonElement>(null);
  const wasEditingRef = useRef(false);
  const EditOverride = detailEditOverrideFor(entity);
  const usesDockedHost =
    dockedHost !== null &&
    EditOverride === undefined &&
    isGeneratedBrowserCrudEntity(entity);
  const recordKey = `${entity}:${record.id}`;
  const editing = usesDockedHost
    ? dockedHost.editingRecordKey === recordKey
    : localEditing;
  const setEditing = (next: boolean) => {
    if (usesDockedHost) dockedHost.setEditingRecord(next ? recordKey : null);
    else setLocalEditing(next);
  };
  const onEdit = permittedEdit(
    record,
    presentationEditable(queryClient, entity, EditOverride !== undefined)
      ? () => setEditing(true)
      : null,
  );
  // SAFETY: the generated CRUD guard proves this entity owns update:full;
  // the request builder uses the same entity's record and validated registry.
  const editRequest =
    isGeneratedBrowserCrudEntity(entity) && !EditOverride && editing
      ? (detailEditRequest(
          queryClient,
          entity,
          record as never,
        ) as EntityEditDialogRequest<EditableEntity>)
      : null;
  const presentation = entityMetadata(queryClient, entity).summary;
  const name =
    readRecordField(record, presentation.titleField, z.string().catch("")) ||
    record.id;
  useEffect(() => {
    onRecordResolved(record);
    onNameResolved(name);
  }, [record, name, onRecordResolved, onNameResolved]);
  useEffect(() => {
    if (wasEditingRef.current && !editing) {
      const active = document.activeElement;
      if (active === null || active === document.body) {
        requestAnimationFrame(() => {
          editButtonRef.current?.focus({ preventScroll: true });
        });
      }
    }
    wasEditingRef.current = editing;
  }, [editing]);
  return (
    <>
      {onEdit && editSlot
        ? createPortal(
            <Button
              ref={editButtonRef}
              variant="outline"
              size="xs"
              aria-expanded={editing}
              disabled={editing && !EditOverride}
              onClick={onEdit}
            >
              Edit record
            </Button>,
            editSlot,
          )
        : null}
      {/* Dock the shared editor inside the existing inspector so list context stays visible. */}
      {editRequest ? (
        <EntityEditDialog
          open
          presentation="docked"
          onOpenChange={setEditing}
          request={editRequest}
        />
      ) : (
        /* The record page's sheet at the panel's width. */
        <RecordPageBody
          key={entity}
          surface="inspector"
          entity={entity}
          record={record}
          onEdit={onEdit}
        />
      )}
      {EditOverride && editing ? (
        // oxlint-disable-next-line react/static-components -- resolves a stable component from a module-level registry
        <EditOverride
          record={
            // SAFETY: the override registry returns this entity's record editor.
            record as never
          }
          onClose={() => setEditing(false)}
        />
      ) : null}
    </>
  );
}

export function InspectorRecord<E extends GenericDetailEntity>(props: {
  entity: E;
  id: string;
  editSlot: HTMLElement | null;
  /** The read finished, so the header stops claiming the record is loading. */
  onSettled: () => void;
  onRecordResolved: (record: EntityActionRow | undefined) => void;
  onNameResolved: (name: string) => void;
}) {
  const metadata = useEntityMetadata(props.entity);
  const query = useQuery(entityDetailFor(props.entity).queryOptions(props.id));
  const { onSettled } = props;
  const settled = !query.isLoading;
  useEffect(() => {
    if (settled) onSettled();
  }, [settled, onSettled]);
  return (
    <PreviewQuery
      query={query}
      label={metadata.summary.singular}
      onUnavailable={props.onRecordResolved}
    >
      {(record) => <ResolvedInspectorRecord {...props} record={record} />}
    </PreviewQuery>
  );
}
