import { entitySchema, type Entity } from "@cubby/schemas/entity";

import type {
  EntityActionRow,
  ResolvedEntityRecordAction,
} from "~/entity/actions/entity-action-runtime";
import { serverActionState } from "~/entity/actions/server-action-state";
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
  onEdit: (() => void) | null;
  registeredActions: readonly ResolvedEntityRecordAction[];
  sectionActions: ReturnType<typeof sectionActionsFor>;
}

/** Whether a detail surface may offer edit before the server gate runs. */
export const canHeroEdit = (
  entity: Entity,
  heroActions: readonly string[],
  hasOverride: boolean,
): boolean =>
  heroActions.includes("edit") &&
  (hasOverride || isGeneratedBrowserCrudEntity(entity));

/**
 * The record's editor, for a member who may use it now. Every way into the
 * editor and every "can add" answer starts here.
 */
export const permittedEdit = (
  record: PageActionRecord,
  onEdit: (() => void) | null,
): (() => void) | null =>
  serverActionState(record, "edit")?.enabled === false ? null : onEdit;

/**
 * Resolves whether the current member may run `action` on this record page.
 * Unknown actions are denied by default; permissions and availability flow
 * through the entity action registry, section action registry, create
 * capabilities and server action states.
 */
export function resolvePageActionAllowed({
  action,
  record,
  onEdit,
  registeredActions,
  sectionActions,
}: ResolvePageActionInput): boolean {
  if (action === "edit") return permittedEdit(record, onEdit) !== null;
  if (action === "include-descendants") return true;
  if (action.startsWith("create:")) {
    const parsed = entitySchema.safeParse(action.slice("create:".length));
    if (!parsed.success || !isGeneratedBrowserCrudEntity(parsed.data)) {
      return false;
    }
    // The detail read answers for every Add its page declares, so silence is no.
    return serverActionState(record, action)?.enabled === true;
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

/** The permitted `create:<entity>` among a section's planned actions. */
export const createActionOf = (
  actions: readonly string[],
): string | undefined => actions.find((action) => action.startsWith("create:"));

/** Runs an empty section's Add item through edit, create, or the entity action registry. */
export function executePageAddAction({
  item,
  record,
  onEdit,
  registeredActions,
  onOpenSection,
  onTriggerCreate,
  onIncludeDescendants,
}: {
  item: Extract<MoreItem, { kind: "add" }>;
  record: EntityActionRow;
  onEdit: (() => void) | null;
  registeredActions: readonly ResolvedEntityRecordAction[];
  onOpenSection: (sectionId: string) => void;
  /** Opens the revealed section's own Add. */
  onTriggerCreate: (sectionId: string) => void;
  onIncludeDescendants: (sectionId: string) => void;
}) {
  if (item.actions.includes("edit") && onEdit !== null) {
    onOpenSection(item.id);
    onEdit();
    return;
  }
  if (createActionOf(item.actions) !== undefined) {
    onTriggerCreate(item.id);
    onOpenSection(item.id);
    return;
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
  if (item.actions.includes("include-descendants"))
    onIncludeDescendants(item.id);
  // A section's own verb (match a statement) waits in the section it opens.
  onOpenSection(item.id);
}
