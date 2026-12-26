import { SIDEBAR_SECTIONS } from "@cubby/schemas/sidebar-manifest";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { useRef } from "react";

import { EntityIcon, entityIdentity } from "~/entity/entity-identity";
import { AddIcon } from "~/ui/icons/add.gen";
import { Button } from "~/ui/primitives/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "~/ui/primitives/dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "~/ui/primitives/tooltip";
import { domainForEntity } from "~/ui/surfaces/domain-wayfinding";

import { actionsForSurface } from "../actions/action-items";

const createActions = actionsForSurface("navbar-create");
const topics = SIDEBAR_SECTIONS.filter((section) => section.domain !== null);
const domainGroups = topics.map((group) => ({
  label: group.label,
  actions: createActions.filter(({ entity }) => {
    return entity !== undefined && domainForEntity(entity) === group.domain;
  }),
}));
const groupedActions = new Set(domainGroups.flatMap((group) => group.actions));
/** Create follows the catalogue's domains; anything without one leads as Create. */
const createGroups = [
  {
    label: "Create",
    actions: createActions.filter((action) => !groupedActions.has(action)),
  },
  ...domainGroups,
].filter((group) => group.actions.length > 0);

export const QuickActionsMenu = ({ expanded }: { expanded?: boolean }) => {
  // A newly opened editor owns focus. Restore the trigger only on dismissal.
  const navigating = useRef(false);
  return (
    <DropdownMenu
      onOpenChange={(open, details) => {
        navigating.current = !open && details.reason === "item-press";
      }}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <DropdownMenuTrigger
              render={
                <Button
                  variant={expanded ? "default" : "ghost"}
                  size="sm"
                  className={cn(
                    "size-11 p-0 md:h-8 md:w-auto md:px-2",
                    expanded !== undefined && "size-7 md:size-7 md:p-0",
                    expanded && "lg:w-full lg:justify-start lg:px-2",
                  )}
                  aria-label="Quick actions"
                />
              }
            />
          }
        >
          <AddIcon className="size-5 md:size-4" />
          {expanded && <span className="hidden lg:inline">Create</span>}
        </TooltipTrigger>
        <TooltipContent>
          <p>Quick actions</p>
        </TooltipContent>
      </Tooltip>
      <DropdownMenuContent
        finalFocus={() => !navigating.current}
        align="end"
        className="w-48"
      >
        {createGroups.map((group) => (
          <DropdownMenuGroup key={group.label}>
            <DropdownMenuLabel>{group.label}</DropdownMenuLabel>
            {group.actions.map((action) => (
              <DropdownMenuItem
                key={action.id}
                render={<Link to={action.path} search={action.search} />}
              >
                {action.entity ? (
                  <>
                    <EntityIcon entity={action.entity} />
                    <span>New {entityIdentity[action.entity].label}</span>
                  </>
                ) : (
                  <>
                    <action.icon />
                    <span>{action.name}</span>
                  </>
                )}
              </DropdownMenuItem>
            ))}
          </DropdownMenuGroup>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
};
