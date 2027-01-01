import { z } from "zod";

import {
  hasEditorRevision,
  listInlineEditSchema,
} from "~/entity/model/read-presentation";
import { negotiatedDetail } from "~/entity/presentation/negotiated-detail";

const listRow = z.object({ inlineEdit: listInlineEditSchema.optional() });

/** The revision and permission must come from the row that supplied the value. */
function inlineEditOf(record: object) {
  const detail = negotiatedDetail(record);
  if (detail)
    return {
      fields: detail.actions.includes("edit")
        ? (detail.editor?.intents.full ?? [])
        : [],
      revision: detail.revision,
    };
  return listRow.safeParse(record).data?.inlineEdit;
}

export function canEditInlineField(
  entity: string,
  record: object,
  field: string,
): boolean {
  const edit = inlineEditOf(record);
  if (hasEditorRevision(entity) && edit?.revision === undefined) return false;
  return edit === undefined || edit.fields.includes(field);
}

export function inlineEditRevision(record: object): string | undefined {
  return inlineEditOf(record)?.revision;
}
