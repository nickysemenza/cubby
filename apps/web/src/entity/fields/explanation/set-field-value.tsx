import type { Entity } from "@cubby/schemas/entity";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";

import { detailEditRequest } from "~/entity/editing/editor-requests";
import {
  EntityEditDialog,
  type EntityEditDialogRequest,
} from "~/entity/editing/entity-edit-dialog";
import { fieldEditMode } from "~/entity/editing/field-edit-policy";
import type { EditableEntity } from "~/entity/editing/types";
import { isGeneratedBrowserCrudEntity } from "~/entity/entity-contracts";
import { entityDetailFor } from "~/entity/entity-detail";
import { useEntityMetadata } from "~/entity/metadata";
import { getEntityWebPlugin } from "~/entity/plugin-registry";
import { Button } from "~/ui/primitives/button";
import { showErrorToast } from "~/ui/primitives/error-details";

/**
 * Sets one field from its explanation. The explanation knows only the record's
 * id, so the record is read when the editor opens.
 */
export function SetFieldValue({
  entity,
  id,
  field: key,
}: {
  entity: Entity;
  id: string;
  field: string;
}) {
  const queryClient = useQueryClient();
  const metadata = useEntityMetadata(entity);
  const host = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const crud = isGeneratedBrowserCrudEntity(entity) ? entity : null;
  const read = useMutation({
    mutationFn: async () => {
      if (crud === null) return null;
      return queryClient.fetchQuery(entityDetailFor(crud).queryOptions(id));
    },
    onSuccess: () => setOpen(true),
    onError: (error) => showErrorToast(error, "Couldn’t open the editor"),
  });
  const field = metadata.fields.fields.find(
    (candidate) => candidate.key === key,
  );
  if (
    !field ||
    getEntityWebPlugin(entity)?.detailEditOverride !== undefined ||
    fieldEditMode(queryClient, entity, field, "detail") === "readonly"
  )
    return null;
  return (
    <span ref={host} className="inline-flex">
      <Button
        variant="link"
        size="xs"
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={read.isPending}
        onClick={() => read.mutate()}
      >
        Set value…
      </Button>
      {open && read.data ? (
        <EntityEditDialog<EditableEntity>
          open
          onOpenChange={setOpen}
          anchor={host.current}
          request={
            // SAFETY: `fieldEditMode` proved the entity owns the generated
            // `update:full` contract this one-field request narrows.
            detailEditRequest(
              queryClient,
              entity as EditableEntity,
              read.data as never,
              key,
            ) as EntityEditDialogRequest<EditableEntity>
          }
        />
      ) : null}
    </span>
  );
}
