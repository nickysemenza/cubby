import type { Entity } from "@cubby/schemas/entity";
import { type ReactNode, Suspense, useEffect, useRef, useState } from "react";

import { verbDef } from "~/entity/actions/action-verbs";
import {
  type EntityActionAvailability,
  type EntityActionRow,
  useEntityActions,
} from "~/entity/actions/entity-actions";
import { CommandGroup, CommandItem } from "~/ui/primitives/command";

export interface PaletteAction {
  verb: Parameters<typeof verbDef>[0];
  availability: (row: EntityActionRow) => EntityActionAvailability;
  run: (row: EntityActionRow) => void;
}

interface ResolvedPaletteActions {
  entity: Entity;
  actions: PaletteAction[];
}

/**
 * Resolves one entity's palette actions and owns its dialogs as a sibling of
 * the palette rather than wrapping `CommandDialog`. That keeps lazy action
 * modules isolated inside `<Suspense fallback={null}>` so typing a shortcode
 * never suspends or unmounts the open command palette, while keeping `{dialogs}`
 * mounted after selecting an action closes the palette.
 */
function ResolvedHost({
  entity,
  onResolve,
}: {
  entity: Entity;
  onResolve: (resolved: ResolvedPaletteActions) => void;
}) {
  const { singleRecordActions, dialogs } = useEntityActions(entity);
  const latest = useRef(singleRecordActions);
  latest.current = singleRecordActions;
  const verbsKey = singleRecordActions.map((action) => action.verb).join(",");
  useEffect(() => {
    onResolve({
      entity,
      actions: latest.current.map((action, index) => ({
        verb: action.verb,
        availability: (row) =>
          latest.current[index]?.availability(row) ?? { status: "hidden" },
        run: (row) => latest.current[index]?.run(row),
      })),
    });
  }, [entity, onResolve, verbsKey]);
  return <>{dialogs}</>;
}

const NO_ACTIONS: PaletteAction[] = [];

/**
 * `key={entity}` is load-bearing: `useEntityActions` invokes one hook per
 * matching definition, so the entity has to be constant for an instance.
 * Remounting as the typed shortcode changes is what keeps that true.
 *
 * The resolved entity is *sticky*. Selecting an action closes the palette,
 * which clears its search, which un-resolves the shortcode — so a host that
 * tracked the live value would unmount the dialog in the same commit that
 * opened it. Holding the last entity keeps the dialog alive; gating `actions`
 * on `resolvedFor?.entity === entity` stops the group itself from lingering in
 * a palette that has moved on.
 */
export function EntityPaletteActionsHost({
  entity,
  children,
}: {
  entity: Entity | null;
  children: (actions: PaletteAction[]) => ReactNode;
}) {
  const [resolved, setResolved] = useState<Entity | null>(entity);
  const [resolvedFor, setResolvedFor] = useState<ResolvedPaletteActions | null>(
    null,
  );
  if (entity !== null && entity !== resolved) setResolved(entity);

  const actions =
    entity !== null && resolvedFor?.entity === entity
      ? resolvedFor.actions
      : NO_ACTIONS;

  return (
    <>
      {children(actions)}
      {resolved ? (
        <Suspense fallback={null}>
          <ResolvedHost
            key={resolved}
            entity={resolved}
            onResolve={setResolvedFor}
          />
        </Suspense>
      ) : null}
    </>
  );
}

/** The palette group itself, rendered inside the command list. */
export function EntityPaletteActionGroup({
  actions,
  shortcode,
  record,
  isPending,
  onRun,
}: {
  actions: PaletteAction[];
  shortcode: string;
  record?: EntityActionRow;
  /** The record is on its way, and may not take every action. */
  isPending: boolean;
  onRun: () => void;
}) {
  const row = record ?? { id: shortcode };
  const offered = isPending
    ? []
    : actions.flatMap((action) => {
        const availability = action.availability(row);
        return availability.status === "hidden"
          ? []
          : [{ action, availability }];
      });
  if (offered.length === 0) return null;
  return (
    <CommandGroup heading="Actions">
      {offered.map(({ action, availability }) => {
        const { label, icon: Icon } = verbDef(action.verb);
        return (
          <CommandItem
            key={action.verb}
            value={`entity-action:${shortcode}:${action.verb}`}
            disabled={availability.status !== "available"}
            onSelect={() => {
              action.run(row);
              onRun();
            }}
            className="flex items-center gap-2"
          >
            <Icon className="size-4" />
            <span>
              {"reason" in availability && availability.reason
                ? `${label}: ${availability.reason}`
                : label}
            </span>
            <span className="ml-auto font-mono text-xs text-muted-foreground">
              {/* oxlint-disable-next-line cubby/no-raw-entity-shortcode -- the row is already the record's navigation target. */}
              {shortcode}
            </span>
          </CommandItem>
        );
      })}
    </CommandGroup>
  );
}
