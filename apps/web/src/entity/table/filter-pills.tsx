import { filterUrlKey } from "@cubby/schemas/entity-definitions/list-filters";
import {
  includeExcludeValues,
  joinFilterList,
  splitFilterList,
} from "@cubby/schemas/filter-sentinel-fields";
import { cn } from "cn";
import { type ReactNode, useEffect, useRef } from "react";

import type { FilterSpec } from "~/entity/filter-manifest";
import { toggleInSet } from "~/lib/toggle-in-set";
import { OptionGlyph, optionGlyphName } from "~/ui/domain/option-glyph";
import type { Icon } from "~/ui/icon";
import { ResetIcon } from "~/ui/icons/reset.gen";

/** Holding a pill this long shows only its value (touch's ⌥-click). */
const LONG_PRESS_MS = 500;

type FilterPillSearch = Readonly<Record<string, string | undefined>>;

interface FilterPillsState {
  /** Every option value, in the spec's order. */
  all: string[];
  /** The values the filter lets through. */
  visible: ReadonlySet<string>;
  /** The URL keys the pills own: the value list and its Exclude list. */
  includeKey: string;
  excludeKey: string;
}

/**
 * The visible values of a multiselect spec in URL state: its include list
 * (absent = every option) minus its Exclude list, unknown values ignored.
 */
export function filterPillsState(
  spec: FilterSpec,
  search: FilterPillSearch,
): FilterPillsState {
  const all = (spec.options ?? []).map((option) => option.value);
  const includeKey = filterUrlKey(spec);
  const excludeKey = spec.exclude?.field;
  if (!excludeKey)
    throw new Error(`${spec.columnId} pills need an Exclude key`);
  const known = (key: string) => {
    const values = splitFilterList(search[key]).filter((value) =>
      all.includes(value),
    );
    return values.length ? values : undefined;
  };
  return {
    all,
    visible: new Set(
      includeExcludeValues(all, known(includeKey), known(excludeKey)),
    ),
    includeKey,
    excludeKey,
  };
}

/**
 * The URL params that show exactly `visible`, written as whichever side reads
 * shorter on the filter chip ("is Tasks" beats "is not Meals, Spending, …";
 * a tie keeps "is"). Showing nothing is every value excluded, never an empty
 * include list, which would mean no constraint.
 */
function filterPillsParams(
  { all, includeKey, excludeKey }: FilterPillsState,
  visible: ReadonlySet<string>,
): Record<string, string | undefined> {
  const shown = all.filter((value) => visible.has(value));
  const hidden = all.filter((value) => !visible.has(value));
  const include =
    shown.length > 0 && hidden.length > 0 && shown.length <= hidden.length;
  return {
    [includeKey]: include ? joinFilterList(shown) : undefined,
    [excludeKey]:
      !include && hidden.length ? joinFilterList(hidden) : undefined,
  };
}

interface FilterPillsProps {
  /** A multiselect spec with options and an Exclude key. */
  spec: FilterSpec;
  search: FilterPillSearch;
  onSearchChange: (params: Record<string, string | undefined>) => void;
  icons?: Readonly<Partial<Record<string, Icon>>>;
  /** Custom leading visual per option (e.g. a member avatar). Overrides `icons`. */
  renderPrefix?: (value: string) => ReactNode;
  /** Trailing figure per option (e.g. how many records it shows). */
  renderSuffix?: (value: string) => ReactNode;
  /** Only the prefix shows; the label names the pill for assistive tech and hover. */
  prefixOnly?: boolean;
  /** Labels the pill group for assistive technology. */
  label: string;
  className?: string;
  reserveReset?: boolean;
  mouseHold?: boolean;
}

/**
 * Eye toggles over one multiselect filter: every option starts lit, a click
 * hides or shows it, ⌥-click (or a long press) shows only it, and Show all
 * clears both sides. Lit always means "on screen", whichever side the URL
 * writes.
 */
export function FilterPills({
  spec,
  search,
  onSearchChange,
  icons,
  renderPrefix,
  renderSuffix,
  prefixOnly = false,
  reserveReset = false,
  mouseHold = false,
  label,
  className,
}: FilterPillsProps) {
  const state = filterPillsState(spec, search);
  const longPress = useRef<{
    timer?: ReturnType<typeof setTimeout>;
    fired: boolean;
  }>({ fired: false });
  const write = (visible: ReadonlySet<string>) =>
    onSearchChange(filterPillsParams(state, visible));
  const toggle = (value: string) => write(toggleInSet(state.visible, value));
  // Soloing the value already shown alone restores every value.
  const solo = (value: string) =>
    write(
      state.visible.size === 1 && state.visible.has(value)
        ? new Set(state.all)
        : new Set([value]),
    );
  const cancelLongPress = () => clearTimeout(longPress.current.timer);
  useEffect(() => {
    const press = longPress.current;
    return () => clearTimeout(press.timer);
  }, []);
  const hiddenCount = state.all.length - state.visible.size;

  return (
    <fieldset
      aria-label={label}
      className={cn(
        "m-0 flex flex-wrap items-center gap-1 border-0 p-0",
        className,
      )}
    >
      {(spec.options ?? []).map((option) => {
        const shown = state.visible.has(option.value);
        const Glyph = icons?.[option.value];
        const optionGlyph = optionGlyphName(option.glyph);
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={shown}
            aria-keyshortcuts="Alt+Enter"
            onKeyDown={(event) => {
              if (event.altKey && event.key === "Enter") {
                event.preventDefault();
                if (!event.repeat) solo(option.value);
              }
            }}
            title={`${shown ? "Hide" : "Show"} ${option.label} · ⌥-click, Alt+Enter${mouseHold ? " or hold" : " (hold on touch)"} to show only ${option.label}`}
            onPointerDown={(event) => {
              if (event.button !== 0 || !event.isPrimary) return;
              longPress.current.fired = false;
              cancelLongPress();
              if (event.pointerType === "mouse" && !mouseHold) return;
              longPress.current.timer = setTimeout(() => {
                longPress.current.fired = true;
                solo(option.value);
              }, LONG_PRESS_MS);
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
              if (event.altKey) solo(option.value);
              else toggle(option.value);
            }}
            className={cn(
              "inline-flex h-6 items-center gap-1 rounded-sm border text-xs font-medium transition-colors outline-none select-none [-webkit-touch-callout:none] focus-visible:ring-2 focus-visible:ring-primary",
              prefixOnly ? "px-1" : "px-2",
              shown
                ? "border-primary/50 bg-primary/10 text-foreground"
                : "border-border bg-sheet text-muted-foreground line-through decoration-muted-foreground/60 hover:bg-well hover:text-foreground",
              // An avatar cannot be struck through; a hidden one fades instead.
              prefixOnly && !shown && "[&>:first-child]:opacity-45",
            )}
          >
            {renderPrefix ? (
              renderPrefix(option.value)
            ) : Glyph ? (
              <Glyph className="size-3 shrink-0" aria-hidden />
            ) : optionGlyph ? (
              <OptionGlyph
                name={optionGlyph}
                color={shown ? option.color : undefined}
                className="size-3 shrink-0"
              />
            ) : null}
            <span className={cn(prefixOnly && "sr-only")}>{option.label}</span>
            {renderSuffix?.(option.value)}
          </button>
        );
      })}
      {(reserveReset || hiddenCount > 0) && (
        <button
          type="button"
          title={"Show all · " + label}
          disabled={hiddenCount === 0}
          style={hiddenCount === 0 ? { visibility: "hidden" } : undefined}
          aria-label={reserveReset ? "Show all · " + label : undefined}
          onClick={() => write(new Set(state.all))}
          className="inline-flex h-6 items-center rounded-sm px-1.5 text-xs font-medium text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-primary"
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
