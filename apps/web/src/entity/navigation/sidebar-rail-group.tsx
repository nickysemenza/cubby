import { Link } from "@tanstack/react-router";
import { cn } from "cn";

import { IconTile } from "~/ui/domain/icon-tile";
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

import {
  type NavGroup,
  type NavItem,
  navItemLinkProps,
  navIconClass,
  navCurrentClass,
} from "./nav-items";
import {
  NavigationBadgeLink,
  type NavigationCount,
  type NavigationCountFor,
} from "./navigation-count-badge";

export function SidebarRailGroup({
  group,
  activeTo,
  expanded = false,
  countFor,
}: {
  group: NavGroup;
  activeTo: string | undefined;
  expanded?: boolean;
  countFor: NavigationCountFor;
}) {
  const children = group.children;
  const active = children.some((item) => item.to === activeTo);
  const Icon = group.icon;

  return (
    <DropdownMenu>
      <Tooltip lazy={false}>
        <TooltipTrigger
          render={
            <DropdownMenuTrigger
              render={
                <button
                  type="button"
                  className={cn(
                    "mb-0.5 flex h-7 items-center rounded-md transition-colors focus:outline-none",
                    expanded
                      ? "w-full justify-start gap-2 px-2"
                      : "w-7 justify-center",
                    active
                      ? navCurrentClass
                      : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                  )}
                  aria-label={group.label}
                  aria-current={active ? "page" : undefined}
                />
              }
            />
          }
        >
          {!active && group.domain ? (
            <IconTile size="xs" domain={group.domain} variant="solid">
              <Icon weight="bold" aria-hidden="true" />
            </IconTile>
          ) : (
            <Icon
              className={cn("size-3.5", !active && navIconClass(group))}
              weight={active ? "bold" : "regular"}
              aria-hidden="true"
            />
          )}
          {expanded && <span className="truncate text-sm">{group.label}</span>}
        </TooltipTrigger>
        {!expanded && (
          <TooltipContent side="right" role="tooltip">
            {group.label}
          </TooltipContent>
        )}
      </Tooltip>
      <DropdownMenuContent side="right" align="start" className="w-52">
        <DropdownMenuGroup>
          <DropdownMenuLabel>{group.label}</DropdownMenuLabel>
          {children.map((item) => (
            <SidebarFlyoutItem
              {...countFor(item)}
              key={item.to}
              item={item}
              active={item.to === activeTo}
            />
          ))}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function SidebarRailLeaf({
  item,
  active,
}: {
  item: NavItem;
  active: boolean;
}) {
  const Icon = item.icon;
  return (
    <NavigationBadgeLink
      item={item}
      railLabel={item.label}
      render={(badge) => (
        <Link
          {...navItemLinkProps(item, active)}
          className={cn(
            "relative mb-0.5 flex size-7 items-center justify-center rounded-md transition-colors",
            active
              ? navCurrentClass
              : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
          )}
        >
          <Icon
            className={cn("size-3.5", !active && navIconClass(item))}
            weight={active ? "bold" : "regular"}
          />
          {badge}
          <span className="sr-only">{item.label}</span>
        </Link>
      )}
    />
  );
}

function SidebarFlyoutItem({
  count,
  stale,
  item,
  active,
}: NavigationCount & {
  item: NavItem;
  active: boolean;
}) {
  const Icon = item.icon;
  return (
    <NavigationBadgeLink
      count={count}
      stale={stale}
      item={item}
      render={(badge) => (
        <DropdownMenuItem
          render={<Link {...navItemLinkProps(item, active)} />}
          // Highlight (pointer or keyboard) still swaps to the menu's focus
          // row and ink, so the current item reads the same as its siblings.
          className={cn("gap-2", active && navCurrentClass)}
        >
          {!active && item.domain ? (
            <IconTile
              size="xs"
              domain={item.domain}
              variant="solid"
              className="size-4.5 rounded-[5px] [&>svg]:size-2.5"
            >
              <Icon weight="bold" />
            </IconTile>
          ) : (
            <Icon
              className={active ? undefined : navIconClass(item)}
              weight={active ? "bold" : "regular"}
            />
          )}
          {item.label}
          {badge}
        </DropdownMenuItem>
      )}
    />
  );
}
