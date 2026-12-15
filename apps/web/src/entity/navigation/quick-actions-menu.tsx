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
import { navGroups } from "./nav-items";

const createActions = actionsForSurface("navbar-create");
const domainGroups = navGroups.map((group) => ({
  label: group.label,
  actions: createActions.filter(({ entity }) => {
    if (!entity) return false;
    const domain = domainForEntity(entity);
    // Records and System can share a domain. Each command has one home.
    return navGroups.find((candidate) => candidate.domain === domain) === group;
  }),
}));
const groupedActions = new Set(domainGroups.flatMap((group) => group.actions));
/** Create follows the sidebar's domains; anything without one leads as Create. */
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
                    "h-8 px-2",
                    expanded !== undefined && "size-7 p-0",
                    expanded && "lg:w-full lg:justify-start lg:px-2",
                  )}
                  aria-label="Quick actions"
                />
              }
            />
          }
        >
          <AddIcon className="size-4" />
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
