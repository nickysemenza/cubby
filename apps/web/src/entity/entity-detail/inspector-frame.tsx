import type { Entity } from "@cubby/schemas/entity";
import { ArrowSquareOutIcon } from "@phosphor-icons/react/dist/csr/ArrowSquareOut";
import { Link } from "@tanstack/react-router";
import { useId, useEffect, useState, type ReactNode } from "react";

import {
  EntityIcon,
  browserEntityDetailLink,
  entityLabel,
  isBrowserRoutedEntity,
} from "~/entity/entities";
import { recordOpeningState } from "~/entity/navigation/record-opening-state";
import { Button } from "~/ui/primitives/button";
import { useInspectorLevel } from "~/ui/surfaces/floating-inspector";
import { PrevNextButtons } from "~/ui/surfaces/prev-next-buttons";
import {
  SidePanel,
  SidePanelIconTile,
  SidePanelSection,
  useTableRowStep,
} from "~/ui/surfaces/side-panel";

export type InspectorTab = "overview" | "relations" | "activity";

function OpenEntityLink({
  entity,
  id,
  name,
}: {
  entity: Entity;
  id: string;
  name?: string;
}) {
  if (!isBrowserRoutedEntity(entity)) return null;
  const label = entityLabel(entity);
  return (
    <Button
      variant="ghost"
      size="xs"
      mobileSize="compact"
      nativeButton={false}
      aria-label={`Open full ${label.toLowerCase()} details`}
      render={
        <Link
          {...browserEntityDetailLink(entity, id)}
          state={name ? recordOpeningState(id, { title: name }) : undefined}
        />
      }
    >
      Open <ArrowSquareOutIcon />
    </Button>
  );
}

/** Pointer twins of J/K, named for the entity so they never collide with a
 * host's own record stepper on the same page. */
function RecordStepButtons({
  noun,
  onPrev,
  onNext,
}: {
  noun: string;
  onPrev: () => void;
  onNext: () => void;
}) {
  return (
    <PrevNextButtons
      previous={{ label: `Previous ${noun}`, onClick: onPrev, shortcut: "K" }}
      next={{ label: `Next ${noun}`, onClick: onNext, shortcut: "J" }}
      compact
    />
  );
}

/** Shared chrome for every responsive canonical-row inspector. */
export function EntityInspectorFrame({
  entity,
  id,
  name,
  resolving = false,
  eyebrow,
  leading,
  headerActions,
  activeTab,
  onTabChange,
  back,
  onClose,
  onPrev,
  onNext,
  overview,
  relations,
  activity,
}: {
  entity: Entity;
  id: string;
  name?: string;
  /** The record is still loading: `name`, if any, is the row's copy of it. */
  resolving?: boolean;
  eyebrow?: ReactNode;
  leading?: ReactNode;
  /** The record's primary verb and Edit, always in the header. */
  headerActions?: ReactNode;
  activeTab: InspectorTab;
  onTabChange: (tab: InspectorTab) => void;
  /** A crumb back to the panel this was opened from (e.g. Calendar Day). */
  back?: { label: string; onBack: () => void };
  onClose?: () => void;
  /**
   * J/K; at an inspector's root they default to stepping the inspected
   * table's current row. A related record drilled into has none.
   */
  onPrev?: () => void;
  onNext?: () => void;
  overview: ReactNode;
  relations?: ReactNode;
  activity?: ReactNode;
}) {
  const step = useTableRowStep();
  const drilled = (useInspectorLevel()?.depth ?? 1) > 1;
  const label = entityLabel(entity);
  const prev = onPrev ?? (drilled ? undefined : () => void step(-1));
  const next = onNext ?? (drilled ? undefined : () => void step(1));
  const hasRelations = relations !== undefined;
  const hasActivity = activity !== undefined;
  const prefix = useId();
  const [visited, setVisited] = useState<ReadonlySet<InspectorTab>>(
    new Set(["overview"]),
  );
  useEffect(() => {
    setVisited((previous) =>
      previous.has(activeTab) ? previous : new Set([...previous, activeTab]),
    );
    if (activeTab !== "overview")
      document
        .getElementById(`${prefix}-${activeTab}`)
        ?.scrollIntoView({ block: "nearest" });
  }, [activeTab, prefix]);
  const disclosure = (tab: Exclude<InspectorTab, "overview">) => ({
    id: `${prefix}-${tab}`,
    open: activeTab === tab,
    onOpenChange: (open: boolean) => {
      if (open) onTabChange(tab);
      else if (activeTab === tab) onTabChange("overview");
    },
  });

  return (
    <SidePanel
      label={`${label} inspector`}
      code={id}
      back={back}
      // Never "Product / Product": a loading record says so rather than
      // printing its type as its name.
      title={
        name ?? (
          <span className="font-normal text-muted-foreground">
            {resolving ? `Loading ${label.toLowerCase()}…` : label}
          </span>
        )
      }
      eyebrow={eyebrow ?? (resolving && name ? `${label} · loading` : label)}
      headerRow={headerActions}
      icon={
        leading ?? (
          <SidePanelIconTile>
            <EntityIcon entity={entity} />
          </SidePanelIconTile>
        )
      }
      actions={
        <>
          {prev && next ? (
            <RecordStepButtons
              noun={label.toLowerCase()}
              onPrev={prev}
              onNext={next}
            />
          ) : null}
          <OpenEntityLink entity={entity} id={id} name={name} />
        </>
      }
      onClose={onClose}
      closeLabel="Close inspector"
      onPrev={prev}
      onNext={next}
    >
      <div id={`${prefix}-overview`}>{overview}</div>
      {hasRelations ? (
        <SidePanelSection title="Relations" {...disclosure("relations")}>
          {visited.has("relations") || activeTab === "relations"
            ? relations
            : null}
        </SidePanelSection>
      ) : null}
      {hasActivity ? (
        <SidePanelSection title="Activity" {...disclosure("activity")}>
          {visited.has("activity") || activeTab === "activity"
            ? activity
            : null}
        </SidePanelSection>
      ) : null}
    </SidePanel>
  );
}
