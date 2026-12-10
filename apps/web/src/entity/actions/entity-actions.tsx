import type { Entity } from "@cubby/schemas/entity";
import { shortcodeEntities } from "@cubby/schemas/entity-roster";
import { DotsThreeIcon } from "@phosphor-icons/react/dist/csr/DotsThree";
import type { ReactNode } from "react";
import { Fragment, Suspense, useContext, useState } from "react";

import { featureRegistry } from "~/entity/feature-registry";
import { Button } from "~/ui/primitives/button";
import {
  DropdownMenu,
  DropdownMenuContent,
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
import type { ActionVerbId } from "./action-verbs";
import {
  bulkEditEntities,
  useBulkEditEntityAction,
} from "./bulk-edit-entity-action";
import { declaredEntityActionDefinitions } from "./declared-entity-actions";
import { deleteEntityActionDefinition } from "./delete-entity-action";
import {
  EMAIL_PAIR_READ_FIELDS,
  reclassifyEmailsAvailability,
  useDismissEmailForPurchaseAction,
  useLinkEmailToPurchaseAction,
  useReclassifyEmailsAction,
} from "./email-entity-actions";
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
import { mergeEntityActionDefinitions } from "./merge-entity-actions";
import { productRosterEntityActionDefinitions } from "./product-roster-entity-actions";
import { specialistLifecycleEntityActionDefinitions } from "./specialist-lifecycle-entity-actions";
import { vendorLogoEntityActionDefinitions } from "./vendor-logo-entity-action";

export {
  type EntityActionClipboardPort,
  EntityActionClipboardProvider,
  type EntityActionHandles,
  type EntityActionResolutionContext,
  type EntityActionRow,
  type EntityActionSubject,
  type EntityActionsEntry,
  EntityActionsProvider,
  type UseEntityActionsReturn,
};

/**
 * The registry. Order is the order actions appear within their surface, after
 * the generic "Copy codes" and before the contract's "Delete" (see
 * `useListBulkActions`).
 */
const buildEntityActions = (): readonly EntityActionDefinition[] => {
  const features = featureRegistry().entityActions;
  return [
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
    features.addToInventory,
    features.discardInventory,
    ...features.recipe,
    ...features.inventoryLocation,
    ...mergeEntityActionDefinitions,
    ...productRosterEntityActionDefinitions,
    ...vendorLogoEntityActionDefinitions,
    ...specialistLifecycleEntityActionDefinitions,
    ...declaredEntityActionDefinitions,
    deleteEntityActionDefinition,
    features.markExpensePurchased,
    features.receiveExpense,
    defineEntityAction({
      verb: "bulkEdit",
      entities: bulkEditEntities,
      arity: "both",
      group: "organize",
      priority: 200,
      use: useBulkEditEntityAction,
    }),
    features.createProjectFromTasks,
    defineEntityAction({
      id: "reclassify-emails",
      verb: "reclassify",
      entities: ["email"],
      arity: "both",
      surfaces: ["selection"],
      group: "organize",
      priority: 500,
      availability: reclassifyEmailsAvailability,
      use: useReclassifyEmailsAction,
    }),
    // Pair actions: they appear only inside a Purchase's Emails section.
    defineEntityAction({
      id: "link-email-purchase",
      verb: "linkToPurchase",
      entities: ["email"],
      arity: "single",
      surfaces: ["row"],
      readFields: EMAIL_PAIR_READ_FIELDS,
      group: "primary",
      priority: 10,
      use: useLinkEmailToPurchaseAction,
    }),
    defineEntityAction({
      id: "dismiss-email-purchase",
      verb: "dismissForPurchase",
      entities: ["email"],
      arity: "single",
      surfaces: ["row"],
      readFields: EMAIL_PAIR_READ_FIELDS,
      group: "primary",
      priority: 11,
      use: useDismissEmailForPurchaseAction,
    }),
  ];
};

let registeredActions: readonly EntityActionDefinition[] | undefined;

/** The registry, built on first use: feature-owned actions come from the installed feature registry. */
const entityActions = () => (registeredActions ??= buildEntityActions());

export interface EntityActionCatalogDescriptor extends Omit<
  EntityActionDefinition,
  "use" | "preload" | "surfaces"
> {
  surfaces: readonly EntityActionSurface[];
}

/** Read-only production roster for audits and contract tests; hooks stay private. */
export const entityActionCatalogDescriptors =
  (): readonly EntityActionCatalogDescriptor[] =>
    entityActions().map(
      ({ use: _use, preload: _preload, surfaces, ...definition }) => ({
        ...definition,
        surfaces: surfaces ?? DEFAULT_ENTITY_ACTION_SURFACES,
      }),
    );

/** Prime matching hook modules together when an entity surface is known. */
export function preloadEntityActions(
  entity: Entity,
  definitions = entityActions(),
) {
  return preloadEntityActionDefinitions(entity, definitions);
}

/** Fields required by row verbs even when their columns are hidden. */
export const entityRowActionReadFields = (
  entity: Entity,
): readonly string[] => [
  ...new Set(
    entityActions()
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
  registry: readonly EntityActionDefinition[] = entityActions(),
  additionalDefinitions: readonly EntityActionDefinition[] = NO_ADDITIONAL_ACTIONS,
): UseEntityActionsReturn<TRow> {
  return useEntityActionsWithDefinitions(
    entity,
    registry,
    additionalDefinitions,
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
  if (actions.length === 0 && additionalActions === undefined) return null;
  const visible: VisibleAction[] = actions.flatMap((action) => {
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
      {quick.map(({ action }, index) => (
        <VerbButton
          key={action.id}
          verb={action.verb}
          variant={index === 0 ? "default" : "outline"}
          onClick={() => action.run(record)}
        />
      ))}
      {overflow === "inline" ? (
        <InlineActionButtons visible={rest} record={record} />
      ) : overflow === "panel" ? (
        <PanelActionButtons
          visible={rest}
          record={record}
          hasLeadAction={quick.length > 0}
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
  return visible.map(({ action, availability }) => (
    <div key={action.id} className="flex flex-col items-start gap-1">
      <VerbButton
        verb={action.verb}
        disabled={availability.status === "disabled"}
        disabledReason={
          availability.status === "disabled" ? availability.reason : undefined
        }
        onClick={() => action.run(record)}
      />
      {availability.status === "disabled" && (
        <p className="text-xs text-muted-foreground">
          {availability.reason} {availability.recovery}
        </p>
      )}
    </div>
  ));
}

function splitRecordActions(visible: readonly VisibleAction[]) {
  const primaryIndex = visible.findIndex(
    ({ action, availability }) =>
      action.group !== "destructive" &&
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
  hasLeadAction,
  additionalActions,
}: {
  visible: readonly VisibleAction[];
  record: EntityActionRow;
  hasLeadAction: boolean;
  additionalActions?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const { primary, menuOverflow } = splitRecordActions(visible);
  return (
    <>
      {primary && (
        <VerbButton
          verb={primary.action.verb}
          variant={hasLeadAction ? "outline" : "default"}
          onClick={() => primary.action.run(record)}
        />
      )}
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
            <DotsThreeIcon />
          </PopoverTrigger>
          <PopoverContent
            keepMounted
            align="end"
            className="max-h-[70dvh] w-80 max-w-[calc(100vw-2rem)] overflow-y-auto p-2"
          >
            <PopoverTitle className="sr-only">More actions</PopoverTitle>
            <div className="space-y-1">
              {menuOverflow.map(({ action, availability }, index) => (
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
                    onClick={() => {
                      setOpen(false);
                      action.run(record);
                    }}
                  />
                  {availability.status === "disabled" && (
                    <p className="px-2 text-xs text-muted-foreground">
                      {availability.reason} {availability.recovery}
                    </p>
                  )}
                </div>
              ))}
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
            <DotsThreeIcon />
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
                  availability.recovery && (
                    <div className="px-2 py-1 text-xs">
                      {availability.recovery}
                    </div>
                  )}
              </Fragment>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </>
  );
}
