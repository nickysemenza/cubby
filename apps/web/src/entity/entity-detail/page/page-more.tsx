import { Link } from "@tanstack/react-router";
import { useRef } from "react";

import { browserEntityDetailLink } from "~/entity/entity-identity";
import { supportsEntityGraph } from "~/entity/relationships/entity-relations";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { Button } from "~/ui/primitives/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "~/ui/primitives/dropdown-menu";

import type { GenericDetailEntity } from "../detail-record";
import type { MoreItem } from "../plan/plan-detail-page";

export const SIMILAR = "similar";

type AddItem = Extract<MoreItem, { kind: "add" }>;

interface PageMoreProps {
  entity: GenericDetailEntity;
  recordId: string;
  items: readonly MoreItem[];
  /** The record can list what resembles it. */
  similar: boolean;
  onOpen: (target: string) => void;
  onAdd: (item: AddItem) => void;
}

const addLabel = ({ title, actions }: AddItem) =>
  actions.every((action) => action === "include-descendants")
    ? `Show ${title.toLocaleLowerCase()} (descendants)`
    : `Add ${title.toLocaleLowerCase()}`;

/** Every section the tabs do not name: later tabs, empty ones, the whole page. */
export function PageMoreMenu({
  entity,
  recordId,
  items,
  similar,
  onOpen,
  onAdd,
}: PageMoreProps) {
  // A choice moves focus to what it opened; dismissing returns it here.
  const chose = useRef(false);
  const choose = (act: () => void) => () => {
    chose.current = true;
    act();
  };
  const adds = items.filter((item) => item.kind === "add");
  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (open) chose.current = false;
      }}
    >
      <DropdownMenuTrigger
        render={
          <button type="button" className="record-tab" data-page-more>
            More
            <ChevronDownIcon aria-hidden className="size-3" />
          </button>
        }
      />
      <DropdownMenuContent
        align="end"
        className="min-w-44"
        finalFocus={() => !chose.current}
      >
        {items.map((item) =>
          item.kind === "section" ? (
            <DropdownMenuItem
              key={item.id}
              onClick={choose(() => onOpen(`tab:${item.id}`))}
            >
              {item.title}
            </DropdownMenuItem>
          ) : null,
        )}
        {similar ? (
          <DropdownMenuItem onClick={choose(() => onOpen(SIMILAR))}>
            Similar
          </DropdownMenuItem>
        ) : null}
        {supportsEntityGraph(entity) ? (
          <DropdownMenuItem
            render={
              <Link to="/graph" search={{ source: entity, id: recordId }} />
            }
          >
            Connections graph
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem onClick={choose(() => onOpen("all"))}>
          All sections
        </DropdownMenuItem>
        {adds.length > 0 ? <DropdownMenuSeparator /> : null}
        {adds.map((item) => (
          <DropdownMenuItem key={item.id} onClick={choose(() => onAdd(item))}>
            {addLabel(item)}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The inspector has no tabs: what is left is one quiet row under the sheet. */
export function InspectorMore({
  entity,
  recordId,
  items,
  onAdd,
}: Pick<PageMoreProps, "entity" | "recordId" | "items" | "onAdd">) {
  const shown = items.filter((item) => item.kind !== "all");
  if (shown.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1 px-2">
      {shown.map((item) =>
        item.kind === "section" ? (
          <Button
            key={item.id}
            variant="ghost"
            size="sm"
            nativeButton={false}
            render={
              <Link
                {...browserEntityDetailLink(entity, recordId)}
                hash={item.id}
              />
            }
          >
            {item.title}
          </Button>
        ) : (
          <Button
            key={item.id}
            variant="ghost"
            size="sm"
            onClick={() => onAdd(item)}
          >
            {addLabel(item)}
          </Button>
        ),
      )}
    </div>
  );
}
