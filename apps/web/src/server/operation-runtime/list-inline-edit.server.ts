import type { EntityActionState } from "@cubby/schemas/action-availability";

import {
  hasEditorRevision,
  type ListPresentation,
} from "~/entity/model/read-presentation";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import {
  bindEntityKernelContext,
  type EntityKernelContext,
} from "~/server/entity-kernel/adapter";
import type { EntityKernelEntity } from "~/server/entity-kernel/contracts";
import { listEditorRevisions } from "~/server/entity-kernel/editor-revision";
import { entityMetadataLoaders } from "~/server/entity-kernel/metadata/loaders";

type EditRow = { id: string; actions?: readonly EntityActionState[] };

/** Attach the ordinary edit roster to rows that can edit on this web surface. */
export async function readListWithInlineEdit<Page extends { items: EditRow[] }>(
  context: EntityKernelContext,
  entity: EntityKernelEntity,
  presentation: ListPresentation | undefined,
  read: (context: EntityKernelContext) => Promise<Page>,
): Promise<Page> {
  if (
    presentation?.surface === "native" ||
    !presentation?.actions.includes("edit")
  )
    return read(context);
  const intents = (await entityMetadataLoaders[entity]()).editIntents;
  const fields = intents?.update.includes("full")
    ? [...(intents.fields.full ?? [])]
    : [];
  const guarded = hasEditorRevision(entity);
  const decorate = async (snapshot: EntityKernelContext) => {
    const page = await read(snapshot);
    const ids = new Set(
      page.items
        .filter((row) =>
          row.actions?.some(({ id, enabled }) => id === "edit" && enabled),
        )
        .map(({ id }) => id),
    );
    const revisions =
      guarded && fields.length
        ? await listEditorRevisions(snapshot.db, entity, [...ids])
        : undefined;
    return {
      ...page,
      items: page.items.map((row) =>
        ids.has(row.id)
          ? { ...row, inlineEdit: { fields, revision: revisions?.get(row.id) } }
          : row,
      ),
    };
  };
  // The receipt projection is batched. Both reads must see the same initial
  // snapshot, even if a writer commits between the list and revision reads.
  return guarded && fields.length
    ? withTransactionDatabase(
        context.db,
        (db) => decorate(bindEntityKernelContext(context, db)),
        { accessMode: "read only", isolationLevel: "repeatable read" },
      )
    : decorate(context);
}
