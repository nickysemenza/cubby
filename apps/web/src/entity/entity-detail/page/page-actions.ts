import { entitySchema, type Entity } from "@cubby/schemas/entity";
import type { ResolvedSection } from "@cubby/schemas/record-page";

import { createActionFor } from "~/entity/actions/action-items";
import type {
  EntityActionRow,
  ResolvedEntityRecordAction,
} from "~/entity/actions/entity-action-runtime";
import { serverActionState } from "~/entity/actions/server-action-state";
import type { EditableEntity } from "~/entity/editing/types";
import { isGeneratedBrowserCrudEntity } from "~/entity/entity-contracts";

import type { MoreItem } from "../plan/plan-detail-page";
import type { sectionActionsFor } from "../section-actions";

export type PageActionRecord = EntityActionRow & {
  actions?: readonly {
    id: string;
    enabled: boolean;
    reason?: string | null;
  }[];
};

export interface ResolvePageActionInput {
  action: string;
  entity: Entity;
  record: PageActionRecord;
  pageActions: readonly string[];
  onEdit: (() => void) | null;
  registeredActions: readonly ResolvedEntityRecordAction[];
  sectionActions: ReturnType<typeof sectionActionsFor>;
}

/**
 * Resolves whether the current member may run `action` on this record page.
 * Unknown actions are denied by default; permissions and availability flow
 * through the entity action registry, section action registry, create
 * capabilities and server action states.
 */
export function resolvePageActionAllowed({
  action,
  record,
  pageActions,
  onEdit,
  registeredActions,
  sectionActions,
}: ResolvePageActionInput): boolean {
  if (action === "edit") {
    return (
      onEdit !== null && serverActionState(record, "edit")?.enabled !== false
    );
  }
  if (action === "include-descendants") return true;
  if (action.startsWith("create:")) {
    const parsed = entitySchema.safeParse(action.slice("create:".length));
    if (
      !parsed.success ||
      !isGeneratedBrowserCrudEntity(parsed.data) ||
      createActionFor(parsed.data) === null
    ) {
      return false;
    }
    const explicit = serverActionState(record, action);
    if (explicit !== undefined) return explicit.enabled;
    if (pageActions.includes("edit")) {
      return (
        onEdit !== null && serverActionState(record, "edit")?.enabled !== false
      );
    }
    return true;
  }
  if (Object.hasOwn(sectionActions, action)) {
    return serverActionState(record, action)?.enabled !== false;
  }
  const registered = registeredActions.find(
    (candidate) => candidate.id === action || candidate.verb === action,
  );
  if (registered) {
    return registered.availability(record).status === "available";
  }
  return false;
}

/** Runs an empty section's Add item through edit, create, or the entity action registry. */
export function executePageAddAction({
  item,
  sections,
  record,
  onEdit,
  registeredActions,
  onOpenSection,
  onTriggerRelationCreate,
  onTriggerDescendants,
  onCreateEntity,
}: {
  item: Extract<MoreItem, { kind: "add" }>;
  sections: readonly ResolvedSection[];
  record: EntityActionRow;
  onEdit: (() => void) | null;
  registeredActions: readonly ResolvedEntityRecordAction[];
  onOpenSection: (sectionId: string) => void;
  onTriggerRelationCreate: (sectionId: string) => void;
  onTriggerDescendants: (sectionId: string) => void;
  onCreateEntity: (entity: EditableEntity) => void;
}) {
  const targetSection = sections.find((candidate) => candidate.id === item.id);
  if (item.actions.includes("edit") && onEdit !== null) {
    onOpenSection(item.id);
    onEdit();
    return;
  }
  const createAction = item.actions.find((action) =>
    action.startsWith("create:"),
  );
  if (createAction) {
    if (targetSection?.body.kind === "relation") {
      onTriggerRelationCreate(item.id);
      onOpenSection(item.id);
      return;
    }
    const parsed = entitySchema.safeParse(createAction.slice("create:".length));
    if (parsed.success && isGeneratedBrowserCrudEntity(parsed.data)) {
      onCreateEntity(parsed.data);
      return;
    }
  }
  const primary = item.actions[0];
  const registered = primary
    ? registeredActions.find(
        (candidate) => candidate.id === primary || candidate.verb === primary,
      )
    : undefined;
  if (registered) {
    registered.run(record);
    return;
  }
  if (item.actions.includes("include-descendants")) {
    onTriggerDescendants(item.id);
    onOpenSection(item.id);
    return;
  }
  onTriggerRelationCreate(item.id);
  onOpenSection(item.id);
}
