import { Link } from "@tanstack/react-router";
import { cn } from "cn";

import {
  type NavItem,
  navItemLinkProps,
  navIconClass,
  useActiveTo,
} from "./nav-items";

/**
 * A single top-level desktop nav link. The label is hidden below `xl` so the
 * bar collapses to icons until every label fits beside the logo and account
 * controls (matching {@link NavDropdown}).
 */
export const NavLink = ({ item }: { item: NavItem }) => {
  const active = useActiveTo() === item.to;
  const Icon = item.icon;

  return (
    <Link
      {...navItemLinkProps(item, active)}
      className={cn(
        "nav-link-animated inline-flex shrink-0 items-center gap-1.5 text-sm font-medium whitespace-nowrap transition-colors hover:text-primary",
        !active && "text-muted-foreground",
      )}
      data-status={active ? "active" : undefined}
      title={item.label}
    >
      <Icon
        className={cn("size-3.5", navIconClass(item))}
        weight={active ? "bold" : "regular"}
      />
      <span className="hidden xl:inline">{item.label}</span>
    </Link>
  );
};
