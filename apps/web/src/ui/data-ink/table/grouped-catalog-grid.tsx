import { cn } from "cn";
import type { ReactNode } from "react";

import type { PickerOption } from "~/ui/forms/picker-option-types";
import { CheckIcon } from "~/ui/icons/check.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";

export interface GroupedCatalogItem {
  key: string;
  label: string;
  active?: boolean;
  onSelect?: () => void;
  leading?: ReactNode;
  trailing?: ReactNode;
  count?: string;
  status?: PickerOption["status"];
  ariaLabel?: string;
  title?: string;
  /** Optional custom row replacement (e.g. an incompatible item with recovery actions). */
  customRender?: ReactNode;
}

export interface GroupedCatalogGroup {
  id: string;
  label?: ReactNode;
  leading?: ReactNode;
  items: readonly GroupedCatalogItem[];
}

export interface GroupedCatalogSection {
  id: string;
  title?: string;
  hint?: string;
  groups: readonly GroupedCatalogGroup[];
}

/**
 * Multi-column grouped index grid shared by `FilterFacetShelf` and catalog
 * popovers (such as Explore's `+ Add measure`). Uses container queries so
 * columns adapt inside popovers and floating inspectors as well as full pages.
 */
export function GroupedCatalogGrid({
  sections,
  columns = 3,
  allItem,
  showCheck = false,
  emptyText = "No matching items.",
  className,
}: {
  sections: readonly GroupedCatalogSection[];
  columns?: 3 | 4;
  allItem?: GroupedCatalogItem;
  showCheck?: boolean;
  emptyText?: string;
  className?: string;
}) {
  const hasItems = sections.some((section) =>
    section.groups.some((group) => group.items.length > 0),
  );
  const gridColumnsClass =
    columns === 4
      ? "grid grid-cols-1 gap-3 @sm:grid-cols-2 @lg:grid-cols-3 @2xl:grid-cols-4"
      : "grid grid-cols-1 gap-3 @sm:grid-cols-2 @xl:grid-cols-3";

  return (
    <div className={cn("@container space-y-3", className)}>
      {allItem ? (
        <div className="border-b border-hairline-soft pb-2">
          <CatalogItemButton item={allItem} showCheck={showCheck} isAll />
        </div>
      ) : null}

      {!hasItems ? (
        <p className="py-4 text-center text-xs text-muted-foreground">
          {emptyText}
        </p>
      ) : (
        sections.map((section) => {
          const visibleGroups = section.groups.filter(
            (group) => group.items.length > 0,
          );
          if (visibleGroups.length === 0) return null;
          return (
            <section
              key={section.id}
              aria-label={section.title}
              className="space-y-2"
            >
              {section.title ? (
                <div className="mb-2 flex items-baseline justify-between gap-2 border-b border-hairline pb-1">
                  <h3 className="text-xs font-semibold text-foreground-strong">
                    {section.title}
                  </h3>
                  {section.hint ? (
                    <span className="text-2xs text-muted-foreground">
                      {section.hint}
                    </span>
                  ) : null}
                </div>
              ) : null}

              <div className={gridColumnsClass}>
                {visibleGroups.map((group) => (
                  <div key={group.id} className="min-w-0 space-y-1">
                    {group.label ? (
                      <div className="mb-1 flex items-center gap-1.5 text-2xs font-medium text-muted-foreground">
                        {group.leading ? (
                          <span className="flex shrink-0 items-center justify-center">
                            {group.leading}
                          </span>
                        ) : null}
                        <span className="truncate">{group.label}</span>
                      </div>
                    ) : null}
                    <ul className="space-y-0.5">
                      {group.items.map((item) =>
                        item.customRender !== undefined ? (
                          <li key={item.key}>{item.customRender}</li>
                        ) : (
                          <li key={item.key}>
                            <CatalogItemButton
                              item={item}
                              showCheck={showCheck}
                            />
                          </li>
                        ),
                      )}
                    </ul>
                  </div>
                ))}
              </div>
            </section>
          );
        })
      )}
    </div>
  );
}

function CatalogItemButton({
  item,
  showCheck,
  isAll = false,
}: {
  item: GroupedCatalogItem;
  showCheck: boolean;
  isAll?: boolean;
}) {
  const active = item.active === true;
  return (
    <button
      type="button"
      aria-current={isAll && active ? "true" : undefined}
      aria-pressed={!isAll ? active : undefined}
      aria-label={item.ariaLabel}
      title={item.title ?? item.label}
      onClick={item.onSelect}
      className={cn(
        "flex w-full items-center justify-between gap-1.5 rounded-control px-2 py-1 text-left text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring max-sm:min-h-11 pointer-coarse:min-h-11",
        active
          ? "bg-well font-medium text-foreground-strong"
          : "text-foreground hover:bg-fill-1 active:bg-fill-2",
      )}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        {item.leading ? (
          <span className="flex shrink-0 items-center justify-center">
            {item.leading}
          </span>
        ) : null}
        <span className="truncate">{item.label}</span>
      </span>
      <span className="flex shrink-0 items-center gap-1">
        {item.status ? (
          <span
            title={item.status.tooltip ?? item.status.label}
            className={cn(
              "inline-flex items-center",
              item.status.tone === "warning"
                ? "text-warning-ink"
                : "text-muted-foreground",
            )}
          >
            {item.status.tone === "warning" ? (
              <>
                <WarningIcon aria-hidden className="size-3.5 shrink-0" />
                <span className="sr-only">{item.status.label}</span>
              </>
            ) : (
              <span className="text-2xs">{item.status.label}</span>
            )}
          </span>
        ) : null}
        {item.count ? (
          <span className="font-mono text-2xs text-muted-foreground tabular-nums">
            {item.count}
          </span>
        ) : null}
        {item.trailing}
        {showCheck && active ? (
          <CheckIcon aria-hidden className="size-3 shrink-0 text-link" />
        ) : null}
      </span>
    </button>
  );
}
