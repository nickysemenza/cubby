import { evaluateSectionWhen } from "@cubby/schemas/record-page";
import type { QueryClient } from "@tanstack/react-query";

import type { GenericDetailEntity } from "~/entity/entity-detail/detail-record";
import { projectDetailPlacement } from "~/entity/entity-detail/plan/plan-detail-page";
import { entityMetadata } from "~/entity/metadata";
import {
  hasEditorRevision,
  type DetailPresentation,
} from "~/entity/model/read-presentation";

/**
 * Projects a test-only `DetailPresentation` mirroring the server's
 * `entityDetailPresentation` placement, editor intents, and `when` evaluation.
 */
export function testDetailPresentation<E extends GenericDetailEntity>(
  queryClient: QueryClient,
  entity: E,
  record: object,
  surface: "page" | "inspector" = "page",
  can?: (action: string) => boolean,
): DetailPresentation {
  const actions =
    "actions" in record && Array.isArray(record.actions)
      ? (record.actions as readonly { id: string; enabled: boolean }[])
      : undefined;
  const allowed = actions
    ? new Set(actions.filter((a) => a.enabled).map((a) => a.id))
    : null;
  const isAllowed =
    can ??
    ((id: string) =>
      id === "include-descendants" || (allowed ? allowed.has(id) : true));
  const metadata = entityMetadata(queryClient, entity);
  const placement = projectDetailPlacement({
    page: metadata.summary.page,
    surface,
    can: isAllowed,
    applies: (_id, section) => evaluateSectionWhen(section.when, record),
  });
  const editIntents = metadata.editIntents;
  const editor =
    placement.actions.includes("edit") && editIntents?.update.length
      ? {
          intents: Object.fromEntries(
            editIntents.update.map((id) => [
              id,
              [...(editIntents.fields[id] ?? [])],
            ]),
          ),
        }
      : undefined;
  return {
    version: 1,
    surface,
    ...placement,
    ...(editor && {
      editor,
      ...(hasEditorRevision(entity) ? { revision: "test-revision" } : {}),
    }),
  };
}
