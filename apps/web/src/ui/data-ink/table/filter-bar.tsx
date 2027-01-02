import {
  decodeFilterLiteral,
  FILTER_ALL,
  FILTER_ANY,
  includesSubtree,
  withSubtree,
  FILTER_LIST_SEPARATOR,
  FILTER_NONE,
  splitTypedList,
} from "@cubby/schemas/filter-sentinel-fields";
import {
  describeNumberRangeBounds,
  describeRangeBounds,
  describeRelativeDate,
  formatNumberBound,
  formatRangeBounds,
  type NumberRange,
  parseNumberBound,
  parseRangeBounds,
  RELATIVE_DATE_MAX_DAYS,
  relativeDateOffset,
  RELATIVE_DATE_TODAY,
  relativeDateToken,
  UNRESOLVABLE_ENTITY_FILTER,
} from "@cubby/schemas/values/filter";

import "./table.css";
import { cn } from "cn";
import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { focusOnMount } from "~/lib/hooks/focus-on-mount";
import { useScopedHotkeys } from "~/lib/hooks/use-scoped-hotkeys";
import { householdLocalDate } from "~/lib/household-date";
import { formatCount } from "~/lib/number-format";
import { DatePickerInput } from "~/ui/data-ink/date-picker-input";
import { RecordPill } from "~/ui/domain/record-pill";
import { Picker } from "~/ui/forms/picker";
import { pickerOptionItem } from "~/ui/forms/picker-option";
import { PickerVisual } from "~/ui/forms/picker-visual";
import { RemoveButton } from "~/ui/forms/remove-button";
import { AddIcon } from "~/ui/icons/add.gen";
import { BackIcon } from "~/ui/icons/back.gen";
import { BooleanIcon } from "~/ui/icons/boolean.gen";
import { CalendarIcon } from "~/ui/icons/calendar.gen";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { ChevronUpIcon } from "~/ui/icons/chevron-up.gen";
import { ChoiceIcon } from "~/ui/icons/choice.gen";
import { FilterIcon } from "~/ui/icons/filter.gen";
import { LinkIcon } from "~/ui/icons/link.gen";
import { NumberIcon } from "~/ui/icons/number.gen";
import { SearchIcon } from "~/ui/icons/search.gen";
import { TextIcon } from "~/ui/icons/text.gen";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { EnumPill } from "~/ui/primitives/enum-pill";
import { Input } from "~/ui/primitives/input";
import { Kbd } from "~/ui/primitives/kbd";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "~/ui/primitives/popover";
import { Switch } from "~/ui/primitives/switch";
import { Disclosure } from "~/ui/surfaces/disclosure";

import { listFieldTypeLabel } from "./column-presentation";
import {
  activeSides,
  type Filter,
  type FilterBarField,
  type FilterSide,
  type FilterValueType,
  flipFilterSide,
  hasFilterValue,
  operatorFor,
  selectedValues,
  sideValues,
  withMode,
  withSideValues,
} from "./filter-bar-core";
import { FilterFacetShelf, FilterToggleShelf } from "./filter-facet-shelf";

export const FILTER_POPOVER_CLASS =
  "max-h-(--available-height) w-[28rem] max-w-[calc(100vw-1rem)] p-0";

const EMPTY_FILTER_OPTIONS: NonNullable<FilterBarField["options"]> = [];
const INVALID_FILTER_OPTION: NonNullable<FilterBarField["options"]>[number] = {
  value: UNRESOLVABLE_ENTITY_FILTER,
  label: "Invalid link filter",
  meta: true,
};

/** A declared field is "active" (shows a chip, counts toward Clear) once its filter has a real value. */
function isFieldActive(filter: Filter | undefined): boolean {
  return filter !== undefined && hasFilterValue(filter);
}

function visibleOptions(field: FilterBarField, filter: Filter | undefined) {
  const options = field.options ?? EMPTY_FILTER_OPTIONS;
  return filter?.values.includes(UNRESOLVABLE_ENTITY_FILTER) &&
    !options.some((option) => option.value === UNRESOLVABLE_ENTITY_FILTER)
    ? [INVALID_FILTER_OPTION, ...options]
    : options;
}

const labelOf = (field: FilterBarField) => field.label ?? field.key;

/**
 * An active filter's value text; empty while inactive, so a row or chip
 * never shows a value it does not hold. An active Any value reads "has a
 * value"; picked values join with "or", or "and" under Match all; excluded
 * values read "is not …". Without a `side` the text covers both sides.
 */
function filterSummary(
  field: FilterBarField,
  filter: Filter | undefined,
  side?: FilterSide,
  joiner?: string,
): string {
  if (filter === undefined || !isFieldActive(filter)) return "";
  if (field.type === "text") return filter.values[0] ?? "";
  const bounds = field.dateRange
    ? describeRangeBounds(filter.values[0] ?? "")
    : field.numberRange
      ? describeNumberRangeBounds(filter.values[0] ?? "", field.numberRange)
      : undefined;
  if (bounds !== undefined) return bounds;
  const labels = new Map(
    visibleOptions(field, filter).map((option) => [option.value, option.label]),
  );
  const excluded = sideValues(filter.values, "isNot")
    .map((value) => labels.get(value) ?? decodeFilterLiteral(value))
    .join(joiner ?? " or ");
  const isNot = excluded ? `is not ${excluded}` : "";
  if (side === "isNot") return isNot;
  const included = sideValues(filter.values, "is");
  const picked = included
    .filter((value) => value !== FILTER_NONE && value !== FILTER_ANY)
    .map((value) => labels.get(value) ?? decodeFilterLiteral(value))
    .join(joiner ?? (filter.values.includes(FILTER_ALL) ? " and " : " or "));
  const is = included.includes(FILTER_ANY)
    ? "has a value"
    : !included.includes(FILTER_NONE)
      ? picked
      : picked
        ? `${picked} or no value`
        : "no value";
  if (side === "is") return is;
  return [is, isNot].filter(Boolean).join(" · ");
}

/**
 * One side's values as a count, for when there are too many to name. No value
 * is a predicate, not a pick, so one picked value beside it is still named.
 */
function sideCount(filter: Filter | undefined, side: FilterSide) {
  const values = sideValues(filter?.values ?? [], side);
  if (side === "isNot")
    return { count: values.length, text: `${values.length} excluded` };
  const count = values.filter((value) => value !== FILTER_NONE).length;
  return {
    count,
    text: `${count} selected${count < values.length ? " or no value" : ""}`,
  };
}

/**
 * A chip's operator between its field and values: "is any of" for several
 * picked values, "contains" for text. Bounds and the Any/No value
 * predicates already read as a phrase, so they take none.
 */
function chipOperator(
  field: FilterBarField,
  filter: Filter | undefined,
  side: FilterSide,
): string {
  if (side === "isNot" || !filter) return "";
  if (field.type === "text") return "contains";
  if (field.valueType === "date" || field.valueType === "number") return "";
  const included = sideValues(filter.values, "is");
  if (included.includes(FILTER_ANY) || included.includes(FILTER_NONE))
    return "";
  if (field.type !== "multiselect" || included.length < 2) return "is";
  return filter.values.includes(FILTER_ALL) ? "is all of" : "is any of";
}

/** The type glyph a Filters panel row leads with. */
function FilterTypeGlyph({ field }: { field: FilterBarField }) {
  const type: FilterValueType = field.valueType ?? "enum";
  if (field.icon)
    return (
      <span
        aria-hidden
        className="flex size-3.5 shrink-0 items-center justify-center text-muted-foreground"
      >
        {field.icon}
      </span>
    );
  const Glyph = {
    text: TextIcon,
    enum: ChoiceIcon,
    entity: LinkIcon,
    date: CalendarIcon,
    number: NumberIcon,
    boolean: BooleanIcon,
    presence: BooleanIcon,
  }[type];
  return (
    <Glyph aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
  );
}

const MATCH_OPTIONS = [
  { value: "any", label: "Match any" },
  { value: "all", label: "Match all" },
];

const SIDE_OPTIONS = [
  { value: "is", label: "is" },
  { value: "isNot", label: "is not" },
];

/**
 * The is | is not control: which side of the filter the picker edits. Both
 * sides keep their values, so "Clothing" and "not Outerwear" combine.
 */
function SideControl({
  label,
  side,
  onSideChange,
}: {
  label: string;
  side: FilterSide;
  onSideChange: (side: FilterSide) => void;
}) {
  return (
    <Picker
      mode="segmented"
      label={`${label} is or is not`}
      options={SIDE_OPTIONS}
      value={side}
      onValueChange={(value) => {
        if (value === "is" || value === "isNot") onSideChange(value);
      }}
    />
  );
}

type BoundMode = "any" | "date" | "relative";

const MODES = [
  { value: "any", label: "Any" },
  { value: "date", label: "Date" },
  { value: "relative", label: "Relative" },
] as const satisfies readonly { value: BoundMode; label: string }[];

const DIRECTIONS = [
  { value: "past", label: "days ago" },
  { value: "future", label: "days ahead" },
];

/**
 * A relative bound's token. "Ahead" at zero is written `@today+0d`, so the
 * direction survives the URL while the count is still zero.
 */
const relativeBound = (count: number, ahead: boolean): string =>
  ahead && count === 0
    ? `${RELATIVE_DATE_TODAY}+0d`
    : relativeDateToken(ahead ? count : -count);

const modeOf = (bound: string | undefined): BoundMode =>
  bound === undefined
    ? "any"
    : relativeDateOffset(bound) === undefined
      ? "date"
      : "relative";

/**
 * One bound of a date range: none, a calendar day, or a day relative to the
 * household's today (`@today-30d`), which a saved view keeps as the token so
 * it stays current.
 */
function DateBound({
  label,
  bound,
  onChange,
}: {
  label: string;
  bound: string | undefined;
  onChange: (bound: string | undefined) => void;
}) {
  // Every mode change emits a bound of that mode, so the bound alone says
  // which mode it is — including a bound changed from outside.
  const mode = modeOf(bound);
  const days = bound === undefined ? undefined : relativeDateOffset(bound);
  const relative = days ?? 0;
  const ahead = bound?.startsWith(`${RELATIVE_DATE_TODAY}+`) ?? false;
  // The typed amount, kept while it is not a token's whole day count: past
  // the token's digits it would emit a bound that is not relative, flipping
  // the mode to Date mid-typing. A new bound (its own echo included) resets it.
  const [daysText, setDaysText] = useState(() => String(Math.abs(relative)));
  const [seenBound, setSeenBound] = useState(bound);
  if (bound !== seenBound) {
    setSeenBound(bound);
    setDaysText(String(Math.abs(relative)));
  }
  const daysHintId = useId();
  const daysInvalid =
    daysText !== "" &&
    !(/^\d+$/.test(daysText) && Number(daysText) <= RELATIVE_DATE_MAX_DAYS);
  return (
    <fieldset className="flex flex-col gap-1.5">
      <legend className="mb-1 text-xs font-medium text-muted-foreground">
        {label}
      </legend>
      <Picker
        mode="segmented"
        label={`${label} bound`}
        options={MODES}
        value={mode}
        onValueChange={(value) => {
          const next = MODES.find((option) => option.value === value)?.value;
          if (next === undefined) return;
          // Date starts on the household's today, as the Apple editor does,
          // so switching never drops the bound while a day is being picked.
          onChange(
            next === "any"
              ? undefined
              : next === "relative"
                ? relativeDateToken(0)
                : householdLocalDate(),
          );
        }}
      />
      {mode === "date" && bound !== undefined && (
        <DatePickerInput
          aria-label={`${label} date`}
          value={bound}
          onChange={(date) => {
            if (date) onChange(date);
          }}
        />
      )}
      {mode === "relative" && (
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-1.5">
            <Input
              inputMode="numeric"
              aria-label={`${label} days`}
              aria-invalid={daysInvalid || undefined}
              aria-describedby={daysHintId}
              className="w-20 tabular-nums"
              value={daysText}
              onChange={(event) => {
                const text = event.target.value.trim();
                setDaysText(text);
                if (!/^\d+$/.test(text)) return;
                const count = Number(text);
                if (count > RELATIVE_DATE_MAX_DAYS) return;
                onChange(relativeBound(count, ahead));
              }}
            />
            <Picker
              options={DIRECTIONS}
              label={`${label} direction`}
              value={ahead ? "future" : "past"}
              onValueChange={(value) =>
                onChange(relativeBound(Math.abs(relative), value === "future"))
              }
              className="flex-1"
            />
          </div>
          {daysInvalid ? (
            <p id={daysHintId} className="px-1 text-xs text-destructive">
              Enter whole days, up to {formatCount(RELATIVE_DATE_MAX_DAYS)}.
            </p>
          ) : (
            <p id={daysHintId} className="px-1 text-xs text-muted-foreground">
              {describeRelativeDate(relative)}, counted from the household's
              today
            </p>
          )}
        </div>
      )}
    </fieldset>
  );
}

/**
 * Custom bounds for a date range filter, beside its presets. The value is
 * the filter's `from..to` bounds, so a relative bound survives the URL, a
 * saved view and an edit as its token. Every edit is emitted, so the editor
 * holds no draft and follows a value changed from outside (Back/Forward).
 */
function DateRangeBounds({
  value,
  onChange,
}: {
  value: string | undefined;
  onChange: (value: string | undefined) => void;
}) {
  const bounds = value === undefined ? undefined : parseRangeBounds(value);
  const from = bounds?.from;
  const to = bounds?.to;
  const update = (nextFrom: string | undefined, nextTo: string | undefined) =>
    onChange(formatRangeBounds(nextFrom, nextTo));
  return (
    <div className="flex flex-col gap-3 border-t border-border pt-3">
      <DateBound
        label="From"
        bound={from}
        onChange={(next) => update(next, to)}
      />
      <DateBound
        label="To"
        bound={to}
        onChange={(next) => update(from, next)}
      />
    </div>
  );
}

const numberBoundError = ({ nonnegative, int }: NumberRange): string =>
  `Enter a ${int ? "whole " : ""}number${nonnegative ? " 0 or more" : ""}.`;

/** One side of a number range: typed as is, kept only once it is valid. */
function NumberBound({
  label,
  description,
  range,
  text,
  onChange,
}: {
  label: string;
  description: string | undefined;
  range: NumberRange;
  text: string;
  onChange: (text: string) => void;
}) {
  const invalid =
    text.trim() !== "" && parseNumberBound(text, range) === undefined;
  const hintId = useId();
  const hint = invalid ? numberBoundError(range) : description;
  return (
    <div className="flex flex-col gap-1">
      {/* Text, not `type="number"`: a number input reports incomplete text
          (`-`, `1e`) as empty, which would read as clearing the bound. */}
      <Input
        inputMode={range.int ? "numeric" : "decimal"}
        aria-label={label}
        aria-invalid={invalid || undefined}
        aria-describedby={hint ? hintId : undefined}
        className="tabular-nums"
        value={text}
        onChange={(event) => onChange(event.target.value)}
      />
      <p
        id={hintId}
        className={cn(
          "px-1 text-xs",
          invalid ? "text-destructive" : "text-muted-foreground",
        )}
      >
        {hint}
      </p>
    </div>
  );
}

/**
 * Custom bounds for a number range filter, beside any presets. `value` is
 * the filter's whole value, a preset key or `min..max`; an invalid side
 * (negative under `nonnegative`) shows its error and leaves the filter as it
 * was until it is fixed or emptied.
 */
function NumberRangeBounds({
  label,
  range,
  value,
  separated,
  onChange,
}: {
  label: string;
  range: NumberRange;
  /** Presets sit above, so a rule sets the bounds apart. */
  separated: boolean;
  value: string | undefined;
  onChange: (value: string | undefined) => void;
}) {
  const draftsOf = (bounds: string | undefined) => {
    const parsed = bounds === undefined ? undefined : parseRangeBounds(bounds);
    return { min: parsed?.from ?? "", max: parsed?.to ?? "" };
  };
  const [min, setMin] = useState(() => draftsOf(value).min);
  const [max, setMax] = useState(() => draftsOf(value).max);
  // Emissions the parent has not echoed yet, oldest first. An incoming
  // value among them is an echo, possibly late: it acknowledges that one and
  // every earlier one and leaves the typed text alone. Any other new value
  // (Back/Forward, a preset, Clear) replaces the drafts and the queue. An
  // unchanged value, or an invalid draft that was never emitted, changes
  // nothing.
  const [seen, setSeen] = useState(value);
  const [pending, setPending] = useState<ReadonlyArray<string | undefined>>([]);
  if (value !== seen) {
    setSeen(value);
    const echoed = pending.indexOf(value);
    if (echoed === -1) {
      const drafts = draftsOf(value);
      setPending([]);
      setMin(drafts.min);
      setMax(drafts.max);
    } else setPending(pending.slice(echoed + 1));
  }
  const update = (nextMin: string, nextMax: string) => {
    setMin(nextMin);
    setMax(nextMax);
    const parse = (text: string) =>
      text.trim() === "" ? null : parseNumberBound(text, range);
    const low = parse(nextMin);
    const high = parse(nextMax);
    if (low === undefined || high === undefined) return;
    if (low !== null && high !== null && low > high) return;
    const next = formatRangeBounds(
      low === null ? undefined : formatNumberBound(low),
      high === null ? undefined : formatNumberBound(high),
    );
    // With nothing outstanding, the current value is never echoed back, so
    // it is not queued; behind outstanding emissions its echo still comes.
    if (next !== seen || pending.length > 0)
      setPending((queue) => [...queue, next]);
    onChange(next);
  };
  const low = parseNumberBound(min, range);
  const high = parseNumberBound(max, range);
  const reversed = low !== undefined && high !== undefined && low > high;
  return (
    <div
      className={cn(
        "flex flex-col gap-2",
        separated && "border-t border-border pt-3",
      )}
    >
      <NumberBound
        label={`${label} minimum`}
        description={range.describe?.lower}
        range={range}
        text={min}
        onChange={(next) => update(next, max)}
      />
      <NumberBound
        label={`${label} maximum`}
        description={range.describe?.upper}
        range={range}
        text={max}
        onChange={(next) => update(min, next)}
      />
      {reversed && (
        <p role="alert" className="px-1 text-xs text-destructive">
          The minimum is above the maximum.
        </p>
      )}
    </div>
  );
}

/**
 * A rosterless multiselect (an external id): values typed comma-separated.
 * The input keeps what was typed (spacing, a trailing comma); the filter
 * holds the values it separates, which the URL codec writes and a reload
 * decodes back unchanged. Each side preserves the other side's values.
 */
function TypedValuesEditor({
  field,
  filter,
  side: initialSide = "is",
  setValues,
}: FieldEditorProps) {
  const [side, setSide] = useState<FilterSide>(initialSide);
  const values = sideValues(filter?.values ?? [], side);
  const key = values.join(FILTER_LIST_SEPARATOR);
  const [draft, setDraft] = useState(() => values.join(", "));
  // A change from outside (reload, Clear, a saved view) replaces the text.
  if (splitTypedList(draft).join(FILTER_LIST_SEPARATOR) !== key)
    setDraft(values.join(", "));
  const label = field.label ?? field.key;
  return (
    <>
      {field.exclude && (
        <SideControl label={label} side={side} onSideChange={setSide} />
      )}
      <Input
        ref={focusOnMount}
        value={draft}
        onChange={(event) => {
          setDraft(event.target.value);
          setValues(
            withSideValues(
              filter?.values ?? [],
              side,
              splitTypedList(event.target.value),
            ),
          );
        }}
        placeholder={field.placeholder}
        aria-label={`Filter ${label}`}
      />
      <Description size="xs">Separate values with commas.</Description>
    </>
  );
}

/** Nullable flags use the full picker so missing stays distinct from false. */
const ANY_SEGMENT = "*any";

const isTriState = (field: FilterBarField): boolean =>
  (field.valueType === "boolean" || field.valueType === "presence") &&
  field.type === "select" &&
  !(field.options ?? []).some((option) => option.value === FILTER_NONE) &&
  (field.options ?? []).filter((option) => !option.meta).length === 2;

function TriStateEditor({ field, filter, setValues, clear }: FieldEditorProps) {
  const choices = (field.options ?? [])
    .filter((option) => !option.meta)
    .map(({ value, label }) => ({ value, label }));
  const value = filter?.values[0];
  return (
    <Picker
      mode="segmented"
      label={`Filter ${labelOf(field)}`}
      options={[{ value: ANY_SEGMENT, label: "Any" }, ...choices]}
      value={
        value !== undefined && choices.some((choice) => choice.value === value)
          ? value
          : ANY_SEGMENT
      }
      onValueChange={(next) => {
        if (next === null || next === ANY_SEGMENT) clear();
        else setValues([next]);
      }}
    />
  );
}

function useFilterOptionSource(
  field: FilterBarField,
  filter: Filter | undefined,
) {
  useEffect(() => {
    field.onActivate?.(selectedValues(filter?.values ?? []));
  }, [field, filter?.values]);
  return {
    onSearchChange: field.onSearchChange,
    isLoading: field.isLoading,
    hasNextPage: field.hasNextPage,
    isFetchingNextPage: field.isFetchingNextPage,
    onLoadMore: field.onLoadMore,
    error: field.error,
    onRetry: field.onRetry,
    records: field.records,
  };
}

/**
 * A value list edited in place: the inline Picker's checklist, each pick
 * written as it is made. Any value / No value lead the roster above its
 * divider; a multi-valued field adds Match any | Match all, an excludable one
 * is | is not, a hierarchical reference its "Include sub-…" switch.
 */
function ChecklistEditor({
  field,
  filter,
  side: initialSide = "is",
  setValues,
}: FieldEditorProps) {
  const [side, setSide] = useState<FilterSide>(initialSide);
  const values = filter?.values ?? [];
  const roster = visibleOptions(field, filter);
  // Missing-value exclusion negates its predicate; Any value stays include-only.
  const isNotRoster = useMemo(
    () =>
      roster
        .filter((option) => option.value !== FILTER_ANY)
        .map((option) =>
          option.value === FILTER_NONE
            ? {
                ...option,
                label: "No value",
                detail: "Excludes matching records from the list.",
              }
            : option,
        ),
    [roster],
  );
  const label = labelOf(field);
  const optionSource = useFilterOptionSource(field, filter);
  const header =
    field.matchAll || field.subtree || field.exclude ? (
      <>
        {field.exclude && (
          <SideControl label={label} side={side} onSideChange={setSide} />
        )}
        {field.matchAll && side === "is" && (
          <Picker
            mode="segmented"
            label={`Match ${label}`}
            options={MATCH_OPTIONS}
            value={values.includes(FILTER_ALL) ? "all" : "any"}
            onValueChange={(value) => {
              if (value)
                setValues(withMode(values, FILTER_ALL, value === "all"));
            }}
          />
        )}
        {field.subtree && (
          <label className="flex items-center justify-between gap-3 px-1 text-xs">
            {field.subtree.label}
            <Switch
              checked={includesSubtree(values, field.subtree.default !== false)}
              onCheckedChange={(checked: boolean) =>
                setValues(
                  withSubtree(
                    values,
                    checked,
                    field.subtree?.default !== false,
                  ),
                )
              }
            />
          </label>
        )}
      </>
    ) : undefined;
  return (
    <Picker
      presentation="inline"
      multiple
      checklist
      label={`Filter ${label}`}
      options={side === "is" ? roster : isNotRoster}
      values={sideValues(values, side)}
      onValuesChange={(picked) =>
        setValues(withSideValues(values, side, picked))
      }
      {...optionSource}
      header={header}
      renderItem={
        field.referenceEntity || roster.some((option) => option.glyph)
          ? (item) => {
              const option = roster.find(
                (candidate) => candidate.value === item.id,
              );
              return (
                <span className="flex min-w-0 items-center justify-between gap-2">
                  {field.referenceEntity &&
                  !option?.meta &&
                  !item.presentation?.meta ? (
                    <span className="flex min-w-0 flex-1 flex-col gap-1">
                      <RecordPill
                        name={item.presentation?.rowLabel ?? item.name}
                        mark={<PickerVisual item={item} size={18} />}
                      />
                      {(item.detail || item.secondary) && (
                        <span className="text-xs text-muted-foreground">
                          {[item.detail, item.secondary]
                            .filter(Boolean)
                            .join(" · ")}
                        </span>
                      )}
                    </span>
                  ) : option?.glyph ? (
                    <EnumPill
                      optionRole={option.role}
                      stage={option.stage}
                      value={option.value}
                      glyph={option.glyph}
                      color={option.color}
                      className="text-pill h-4.5"
                    >
                      {option.label}
                    </EnumPill>
                  ) : (
                    <span>{item.name}</span>
                  )}
                  {option?.hint && (
                    <span className="text-pill font-mono text-muted-foreground tabular-nums">
                      {option.hint}
                    </span>
                  )}
                </span>
              );
            }
          : undefined
      }
    />
  );
}

/** "In this list: 3 to 48", from the range facet under the other filters. */
function BoundsHint({ field }: { field: FilterBarField }) {
  const { min, max } = field.bounds ?? { min: null, max: null };
  if (min === null && max === null) return null;
  return (
    <p className="px-1 text-xs text-muted-foreground tabular-nums">
      In this list: {min ?? "…"} to {max ?? "…"}
    </p>
  );
}

/** One value (a preset, a single reference) picked from the inline list. */
function SingleValueEditor({
  field,
  filter,
  setValues,
  clear,
}: FieldEditorProps) {
  const value = filter?.values[0];
  const isBounds =
    (field.dateRange === true || field.numberRange !== undefined) &&
    value !== undefined &&
    parseRangeBounds(value) !== undefined;
  const optionSource = useFilterOptionSource(field, filter);
  return (
    <Picker
      presentation="inline"
      options={visibleOptions(field, filter)}
      value={isBounds ? null : (value ?? null)}
      onValueChange={(next) => (next === null ? clear() : setValues([next]))}
      label={`Filter ${labelOf(field)}`}
      {...optionSource}
    />
  );
}

interface FieldEditorProps {
  field: FilterBarField;
  filter: Filter | undefined;
  /** The side a chip opens on; a checklist can switch it. */
  side?: FilterSide;
  setValues: (values: string[]) => void;
  clear: () => void;
}

/** The editor for one field, shaped by what its values are; every edit applies. */
function FieldValueEditor(props: FieldEditorProps) {
  const { field, filter, setValues } = props;
  if (field.type === "text") {
    return (
      <Input
        ref={focusOnMount}
        value={filter?.values[0] ?? ""}
        onChange={(event) => setValues([event.target.value])}
        placeholder={field.placeholder}
        type={field.inputType ?? "text"}
        min={field.min}
        max={field.max}
        aria-label={`Filter ${labelOf(field)}`}
        className="h-7 text-base md:text-xs"
      />
    );
  }
  if (field.type === "multiselect" && field.freeText)
    return <TypedValuesEditor {...props} />;
  if (field.type === "multiselect") return <ChecklistEditor {...props} />;
  if (isTriState(field)) return <TriStateEditor {...props} />;
  const value = filter?.values[0];
  const hasPresets = visibleOptions(field, filter).length > 0;
  const setBound = (next: string | undefined) =>
    setValues(next === undefined ? [] : [next]);
  if (field.numberRange || field.dateRange)
    return (
      <>
        {hasPresets && <SingleValueEditor {...props} />}
        {field.numberRange ? (
          <NumberRangeBounds
            label={labelOf(field)}
            range={field.numberRange}
            value={value}
            separated={hasPresets}
            onChange={setBound}
          />
        ) : (
          <DateRangeBounds value={value} onChange={setBound} />
        )}
        <BoundsHint field={field} />
      </>
    );
  return <SingleValueEditor {...props} />;
}

function FilterFieldEditor(props: FieldEditorProps) {
  if (props.field.unsupportedReason)
    return (
      <p className="text-xs text-muted-foreground">
        {props.field.unsupportedReason}
      </p>
    );
  return (
    <div className="flex flex-col gap-2">
      <FieldValueEditor {...props} />
      {props.field.description && (
        <p className="px-1 text-xs text-muted-foreground">
          {props.field.description}
        </p>
      )}
    </div>
  );
}

/** What the list shows under the current filters, for the panel footer and strip. */
export interface FilterResultCount {
  /** Rows matching every filter. */
  matching?: number;
  /** Rows with no filter applied. */
  total?: number;
  /** The plural noun the counts name ("accounts"). */
  noun?: string;
}

const resultLine = ({ matching, total, noun }: FilterResultCount) =>
  matching === undefined
    ? null
    : total === undefined || total === matching
      ? `${formatCount(matching)}${noun ? ` ${noun}` : ""}`
      : `${formatCount(matching)} of ${formatCount(total)}${noun ? ` ${noun}` : ""}`;

/**
 * Partition roster fields into active, first-appearance named groups, and
 * unavailable sections (FiltersPanel mounts focusedField in its own view).
 */
function panelSections(
  fields: readonly FilterBarField[],
  filtersByField: ReadonlyMap<string, Filter>,
) {
  const active: FilterBarField[] = [];
  const unavailable: FilterBarField[] = [];
  const groups = new Map<string, FilterBarField[]>();
  for (const field of fields) {
    if (isFieldActive(filtersByField.get(field.key))) {
      active.push(field);
      continue;
    }
    if (field.unsupportedReason) {
      unavailable.push(field);
      continue;
    }
    const group = field.group ?? "Other";
    groups.set(group, [...(groups.get(group) ?? []), field]);
  }
  return { active, groups: [...groups], unavailable };
}

function PanelSection({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col border-t border-hairline-soft py-1 first:border-t-0">
      <h3 className="text-pill px-2 pt-1 pb-1.5 font-medium text-muted-foreground">
        {title}
      </h3>
      {children}
    </section>
  );
}

/** Readable types remain visible beside active values as well as empty fields. */
function filterTypeLabel(field: FilterBarField): string {
  if (field.dateRange) return "date range";
  if (field.numberRange) return "number range";
  if (field.valueType === "boolean" || field.valueType === "presence")
    return (field.options ?? []).some((option) => option.value === FILTER_NONE)
      ? "yes / no / missing"
      : "yes / no";
  if (field.presentation) return listFieldTypeLabel(field.presentation);
  if (field.referenceEntity) return "record";
  const valueType = field.valueType ?? "enum";
  return {
    entity: "record",
    enum: "choice",
    date: "date",
    number: "number",
    text: "text",
  }[valueType];
}

/** Describe only controls that the shared value editor actually renders. */
function filterOperationsLabel(field: FilterBarField): string {
  if (field.type === "text") return "Contains text";
  if (field.type === "multiselect") {
    const operations = [field.exclude ? "Is / is not" : "Is"];
    if (field.matchAll && !field.freeText)
      operations.push("match any / match all");
    if (field.subtree && !field.freeText) operations.push(field.subtree.label);
    if (field.freeText) operations.push("comma-separated values");
    return operations.join(" · ");
  }
  if (isTriState(field))
    return [
      "Any",
      ...(field.options ?? [])
        .filter((option) => !option.meta)
        .map((option) => option.label),
    ].join(" / ");
  if (field.numberRange) return "Minimum / maximum · either bound is optional";
  if (field.dateRange) return "From / to · fixed or relative dates";
  return "Choose one value";
}

function FilterMark({
  field,
  filter,
  side = "is",
}: {
  field: FilterBarField;
  filter?: Filter;
  side?: FilterSide;
}) {
  const picked = sideValues(filter?.values ?? [], side);
  const option = field.options?.find(
    (candidate) => picked.includes(candidate.value) && !candidate.meta,
  );
  if (option?.color)
    return (
      <span
        aria-hidden
        className="size-2 shrink-0 rounded-full"
        style={{ backgroundColor: option.color }}
      />
    );
  if (option && (option.thumb || option.icon || option.glyph))
    return <PickerVisual item={pickerOptionItem(option)} size={16} />;
  return (
    <span className="flex size-3 shrink-0 items-center justify-center text-muted-foreground [&_svg]:size-3">
      <FilterTypeGlyph field={field} />
    </span>
  );
}

function PanelRow({
  field,
  filter,
  onToggle,
  children,
}: {
  field: FilterBarField;
  filter: Filter | undefined;
  onToggle: () => void;
  children: ReactNode;
}) {
  const label = labelOf(field);
  const summary = filterSummary(field, filter);
  const multiple = field.type === "multiselect" ? filter : undefined;
  const sides = [sideCount(multiple, "is"), sideCount(multiple, "isNot")];
  const compact =
    sides.reduce((total, { count }) => total + count, 0) > 1
      ? sides
          .filter(({ count }) => count > 0)
          .map(({ text }) => text)
          .join(" · ")
      : summary;
  const triState = isTriState(field);
  if (field.unsupportedReason)
    return (
      <div className="px-2 py-1 text-sm text-muted-foreground">
        <span>{label}</span>
        <p className="text-xs">{field.unsupportedReason}</p>
      </div>
    );
  return (
    <div className="flex min-h-6.5 items-center gap-2 rounded-control px-2 hover:bg-muted max-sm:min-h-11">
      <span className="flex size-4.5 shrink-0 items-center justify-center rounded-chip bg-muted text-muted-foreground [&_svg]:size-3">
        <FilterTypeGlyph field={field} />
      </span>
      {triState ? (
        <span className="flex min-h-6.5 min-w-0 flex-1 items-center gap-2 text-left text-sm max-sm:min-h-11">
          <span className={cn("min-w-0 truncate", summary && "font-medium")}>
            {label}
          </span>
          {!summary && filterTypeLabel(field) !== "choice" && (
            <span className="shrink-0 text-xs text-muted-foreground">
              {filterTypeLabel(field)}
            </span>
          )}
        </span>
      ) : (
        <button
          type="button"
          aria-label={summary ? `${label}: ${summary}` : label}
          title={summary ? `${label}: ${summary}` : label}
          className="flex min-h-6.5 min-w-0 flex-1 items-center gap-2 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring max-sm:min-h-11"
          onClick={onToggle}
        >
          <span className={cn("min-w-0 truncate", summary && "font-medium")}>
            {label}
          </span>
          {!summary && filterTypeLabel(field) !== "choice" && (
            <span className="shrink-0 text-xs text-muted-foreground">
              {filterTypeLabel(field)}
            </span>
          )}
          {summary && (
            <span className="ml-auto flex min-w-0 items-center gap-1 font-medium">
              <FilterMark field={field} filter={filter} />
              <span className="truncate">{compact}</span>
            </span>
          )}
        </button>
      )}
      {triState && <div className="ml-auto">{children}</div>}
    </div>
  );
}

/**
 * The Filters panel: every declared filter, searchable, the active ones
 * first and the rest grouped by their edit section. Booleans edit in the
 * roster; other fields open a dedicated editor. Edits apply immediately.
 */
export function FiltersPanel({
  filters,
  fields,
  onChange,
  searchKey,
  initialKey = null,
  initialSide = "is",
  onEditorChange,
  resultCount,
}: FilterEditsArgs & {
  /** A field whose editor starts open (a header's Filter). */
  initialKey?: string | null;
  initialSide?: FilterSide;
  /** Which editor is open, so its owner can load that field's facets. */
  onEditorChange?: (key: string | null) => void;
  resultCount?: FilterResultCount;
}) {
  const [query, setQuery] = useState("");
  const { filtersByField, chipFields, setValues, clear, activeCount } =
    useFilterEdits({
      filters,
      fields,
      onChange,
      searchKey,
    });
  const [openKey, setOpenKey] = useState(initialKey);
  const findFilterInputRef = useRef<HTMLInputElement | null>(null);
  const backButtonRef = useRef<HTMLButtonElement | null>(null);
  const editorSectionRef = useRef<HTMLElement | null>(null);
  const prevOpenKeyRef = useRef<string | null>(initialKey);

  useEffect(() => {
    onEditorChange?.(openKey);
    return () => onEditorChange?.(null);
  }, [onEditorChange, openKey]);

  // Keep focus predictable when drilling into or back out of a field editor.
  useEffect(() => {
    const previous = prevOpenKeyRef.current;
    prevOpenKeyRef.current = openKey;
    if (previous === openKey) return;
    if (openKey !== null) {
      const section = editorSectionRef.current;
      if (section && !section.contains(document.activeElement)) {
        backButtonRef.current?.focus();
      }
      return;
    }
    findFilterInputRef.current?.focus();
  }, [openKey]);

  const bindFindFilterInput = useCallback(
    (node: HTMLInputElement | null) => {
      findFilterInputRef.current = node;
      if (initialKey === null) focusOnMount(node);
    },
    [initialKey],
  );

  const needle = query.trim().toLocaleLowerCase();
  const matches = chipFields.filter((field) =>
    labelOf(field).toLocaleLowerCase().includes(needle),
  );
  const { active, groups, unavailable } = panelSections(
    matches,
    filtersByField,
  );
  const editor = (field: FilterBarField) => (
    <FilterFieldEditor
      key={field.key}
      field={field}
      filter={filtersByField.get(field.key)}
      side={field.key === initialKey ? initialSide : "is"}
      setValues={(values) => setValues(field, values)}
      clear={() => clear(field)}
    />
  );
  const row = (field: FilterBarField) => (
    <PanelRow
      key={field.key}
      field={field}
      filter={filtersByField.get(field.key)}
      onToggle={() => setOpenKey(field.key)}
    >
      {isTriState(field) && editor(field)}
    </PanelRow>
  );
  const focusedField = chipFields.find((field) => field.key === openKey);
  const chipFieldKeys = useMemo(
    () => new Set(chipFields.map((field) => field.key)),
    [chipFields],
  );
  const counted = resultCount ? resultLine(resultCount) : null;
  return (
    <div className="flex max-h-[min(36rem,var(--available-height,36rem))] min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-hairline-soft px-3 pt-2.5 pb-2">
        <h2 className="shrink-0 text-sm font-semibold">Filters</h2>
        <div className="relative flex min-w-0 flex-1 items-center">
          <SearchIcon
            aria-hidden
            className="pointer-events-none absolute left-2 size-3.5 text-muted-foreground"
          />
          <Input
            ref={bindFindFilterInput}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setOpenKey(null);
            }}
            placeholder="Find a filter"
            aria-label="Find a filter"
            className="h-6 pl-7 text-base md:text-xs"
          />
        </div>
        {activeCount > 0 && (
          <button
            type="button"
            className="inline-flex min-h-6 shrink-0 items-center rounded-control px-1.5 text-xs font-medium text-link outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring max-sm:min-h-11"
            onClick={() =>
              onChange(
                filters.filter((filter) => !chipFieldKeys.has(filter.field)),
              )
            }
          >
            Clear all
          </button>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-1 py-0.5">
        {focusedField ? (
          <section
            ref={editorSectionRef}
            aria-label={`Filter ${labelOf(focusedField)}`}
            className="px-2 py-2"
          >
            <button
              ref={backButtonRef}
              type="button"
              className="mb-2 inline-flex min-h-6 items-center gap-1 rounded-control px-1.5 text-xs text-muted-foreground outline-none hover:bg-fill-1 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring max-sm:min-h-11"
              onClick={() => setOpenKey(null)}
            >
              <BackIcon aria-hidden className="size-3" />
              All filters
            </button>
            <div className="mb-3 flex items-center justify-between gap-2">
              <h3 className="flex min-w-0 flex-wrap items-center gap-2 text-sm font-semibold">
                <FilterTypeGlyph field={focusedField} />
                {labelOf(focusedField)}
                <span className="text-xs font-normal text-muted-foreground">
                  {filterTypeLabel(focusedField)}
                </span>
              </h3>
              {isFieldActive(filtersByField.get(focusedField.key)) && (
                <button
                  type="button"
                  className="inline-flex min-h-6 shrink-0 items-center rounded-control px-1.5 text-xs font-medium text-link outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring max-sm:min-h-11"
                  onClick={() => clear(focusedField)}
                >
                  Clear
                </button>
              )}
            </div>
            {!focusedField.unsupportedReason && (
              <p className="mb-2 text-xs text-muted-foreground">
                {filterOperationsLabel(focusedField)}
              </p>
            )}
            {editor(focusedField)}
          </section>
        ) : (
          <>
            {active.length > 0 && (
              <PanelSection title={`Active · ${active.length}`}>
                {active.map(row)}
              </PanelSection>
            )}
            {groups.map(([group, members]) => (
              <PanelSection key={group} title={group}>
                {members.map(row)}
              </PanelSection>
            ))}
            {unavailable.length > 0 &&
              (needle ? (
                <PanelSection title="Unavailable in this view">
                  {unavailable.map(row)}
                </PanelSection>
              ) : (
                <Disclosure
                  className="border-t border-hairline-soft px-2 py-2"
                  summary="Unavailable in this view"
                  meta={unavailable.length}
                >
                  {unavailable.map(row)}
                </Disclosure>
              ))}
            {matches.length === 0 && (
              <p className="px-2 py-3 text-xs text-muted-foreground">
                No filter matches “{query.trim()}”.
              </p>
            )}
          </>
        )}
      </div>
      <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
        <span className="tabular-nums" aria-live="polite">
          <strong className="font-semibold text-foreground">
            {activeCount === 1 ? "1 filter" : `${activeCount} filters`}
          </strong>
          {counted ? ` · ${counted}` : ""}
        </span>
      </div>
    </div>
  );
}

/**
 * One active filter: segmented `[Field | is / is not | values ▾ | ×]`.
 * Clicking the operator segment on excludable multiselects flips `is` ↔ `is not`
 * instantaneously; clicking the values segment opens that field's editor.
 */
function FilterChip({
  field,
  filter,
  side,
  open,
  armed = false,
  onOpenChange,
  setValues,
  clear,
  editor,
}: {
  editor: ReactNode;
  field: FilterBarField;
  /** Absent while its open editor has emptied it; the chip stays until closed. */
  filter: Filter | undefined;
  side: FilterSide;
  open: boolean;
  armed?: boolean;
  onOpenChange: (open: boolean) => void;
  setValues: (values: string[]) => void;
  clear: () => void;
}) {
  const label = labelOf(field);
  const summary = filterSummary(field, filter, side);
  const { count, text } = sideCount(filter, side);
  const rawValues =
    field.type === "multiselect" && count > 1
      ? text
      : filterSummary(field, filter, side, ", ");
  // The operator segment already prints "is not", so keep the value text clean.
  const valueText =
    side === "isNot" && rawValues.startsWith("is not ")
      ? rawValues.slice("is not ".length)
      : rawValues;
  const operator = chipOperator(field, filter, side);
  const operatorText = side === "isNot" ? "is not" : operator;
  const canFlipSide =
    field.exclude === true &&
    field.type === "multiselect" &&
    (side === "isNot" ||
      sideValues(filter?.values ?? [], "is").some(
        (value) => value !== FILTER_ANY,
      ));
  const name = summary ? `${label}: ${summary}` : label;
  const clearSide = () => {
    const rest = withSideValues(filter?.values ?? [], side, []);
    if (field.type === "multiselect" && activeSides(rest).length)
      setValues(rest);
    else clear();
  };
  return (
    <span
      className={cn(
        "inline-flex min-h-6 max-w-80 min-w-0 shrink-0 items-stretch overflow-hidden rounded-chip border border-border bg-sheet text-xs max-sm:min-h-8 pointer-coarse:min-h-11",
        armed && "ring-2 ring-ring",
      )}
    >
      <span className="inline-flex shrink-0 items-center gap-1 bg-fill-1 px-1.5 text-muted-foreground">
        <FilterMark field={field} filter={filter} side={side} />
        <span className="font-medium text-foreground">{label}</span>
      </span>
      {canFlipSide ? (
        <button
          type="button"
          data-chip-op={`${field.key}:${side}`}
          title="Click to switch is / is not"
          aria-label={`Switch ${label} operator (${side === "isNot" ? "is not" : "is"})`}
          onClick={(event) => {
            const nextSide: FilterSide = side === "is" ? "isNot" : "is";
            const container = event.currentTarget.closest(
              "[data-active-filter-strip]",
            );
            const targetOp = `${field.key}:${nextSide}`;
            setValues(flipFilterSide(filter?.values ?? [], side));
            requestAnimationFrame(() => {
              if (!container) return;
              for (const button of container.querySelectorAll<HTMLButtonElement>(
                "[data-chip-op]",
              )) {
                if (button.dataset.chipOp === targetOp) {
                  button.focus();
                  break;
                }
              }
            });
          }}
          className={cn(
            "inline-flex shrink-0 items-center border-l border-hairline-soft px-1.5 font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset active:bg-fill-2",
            side === "isNot"
              ? "bg-destructive-surface text-destructive hover:bg-destructive/15"
              : "text-muted-foreground hover:bg-fill-1 hover:text-foreground",
          )}
        >
          {operatorText || "is"}
        </button>
      ) : operatorText ? (
        <span
          className={cn(
            "inline-flex shrink-0 items-center border-l border-hairline-soft px-1.5",
            side === "isNot"
              ? "bg-destructive-surface font-medium text-destructive"
              : "text-muted-foreground",
          )}
        >
          {operatorText}
        </span>
      ) : null}
      <Popover open={open} onOpenChange={onOpenChange}>
        <PopoverTrigger
          render={
            <button
              type="button"
              aria-label={name}
              title={field.unsupportedReason ?? name}
              className="flex min-w-0 items-center gap-1 rounded-(--radius-inner-chip) border-l border-hairline-soft px-1.5 text-foreground outline-none hover:bg-fill-1 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset active:bg-fill-2"
            />
          }
        >
          <span className="min-w-0 truncate font-medium">{valueText}</span>
          <ChevronDownIcon
            aria-hidden
            className="size-3 shrink-0 text-muted-foreground"
          />
        </PopoverTrigger>
        <PopoverContent align="start" className={FILTER_POPOVER_CLASS}>
          {editor}
        </PopoverContent>
      </Popover>
      <RemoveButton
        type="button"
        mobileSize="compact"
        aria-label={`Clear ${label} filter`}
        className="flex h-auto min-w-6 shrink-0 items-center justify-center rounded-none rounded-r-(--radius-inner-chip) border-l border-hairline-soft px-1 text-muted-foreground outline-none hover:bg-fill-1 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset active:bg-fill-2 pointer-coarse:min-w-9"
        onClick={clearSide}
      />
    </span>
  );
}

/**
 * The active-filter strip directly above the records: one segmented chip per
 * active filter, "+ Filter" into the panel, and the filtered total.
 */
export function ActiveFilterChips({
  filters,
  fields,
  panelFields,
  onChange,
  searchKey,
  resultCount,
  onEditorChange,
  className,
  armedChipKey,
  excludeSides,
  hideAddButton = false,
  hideResultCount = false,
}: FilterEditsArgs & {
  /** Roster shown inside FiltersPanel popovers opened from chips or + Filter. */
  panelFields?: FilterBarField[];
  resultCount?: FilterResultCount;
  onEditorChange?: (key: string | null) => void;
  className?: string;
  /** Chip key (`"${field.key}:${side}"`) highlighted by first Backspace press. */
  armedChipKey?: string | null;
  /** Per-side keys (`"${field.key}:${side}"`) rendered elsewhere (e.g. Omnibar scope token or toggle shelf). */
  excludeSides?: ReadonlySet<string>;
  hideAddButton?: boolean;
  hideResultCount?: boolean;
}) {
  const [openChip, setOpenChip] = useState<{
    field: string;
    side: FilterSide;
  } | null>(null);
  const { filtersByField, chipFields, setValues, clear, activeCount } =
    useFilterEdits({
      filters,
      fields,
      onChange,
      searchKey,
    });
  const basePanelFields = panelFields ?? fields;
  // Keep an open chip mounted while its editor has no selected values.
  const shownChips = chipFields.flatMap((field) => {
    const filter = filtersByField.get(field.key);
    const sides = activeSides(filter?.values);
    if (field.key === openChip?.field && !sides.includes(openChip.side)) {
      sides.push(openChip.side);
    }
    return sides
      .filter((side) => !excludeSides?.has(`${field.key}:${side}`))
      .map((side) => ({ field, filter, side }));
  });
  const counted =
    !hideResultCount && activeCount > 0 && resultCount
      ? resultLine(resultCount)
      : null;
  if (shownChips.length === 0) return null;
  return (
    <div
      data-active-filter-strip=""
      className={cn(
        "flex min-w-0 flex-1 flex-wrap items-center gap-1.5",
        className,
      )}
    >
      {shownChips.map(({ field, filter, side }) => {
        const chipKey = `${field.key}:${side}`;
        const open = field.key === openChip?.field && openChip.side === side;
        const editorFields = basePanelFields.some(
          (candidate) => candidate.key === field.key,
        )
          ? basePanelFields
          : [field, ...basePanelFields];
        return (
          <FilterChip
            key={chipKey}
            editor={
              <FiltersPanel
                filters={filters}
                fields={editorFields}
                onChange={onChange}
                searchKey={searchKey}
                initialKey={field.key}
                initialSide={side}
                onEditorChange={onEditorChange}
                resultCount={resultCount}
              />
            }
            field={field}
            filter={filter}
            side={side}
            open={open}
            armed={armedChipKey === chipKey}
            onOpenChange={(next) =>
              setOpenChip((current) =>
                next
                  ? { field: field.key, side }
                  : current?.field === field.key && current.side === side
                    ? null
                    : current,
              )
            }
            setValues={(values) => setValues(field, values)}
            clear={() => {
              clear(field);
              setOpenChip(null);
            }}
          />
        );
      })}
      {!hideAddButton && (
        <Popover>
          <PopoverTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label="Add filter"
                className="min-h-6 shrink-0 rounded-chip border border-dashed border-border px-2 text-xs text-muted-foreground max-sm:min-h-8 pointer-coarse:min-h-11"
              />
            }
          >
            <AddIcon className="size-3" />
            Filter
          </PopoverTrigger>
          <PopoverContent align="start" className={FILTER_POPOVER_CLASS}>
            <FiltersPanel
              filters={filters}
              fields={basePanelFields}
              onChange={onChange}
              searchKey={searchKey}
              onEditorChange={onEditorChange}
              resultCount={resultCount}
            />
          </PopoverContent>
        </Popover>
      )}
      {counted ? (
        <span className="ml-auto text-xs text-muted-foreground tabular-nums">
          {counted}
        </span>
      ) : null}
    </div>
  );
}

/**
 * Leading scope token inside the Omnibar for a `shelf: "index"` field
 * (e.g. `[Type | All types 439 ▾]` or `[Type | Purchases ▾ | ×]`).
 */
function OmnibarScopeToken({
  field,
  filter,
  shelfOpen,
  armed,
  showHotkey,
  onToggleShelf,
  onClear,
}: {
  field: FilterBarField;
  filter: Filter | undefined;
  shelfOpen: boolean;
  armed: boolean;
  showHotkey: boolean;
  onToggleShelf: () => void;
  onClear: () => void;
}) {
  const scopeLabel = field.omnibarScopeLabel ?? labelOf(field);
  const included = sideValues(filter?.values ?? [], "is");
  const active = included.length > 0;
  const summary = active
    ? filterSummary(field, filter, "is", ", ")
    : (field.allOption?.label ?? `All ${labelOf(field).toLowerCase()}`);
  const count = active ? undefined : field.allOption?.count;

  return (
    <span
      className={cn(
        "inline-flex min-h-6 max-w-64 min-w-0 shrink-0 items-stretch overflow-hidden rounded-chip border text-xs max-sm:min-h-8 pointer-coarse:min-h-11",
        active ? "border-primary bg-sheet" : "border-border bg-sheet",
        armed && "ring-2 ring-ring",
      )}
    >
      <button
        type="button"
        aria-expanded={shelfOpen}
        aria-label={`${scopeLabel}: ${summary}`}
        onClick={onToggleShelf}
        className="flex min-w-0 items-center gap-1 rounded-l-(--radius-inner-chip) px-1.5 text-foreground outline-none hover:bg-fill-1 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset active:bg-fill-2"
      >
        <span className="shrink-0 text-muted-foreground">{scopeLabel}</span>
        <span className="truncate border-l border-hairline-soft pl-1.5 font-medium text-foreground-strong">
          {summary}
        </span>
        {count ? (
          <span className="shrink-0 font-mono text-2xs text-muted-foreground tabular-nums">
            {count}
          </span>
        ) : null}
        {shelfOpen ? (
          <ChevronUpIcon
            aria-hidden
            className="size-3 shrink-0 text-muted-foreground"
          />
        ) : (
          <ChevronDownIcon
            aria-hidden
            className="size-3 shrink-0 text-muted-foreground"
          />
        )}
        {showHotkey ? (
          <Kbd aria-hidden className="max-sm:hidden">
            G
          </Kbd>
        ) : null}
      </button>
      {active ? (
        <RemoveButton
          type="button"
          mobileSize="compact"
          aria-label={`Clear ${scopeLabel} filter`}
          className="flex h-auto min-w-6 shrink-0 items-center justify-center rounded-none rounded-r-(--radius-inner-chip) border-l border-hairline-soft px-1 text-muted-foreground outline-none hover:bg-fill-1 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset active:bg-fill-2 pointer-coarse:min-w-9"
          onClick={onClear}
        />
      ) : null}
    </span>
  );
}

function FilterBarSearchInput({
  inputRef,
  field,
  placeholder,
  value,
  committedValue,
  submitMode,
  hotkeys,
  removableChips,
  armedChipKey,
  effectiveArmedKey,
  panelOpen,
  shelfOpen,
  shelfPinned,
  hasCollapsibleShelf,
  onClearArmedChip,
  onArmChip,
  onChangeText,
  onSubmit,
  onClear,
  onClosePanel,
  onCloseShelf,
}: {
  inputRef: RefObject<HTMLInputElement | null>;
  field: FilterBarField;
  placeholder?: string;
  value: string;
  committedValue: string;
  submitMode: "live" | "submit";
  hotkeys: boolean;
  removableChips: readonly { key: string; clear: () => void }[];
  armedChipKey: string | null;
  effectiveArmedKey: string | null;
  panelOpen: boolean;
  shelfOpen: boolean;
  shelfPinned: boolean;
  hasCollapsibleShelf: boolean;
  onClearArmedChip: () => void;
  onArmChip: (key: string) => void;
  onChangeText: (next: string) => void;
  onSubmit: () => void;
  onClear: () => void;
  onClosePanel: () => void;
  onCloseShelf: () => void;
}) {
  return (
    <div className="flex min-w-28 flex-1 items-center gap-1">
      <input
        ref={inputRef}
        type="text"
        enterKeyHint="search"
        value={value}
        placeholder={
          placeholder ??
          field.placeholder ??
          `Search ${field.label ?? "records"}`
        }
        aria-label={placeholder ?? `Search ${field.label ?? "records"}`}
        aria-keyshortcuts={hotkeys ? "/" : undefined}
        onBlur={() => {
          if (armedChipKey !== null) onClearArmedChip();
        }}
        onPointerDown={() => {
          if (armedChipKey !== null) onClearArmedChip();
        }}
        onChange={(event) => {
          if (armedChipKey !== null) onClearArmedChip();
          onChangeText(event.target.value);
        }}
        onKeyDown={(event) => {
          if (
            event.key === "Backspace" &&
            value === "" &&
            (event.currentTarget.selectionStart ?? 0) === 0 &&
            (event.currentTarget.selectionEnd ?? 0) === 0 &&
            removableChips.length > 0
          ) {
            const last = removableChips[removableChips.length - 1];
            if (!last) return;
            event.preventDefault();
            if (effectiveArmedKey === last.key) {
              last.clear();
              onClearArmedChip();
            } else {
              onArmChip(last.key);
            }
            return;
          }
          if (event.key === "Enter" && submitMode === "submit") {
            event.preventDefault();
            onSubmit();
            return;
          }
          if (event.key === "Escape") {
            if (effectiveArmedKey !== null) {
              event.preventDefault();
              onClearArmedChip();
              return;
            }
            if (panelOpen) {
              event.preventDefault();
              onClosePanel();
              return;
            }
            if (shelfOpen && !shelfPinned && hasCollapsibleShelf) {
              event.preventDefault();
              onCloseShelf();
              return;
            }
            if (value || committedValue) {
              event.preventDefault();
              onClear();
              return;
            }
            event.currentTarget.blur();
          }
        }}
        className="min-w-28 flex-1 bg-transparent text-base text-foreground outline-none placeholder:text-muted-foreground md:text-sm"
      />
      {submitMode === "submit" && value.trim() !== committedValue.trim() ? (
        <Button
          type="button"
          size="xs"
          mobileSize="compact"
          variant="secondary"
          className="pointer-coarse:min-h-11"
          onClick={onSubmit}
        >
          Search
        </Button>
      ) : null}
      {value ? (
        <RemoveButton
          type="button"
          size="icon-xs"
          mobileSize="compact"
          aria-label="Clear search"
          className="shrink-0 text-muted-foreground hover:text-foreground pointer-coarse:min-h-11 pointer-coarse:min-w-11"
          onClick={onClear}
        />
      ) : hotkeys ? (
        <Kbd aria-hidden className="shrink-0 max-sm:hidden">
          /
        </Kbd>
      ) : null}
    </div>
  );
}

/**
 * Unified Query Omnibar + Pinnable Facet Shelf: search, inline segmented chips,
 * `Filter` popover, optional leading/trailing slots, and pinnable facet shelves
 * (`index`, `swatches`, `toggles`).
 */
export function FilterBar({
  filters,
  fields,
  onChange,
  className,
  searchKey,
  searchPlaceholder,
  chipsTarget,
  resultCount,
  onEditorChange,
  editRequest,
  leadingSlot,
  trailingSlot,
  searchSubmitMode = "live",
  defaultShelfOpen,
  shelfCollapsible,
  shelfPinned: controlledShelfPinned,
  onShelfPinnedChange,
  hotkeys = true,
  onClearAll,
  searchRoleLabel,
}: FilterEditsArgs & {
  className?: string;
  /**
   * Open the panel on one field's editor (a column header's Filter…). A new
   * object reopens even when the key repeats.
   */
  editRequest?: { key: string } | null;
  searchPlaceholder?: string;
  /** The strip above the records; `null` while it mounts, omitted for inline chips. */
  chipsTarget?: HTMLElement | null;
  resultCount?: FilterResultCount;
  /** Which editor is open, so the owner can load its facets. */
  onEditorChange?: (key: string | null) => void;
  /** Optional content rendered before the query bar (e.g. a view switcher). */
  leadingSlot?: ReactNode;
  /** Optional content rendered after the query bar (e.g. saved views or order scope). */
  trailingSlot?: ReactNode;
  /** `"live"` writes on every keystroke; `"submit"` commits on Enter or Submit button. */
  searchSubmitMode?: "live" | "submit";
  /** Initial expanded state for collapsible facet shelves. */
  defaultShelfOpen?: boolean;
  /** Whether the facet shelf exposes a collapse/expand toggle. */
  shelfCollapsible?: boolean;
  /** Controlled pin state for `"index"` facet shelves. */
  shelfPinned?: boolean;
  onShelfPinnedChange?: (pinned: boolean) => void;
  /** Enable scoped keyboard shortcuts (`/`, `f`, `g`, `Shift+F`, `Alt+Shift+F`). */
  hotkeys?: boolean;
  /** Optional override invoked by Clear all / `Alt+Shift+F`. */
  onClearAll?: () => void;
  /** Optional accessible landmark label for `role="search"` on the Omnibar wrapper. */
  searchRoleLabel?: string;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [panel, setPanel] = useState<{ key?: string; revision: number } | null>(
    null,
  );
  const [armedChipKey, setArmedChipKey] = useState<string | null>(null);
  const [localShelfPinned, setLocalShelfPinned] = useState(false);

  const shelfPinned = controlledShelfPinned ?? localShelfPinned;
  const setShelfPinned = useCallback(
    (next: boolean) => {
      if (controlledShelfPinned === undefined) setLocalShelfPinned(next);
      onShelfPinnedChange?.(next);
    },
    [controlledShelfPinned, onShelfPinnedChange],
  );

  useEffect(() => {
    if (editRequest)
      setPanel((previous) => ({
        key: editRequest.key,
        revision: (previous?.revision ?? 0) + 1,
      }));
  }, [editRequest]);

  const {
    filtersByField,
    searchField,
    chipFields,
    setValues,
    clear,
    searchValue,
    activeCount,
  } = useFilterEdits({ filters, fields, onChange, searchKey });

  const indexFields = useMemo(
    () => chipFields.filter((field) => field.shelf === "index"),
    [chipFields],
  );
  const swatchFields = useMemo(
    () => chipFields.filter((field) => field.shelf === "swatches"),
    [chipFields],
  );
  const toggleFields = useMemo(
    () => chipFields.filter((field) => field.shelf === "toggles"),
    [chipFields],
  );
  const panelFields = useMemo(
    () =>
      chipFields.filter(
        (field) =>
          !field.shelf || (field.shelf === "index" && Boolean(field.exclude)),
      ),
    [chipFields],
  );

  const hasOmnibar = Boolean(searchField) || indexFields.length > 0;
  const inlineToggleFields = hasOmnibar ? [] : toggleFields;
  const belowShelfFields = useMemo(
    () =>
      hasOmnibar
        ? [...indexFields, ...swatchFields, ...toggleFields]
        : [...indexFields, ...swatchFields],
    [hasOmnibar, indexFields, swatchFields, toggleFields],
  );
  const hasCollapsibleShelf =
    indexFields.length > 0 ||
    swatchFields.length > 0 ||
    (belowShelfFields.length > 0 && shelfCollapsible === true);
  const showOuterShelfToggle =
    hasCollapsibleShelf &&
    !(indexFields.length > 0 && swatchFields.length === 0);

  const [shelfOpen, setShelfOpen] = useState(
    () =>
      defaultShelfOpen ??
      controlledShelfPinned ??
      (swatchFields.length > 0 && shelfCollapsible !== true),
  );

  // Local draft used when `searchSubmitMode === "submit"`; stays synced with external `searchValue`.
  const [searchDraft, setSearchDraft] = useState(searchValue);
  const [seenSearchValue, setSeenSearchValue] = useState(searchValue);
  if (searchValue !== seenSearchValue) {
    setSeenSearchValue(searchValue);
    setSearchDraft(searchValue);
  }
  const currentSearchText =
    searchSubmitMode === "submit" ? searchDraft : searchValue;

  useEffect(() => {
    for (const field of fields) {
      const filter = filtersByField.get(field.key);
      if (filter && isFieldActive(filter))
        field.onActivate?.(selectedValues(filter.values));
    }
  }, [fields, filtersByField]);

  const panelActiveCount = panelFields.filter((field) =>
    isFieldActive(filtersByField.get(field.key)),
  ).length;

  const hasAnyActive =
    activeCount > 0 ||
    Boolean(searchValue) ||
    (searchSubmitMode === "submit" && Boolean(searchDraft));

  // Per-side keys excluded from `ActiveFilterChips`: index fields render their
  // included (`is`) side as an Omnibar scope token while keeping `isNot` as a
  // visible chip; toggle fields render both sides as live pills; swatch fields
  // always emit an active chip so Backspace can clear them.
  const excludedSides = useMemo(() => {
    const excluded = new Set<string>();
    for (const field of indexFields) excluded.add(`${field.key}:is`);
    for (const field of toggleFields) {
      excluded.add(`${field.key}:is`);
      excluded.add(`${field.key}:isNot`);
    }
    return excluded;
  }, [indexFields, toggleFields]);

  const clearIncludedSide = useCallback(
    (field: FilterBarField) => {
      const filter = filtersByField.get(field.key);
      const rest = withSideValues(filter?.values ?? [], "is", []);
      if (activeSides(rest).length > 0) setValues(field, rest);
      else clear(field);
    },
    [clear, filtersByField, setValues],
  );

  // Ordered removable chips for double-Backspace & Shift+F.
  const removableChips = useMemo(() => {
    const entries: { key: string; clear: () => void }[] = [];
    for (const field of indexFields) {
      const included = sideValues(
        filtersByField.get(field.key)?.values ?? [],
        "is",
      );
      if (included.length > 0) {
        entries.push({
          key: `scope:${field.key}`,
          clear: () => clearIncludedSide(field),
        });
      }
    }
    for (const field of chipFields) {
      const filter = filtersByField.get(field.key);
      if (!isFieldActive(filter)) continue;
      for (const side of activeSides(filter?.values)) {
        if (excludedSides.has(`${field.key}:${side}`)) continue;
        entries.push({
          key: `${field.key}:${side}`,
          clear: () => {
            const rest = withSideValues(filter?.values ?? [], side, []);
            if (field.type === "multiselect" && activeSides(rest).length)
              setValues(field, rest);
            else clear(field);
          },
        });
      }
    }
    return entries;
  }, [
    chipFields,
    clear,
    clearIncludedSide,
    excludedSides,
    filtersByField,
    indexFields,
    setValues,
  ]);

  const effectiveArmedKey =
    armedChipKey !== null &&
    removableChips.some((entry) => entry.key === armedChipKey)
      ? armedChipKey
      : null;

  const handleClearAll = useCallback(() => {
    setArmedChipKey(null);
    setSearchDraft("");
    if (onClearAll) onClearAll();
    else onChange([]);
  }, [onChange, onClearAll]);

  const handleClearSearch = useCallback(() => {
    if (!searchField) return;
    setSearchDraft("");
    clear(searchField);
    searchInputRef.current?.focus();
  }, [clear, searchField]);

  const handleSubmitSearch = useCallback(() => {
    if (!searchField) return;
    const trimmed = searchDraft.trim();
    if (trimmed) setValues(searchField, [trimmed]);
    else clear(searchField);
  }, [clear, searchDraft, searchField, setValues]);

  // Scoped single-key shortcuts: `/`, `f`, `g`, `Shift+F`, `Alt+Shift+F`.
  useScopedHotkeys(
    (event) => {
      if (
        event.altKey &&
        event.shiftKey &&
        (event.code === "KeyF" || event.key.toLowerCase() === "f")
      ) {
        if (
          !hasAnyActive ||
          rootRef.current === null ||
          rootRef.current.getClientRects().length === 0
        )
          return false;
        handleClearAll();
        return true;
      }
      if (event.altKey) return false;
      if (event.key === "/" && !event.shiftKey) {
        const input = searchInputRef.current;
        if (!input || input.getClientRects().length === 0) return false;
        input.focus();
        return true;
      }
      if (
        rootRef.current === null ||
        rootRef.current.getClientRects().length === 0
      )
        return false;
      if (event.key === "f" && !event.shiftKey && panelFields.length > 0) {
        setPanel((previous) =>
          previous
            ? null
            : { revision: (previous ?? { revision: 0 }).revision + 1 },
        );
        return true;
      }
      if (event.key === "g" && !event.shiftKey && hasCollapsibleShelf) {
        setShelfOpen((open) => !open);
        return true;
      }
      if (
        event.shiftKey &&
        (event.key === "F" || event.code === "KeyF") &&
        removableChips.length > 0
      ) {
        const last = removableChips[removableChips.length - 1];
        last?.clear();
        setArmedChipKey(null);
        return true;
      }
      return false;
    },
    { enabled: hotkeys, ownerRef: rootRef, allowAlt: true },
  );

  const shelfToggleLabel =
    indexFields[0]?.label ?? swatchFields[0]?.label ?? "Index";

  const filterPopoverButton =
    panelFields.length > 0 ? (
      <Popover
        open={panel !== null}
        onOpenChange={(open) => setPanel(open ? { revision: 0 } : null)}
      >
        <PopoverTrigger
          render={
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-label={
                panelActiveCount > 0
                  ? `Filters, ${panelActiveCount} active`
                  : "Filters"
              }
              className="h-(--input-height) shrink-0 gap-1.5 text-sm"
            />
          }
        >
          <FilterIcon className="size-3.5" />
          <span>Filter</span>
          {panelActiveCount > 0 ? (
            <span className="flex size-4 items-center justify-center rounded-full bg-foreground font-mono text-2xs font-medium text-background tabular-nums">
              {panelActiveCount}
            </span>
          ) : hotkeys ? (
            <Kbd aria-hidden className="max-sm:hidden">
              F
            </Kbd>
          ) : null}
        </PopoverTrigger>
        <PopoverContent align="start" className={FILTER_POPOVER_CLASS}>
          <FiltersPanel
            key={panel?.revision}
            filters={filters}
            fields={panelFields}
            onChange={onChange}
            searchKey={searchKey}
            initialKey={panel?.key}
            onEditorChange={onEditorChange}
            resultCount={resultCount}
          />
        </PopoverContent>
      </Popover>
    ) : null;

  const portaledChips = (
    <ActiveFilterChips
      filters={filters}
      fields={fields}
      panelFields={panelFields}
      onChange={onChange}
      searchKey={searchKey}
      resultCount={resultCount}
      onEditorChange={onEditorChange}
      armedChipKey={effectiveArmedKey}
      excludeSides={excludedSides.size > 0 ? excludedSides : undefined}
    />
  );

  const shelfVisible =
    belowShelfFields.length > 0 &&
    (shelfOpen || (!hasCollapsibleShelf && toggleFields.length > 0));

  return (
    <div ref={rootRef} className={cn("flex min-w-0 flex-col gap-2", className)}>
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        {leadingSlot}

        {hasOmnibar ? (
          <div
            role={searchRoleLabel ? "search" : undefined}
            aria-label={searchRoleLabel}
            data-composite-input=""
            className="flex min-h-(--input-height) min-w-0 flex-1 flex-wrap items-center gap-1 rounded-control border border-input-border bg-well px-2 py-0.5 transition-[background-color,border-color] duration-(--brand-motion-fast) ease-cozy focus-within:border-input-border-hover focus-within:bg-sheet focus-within:shadow-[var(--brand-focus-ring)]"
          >
            <SearchIcon
              aria-hidden
              className="size-3.5 shrink-0 text-muted-foreground"
            />

            {indexFields.map((field, idx) => (
              <OmnibarScopeToken
                key={field.key}
                field={field}
                filter={filtersByField.get(field.key)}
                shelfOpen={shelfOpen}
                armed={effectiveArmedKey === `scope:${field.key}`}
                showHotkey={hotkeys && idx === 0 && !showOuterShelfToggle}
                onToggleShelf={() => setShelfOpen((open) => !open)}
                onClear={() => clearIncludedSide(field)}
              />
            ))}

            {chipsTarget === undefined ? (
              <ActiveFilterChips
                filters={filters}
                fields={fields}
                panelFields={panelFields}
                onChange={onChange}
                searchKey={searchKey}
                resultCount={resultCount}
                onEditorChange={onEditorChange}
                armedChipKey={effectiveArmedKey}
                excludeSides={
                  excludedSides.size > 0 ? excludedSides : undefined
                }
                hideAddButton
                hideResultCount
                className="flex-initial"
              />
            ) : null}

            {searchField ? (
              <FilterBarSearchInput
                inputRef={searchInputRef}
                field={searchField}
                placeholder={searchPlaceholder}
                value={currentSearchText}
                committedValue={searchValue}
                submitMode={searchSubmitMode}
                hotkeys={hotkeys}
                removableChips={removableChips}
                armedChipKey={armedChipKey}
                effectiveArmedKey={effectiveArmedKey}
                panelOpen={panel !== null}
                shelfOpen={shelfOpen}
                shelfPinned={shelfPinned}
                hasCollapsibleShelf={hasCollapsibleShelf}
                onClearArmedChip={() => setArmedChipKey(null)}
                onArmChip={(key) => setArmedChipKey(key)}
                onChangeText={(next) => {
                  if (searchSubmitMode === "submit") setSearchDraft(next);
                  else setValues(searchField, [next]);
                }}
                onSubmit={handleSubmitSearch}
                onClear={handleClearSearch}
                onClosePanel={() => setPanel(null)}
                onCloseShelf={() => setShelfOpen(false)}
              />
            ) : null}
          </div>
        ) : null}

        {inlineToggleFields.map((field) => (
          <FilterToggleShelf
            key={field.key}
            field={field}
            filter={filtersByField.get(field.key)}
            onSetValues={(values) => setValues(field, values)}
            onClear={() => clear(field)}
          />
        ))}

        {showOuterShelfToggle ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-expanded={shelfOpen}
            onClick={() => setShelfOpen((open) => !open)}
            className="h-(--input-height) shrink-0 gap-1.5 text-sm"
          >
            <span>{shelfToggleLabel}</span>
            {shelfOpen ? (
              <ChevronUpIcon aria-hidden className="size-3.5" />
            ) : (
              <ChevronDownIcon aria-hidden className="size-3.5" />
            )}
            {hotkeys ? (
              <Kbd aria-hidden className="max-sm:hidden">
                G
              </Kbd>
            ) : null}
          </Button>
        ) : null}

        {filterPopoverButton}

        {!hasOmnibar && chipsTarget === undefined ? portaledChips : null}

        {hasAnyActive ? (
          <button
            type="button"
            onClick={handleClearAll}
            className="inline-flex min-h-6 shrink-0 items-center rounded-control px-1.5 text-xs font-medium text-link outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring max-sm:min-h-11"
          >
            Clear all
          </button>
        ) : null}

        {trailingSlot}
      </div>

      {shelfVisible ? (
        <FilterFacetShelf
          fields={belowShelfFields}
          filtersByField={filtersByField}
          pinned={shelfPinned}
          onPinnedChange={setShelfPinned}
          onClose={() => setShelfOpen(false)}
          onSetValues={setValues}
          onClear={clear}
        />
      ) : null}

      {chipsTarget ? createPortal(portaledChips, chipsTarget) : null}
    </div>
  );
}

/** Filter-list edits shared by the desktop bar and the phone filter tier. */
interface FilterEditsArgs {
  filters: Filter[];
  fields: FilterBarField[];
  onChange: (filters: Filter[]) => void;
  /** The declared broad search field, rendered as an input rather than a filter row. */
  searchKey?: string | undefined;
}

function useFilterEdits({
  filters,
  fields,
  onChange,
  searchKey,
}: FilterEditsArgs) {
  const filtersByField = useMemo(
    () => new Map(filters.map((filter) => [filter.field, filter])),
    [filters],
  );
  const searchField = fields.find((field) => field.key === searchKey);
  const chipFields = fields.filter((field) => field.key !== searchKey);
  const activeCount = chipFields.filter((field) =>
    isFieldActive(filtersByField.get(field.key)),
  ).length;

  const setValues = (field: FilterBarField, values: string[]) => {
    const existing = filtersByField.get(field.key);
    // A value in one exclusive scope replaces its group's other scopes.
    const group = field.exclusiveGroup;
    const rest =
      group && values.some((value) => value !== "")
        ? filters.filter(
            (filter) =>
              filter.field === field.key ||
              fields.find((candidate) => candidate.key === filter.field)
                ?.exclusiveGroup !== group,
          )
        : filters;
    if (existing) {
      onChange(
        rest.map((filter) =>
          filter.field === field.key ? { ...filter, values } : filter,
        ),
      );
    } else {
      field.onActivate?.();
      onChange([
        ...rest,
        {
          id: `filter-${field.key}`,
          field: field.key,
          operator: operatorFor(field),
          values,
        },
      ]);
    }
  };
  const clear = (field: FilterBarField) =>
    onChange(filters.filter((filter) => filter.field !== field.key));

  const searchFilter = searchField
    ? filtersByField.get(searchField.key)
    : undefined;
  const searchValue = searchFilter?.values[0] ?? "";

  return {
    filtersByField,
    searchField,
    chipFields,
    activeCount,
    setValues,
    clear,
    searchValue,
  };
}
