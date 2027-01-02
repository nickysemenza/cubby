import type { Entity } from "@cubby/schemas/entity";
import { shortcodeEntities } from "@cubby/schemas/entity-roster";
import type { ReactNode } from "react";
import {
  cloneElement,
  Fragment,
  isValidElement,
  Suspense,
  useContext,
  useId,
  useState,
} from "react";

import {
  ensureEntityWebPlugin,
  getEntityWebPlugin,
  loadedEntityWebPlugins,
  useEntityWebPlugin,
} from "~/entity/plugin-registry";
import { negotiatedDetail } from "~/entity/presentation/negotiated-detail";
import { MoreIcon } from "~/ui/icons/more.gen";
import { Button } from "~/ui/primitives/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "~/ui/primitives/dropdown-menu";
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from "~/ui/primitives/popover";

import { VerbButton, VerbMenuItem } from "./action-verb-ui";
import { type ActionVerbId, verbDef } from "./action-verbs";
import {
  bulkEditEntities,
  useBulkEditEntityAction,
} from "./bulk-edit-entity-action";
import { deleteEntityActionDefinition } from "./delete-entity-action";
import {
  defineEntityAction,
  type EntityActionDefinition,
  type EntityActionSurface,
} from "./entity-action-definition";
import {
  appliesToEntityAction,
  DEFAULT_ENTITY_ACTION_SURFACES,
  EntityActionClipboardContext,
  type EntityActionAvailability,
  type EntityActionClipboardPort,
  EntityActionClipboardProvider,
  type EntityActionHandles,
  type EntityActionResolutionContext,
  type EntityActionRow,
  type EntityActionSubject,
  type EntityActionsEntry,
  EntityActionsProvider,
  NO_ADDITIONAL_ACTIONS,
  preloadEntityActionDefinitions,
  type ResolvedEntityRecordAction,
  useEntityActionsWithDefinitions,
  type UseEntityActionsReturn,
} from "./entity-action-runtime";
import { kernelMergeEntityActionDefinition } from "./merge-entity-actions";

export {
  type EntityActionAvailability,
  type EntityActionClipboardPort,
  EntityActionClipboardProvider,
  type EntityActionHandles,
  type EntityActionResolutionContext,
  type EntityActionRow,
  type EntityActionSubject,
  type EntityActionsEntry,
  EntityActionsProvider,
};

const leadingGenericEntityActions: readonly EntityActionDefinition[] = [
  defineEntityAction({
    id: "copy-shortcodes",
    verb: "copyCodes",
    entities: shortcodeEntities,
    arity: "both",
    surfaces: ["row", "selection", "inspector", "detail"],
    group: "primary",
    priority: 0,
    placement: { inspector: "overflow", detail: "overflow" },
    preserveSelection: true,
    use: () => {
      const clipboard = useContext(EntityActionClipboardContext);
      return {
        run: async (rows) => ({
          success: await clipboard.copyShortcodes(rows.map((row) => row.id)),
        }),
        rowMenuItem: (row) => (
          <VerbMenuItem
            verb="copyCodes"
            onSelect={() => void clipboard.copyShortcodes([row.id])}
          />
        ),
        dialog: null,
      };
    },
  }),
  defineEntityAction({
    verb: "copyIdentifiers",
    entities: ["usda-food"],
    arity: "both",
    surfaces: ["row", "selection", "inspector", "detail"],
    group: "primary",
    priority: 0,
    placement: { inspector: "overflow", detail: "overflow" },
    preserveSelection: true,
    use: () => {
      const clipboard = useContext(EntityActionClipboardContext);
      return {
        run: async (rows) => ({
          success: await clipboard.copyIdentifiers(rows.map((row) => row.id)),
        }),
        rowMenuItem: (row) => (
          <VerbMenuItem
            verb="copyIdentifiers"
            onSelect={() => void clipboard.copyIdentifiers([row.id])}
          />
        ),
        dialog: null,
      };
    },
  }),
];

const trailingGenericEntityActions: readonly EntityActionDefinition[] = [
  kernelMergeEntityActionDefinition,
  deleteEntityActionDefinition,
  defineEntityAction({
    verb: "bulkEdit",
    entities: bulkEditEntities,
    arity: "both",
    group: "organize",
    priority: 200,
    use: useBulkEditEntityAction,
  }),
];

/**
 * Actions for one entity: leading generic actions, this entity's plugin
 * actions, then trailing generic actions (kernel merge, delete, bulkEdit).
 */
const entityActionsFor = (
  entity: Entity,
): readonly EntityActionDefinition[] => [
  ...leadingGenericEntityActions,
  ...(getEntityWebPlugin(entity)?.entityActions ?? []),
  ...trailingGenericEntityActions,
];

const allLoadedEntityActions = (): readonly EntityActionDefinition[] => [
  ...leadingGenericEntityActions,
  ...[...loadedEntityWebPlugins().values()].flatMap(
    (plugin) => plugin.entityActions ?? [],
  ),
  ...trailingGenericEntityActions,
];

interface EntityActionCatalogDescriptor extends Omit<
  EntityActionDefinition,
  "use" | "preload" | "surfaces"
> {
  surfaces: readonly EntityActionSurface[];
}

/** Read-only production roster for audits and contract tests; hooks stay private. */
export const entityActionCatalogDescriptors =
  (): readonly EntityActionCatalogDescriptor[] =>
    allLoadedEntityActions().map(
      ({ use: _use, preload: _preload, surfaces, ...definition }) => ({
        ...definition,
        surfaces: surfaces ?? DEFAULT_ENTITY_ACTION_SURFACES,
      }),
    );

/** Prime an entity's web plugin and matching lazy action hook modules together. */
export async function preloadEntityActions(
  entity: Entity,
  definitions?: readonly EntityActionDefinition[],
) {
  if (definitions === undefined) {
    await ensureEntityWebPlugin(entity);
    return preloadEntityActionDefinitions(entity, entityActionsFor(entity));
  }
  return preloadEntityActionDefinitions(entity, definitions);
}

/** Fields required by row verbs even when their columns are hidden. */
export const entityRowActionReadFields = (
  entity: Entity,
): readonly string[] => [
  ...new Set(
    entityActionsFor(entity)
      .filter(
        (definition) =>
          appliesToEntityAction(definition, entity, "row") &&
          definition.arity !== "multi",
      )
      .flatMap((definition) => definition.readFields ?? []),
  ),
];

export function useEntityActions<TRow extends EntityActionRow>(
  entity: Entity,
  registry?: readonly EntityActionDefinition[],
  additionalDefinitions: readonly EntityActionDefinition[] = NO_ADDITIONAL_ACTIONS,
  listActions?: readonly string[],
): UseEntityActionsReturn<TRow> {
  useEntityWebPlugin(entity, registry === undefined);
  return useEntityActionsWithDefinitions(
    entity,
    registry ?? entityActionsFor(entity),
    additionalDefinitions,
    listActions,
  );
}

interface EntityActionButtonsProps {
  entity: Entity;
  record: EntityActionRow;
  surface?: "detail" | "inspector";
  quickVerbs?: readonly string[];
  verbs?: readonly ActionVerbId[];
  overflow?: "inline" | "menu" | "panel";
  additionalActions?: ReactNode;
}

export function EntityActionButtons(props: EntityActionButtonsProps) {
  return (
    <Suspense fallback={null}>
      <EntityActionButtonsContent key={props.entity} {...props} />
    </Suspense>
  );
}

function EntityActionButtonsContent({
  entity,
  record,
  surface = "detail",
  verbs,
  quickVerbs = [],
  overflow = "menu",
  additionalActions,
}: EntityActionButtonsProps) {
  const { detailActions, inspectorActions, dialogs } = useEntityActions(entity);
  const actions = surface === "inspector" ? inspectorActions : detailActions;
  const presented = negotiatedDetail(
    record,
    surface === "detail" ? "page" : surface,
  )?.actions;
  if (actions.length === 0 && additionalActions === undefined) return null;
  const visible: VisibleAction[] = actions.flatMap((action) => {
    if (
      presented !== undefined &&
      !verbDef(action.verb).local &&
      !presented.includes(action.verb) &&
      !presented.includes(action.id)
    )
      return [];
    if (
      verbs !== undefined &&
      action.verb !== "copyCodes" &&
      !verbs.includes(action.verb)
    )
      return [];
    const availability = action.availability(record);
    return availability.status === "hidden" ? [] : [{ action, availability }];
  });
  const quick = quickVerbs.flatMap((verb) =>
    visible.filter(
      ({ action, availability }) =>
        action.verb === verb && availability.status === "available",
    ),
  );
  const rest = visible.filter((entry) => !quick.includes(entry));

  return (
    <>
      {quick.map(({ action, availability }, index) => {
        const tone =
          availability.status === "available" ? availability.tone : undefined;
        const variant =
          tone === "primary"
            ? "default"
            : tone === "destructive"
              ? "destructive"
              : tone === "outline"
                ? "outline"
                : index === 0
                  ? "default"
                  : "outline";
        return (
          <VerbButton
            key={action.id}
            verb={action.verb}
            variant={variant}
            onClick={() => action.run(record)}
          />
        );
      })}
      {overflow === "inline" ? (
        <InlineActionButtons visible={rest} record={record} />
      ) : overflow === "panel" ? (
        <PanelActionButtons
          visible={rest}
          record={record}
          additionalActions={additionalActions}
        />
      ) : (
        <MenuActionButtons visible={rest} record={record} />
      )}
      {dialogs}
    </>
  );
}

type VisibleAction = {
  action: ResolvedEntityRecordAction;
  availability: EntityActionAvailability;
};

function InlineActionButtons({
  visible,
  record,
}: {
  visible: readonly VisibleAction[];
  record: EntityActionRow;
}) {
  const baseId = useId();
  return visible.map(({ action, availability }) => {
    const reasonId = `${baseId}-${action.id}`;
    return (
      <div key={action.id} className="flex flex-col items-start gap-1">
        <VerbButton
          verb={action.verb}
          disabled={availability.status === "disabled"}
          disabledReason={
            availability.status === "disabled" ? availability.reason : undefined
          }
          aria-describedby={
            availability.status === "disabled" ? reasonId : undefined
          }
          onClick={() => action.run(record)}
        />
        {availability.status === "disabled" && (
          <p id={reasonId} className="text-xs text-muted-foreground">
            {availability.reason} {availability.recovery}
          </p>
        )}
      </div>
    );
  });
}

function splitRecordActions(visible: readonly VisibleAction[]) {
  const primaryIndex = visible.findIndex(
    ({ action, availability }) =>
      action.group !== "destructive" &&
      action.verb !== "bulkEdit" &&
      action.placement === "primary" &&
      availability.status === "available",
  );
  const primary = primaryIndex >= 0 ? visible[primaryIndex] : undefined;
  const menuOverflow = visible.filter((_, index) => index !== primaryIndex);
  return { primary, menuOverflow };
}

function PanelActionButtons({
  visible,
  record,
  additionalActions,
}: {
  visible: readonly VisibleAction[];
  record: EntityActionRow;
  additionalActions?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const baseId = useId();
  const menuOverflow = visible;
  return (
    <>
      {(menuOverflow.length > 0 || additionalActions !== undefined) && (
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger
            render={
              <Button
                variant="outline"
                size="icon-sm"
                aria-label="More actions"
                title="More actions"
              />
            }
          >
            <MoreIcon />
          </PopoverTrigger>
          <PopoverContent
            keepMounted
            align="end"
            className="max-h-[70dvh] w-80 max-w-[calc(100dvw-2rem)] overflow-y-auto p-2"
          >
            <PopoverTitle className="sr-only">More actions</PopoverTitle>
            <div className="space-y-1">
              {menuOverflow.map(({ action, availability }, index) => {
                const reasonId = `${baseId}-${action.id}`;
                return (
                  <div
                    key={action.id}
                    className={
                      action.group === "destructive" &&
                      menuOverflow[index - 1]?.action.group !== "destructive"
                        ? "mt-2 border-t border-border pt-2"
                        : undefined
                    }
                  >
                    <VerbButton
                      verb={action.verb}
                      variant="ghost"
                      className="w-full justify-start"
                      disabledReason={
                        availability.status === "disabled"
                          ? availability.reason
                          : undefined
                      }
                      aria-describedby={
                        availability.status === "disabled"
                          ? reasonId
                          : undefined
                      }
                      onClick={() => {
                        setOpen(false);
                        action.run(record);
                      }}
                    />
                    {availability.status === "disabled" && (
                      <p
                        id={reasonId}
                        className="px-2 text-xs text-muted-foreground"
                      >
                        {availability.reason} {availability.recovery}
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
            {additionalActions && (
              <div className="hidden border-t border-border pt-2 has-[>:not(:empty)]:block [&_a]:w-full [&_a]:justify-start [&_button]:w-full [&_button]:justify-start [&_fieldset]:flex-col [&_fieldset]:items-stretch [&_fieldset>div]:flex-col">
                {additionalActions}
              </div>
            )}
          </PopoverContent>
        </Popover>
      )}
    </>
  );
}

function MenuActionButtons({
  visible,
  record,
}: {
  visible: readonly VisibleAction[];
  record: EntityActionRow;
}) {
  const { primary, menuOverflow } = splitRecordActions(visible);
  return (
    <>
      {primary ? (
        <VerbButton
          verb={primary.action.verb}
          onClick={() => primary.action.run(record)}
        />
      ) : null}
      {menuOverflow.length > 0 ? (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button variant="outline" size="sm" aria-label="More actions" />
            }
          >
            <MoreIcon />
            More actions
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            {menuOverflow.map(({ action, availability }, index) => (
              <Fragment key={action.id}>
                {action.group === "destructive" &&
                menuOverflow[index - 1]?.action.group !== "destructive" ? (
                  <DropdownMenuSeparator />
                ) : null}
                <VerbMenuItem
                  verb={action.verb}
                  disabledReason={
                    availability.status === "disabled"
                      ? availability.reason
                      : undefined
                  }
                  onSelect={() => action.run(record)}
                />
                {availability.status === "disabled" &&
                  availability.recovery &&
                  (isValidElement<{ children?: ReactNode }>(
                    availability.recovery,
                  ) ? (
                    <DropdownMenuItem
                      render={cloneElement(availability.recovery, {
                        children: undefined,
                      })}
                    >
                      {availability.recovery.props.children}
                    </DropdownMenuItem>
                  ) : (
                    <div className="px-2 py-1 text-xs text-muted-foreground">
                      {availability.recovery}
                    </div>
                  ))}
              </Fragment>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </>
  );
}
