import { cn } from "cn";
import type { ReactNode } from "react";

interface FilterSidebarItem {
  key: string;
  label: string;
  active: boolean;
  onSelect: () => void;
  leading?: ReactNode;
  trailing?: ReactNode;
  count?: string;
  ariaLabel?: string;
}

interface FilterSidebarGroup {
  key: string;
  label?: ReactNode;
  items: readonly FilterSidebarItem[];
}

interface FilterSidebarProps {
  label: string;
  allItem?: FilterSidebarItem;
  groups: readonly FilterSidebarGroup[];
  className?: string;
}

function FilterSidebarRow({
  item,
  prominent = false,
}: {
  item: FilterSidebarItem;
  prominent?: boolean;
}) {
  return (
    <button
      type="button"
      aria-current={item.active ? "true" : undefined}
      aria-label={item.ariaLabel}
      onClick={item.onSelect}
      className={cn(
        "flex w-full items-center gap-2 rounded-control px-2 py-1 text-left text-sm transition-colors",
        prominent ? "min-h-8" : "min-h-7",
        item.active
          ? "bg-fill-2 font-semibold text-foreground-strong"
          : "text-foreground hover:bg-fill-1",
      )}
    >
      {item.leading}
      <span className="min-w-0 flex-1 truncate">{item.label}</span>
      {item.trailing ??
        (item.count !== undefined ? (
          <span
            aria-hidden={item.ariaLabel ? true : undefined}
            className="font-mono text-xs text-muted-foreground tabular-nums"
          >
            {item.count}
          </span>
        ) : null)}
    </button>
  );
}

/**
 * Secondary left filter rail shared by multi-facet list pages (e.g., All
 * records type rail and Wardrobe color rail on desktop).
 */
export function FilterSidebar({
  label,
  allItem,
  groups,
  className,
}: FilterSidebarProps) {
  return (
    <nav
      aria-label={label}
      className={cn("border-r border-hairline-soft pr-3", className)}
    >
      {allItem ? <FilterSidebarRow item={allItem} prominent /> : null}
      {groups.map((group) => (
        <div key={group.key} className="mt-3">
          {group.label ? (
            <h3 className="flex items-center gap-2 px-2 py-1 text-xs font-medium text-muted-foreground">
              {group.label}
            </h3>
          ) : null}
          <ul>
            {group.items.map((item) => (
              <li key={item.key}>
                <FilterSidebarRow item={item} />
              </li>
            ))}
          </ul>
        </div>
      ))}
    </nav>
  );
}
