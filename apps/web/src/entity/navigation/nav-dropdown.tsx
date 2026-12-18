import { Link } from "@tanstack/react-router";
import { cn } from "cn";

import { IconTile } from "~/ui/domain/icon-tile";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/ui/primitives/dropdown-menu";

import {
  type NavGroup,
  navCurrentClass,
  navItemLinkProps,
  navIconClass,
  useActiveTo,
} from "./nav-items";

export const NavDropdown = ({ group }: { group: NavGroup }) => {
  const { label, icon: Icon, children } = group;
  const activeTo = useActiveTo();
  const isGroupActive = children.some((item) => item.to === activeTo);

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        className={cn(
          "nav-link-animated flex shrink-0 items-center gap-1.5 text-sm font-medium whitespace-nowrap transition-colors hover:text-primary focus:outline-none",
          isGroupActive ? "text-foreground" : "text-muted-foreground",
        )}
        data-status={isGroupActive ? "active" : undefined}
        title={label}
      >
        <Icon
          className={cn("size-3.5", navIconClass(group))}
          weight={isGroupActive ? "bold" : "regular"}
        />
        <span className="hidden xl:inline">{label}</span>
        <ChevronDownIcon className="-ml-0.5 size-2.5 opacity-70" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-44">
        {children.map((item) => {
          const ItemIcon = item.icon;
          const active = item.to === activeTo;
          return (
            <DropdownMenuItem
              key={item.to}
              render={<Link {...navItemLinkProps(item, active)} />}
              className={cn("gap-2", active && navCurrentClass)}
            >
              {!active && item.domain ? (
                <IconTile
                  size="xs"
                  domain={item.domain}
                  variant="solid"
                  className="size-4.5 rounded-[5px] [&>svg]:size-2.5"
                >
                  <ItemIcon weight="bold" />
                </IconTile>
              ) : (
                <ItemIcon
                  className={active ? undefined : navIconClass(item)}
                  weight={active ? "bold" : "regular"}
                />
              )}
              {item.label}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
};
