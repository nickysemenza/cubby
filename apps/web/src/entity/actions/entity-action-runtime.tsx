import type { Entity } from "@cubby/schemas/entity";
import { entityRoster } from "@cubby/schemas/entity-roster";
import type { ReactNode } from "react";
import { createContext, Fragment, useContext, useMemo, useRef } from "react";

import { useEntityMetadata } from "~/entity/metadata";
import { readPathValue } from "~/entity/read-path";
import { copyIdentifiers, copyShortcodes } from "~/lib/clipboard";
import type {
  BulkAction,
  BulkActionAvailability,
  BulkActionResult,
} from "~/ui/data-ink/table/bulk-actions.types";

import {
  VerbRefusalProvider,
  verbActionId,
  verbBulkAction,
} from "./action-verb-ui";
import { type ActionVerbId, verbDef } from "./action-verbs";
import type {
  EntityActionArity,
  EntityActionDefinition,
  EntityActionGroup,
  EntityActionPlacement,
  EntityActionSurface,
} from "./entity-action-definition";
import { serverActionState, serverRefusal } from "./server-action-state";

/**
 * The minimum a row must carry for a registered action to act on it.
 *
 * Definitions are written against this rather than each list's row type, and
 * `useEntityActions` hands the result back at the caller's row type. That is
 * sound without a cast: an `onExecute` that accepts the wider row is usable
 * where one accepting the narrower row is expected.
 */
export interface EntityActionRow {
  id: string;
  /** Used for display only; absent where a surface knows only the code. */
  name?: string | null;
  /** The computed title of an entity whose own name may be blank. */
  displayName?: string | null;
  /** Optional detail metadata consumed by entity-specific action dialogs. */
  subtaskCount?: number;
  recipeCount?: number;
  filename?: string;
  book?: string;
}

/** How an action dialog names a row: its title, never its code unless nothing else is known. */
export const entityActionRowTitle = (
  row: EntityActionRow,
  entity?: Entity,
): string => {
  const title = entity && readPathValue(row, entityRoster[entity].titleField);
  return (
    (typeof title === "string" && title) ||
    row.displayName ||
    row.name ||
    row.id
  );
};

/**
 * The record a row is *about*, when that differs from the row itself.
 *
 * An inventory entry is about its product; an expense line is about the
 * product it names. Declaring that is what lets an action registered for one
 * entity be reached from a table of another, without every such table
 * re-declaring the action.
 */
export interface EntityActionSubject extends EntityActionRow {
  entity: Entity;
}

const isEntityActionRow = (row: {
  id: string | number;
}): row is EntityActionRow => typeof row.id === "string";

export type EntityActionAvailability =
  | (Extract<BulkActionAvailability, { status: "available" }> & {
      tone?: "primary" | "outline" | "destructive";
    })
  | Exclude<
      BulkActionAvailability,
      { status: "available" } | { status: "disabled" }
    >
  | (Extract<BulkActionAvailability, { status: "disabled" }> & {
      recovery?: ReactNode;
    });

export interface EntityActionResolutionContext {
  entity: Entity;
  surface: EntityActionSurface;
  rows: readonly EntityActionRow[];
}

interface ResolvedEntityAction<TRow extends EntityActionRow> {
  id: string;
  verb: ActionVerbId;
  surface: "selection";
  arity: EntityActionArity;
  group: EntityActionGroup;
  priority: number;
  placement: EntityActionPlacement;
  minSelection: number;
  maxSelection?: number;
  preserveSelection: boolean;
  availability: (rows: readonly TRow[]) => EntityActionAvailability;
  run: (rows: readonly TRow[]) => Promise<BulkActionResult>;
}

export interface ResolvedEntityRecordAction {
  id: string;
  verb: ActionVerbId;
  surface: "detail" | "inspector";
  arity: Exclude<EntityActionArity, "multi">;
  group: EntityActionGroup;
  priority: number;
  placement: EntityActionPlacement;
  preserveSelection: boolean;
  availability: (row: EntityActionRow) => EntityActionAvailability;
  run: (row: EntityActionRow) => void;
}

const compareEntityActions = <
  T extends { group: EntityActionGroup; priority: number },
>(
  left: T,
  right: T,
) => {
  const groups: readonly EntityActionGroup[] = [
    "primary",
    "organize",
    "lifecycle",
    "destructive",
  ];
  return (
    groups.indexOf(left.group) - groups.indexOf(right.group) ||
    left.priority - right.priority
  );
};

/** Adapt a normalized selection action for `BulkActionBar`. */
function entityActionBulkAction<TRow extends EntityActionRow>(
  action: ResolvedEntityAction<TRow>,
): BulkAction<TRow> {
  const options: Omit<BulkAction<TRow>, "id" | "label" | "icon" | "tone"> & {
    id?: string;
  } = {
    id: action.id,
    recordDemand: verbDef(action.verb).local,
    minSelection: action.minSelection,
    availability: (selectedRows) =>
      action.availability(selectedRows.map((row) => row.original)),
    onExecute: (selectedRows) =>
      action.run(selectedRows.map((row) => row.original)),
  };
  if (action.maxSelection !== undefined) {
    options.maxSelection = action.maxSelection;
  }
  if (action.preserveSelection) {
    options.preserveSelection = true;
  }
  return verbBulkAction<TRow>(action.verb, options);
}

const DEFAULT_PLACEMENT = {
  row: "overflow",
  selection: "primary",
  inspector: "primary",
  detail: "primary",
  "navbar-create": "primary",
  "palette-quick": "primary",
  "inventory-page": "primary",
  "home-quick": "primary",
  "empty-state": "primary",
} satisfies Readonly<Record<EntityActionSurface, EntityActionPlacement>>;

const AVAILABLE: EntityActionAvailability = { status: "available" };
const HIDDEN: EntityActionAvailability = { status: "hidden" };

export const DEFAULT_ENTITY_ACTION_SURFACES: readonly EntityActionSurface[] = [
  "row",
  "selection",
  "inspector",
  "detail",
];
export const NO_ADDITIONAL_ACTIONS: readonly EntityActionDefinition[] = [];

export interface EntityActionClipboardPort {
  copyShortcodes: typeof copyShortcodes;
  copyIdentifiers: typeof copyIdentifiers;
}

const productionEntityActionClipboard: EntityActionClipboardPort = {
  copyShortcodes,
  copyIdentifiers,
};
export const EntityActionClipboardContext =
  createContext<EntityActionClipboardPort>(productionEntityActionClipboard);

export function EntityActionClipboardProvider({
  port,
  children,
}: {
  port: EntityActionClipboardPort;
  children: ReactNode;
}) {
  return (
    <EntityActionClipboardContext.Provider value={port}>
      {children}
    </EntityActionClipboardContext.Provider>
  );
}

export interface EntityActionHandles {
  run: ((rows: readonly EntityActionRow[]) => Promise<BulkActionResult>) | null;
  rowMenuItem: (row: EntityActionRow) => ReactNode;
  dialog: ReactNode;
  availability?: (
    context: EntityActionResolutionContext,
  ) => EntityActionAvailability;
}

export const appliesToEntityAction = (
  definition: EntityActionDefinition,
  entity: Entity,
  surface: EntityActionSurface,
) =>
  definition.entities.includes(entity) &&
  (definition.surfaces ?? DEFAULT_ENTITY_ACTION_SURFACES).includes(surface);

/** Prime matching hook modules together when an entity surface is known. */
export function preloadEntityActionDefinitions(
  entity: Entity,
  definitions: readonly EntityActionDefinition[],
) {
  return Promise.all(
    definitions
      .filter((action) => action.entities.includes(entity))
      .flatMap((action) => (action.preload ? [action.preload()] : [])),
  );
}

export const resolveEntityActionHandles = (
  definition: EntityActionDefinition,
  entity: Entity,
): EntityActionHandles => {
  if (!definition.entities.includes(entity)) {
    throw new Error(`Action ${definition.verb} does not support ${entity}`);
  }
  // SAFETY: EntityActionDefinition's private brand admits only values produced
  // by defineEntityAction, which correlates `use` with `entities`; the check
  // above proves this entity belongs to that exact roster.
  return (definition.use as (allowedEntity: Entity) => EntityActionHandles)(
    entity,
  );
};

const hasExplicitSurface = (
  definition: EntityActionDefinition,
  surface: EntityActionSurface,
) => definition.surfaces?.includes(surface) ?? false;

const selectionBounds = (definition: EntityActionDefinition) => {
  const minSelection = Math.max(
    definition.minSelection ?? 1,
    definition.arity === "multi" ? 2 : 1,
  );
  const arityMaximum = definition.arity === "single" ? 1 : undefined;
  const maxSelection =
    definition.maxSelection == null
      ? arityMaximum
      : arityMaximum == null
        ? definition.maxSelection
        : Math.min(definition.maxSelection, arityMaximum);
  return { minSelection, maxSelection };
};

export interface UseEntityActionsReturn<TRow extends EntityActionRow> {
  selectionActions: BulkAction<TRow>[];
  selectionActionItems: ResolvedEntityAction<TRow>[];
  rowMenuItems: (row: EntityActionRow) => ReactNode;
  rowQuickAction: (row: EntityActionRow) => EntityRowQuickAction | null;
  dialogs: ReactNode;
  singleRecordActions: {
    verb: ActionVerbId;
    /** Judged on the record itself: a typed code says nothing about it. */
    availability: (row: EntityActionRow) => EntityActionAvailability;
    run: (row: EntityActionRow) => void;
  }[];
  detailActions: ResolvedEntityRecordAction[];
  inspectorActions: ResolvedEntityRecordAction[];
}

/**
 * Generic entity-action resolver over an explicit definition list. Separated
 * from the default registry so narrow consumers (such as merge review) do not
 * pull bulk-edit forms or the entire action catalog into their static graph.
 */
export function useEntityActionsWithDefinitions<TRow extends EntityActionRow>(
  entity: Entity,
  registry: readonly EntityActionDefinition[],
  additionalDefinitions: readonly EntityActionDefinition[] = NO_ADDITIONAL_ACTIONS,
  listActions?: readonly string[],
): UseEntityActionsReturn<TRow> {
  const metadata = useEntityMetadata(entity);
  const liveListActions = useRef(listActions);
  liveListActions.current = listActions;
  const firstEntityRef = useRef(entity);
  if (firstEntityRef.current !== entity) {
    throw new Error(
      `useEntityActions was called with "${entity}" after "${firstEntityRef.current}". ` +
        "The entity fixes which action hooks run, so it must be constant for a component instance.",
    );
  }

  const matching = useMemo(() => {
    const definitions = [...registry, ...additionalDefinitions].filter(
      (definition) =>
        appliesToEntityAction(definition, entity, "row") ||
        appliesToEntityAction(definition, entity, "selection") ||
        appliesToEntityAction(definition, entity, "inspector") ||
        appliesToEntityAction(definition, entity, "detail") ||
        appliesToEntityAction(definition, entity, "palette-quick"),
    );
    // Each hook reports a failed import at its own render boundary. Start
    // the imports together so one suspended hook cannot delay its siblings.
    void preloadEntityActionDefinitions(entity, definitions).catch(() => {
      // SILENT: React.use rethrows the same cached rejection at the mounted action.
    });
    return definitions;
  }, [additionalDefinitions, entity, registry]);

  // Stable across renders because `matching` is derived from a constant
  // `entity` over a module-level registry — see the invariant above.
  const resolved = matching.map((definition) => ({
    definition,
    handles: resolveEntityActionHandles(definition, entity),
  }));

  const refusalFor = (
    rows: readonly EntityActionRow[],
    verb: ActionVerbId,
    roster: readonly string[] | undefined,
  ) => serverRefusal(rows, verb, roster !== undefined && !verbDef(verb).local);

  const actionAvailability = (
    definition: EntityActionDefinition,
    handles: EntityActionHandles,
    surface: EntityActionSurface,
    rows: readonly EntityActionRow[],
  ): EntityActionAvailability => {
    if (!handles.run) return HIDDEN;
    const context = { entity, surface, rows };
    const own =
      handles.availability?.(context) ??
      definition.availability?.(context) ??
      AVAILABLE;
    if (own.status !== "available") return own;
    // The server's answer closes a verb its own module would still offer.
    const refusal = refusalFor(
      rows,
      definition.verb,
      surface === "row" || surface === "selection" ? listActions : undefined,
    );
    return refusal === null ? own : { status: "disabled", reason: refusal };
  };

  const listRank = (
    action: { id?: string; verb: ActionVerbId },
    roster: readonly string[] | undefined,
  ) => {
    if (!roster) return 0;
    const rank = roster.findIndex(
      (id) => id === action.verb || id === action.id,
    );
    if (rank >= 0) return rank + 1;
    return verbDef(action.verb).local ? 0 : -1;
  };

  const actionMetadata = (
    definition: EntityActionDefinition,
    surface: EntityActionSurface,
  ) => ({
    group: definition.group ?? "primary",
    priority: definition.priority ?? 100,
    placement: definition.placement?.[surface] ?? DEFAULT_PLACEMENT[surface],
  });

  const selectionActionItems = resolved
    .flatMap(({ definition, handles }) => {
      if (listRank(definition, listActions) < 0) return [];
      if (!appliesToEntityAction(definition, entity, "selection")) return [];
      // Single actions require explicit selection placement and cap at one row.
      if (
        definition.arity === "single" &&
        !hasExplicitSurface(definition, "selection")
      )
        return [];
      const { run } = handles;
      if (!run) return [];
      const { minSelection, maxSelection } = selectionBounds(definition);
      const metadata = actionMetadata(definition, "selection");
      const selectionAction: ResolvedEntityAction<TRow> = {
        id: definition.id ?? verbActionId(definition.verb),
        verb: definition.verb,
        surface: "selection",
        arity: definition.arity,
        ...metadata,
        minSelection,
        preserveSelection: definition.preserveSelection ?? false,
        availability: (rows: readonly TRow[]) =>
          actionAvailability(definition, handles, "selection", rows),
        run: async (rows: readonly TRow[]) => {
          if (
            listRank(definition, liveListActions.current) < 0 ||
            refusalFor(rows, definition.verb, liveListActions.current) !== null
          )
            return { success: false };
          return run(rows);
        },
      };
      if (maxSelection !== undefined)
        selectionAction.maxSelection = maxSelection;
      return [selectionAction];
    })
    .sort(
      (left, right) =>
        listRank(left, listActions) - listRank(right, listActions) ||
        compareEntityActions(left, right),
    );

  const selectionActions = selectionActionItems.map(entityActionBulkAction);

  // The declared `list.quickActions` lead the row menu, in declared order.
  const quickVerbs: readonly string[] = metadata.summary.list.quickActions;
  const quickRank = (verb: string) => {
    const index = quickVerbs.indexOf(verb);
    return index === -1 ? quickVerbs.length : index;
  };
  const rowCapable = resolved
    .filter(
      ({ definition }) =>
        listRank(definition, listActions) >= 0 &&
        definition.arity !== "multi" &&
        appliesToEntityAction(definition, entity, "row"),
    )
    .sort((left, right) =>
      listActions
        ? listRank(left.definition, listActions) -
          listRank(right.definition, listActions)
        : quickRank(left.definition.verb) - quickRank(right.definition.verb),
    );
  const rowMenuItems = (row: EntityActionRow) =>
    rowCapable.map(({ definition, handles }) => (
      <VerbRefusalProvider
        key={definition.id ?? definition.verb}
        value={refusalFor([row], definition.verb, listActions)}
      >
        {handles.rowMenuItem(row)}
      </VerbRefusalProvider>
    ));

  const rowQuickAction = (row: EntityActionRow) => {
    for (const verb of quickVerbs)
      for (const { definition, handles } of rowCapable) {
        const { run } = handles;
        if (definition.verb !== verb || !run) continue;
        if (
          listActions &&
          verb === "edit" &&
          serverActionState(row, verb)?.enabled !== true
        )
          continue;
        if (
          actionAvailability(definition, handles, "row", [row]).status !==
          "available"
        )
          continue;
        return { verb: definition.verb, run: () => run([row]) };
      }
    return null;
  };

  const dialogs = resolved.flatMap(({ definition, handles }) =>
    handles.dialog == null
      ? []
      : [
          <Fragment key={definition.id ?? definition.verb}>
            {handles.dialog}
          </Fragment>,
        ],
  );

  const singleRecordActions = resolved.flatMap(({ definition, handles }) => {
    if (definition.arity === "multi") return [];
    if (!appliesToEntityAction(definition, entity, "palette-quick")) return [];
    const { run } = handles;
    if (!run) return [];
    return [
      {
        verb: definition.verb,
        availability: (row: EntityActionRow) =>
          actionAvailability(definition, handles, "palette-quick", [row]),
        run: (row: EntityActionRow) => void run([row]),
      },
    ];
  });

  const recordActionsFor = (surface: "detail" | "inspector") =>
    resolved
      .flatMap(({ definition, handles }) => {
        if (definition.arity === "multi") return [];
        if (!appliesToEntityAction(definition, entity, surface)) return [];
        const { run } = handles;
        if (!run) return [];
        const metadata = actionMetadata(definition, surface);
        const recordAction: ResolvedEntityRecordAction = {
          id: definition.id ?? verbActionId(definition.verb),
          verb: definition.verb,
          surface,
          arity: definition.arity,
          run: (row: EntityActionRow) => void run([row]),
          ...metadata,
          preserveSelection: definition.preserveSelection ?? false,
          availability: (row: EntityActionRow) =>
            actionAvailability(definition, handles, surface, [row]),
        };
        return [recordAction];
      })
      .sort(compareEntityActions);

  const detailActions = recordActionsFor("detail");
  const inspectorActions = recordActionsFor("inspector");

  return {
    selectionActions,
    selectionActionItems,
    rowMenuItems,
    rowQuickAction,
    dialogs,
    singleRecordActions,
    detailActions,
    inspectorActions,
  };
}

/** A row's quick command and how to run it. */
interface EntityRowQuickAction {
  verb: ActionVerbId;
  run: () => Promise<BulkActionResult>;
}

export interface EntityActionsEntry {
  entity: Entity;
  rowMenuItems: (row: EntityActionRow) => ReactNode;
  rowQuickAction?: (row: EntityActionRow) => EntityRowQuickAction | null;
}

type EntityActionsContextValue = readonly EntityActionsEntry[];

const EntityActionsContext = createContext<EntityActionsContextValue | null>(
  null,
);

export function EntityActionsProvider({
  value,
  children,
}: {
  value: EntityActionsContextValue | EntityActionsEntry | null;
  children: ReactNode;
}) {
  const parent = useContext(EntityActionsContext);
  const merged = useMemo<EntityActionsContextValue | null>(() => {
    const added = value === null ? [] : Array.isArray(value) ? value : [value];
    if (added.length === 0) return parent;
    const inherited = (parent ?? []).filter(
      (entry) => !added.some((next) => next.entity === entry.entity),
    );
    return [...added, ...inherited];
  }, [value, parent]);
  return (
    <EntityActionsContext.Provider value={merged}>
      {children}
    </EntityActionsContext.Provider>
  );
}

export function EntityActionRowMenuItems({
  entity,
  row,
  subject,
}: {
  entity: Entity;
  row: { id: string | number };
  /** What this row is about, when that is a different record. */
  subject?: EntityActionSubject | null;
}) {
  const context = useContext(EntityActionsContext);
  if (!context) return null;

  const itemsFor = (target: Entity, record: EntityActionRow) =>
    context.find((entry) => entry.entity === target)?.rowMenuItems(record) ??
    null;

  const own = isEntityActionRow(row) ? itemsFor(entity, row) : null;
  const subjectItems =
    subject && !(subject.entity === entity && subject.id === row.id)
      ? itemsFor(subject.entity, { id: subject.id, name: subject.name })
      : null;

  if (!own && !subjectItems) return null;
  return (
    <>
      {own}
      {subjectItems}
    </>
  );
}

/** The row's quick command from the surface's published actions, if any. */
export function useEntityRowQuickAction(
  entity: Entity,
  row: { id: string | number },
): EntityRowQuickAction | null {
  const context = useContext(EntityActionsContext);
  if (!context || !isEntityActionRow(row)) return null;
  return (
    context.find((entry) => entry.entity === entity)?.rowQuickAction?.(row) ??
    null
  );
}
