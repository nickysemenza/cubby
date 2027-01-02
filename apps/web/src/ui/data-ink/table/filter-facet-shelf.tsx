import {
  FILTER_NOT_PREFIX,
  includeExcludeValues,
  splitExcluded,
} from "@cubby/schemas/filter-sentinel-fields";
import { cn } from "cn";
import {
  type KeyboardEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import {
  OVERFLOW_FADE_X,
  useOverflowFade,
} from "~/lib/hooks/use-overflow-fade";
import { toggleInSet } from "~/lib/toggle-in-set";
import { OptionGlyph, optionGlyphName } from "~/ui/domain/option-glyph";
import type { PickerOption } from "~/ui/forms/picker-option-types";
import { RemoveButton } from "~/ui/forms/remove-button";
import { PinIcon } from "~/ui/icons/pin.gen";
import { ResetIcon } from "~/ui/icons/reset.gen";
import { SearchIcon } from "~/ui/icons/search.gen";
import { UnpinIcon } from "~/ui/icons/unpin.gen";

import {
  activeSides,
  type Filter,
  type FilterBarField,
  type FilterSide,
  sideValues,
  withSideValues,
} from "./filter-bar-core";
import {
  type GroupedCatalogGroup,
  GroupedCatalogGrid,
  type GroupedCatalogItem,
  type GroupedCatalogSection,
} from "./grouped-catalog-grid";

/** Holding a toggle pill this long solos its value (touch's ⌥-click). */
const LONG_PRESS_MS = 500;
/** Cancel a hold-to-solo gesture if the pointer drifts more than 10px. */
const HOLD_MOVE_TOLERANCE_PX = 10;
const EMPTY_OPTIONS: readonly PickerOption[] = [];

export const filterFieldLabel = (field: FilterBarField) =>
  field.label ?? field.key;
const labelOf = filterFieldLabel;

export function clearFilterSideValues(
  filter: Filter | undefined,
  side: FilterSide,
): string[] | null {
  const rest = withSideValues(filter?.values ?? [], side, []);
  return activeSides(rest).length === 0 ? null : rest;
}

function useShelfSelection(field: FilterBarField, filter: Filter | undefined) {
  const options = field.options ?? EMPTY_OPTIONS;
  const selected = useMemo(
    () => sideValues(filter?.values ?? [], "is"),
    [filter?.values],
  );
  const selectedSet = useMemo(() => new Set(selected), [selected]);
  return { options, selected, selectedSet, isAll: selected.length === 0 };
}

function nextShelfIncludedValues(
  field: FilterBarField,
  filter: Filter | undefined,
  selected: readonly string[],
  optionValue: string,
  toggleSelect = true,
): string[] | null {
  const active = selected.includes(optionValue);
  const next =
    field.type === "select"
      ? active && toggleSelect
        ? []
        : [optionValue]
      : active
        ? selected.filter((value) => value !== optionValue)
        : [...selected, optionValue];
  const rest = withSideValues(filter?.values ?? [], "is", next);
  return activeSides(rest).length === 0 ? null : rest;
}

function clearShelfIncludedValues(filter: Filter | undefined): string[] | null {
  return clearFilterSideValues(filter, "is");
}

function toggleValuesForVisible(
  all: readonly string[],
  visible: ReadonlySet<string>,
): string[] {
  const shown = all.filter((value) => visible.has(value));
  const hidden = all.filter((value) => !visible.has(value));
  if (hidden.length === 0) return [];
  if (shown.length > 0 && shown.length <= hidden.length) return shown;
  return hidden.map((value) => `${FILTER_NOT_PREFIX}${value}`);
}

/**
 * Eye-toggle pills for a `shelf: "toggles"` field. Every option starts lit;
 * click toggles it, ⌥-click / Alt+Enter / 500ms hold solos it, and re-soloing
 * restores all.
 */
export function FilterToggleShelf({
  field,
  filter,
  onSetValues,
  onClear,
  className,
}: {
  field: FilterBarField;
  filter: Filter | undefined;
  onSetValues: (values: string[]) => void;
  onClear: () => void;
  className?: string;
}) {
  const options = field.options ?? EMPTY_OPTIONS;
  const all = useMemo(() => options.map((option) => option.value), [options]);
  const visible = useMemo(() => {
    const raw = filter?.values ?? [];
    const { included, excluded } = splitExcluded(raw);
    return new Set(
      includeExcludeValues(
        all,
        included.length > 0 ? included : undefined,
        excluded.length > 0 ? excluded : undefined,
      ),
    );
  }, [all, filter?.values]);

  const [holdingValue, setHoldingValue] = useState<string | null>(null);
  const longPress = useRef<{
    timer?: ReturnType<typeof setTimeout>;
    fired: boolean;
    startX: number;
    startY: number;
    rect: DOMRect | null;
  }>({ fired: false, startX: 0, startY: 0, rect: null });

  const soloEnabled = field.solo?.enabled === true;
  const mouseHold = field.solo?.mouseHold === true;
  const reserveReset = field.solo?.reserveReset === true;
  const prefixOnly = field.solo?.prefixOnly === true;

  const cancelLongPress = () => {
    if (longPress.current.timer !== undefined) {
      clearTimeout(longPress.current.timer);
      longPress.current.timer = undefined;
    }
    longPress.current.rect = null;
    setHoldingValue(null);
  };

  useEffect(() => {
    const press = longPress.current;
    return () => {
      if (press.timer !== undefined) clearTimeout(press.timer);
    };
  }, []);

  const writeVisible = (next: ReadonlySet<string>) => {
    const values = toggleValuesForVisible(all, next);
    if (values.length === 0) onClear();
    else onSetValues(values);
  };

  const toggle = (value: string) => writeVisible(toggleInSet(visible, value));

  const solo = (value: string) =>
    writeVisible(
      visible.size === 1 && visible.has(value)
        ? new Set(all)
        : new Set([value]),
    );

  const hiddenCount = all.length - visible.size;
  const groupLabel = field.shelfLabel ?? labelOf(field);

  return (
    <fieldset
      aria-label={groupLabel}
      className={cn(
        "m-0 flex flex-wrap items-center gap-1 border-0 p-0",
        className,
      )}
    >
      {options.map((option) => {
        const shown = visible.has(option.value);
        const isHolding = holdingValue === option.value;
        const optionGlyph = optionGlyphName(option.glyph);
        const title = soloEnabled
          ? `${shown ? "Hide" : "Show"} ${option.label} · ⌥-click, Alt+Enter${mouseHold ? " or hold" : " (hold on touch)"} to show only ${option.label}`
          : `${shown ? "Hide" : "Show"} ${option.label}`;

        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={shown}
            aria-keyshortcuts={soloEnabled ? "Alt+Enter" : undefined}
            title={title}
            onKeyDown={(event) => {
              if (soloEnabled && event.altKey && event.key === "Enter") {
                event.preventDefault();
                if (!event.repeat) solo(option.value);
              }
            }}
            onPointerDown={(event) => {
              if (!soloEnabled || event.button !== 0 || !event.isPrimary)
                return;
              longPress.current.fired = false;
              cancelLongPress();
              if (event.pointerType === "mouse" && !mouseHold) return;
              longPress.current.startX = event.clientX;
              longPress.current.startY = event.clientY;
              longPress.current.rect =
                event.currentTarget.getBoundingClientRect();
              setHoldingValue(option.value);
              longPress.current.timer = setTimeout(() => {
                longPress.current.fired = true;
                longPress.current.timer = undefined;
                longPress.current.rect = null;
                setHoldingValue(null);
                solo(option.value);
              }, LONG_PRESS_MS);
            }}
            onPointerMove={(event) => {
              if (longPress.current.timer === undefined) return;
              const dx = event.clientX - longPress.current.startX;
              const dy = event.clientY - longPress.current.startY;
              const rect = longPress.current.rect;
              const outside =
                rect !== null &&
                (event.clientX < rect.left ||
                  event.clientX > rect.right ||
                  event.clientY < rect.top ||
                  event.clientY > rect.bottom);
              if (Math.hypot(dx, dy) > HOLD_MOVE_TOLERANCE_PX || outside) {
                cancelLongPress();
              }
            }}
            onPointerUp={cancelLongPress}
            onPointerLeave={cancelLongPress}
            onPointerCancel={() => {
              cancelLongPress();
              longPress.current.fired = false;
            }}
            onContextMenu={(event) => {
              if (longPress.current.fired) event.preventDefault();
            }}
            onClick={(event) => {
              if (longPress.current.fired) {
                longPress.current.fired = false;
                return;
              }
              if (soloEnabled && event.altKey) solo(option.value);
              else toggle(option.value);
            }}
            className={cn(
              "relative inline-flex min-h-6 items-center gap-1 rounded-chip border text-xs font-medium outline-none select-none [-webkit-touch-callout:none] focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11",
              prefixOnly
                ? "justify-center px-1 pointer-coarse:min-w-11"
                : "px-1.5",
              shown
                ? "border-primary bg-link-surface text-foreground-strong"
                : prefixOnly
                  ? "border-dashed border-input-border bg-sheet text-muted-foreground hover:bg-well hover:text-foreground [&>[data-toggle-prefix]]:opacity-40"
                  : "border-border bg-sheet text-muted-foreground line-through decoration-muted-foreground/60 hover:bg-well hover:text-foreground",
            )}
          >
            {soloEnabled ? (
              <span
                aria-hidden
                className="pointer-events-none absolute inset-0 overflow-hidden rounded-chip motion-reduce:hidden"
              >
                <span
                  className={cn(
                    "block size-full origin-left bg-primary/15",
                    isHolding
                      ? "scale-x-100 opacity-100 transition-transform duration-500 ease-linear"
                      : "scale-x-0 opacity-0 transition-none",
                  )}
                />
              </span>
            ) : null}
            <span
              data-toggle-prefix=""
              className="relative inline-flex shrink-0 items-center"
            >
              {field.renderOptionPrefix ? (
                field.renderOptionPrefix(option, shown)
              ) : option.icon ? (
                option.icon
              ) : optionGlyph ? (
                <OptionGlyph
                  name={optionGlyph}
                  color={shown ? option.color : undefined}
                  className="size-3 shrink-0"
                />
              ) : null}
            </span>
            <span className={cn("relative", prefixOnly && "sr-only")}>
              {option.label}
            </span>
            {field.renderOptionSuffix ? (
              <span className="relative">
                {field.renderOptionSuffix(option, shown)}
              </span>
            ) : option.hint ? (
              <span className="relative font-mono text-2xs font-normal text-muted-foreground tabular-nums">
                {option.hint}
              </span>
            ) : null}
          </button>
        );
      })}
      {(reserveReset || hiddenCount > 0) && (
        <button
          type="button"
          title={`Show all · ${groupLabel}`}
          disabled={hiddenCount === 0}
          style={hiddenCount === 0 ? { visibility: "hidden" } : undefined}
          aria-label={reserveReset ? `Show all · ${groupLabel}` : undefined}
          onClick={onClear}
          className="inline-flex min-h-6 items-center rounded-control px-1.5 text-xs font-medium text-link outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11"
        >
          {reserveReset ? (
            <ResetIcon className="size-3" aria-hidden />
          ) : (
            "Show all"
          )}
        </button>
      )}
    </fieldset>
  );
}

/**
 * Horizontal color/swatch palette with roving tabindex (`←`/`→`/`Home`/`End`),
 * desktop wrap, and mobile horizontal overflow fade. Labels and counts stay
 * visible at every viewport.
 */
function SwatchesShelfField({
  field,
  filter,
  onSetValues,
  onClear,
}: {
  field: FilterBarField;
  filter: Filter | undefined;
  onSetValues: (values: string[]) => void;
  onClear: () => void;
}) {
  const { options, selected, selectedSet, isAll } = useShelfSelection(
    field,
    filter,
  );
  const scrollerRef = useRef<HTMLDivElement>(null);
  const buttonRefs = useRef<(HTMLButtonElement | null)[]>([]);
  useOverflowFade(scrollerRef);

  const hasAll = field.allOption !== undefined;
  const totalItems = (hasAll ? 1 : 0) + options.length;
  const activeIndex = useMemo(() => {
    if (hasAll && isAll) return 0;
    const found = options.findIndex((option) => selectedSet.has(option.value));
    if (found >= 0) return hasAll ? found + 1 : found;
    return 0;
  }, [hasAll, isAll, options, selectedSet]);
  const [focusedIndex, setFocusedIndex] = useState(activeIndex);
  const clampedFocus =
    totalItems === 0 ? 0 : Math.min(focusedIndex, totalItems - 1);

  const handleRovingKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    if (totalItems <= 1) return;
    let next: number | null = null;
    if (event.key === "ArrowRight") next = (index + 1) % totalItems;
    else if (event.key === "ArrowLeft")
      next = (index - 1 + totalItems) % totalItems;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = totalItems - 1;
    if (next === null) return;
    event.preventDefault();
    setFocusedIndex(next);
    buttonRefs.current[next]?.focus();
  };

  const handleClearIncluded = () => {
    const rest = clearShelfIncludedValues(filter);
    if (rest === null) onClear();
    else onSetValues(rest);
  };

  const handleSelectOption = (option: PickerOption) => {
    const next = nextShelfIncludedValues(field, filter, selected, option.value);
    if (next === null) onClear();
    else onSetValues(next);
  };

  const groupLabel = field.shelfLabel ?? labelOf(field);

  return (
    <fieldset aria-label={groupLabel} className="m-0 min-w-0 border-0 p-0">
      <div
        ref={scrollerRef}
        role="toolbar"
        aria-label={groupLabel}
        className={cn(
          "flex flex-wrap items-center gap-1.5 max-md:flex-nowrap max-md:overflow-x-auto max-md:py-1",
          OVERFLOW_FADE_X,
        )}
      >
        {field.allOption ? (
          <button
            ref={(el) => {
              buttonRefs.current[0] = el;
            }}
            type="button"
            tabIndex={clampedFocus === 0 ? 0 : -1}
            aria-pressed={isAll}
            aria-label={field.allOption.ariaLabel}
            onFocus={() => setFocusedIndex(0)}
            onKeyDown={(event) => handleRovingKeyDown(event, 0)}
            onClick={() => {
              setFocusedIndex(0);
              handleClearIncluded();
            }}
            className={cn(
              "inline-flex min-h-6 shrink-0 items-center gap-1.5 rounded-chip border px-2 py-0.5 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-8 pointer-coarse:min-h-11",
              isAll
                ? "border-primary bg-link-surface font-semibold text-foreground-strong"
                : "border-border bg-sheet text-foreground hover:border-input-border hover:bg-fill-1 active:bg-fill-2",
            )}
          >
            <span className="whitespace-nowrap">{field.allOption.label}</span>
            {field.allOption.count ? (
              <span className="font-mono text-2xs font-normal text-muted-foreground tabular-nums">
                {field.allOption.count}
              </span>
            ) : null}
          </button>
        ) : null}

        {options.map((option, optionIdx) => {
          const itemIndex = hasAll ? optionIdx + 1 : optionIdx;
          const active = selectedSet.has(option.value);
          const isEmptySwatch = option.swatch === "none" || !option.color;
          return (
            <button
              key={option.value}
              ref={(el) => {
                buttonRefs.current[itemIndex] = el;
              }}
              type="button"
              tabIndex={clampedFocus === itemIndex ? 0 : -1}
              aria-pressed={active}
              aria-label={
                option.hint ? `${option.label}, ${option.hint}` : option.label
              }
              title={option.description ?? option.label}
              onFocus={() => setFocusedIndex(itemIndex)}
              onKeyDown={(event) => handleRovingKeyDown(event, itemIndex)}
              onClick={() => {
                setFocusedIndex(itemIndex);
                handleSelectOption(option);
              }}
              className={cn(
                "inline-flex min-h-6 shrink-0 items-center gap-1.5 rounded-chip border px-2 py-0.5 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-8 pointer-coarse:min-h-11",
                active
                  ? "border-primary bg-link-surface font-semibold text-foreground-strong"
                  : "border-border bg-sheet text-foreground hover:border-input-border hover:bg-fill-1 active:bg-fill-2",
              )}
            >
              {field.renderOptionPrefix ? (
                field.renderOptionPrefix(option, active)
              ) : (
                <span
                  aria-hidden
                  className={cn(
                    "size-3 shrink-0 rounded-chip border",
                    isEmptySwatch
                      ? "border-dashed border-input-border bg-transparent"
                      : "border-input-border",
                  )}
                  style={
                    isEmptySwatch
                      ? undefined
                      : { backgroundColor: option.color }
                  }
                />
              )}
              <span className="whitespace-nowrap">{option.label}</span>
              {field.renderOptionSuffix ? (
                field.renderOptionSuffix(option, active)
              ) : option.hint ? (
                <span className="font-mono text-2xs font-normal text-muted-foreground tabular-nums">
                  {option.hint}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
    </fieldset>
  );
}

/**
 * Full-width pinnable grouped catalog shelf (`shelf: "index"`): renders
 * `All`, an inline local quick-filter for large rosters, Pin/Unpin, Close,
 * and a 4-column `GroupedCatalogGrid`.
 */
function IndexShelfField({
  field,
  filter,
  pinned,
  onPinnedChange,
  onClose,
  onSetValues,
  onClear,
}: {
  field: FilterBarField;
  filter: Filter | undefined;
  pinned: boolean;
  onPinnedChange: (pinned: boolean) => void;
  onClose: () => void;
  onSetValues: (values: string[]) => void;
  onClear: () => void;
}) {
  const [localQuery, setLocalQuery] = useState("");
  const { options, selected, selectedSet, isAll } = useShelfSelection(
    field,
    filter,
  );
  const showQuickFilter = options.length > 8;
  const needle = localQuery.trim().toLocaleLowerCase();

  const sections = useMemo<GroupedCatalogSection[]>(() => {
    const filtered = needle
      ? options.filter(
          (option) =>
            option.label.toLocaleLowerCase().includes(needle) ||
            (option.group?.label.toLocaleLowerCase().includes(needle) ?? false),
        )
      : options;

    const buckets = new Map<
      string,
      {
        id: string;
        label?: string;
        order: number;
        leading?: PickerOption["groupLeading"];
        items: GroupedCatalogItem[];
      }
    >();

    for (const option of filtered) {
      const groupId = option.group?.id ?? "__ungrouped__";
      let bucket = buckets.get(groupId);
      if (!bucket) {
        bucket = {
          id: groupId,
          label: option.group?.label,
          order: option.group?.order ?? Number.MAX_SAFE_INTEGER,
          leading: option.groupLeading,
          items: [],
        };
        buckets.set(groupId, bucket);
      } else if (!bucket.leading && option.groupLeading) {
        bucket.leading = option.groupLeading;
      }

      const active = selectedSet.has(option.value);
      bucket.items.push({
        key: option.value,
        label: option.label,
        active,
        leading: field.renderOptionPrefix
          ? field.renderOptionPrefix(option, active)
          : option.icon,
        trailing: field.renderOptionSuffix?.(option, active),
        count: option.hint,
        status: option.status,
        title: option.description
          ? `${option.label} — ${option.description}`
          : option.label,
        onSelect: () => {
          const next = nextShelfIncludedValues(
            field,
            filter,
            selected,
            option.value,
            false,
          );
          if (next === null) onClear();
          else onSetValues(next);
          if (!pinned) onClose();
        },
      });
    }

    const groups: GroupedCatalogGroup[] = [...buckets.values()]
      .sort((a, b) => a.order - b.order)
      .map(({ id, label, leading, items }) => ({ id, label, leading, items }));

    return groups.length > 0 ? [{ id: field.key, groups }] : [];
  }, [
    field,
    filter,
    needle,
    onClear,
    onClose,
    onSetValues,
    options,
    pinned,
    selected,
    selectedSet,
  ]);

  const navLabel = field.shelfLabel ?? labelOf(field);

  return (
    <nav
      aria-label={navLabel}
      className="rounded-well border border-hairline bg-sheet px-3 py-2"
    >
      <div className="mb-2 flex flex-wrap items-center gap-2 border-b border-hairline-soft pb-2">
        {field.allOption ? (
          <button
            type="button"
            aria-current={isAll ? "true" : undefined}
            aria-label={field.allOption.ariaLabel}
            onClick={() => {
              const rest = clearShelfIncludedValues(filter);
              if (rest === null) onClear();
              else onSetValues(rest);
              if (!pinned) onClose();
            }}
            className={cn(
              "inline-flex min-h-6 items-center gap-1.5 rounded-control px-2 py-1 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring max-sm:min-h-11 pointer-coarse:min-h-11",
              isAll
                ? "bg-well font-semibold text-foreground-strong"
                : "text-foreground hover:bg-fill-1 active:bg-fill-2",
            )}
          >
            <span>{field.allOption.label}</span>
            {field.allOption.count ? (
              <span className="font-mono text-2xs font-normal text-muted-foreground tabular-nums">
                {field.allOption.count}
              </span>
            ) : null}
          </button>
        ) : null}

        {showQuickFilter ? (
          <div className="relative flex min-w-0 flex-1 items-center sm:max-w-56">
            <SearchIcon
              aria-hidden
              className="pointer-events-none absolute left-2 size-3 text-muted-foreground"
            />
            <input
              type="search"
              value={localQuery}
              onChange={(event) => setLocalQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Escape") return;
                event.stopPropagation();
                if (localQuery) setLocalQuery("");
                else onClose();
              }}
              placeholder={`Filter ${labelOf(field).toLowerCase()}…`}
              aria-label={`Filter ${navLabel}`}
              className="h-6 w-full rounded-control border border-input-border bg-well pr-2 pl-7 text-base text-foreground outline-none placeholder:text-muted-foreground focus-visible:border-input-border-hover focus-visible:bg-sheet focus-visible:ring-2 focus-visible:ring-ring max-sm:h-9 md:text-xs"
            />
          </div>
        ) : null}

        <div className="ml-auto flex shrink-0 items-center gap-1.5 pointer-coarse:gap-2">
          <button
            type="button"
            aria-pressed={pinned}
            title={pinned ? "Unpin shelf" : "Pin shelf open"}
            onClick={() => onPinnedChange(!pinned)}
            className={cn(
              "inline-flex min-h-6 items-center gap-1 rounded-control px-2 py-1 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring max-sm:min-h-11 pointer-coarse:min-h-11",
              pinned
                ? "bg-well text-foreground-strong"
                : "text-muted-foreground hover:bg-fill-1 hover:text-foreground active:bg-fill-2",
            )}
          >
            {pinned ? (
              <UnpinIcon aria-hidden className="size-3.5 shrink-0" />
            ) : (
              <PinIcon aria-hidden className="size-3.5 shrink-0" />
            )}
            <span>{pinned ? "Pinned" : "Pin open"}</span>
          </button>
          <RemoveButton
            aria-label={`Close ${navLabel}`}
            size="icon-xs"
            mobileSize="compact"
            onClick={onClose}
            className="text-muted-foreground hover:text-foreground pointer-coarse:min-h-11 pointer-coarse:min-w-11"
          />
        </div>
      </div>

      <GroupedCatalogGrid
        columns={4}
        showCheck
        sections={sections}
        emptyText={
          needle
            ? `No ${labelOf(field).toLowerCase()} matches “${localQuery.trim()}”.`
            : `No ${labelOf(field).toLowerCase()} options.`
        }
      />
    </nav>
  );
}

/**
 * Pinnable Facet Shelf rendered directly below the `FilterBar` Omnibar for
 * fields declaring `shelf: "index" | "swatches" | "toggles"`.
 */
export function FilterFacetShelf({
  fields,
  filtersByField,
  pinned,
  onPinnedChange,
  onClose,
  onSetValues,
  onClear,
  className,
}: {
  fields: readonly FilterBarField[];
  filtersByField: ReadonlyMap<string, Filter>;
  pinned: boolean;
  onPinnedChange: (pinned: boolean) => void;
  onClose: () => void;
  onSetValues: (field: FilterBarField, values: string[]) => void;
  onClear: (field: FilterBarField) => void;
  className?: string;
}) {
  if (fields.length === 0) return null;
  return (
    <div
      data-filter-facet-shelf=""
      className={cn("flex flex-col gap-2", className)}
    >
      {fields.map((field) => {
        const filter = filtersByField.get(field.key);
        if (field.shelf === "index") {
          return (
            <IndexShelfField
              key={field.key}
              field={field}
              filter={filter}
              pinned={pinned}
              onPinnedChange={onPinnedChange}
              onClose={onClose}
              onSetValues={(values) => onSetValues(field, values)}
              onClear={() => onClear(field)}
            />
          );
        }
        if (field.shelf === "swatches") {
          return (
            <SwatchesShelfField
              key={field.key}
              field={field}
              filter={filter}
              onSetValues={(values) => onSetValues(field, values)}
              onClear={() => onClear(field)}
            />
          );
        }
        if (field.shelf === "toggles") {
          return (
            <FilterToggleShelf
              key={field.key}
              field={field}
              filter={filter}
              onSetValues={(values) => onSetValues(field, values)}
              onClear={() => onClear(field)}
            />
          );
        }
        return null;
      })}
    </div>
  );
}
