import {
  Autocomplete as AutocompletePrimitive,
  Combobox as ComboboxPrimitive,
  Select as SelectPrimitive,
} from "@base-ui/react";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { useDebouncedValue } from "@tanstack/react-pacer";
import { cn } from "cn";
import * as React from "react";

import { AddIcon } from "~/ui/icons/add.gen";
import { CheckIcon } from "~/ui/icons/check.gen";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { CloseIcon } from "~/ui/icons/close.gen";
import { SearchIcon } from "~/ui/icons/search.gen";
import { EnumPill } from "~/ui/primitives/enum-pill";
import {
  HighlightMatch,
  splitHighlightTerms,
} from "~/ui/primitives/highlight-match";
import { Kbd } from "~/ui/primitives/kbd";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Spinner } from "~/ui/primitives/spinner";
import { ToggleGroup, ToggleGroupItem } from "~/ui/primitives/toggle-group";
import { popoverElevationClassName } from "~/ui/surfaces/popover-elevation";

import type {
  ComboboxItem,
  PickerChip,
  PickerRecordSource,
  PickerTone,
} from "./combobox-types";
export type { PickerRecordSource };
import { compositeInputProps, inputFrameClassName } from "./input-frame";
import { type PickerOption, pickerOptionItem } from "./picker-option";
import { PickerVisual } from "./picker-visual";

function matchesPickerItem(item: ComboboxItem, rawQuery: string): boolean {
  const query = rawQuery.trim().toLocaleLowerCase();
  if (!query) return true;
  return [
    item.name,
    item.shortcode,
    item.secondary,
    item.presentation?.status?.text,
    item.detail,
    ...(item.presentation?.trailing ?? []).map((chip) => chip.text),
    ...(item.aliases ?? []),
  ]
    .filter((part): part is string => !!part)
    .some((part) => part.toLocaleLowerCase().includes(query));
}

interface PickerCommonProps<TId extends string> {
  inputId?: string;
  /** Receives the focusable control (the search input, the choose-mode
   * trigger, or the first segment) so a form can focus it on an error. */
  inputRef?: (element: HTMLElement | null) => void;
  "aria-describedby"?: string;
  /** Marks the control invalid; the field frame draws the destructive border. */
  "aria-invalid"?: boolean;
  /** Record pickers: what is picked. `entity/picker/picker.tsx` supplies it from an entity key. */
  records?: PickerRecordSource;
  /**
   * Accessible name (falls back to the records' noun). Not used for the
   * placeholder, "Clear …", or "Create …" strings when records are given —
   * those name the records' noun, never a caller's sentence-length caption.
   */
  label?: string;
  /**
   * - `search` (default): a text input that filters the roster or drives
   *   `onSearchChange`, with create — records and long lists.
   * - `choose`: a button opening the list with arrows, Home/End and letter
   *   typeahead, no text entry — a short fixed list.
   * - `segmented`: every option inline as a button group — two to five view
   *   modes or formats where seeing all choices is the point. Single value.
   */
  mode?: "search" | "choose" | "segmented";
  /**
   * `inline` renders the list itself where the picker sits — the same rows,
   * marks, check column and search — with no closed field and no popup: a
   * filter editor already open inside a panel. Ignores `mode`.
   */
  presentation?: "field" | "inline";
  /** Inline multi-value filters lead with their selection checkbox. */
  checklist?: boolean;
  onSearchChange?: (query: string) => void;
  onOpenChange?: (open: boolean) => void;
  onCreateNew?: (name: string) => Promise<ComboboxItem<TId>>;
  isLoading?: boolean;
  error?: string | null;
  hasNextPage?: boolean;
  isFetchingNextPage?: boolean;
  onLoadMore?: () => void;
  onRetry?: () => void;

  renderItem?: (item: ComboboxItem<TId>) => React.ReactNode;
  compact?: boolean;
  openOnMount?: boolean;
  placeholder?: string;
  clearable?: boolean;
  disabled?: boolean;
  className?: string;
  /** Pinned above the list — a multi-value filter's Match any | all. */
  header?: React.ReactNode;
  /** Pinned under the list — a multi-value filter's Clear/Apply. */
  footer?: React.ReactNode;
  /** Segmented mode: icon-only segments on phones, labels kept accessible. */
  iconOnlyOnPhone?: boolean;
  /**
   * With an empty query and no highlighted row, Enter picks this row (a
   * field's pinned guess). It is never shown as selected.
   */
  enterPicks?: TId;
}

/**
 * What a record picker picks: the noun its strings use, the shortcode type and
 * prefix a typed code is checked against, and the hook that resolves selected
 * codes to their rows. Fixed for a picker's lifetime.
 */
/** A record-valued picker: the value is the whole selected row. */
interface PickerRecordProps<TId extends string> {
  multiple?: false;
  items: ComboboxItem<TId>[];
  value: ComboboxItem<TId> | null;
  setValue: (item: ComboboxItem<TId> | null) => void;
  options?: never;
  onValueChange?: never;
  values?: never;
  setValues?: never;
  onValuesChange?: never;
}

/** A string-valued picker over fixed `PickerOption`s. */
interface PickerOptionProps {
  multiple?: false;
  options: readonly PickerOption[];
  value: string | null;
  onValueChange: (value: string | null) => void;
  items?: never;
  setValue?: never;
  values?: never;
  setValues?: never;
  onValuesChange?: never;
}

/** Several records; selected rows show as chips in the field. */
interface PickerRecordsProps<TId extends string> {
  multiple: true;
  items: ComboboxItem<TId>[];
  values: ComboboxItem<TId>[];
  setValues: (items: ComboboxItem<TId>[]) => void;
  options?: never;
  value?: never;
  setValue?: never;
  onValueChange?: never;
  onValuesChange?: never;
}

/** Several string options. */
interface PickerOptionsProps {
  multiple: true;
  options: readonly PickerOption[];
  values: readonly string[];
  onValuesChange: (values: string[]) => void;
  items?: never;
  value?: never;
  setValue?: never;
  onValueChange?: never;
  setValues?: never;
}

export type ChoicePickerProps<TId extends string = string> =
  PickerCommonProps<TId> &
    (
      | PickerRecordProps<TId>
      | PickerOptionProps
      | PickerRecordsProps<TId>
      | PickerOptionsProps
    );

type SuggestPickerProps = {
  mode: "suggest";
  options: readonly PickerOption[];
  value: string;
  onValueChange: (value: string) => void;
  inputId?: string;
  inputRef?: (element: HTMLElement | null) => void;
  label?: string;
  placeholder?: string;
  className?: string;
  disabled?: boolean;
  required?: boolean;
  "aria-invalid"?: React.AriaAttributes["aria-invalid"];
  "aria-describedby"?: string;
  onBlur?: React.FocusEventHandler<HTMLInputElement>;
  onKeyDown?: React.KeyboardEventHandler<HTMLInputElement>;
  "data-photo-unsaved"?: boolean;
};

export type PickerProps<TId extends string = string> =
  | ChoicePickerProps<TId>
  | SuggestPickerProps;

/** A record-valued single picker's props — what wrappers that own the
 * roster (search providers, reference pickers) extend. */
export type RecordPickerProps<TId extends string = string> =
  PickerCommonProps<TId> & PickerRecordProps<TId>;

/** Every variant normalized: rows plus the selected rows. */
type ResolvedPickerProps<TId extends string> = PickerCommonProps<TId> & {
  multiple: boolean;
  items: ComboboxItem<TId>[];
  values: ComboboxItem<TId>[];
  setValues: (items: ComboboxItem<TId>[]) => void;
};

/**
 * The one value picker. Records (search, create, relationship context, a
 * picture) and fixed string options (enums, filters, settings, view modes)
 * share its rows, closed display, and popup; `mode` chooses the input
 * contract and `multiple` the value shape. Entity shortcodes stay searchable
 * without ever being displayed or announced.
 */
export function Picker<TId extends string = string>(
  props: ChoicePickerProps<TId>,
): React.JSX.Element;
export function Picker(props: SuggestPickerProps): React.JSX.Element;
export function Picker<TId extends string = string>(props: PickerProps<TId>) {
  if (props.mode === "suggest") return <SuggestPicker {...props} />;
  return <ChoicePicker {...props} />;
}

function ChoicePicker<TId extends string>(props: ChoicePickerProps<TId>) {
  const resolved = useResolvedPickerProps(props);
  // A picker's `records` is fixed for its lifetime, so this branch never
  // remounts the control; only record pickers read records.
  return resolved.records ? (
    <RecordValuePicker {...resolved} records={resolved.records} />
  ) : (
    <PickerBody {...resolved} />
  );
}

/**
 * A combobox whose input sits outside its popup makes Base UI set `aria-hidden`
 * on everything else while open, an enclosing dialog's other controls included.
 * It leaves live regions and their contents exposed, so while the popup is open
 * the dialog states the default `aria-live="off"`: assistive technology keeps
 * the whole dialog, the page behind it stays hidden, and nothing new is
 * announced. The attribute goes away on close so a modal opened over the dialog
 * later still hides it.
 */
function useEnclosingDialogExposure(
  inputRef: React.RefObject<HTMLInputElement | null>,
) {
  const exposed = React.useRef<Element | null>(null);
  const release = React.useCallback(() => {
    exposed.current?.removeAttribute("aria-live");
    exposed.current = null;
  }, []);
  React.useEffect(() => release, [release]);
  return React.useCallback(
    (open: boolean) => {
      if (!open) return release();
      const dialog = inputRef.current?.closest(
        '[role="dialog"], [role="alertdialog"]',
      );
      if (dialog && !dialog.hasAttribute("aria-live")) {
        dialog.setAttribute("aria-live", "off");
        exposed.current = dialog;
      }
    },
    [inputRef, release],
  );
}

function SuggestPicker({
  mode: _mode,
  options,
  value,
  onValueChange,
  inputId,
  inputRef,
  label,
  className,
  disabled,
  required,
  ...inputProps
}: SuggestPickerProps) {
  const ownInputRef = React.useRef<HTMLInputElement | null>(null);
  const exposeDialog = useEnclosingDialogExposure(ownInputRef);
  const setInputRef = React.useCallback(
    (input: HTMLInputElement | null) => {
      ownInputRef.current = input;
      inputRef?.(input);
    },
    [inputRef],
  );
  return (
    <AutocompletePrimitive.Root
      items={options.map((option) => option.value)}
      value={value}
      onValueChange={onValueChange}
      onOpenChange={exposeDialog}
      openOnInputClick
    >
      <AutocompletePrimitive.Input
        {...inputProps}
        disabled={disabled}
        id={inputId}
        ref={setInputRef}
        aria-label={label}
        required={required}
        data-composite-input=""
        className={cn(
          inputFrameClassName,
          "h-(--input-height) w-full min-w-0 px-2.5 py-1 text-sm outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-60 max-sm:h-11",
          className,
        )}
      />
      <AutocompletePrimitive.Portal>
        <AutocompletePrimitive.Positioner
          sideOffset={4}
          className="isolate z-[200]"
          data-combobox-popup=""
        >
          <AutocompletePrimitive.Popup
            className={cn(
              "max-h-64 w-(--anchor-width) origin-(--transform-origin) overflow-auto overscroll-contain rounded-sheet border border-border bg-sheet p-1 text-popover-foreground",
              popoverElevationClassName,
            )}
          >
            <AutocompletePrimitive.List>
              {(item: string) => (
                <AutocompletePrimitive.Item
                  key={item}
                  value={item}
                  className="cursor-default rounded-control px-2 py-1.5 text-sm data-highlighted:bg-menu-focus"
                >
                  {item}
                </AutocompletePrimitive.Item>
              )}
            </AutocompletePrimitive.List>
          </AutocompletePrimitive.Popup>
        </AutocompletePrimitive.Positioner>
      </AutocompletePrimitive.Portal>
    </AutocompletePrimitive.Root>
  );
}

function RecordValuePicker<TId extends string>(
  props: ResolvedPickerProps<TId> & { records: PickerRecordSource },
) {
  return <PickerBody {...props} values={useSelectedValues(props)} />;
}

function PickerBody<TId extends string>(props: ResolvedPickerProps<TId>) {
  if (props.presentation === "inline") return <InlinePicker {...props} />;
  if (props.mode === "segmented") return <SegmentedPicker {...props} />;
  if (props.mode === "choose" && !props.multiple)
    return <ChoosePicker {...props} />;
  return <SearchPicker {...props} />;
}

/**
 * Selected records the caller could only name by code (`{ id, name: id }`,
 * an AI seed without a picture) resolve to the record's own row, so the
 * field always shows names and pictures.
 */
function useSelectedValues<TId extends string>({
  records,
  values,
  items,
}: ResolvedPickerProps<TId> & {
  records: PickerRecordSource;
}): ComboboxItem<TId>[] {
  const held = React.useMemo(() => [...values, ...items], [values, items]);
  // SAFETY: each resolved row is built for the same id the caller selected.
  return records.useSelectedItems(
    values.map((value) => value.id),
    held,
  ) as ComboboxItem<TId>[];
}

const isOptionProps = <TId extends string>(
  props: ChoicePickerProps<TId>,
): props is PickerCommonProps<TId> & (PickerOptionProps | PickerOptionsProps) =>
  props.options !== undefined;

/** A stored option value the roster doesn't offer: an enum value reads as
 * itself; a record code waits for a loading roster and is never displayed. */
function missingOption<TId extends string>(
  value: string,
  isLoading: boolean | undefined,
): ComboboxItem<TId> {
  const code = parseShortcode(value) != null;
  // SAFETY: option rows are keyed by `PickerOption.value` strings, and a
  // string-valued picker is never instantiated with a branded id.
  return (
    !code
      ? { id: value, name: value }
      : isLoading
        ? { id: value, name: "", pending: true }
        : { id: value, name: "Unavailable record" }
  ) as ComboboxItem<TId>;
}

function useResolvedPickerProps<TId extends string>(
  props: ChoicePickerProps<TId>,
): ResolvedPickerProps<TId> {
  const options = props.options;
  const optionItems = React.useMemo(
    () => (options ? options.map(pickerOptionItem) : null),
    [options],
  );
  if (!isOptionProps(props)) {
    const {
      items,
      value: _value,
      setValue: _setValue,
      values: _values,
      setValues: _setValues,
      ...common
    } = props;
    if (props.multiple) {
      return {
        ...common,
        multiple: true,
        items,
        values: props.values,
        setValues: props.setValues,
      };
    }
    const setValue = props.setValue;
    return {
      ...common,
      multiple: false,
      items,
      values: props.value ? [props.value] : [],
      setValues: (next) => setValue(next.at(-1) ?? null),
    };
  }
  const {
    options: _options,
    value: _value,
    onValueChange: _onValueChange,
    values: _values,
    onValuesChange: _onValuesChange,
    ...common
  } = props;
  // SAFETY: option rows are keyed by `PickerOption.value` strings, and a
  // string-valued picker is never instantiated with a branded id.
  const rows = (optionItems ?? []) as ComboboxItem<TId>[];
  const rowFor = (value: string) =>
    rows.find((item) => item.id === value) ??
    missingOption<TId>(value, common.isLoading);
  if (props.multiple) {
    const onValuesChange = props.onValuesChange;
    return {
      ...common,
      multiple: true,
      items: rows,
      values: props.values.map(rowFor),
      setValues: (next) => onValuesChange(next.map((item) => item.id)),
    };
  }
  const onValueChange = props.onValueChange;
  return {
    ...common,
    multiple: false,
    items: rows,
    values: props.value == null ? [] : [rowFor(props.value)],
    setValues: (next) => onValueChange(next.at(-1)?.id ?? null),
  };
}

/**
 * The visible caption (e.g. "Location where this happened") is only ever an
 * accessible name. Every string that names the *thing being picked* —
 * placeholder, "Clear …", "Create …", "No … found." — uses the records' own
 * noun, or a caption like that renders as "Select Location where this
 * happened…". Callers with no records keep using `label` as that noun.
 */
function pickerNaming(
  records: PickerRecordSource | undefined,
  label: string | undefined,
) {
  const entityName = records?.noun ?? null;
  const entityNoun = entityName?.toLowerCase() ?? null;
  const noun = entityNoun ?? label?.toLowerCase() ?? "item";
  return {
    ariaLabel: label ?? entityName ?? "",
    noun,
    clearLabel: `Clear ${label ?? entityNoun ?? "value"}`,
    placeholderDefault: entityNoun ? `Choose ${entityNoun}…` : "Choose…",
  };
}

function selectedLabelOf(value: ComboboxItem | undefined) {
  if (!value || value.pending) return "";
  return value.name;
}

// ---------------------------------------------------------------------------
// Shared rendering
// ---------------------------------------------------------------------------

const fieldFrameClass = (compact: boolean | undefined) =>
  cn(
    inputFrameClassName,
    "relative flex w-full min-w-0 items-center gap-1.5 overflow-hidden ps-2 text-sm",
    compact ? "min-h-(--control-height-sm)" : "min-h-(--input-height)",
    "has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-50",
  );

/**
 * Record menus need space for identity and aligned metadata independently of
 * a narrow inline editor. Fixed choices keep the field's compact width.
 */
const popupClass = cn(
  popoverElevationClassName,
  "flex max-h-[min(var(--available-height),calc(var(--app-viewport-height,100dvh)_-_env(safe-area-inset-top)_-_env(safe-area-inset-bottom)_-_1rem),28rem)] origin-(--transform-origin) flex-col overflow-hidden overscroll-contain rounded-sheet border border-border bg-sheet text-popover-foreground outline-none",
  "transition-[opacity,transform,scale,translate] duration-(--brand-motion-standard) ease-cozy data-ending-style:duration-(--brand-motion-exit)",
  "data-ending-style:scale-[0.98] data-ending-style:opacity-0 data-starting-style:scale-[0.98] data-starting-style:opacity-0",
  "data-[side=bottom]:data-ending-style:-translate-y-1 data-[side=bottom]:data-starting-style:-translate-y-1",
  "data-[side=top]:data-ending-style:translate-y-1 data-[side=top]:data-starting-style:translate-y-1",
);

const popupWidthClass = (records: boolean, layout: PickerRowLayout) =>
  records
    ? "w-[max(var(--anchor-width),36rem)] max-w-(--available-width)"
    : // Secondary/trailing columns can take 7.5rem; under the 16rem cap a
      // counted roster (a compact quick filter's accounts) wrapped its labels
      // one word per line.
      layout.secondary || layout.trailing > 0
      ? "w-max max-w-[min(max(var(--anchor-width),28rem),var(--available-width))] min-w-(--anchor-width)"
      : "w-max max-w-[min(max(var(--anchor-width),16rem),var(--available-width))] min-w-(--anchor-width)";

function pickerRowLayout(items: ComboboxItem[]) {
  return {
    secondary: items.some(
      (item) => item.secondary || item.presentation?.status,
    ),
    trailing: Math.max(
      0,
      ...items.map((item) => item.presentation?.trailing?.length ?? 0),
    ),
  };
}

type PickerRowLayout = ReturnType<typeof pickerRowLayout>;

const listClass =
  "min-h-0 flex-1 overflow-y-auto overscroll-contain p-1 outline-none";

const rowClass = (meta: boolean, custom: boolean) =>
  cn(
    "relative flex min-h-(--control-height-sm) cursor-default items-center gap-2 rounded-control px-1.5 py-0.5 text-start text-sm outline-none select-none max-sm:min-h-11",
    // Highlight (pointer or arrow keys) owns the fill; selection is the check
    // and a heavier name, so the two never read alike on the same row.
    "data-highlighted:bg-menu-focus data-highlighted:text-foreground [&[data-selected]_[data-picker-name]]:font-medium",
    "data-disabled:cursor-not-allowed data-disabled:text-muted-foreground",
    meta &&
      "min-h-(--control-height-sm) text-xs font-medium text-muted-foreground max-sm:min-h-11",
    custom && "items-start py-1 whitespace-normal",
  );

const chipToneClass = {
  neutral: "bg-well text-foreground",
  positive: "bg-positive-surface text-positive",
  warning: "bg-warning-surface text-warning-ink",
  destructive: "bg-destructive-surface text-destructive",
} satisfies Record<PickerTone, string>;

function PickerChipView({ chip }: { chip: PickerChip }) {
  return (
    <span
      className={cn(
        "h-5 max-w-30 min-w-0 shrink truncate rounded-chip px-1.5 font-mono text-xs leading-5 tabular-nums",
        chipToneClass[chip.tone ?? "neutral"],
      )}
    >
      {chip.node ?? chip.text}
    </span>
  );
}

function PickerRowContent<TId extends string>({
  item,
  renderItem,
  layout,
  highlightTerms,
}: {
  item: ComboboxItem<TId>;
  renderItem?: (item: ComboboxItem<TId>) => React.ReactNode;
  layout: PickerRowLayout;
  highlightTerms?: readonly string[];
}) {
  const presentation = item.presentation;
  const style: React.CSSProperties & { "--picker-columns": string } = {
    "--picker-columns": `minmax(0,1fr)${layout.secondary ? " 7.5rem" : ""}${" minmax(0,max-content)".repeat(layout.trailing)}`,
  };
  if (renderItem)
    return <span className="min-w-0 flex-1">{renderItem(item)}</span>;
  const label = presentation?.rowLabel ?? item.name;
  return (
    <span className="@container min-w-0 flex-1">
      <span
        className="grid min-w-0 items-center gap-x-2 gap-y-0.5 @sm:grid-cols-(--picker-columns)"
        style={style}
      >
        <span className="flex min-w-0 flex-col">
          <span
            data-picker-name=""
            className="min-w-0 break-words whitespace-normal"
          >
            <HighlightMatch text={label} terms={highlightTerms} />
          </span>
          {item.detail ? (
            <span className="text-xs break-words whitespace-normal text-muted-foreground">
              <HighlightMatch text={item.detail} terms={highlightTerms} />
            </span>
          ) : null}
          {presentation?.disabledReason ? (
            <span className="text-xs break-words whitespace-normal text-muted-foreground">
              {presentation.disabledReason}
            </span>
          ) : null}
        </span>
        {layout.secondary || layout.trailing > 0 ? (
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 sm:contents">
            {layout.secondary ? (
              <span className="min-w-0 text-xs text-muted-foreground">
                {presentation?.status ? (
                  <EnumPill
                    optionRole="status"
                    color={presentation.status.color}
                  >
                    {presentation.status.text}
                  </EnumPill>
                ) : item.secondary ? (
                  <HighlightMatch
                    text={item.secondary}
                    terms={highlightTerms}
                  />
                ) : null}
              </span>
            ) : null}
            {Array.from({ length: layout.trailing }, (_, index) => {
              const chip = presentation?.trailing?.[index];
              return (
                <span key={index} className="flex min-w-0 @sm:justify-end">
                  {chip ? <PickerChipView chip={chip} /> : null}
                </span>
              );
            })}
          </span>
        ) : null}
      </span>
    </span>
  );
}

/** Accessible row name: everything the row shows, never its shortcode. */
function rowAriaLabel(item: ComboboxItem) {
  const presentation = item.presentation;
  return [
    item.name,
    item.secondary,
    presentation?.status?.text,
    item.detail,
    ...(presentation?.trailing ?? []).map((chip) => chip.spoken ?? chip.text),
    presentation?.disabledReason,
  ]
    .filter(Boolean)
    .join(" ");
}

/** Group headers and the meta/roster divider before a row — shared by both
 * list modes. Callers own ordering; a header renders when the group changes. */
function PickerRowPreamble({
  item,
  previous,
}: {
  item: ComboboxItem;
  previous: ComboboxItem | undefined;
}) {
  const group = item.presentation?.group;
  const previousGroup = previous?.presentation?.group;
  const showGroup = group && group.id !== previousGroup?.id;
  // Leaving a pinned group for ungrouped rows still divides the two.
  const leftGroup = previousGroup !== undefined && group === undefined;
  const firstAfterMeta =
    previous?.presentation?.meta === true && !item.presentation?.meta;
  return (
    <>
      {firstAfterMeta || leftGroup || (showGroup && previous) ? (
        <div
          role="presentation"
          className="mx-1.5 my-1 border-t border-border"
        />
      ) : null}
      {showGroup ? (
        <div
          role="presentation"
          className="px-1.5 pt-1 pb-0.5 text-xs font-medium text-muted-foreground"
        >
          {group.label}
        </div>
      ) : null}
    </>
  );
}

function rowStyle(item: ComboboxItem) {
  const depth = item.presentation?.depth ?? 0;
  return depth > 0 ? { paddingInlineStart: 6 + depth * 12 } : undefined;
}

function CaretGlyph({ open }: { open: boolean }) {
  return (
    <ChevronDownIcon
      aria-hidden
      className={cn("size-3.5 text-muted-foreground", open && "rotate-180")}
    />
  );
}

/** A record popup's keyboard contract, for pointer users learning it.
 * Decorative: the combobox roles already announce it. */
function PickerKeyHints({ multiple }: { multiple: boolean }) {
  const key = "h-4 min-w-4 rounded-chip px-1 font-mono";
  return (
    <div
      aria-hidden
      className="flex shrink-0 items-center gap-3 border-t border-border px-2.5 py-1 text-2xs text-muted-foreground max-sm:hidden"
    >
      <span className="inline-flex items-center gap-1">
        <Kbd className={key}>↑</Kbd>
        <Kbd className={key}>↓</Kbd>
        move
      </span>
      <span className="inline-flex items-center gap-1">
        <Kbd className={key}>↵</Kbd>
        {multiple ? "toggle" : "select"}
      </span>
      <span className="inline-flex items-center gap-1">
        <Kbd className={key}>Esc</Kbd>
        close
      </span>
    </div>
  );
}

/** The closed field's leading visual, or a spinner while the stored value is
 * still resolving to its record. */
function SelectedLead({ value }: { value: ComboboxItem | undefined }) {
  if (!value) return null;
  if (value.pending) return <Spinner className="size-3.5 shrink-0" />;
  return <PickerVisual item={value} size={20} />;
}

/** The closed field's first data chip, yielding width to the name. */
function SelectedTrailing({ value }: { value: ComboboxItem | undefined }) {
  const chip = value?.pending ? undefined : value?.presentation?.trailing?.[0];
  if (!chip) return null;
  return (
    <span className="max-w-[40%] min-w-0 shrink truncate font-mono text-xs text-muted-foreground tabular-nums max-sm:hidden">
      {chip.node ?? chip.text}
    </span>
  );
}

function sortByGroup<TId extends string>(items: ComboboxItem<TId>[]) {
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      const groupOrderA = a.item.presentation?.group?.order ?? 0;
      const groupOrderB = b.item.presentation?.group?.order ?? 0;
      return groupOrderA - groupOrderB || a.index - b.index;
    })
    .map(({ item }) => item);
}

// ---------------------------------------------------------------------------
// Search mode (single or multiple)
// ---------------------------------------------------------------------------

/** The Create row's value: a real list item, so arrows and Enter reach it. */
const CREATE_ROW_ID = "__picker-create__";
const isCreateRow = (item: ComboboxItem | null | undefined) =>
  item?.id === CREATE_ROW_ID;

type CreatePickerItem<TId extends string> = {
  name: string;
  /** The list row standing in for "Create <name>". */
  row: ComboboxItem<TId>;
};

/** Only scroll events request another page; mounting a short list never drains it. */
function usePickerPaging({
  hasNextPage,
  isFetchingNextPage,
  isLoading,
  error,
  onLoadMore,
  query,
  count,
}: Pick<
  PickerCommonProps<string>,
  "hasNextPage" | "isFetchingNextPage" | "isLoading" | "error" | "onLoadMore"
> & { query: string; count: number }) {
  const requested = React.useRef(false);
  React.useEffect(() => {
    if (!isFetchingNextPage) requested.current = false;
  }, [isFetchingNextPage, query, count]);
  const loadMore = () => {
    if (
      !hasNextPage ||
      !onLoadMore ||
      isLoading ||
      isFetchingNextPage ||
      error ||
      requested.current
    )
      return;
    // Lock before the provider rerenders with its pending state.
    requested.current = true;
    onLoadMore();
  };
  const onScroll: React.UIEventHandler<HTMLDivElement> = (event) => {
    if (
      !hasNextPage ||
      !onLoadMore ||
      isLoading ||
      isFetchingNextPage ||
      error ||
      requested.current
    )
      return;
    const list = event.currentTarget;
    if (
      list.scrollTop > 0 &&
      list.scrollHeight - list.scrollTop - list.clientHeight < 240
    )
      loadMore();
  };
  return { loadMore, onScroll };
}

function PickerRosterStatus({
  isLoading,
  isFetchingNextPage,
  error,
  hasNextPage,
  onLoadMore,
  onRetry,
}: Pick<
  PickerCommonProps<string>,
  | "isLoading"
  | "isFetchingNextPage"
  | "error"
  | "hasNextPage"
  | "onLoadMore"
  | "onRetry"
>) {
  if (
    !isLoading &&
    !isFetchingNextPage &&
    !error &&
    !(hasNextPage && onLoadMore)
  )
    return null;
  const actionClass =
    "min-h-(--control-height-sm) rounded-control px-1.5 text-sm underline underline-offset-2 hover:bg-menu-focus focus-visible:outline-2 focus-visible:outline-ring max-sm:min-h-11 max-sm:min-w-11";
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border px-1.5 py-1 text-sm">
      {error ? (
        <span role="alert" className="min-w-0 break-words text-destructive">
          {error}
        </span>
      ) : null}
      {isLoading || isFetchingNextPage ? (
        <LoadingLine
          label={isFetchingNextPage ? "Loading more…" : "Searching…"}
        />
      ) : error ? (
        onRetry ? (
          <button type="button" className={actionClass} onClick={onRetry}>
            Retry
          </button>
        ) : null
      ) : hasNextPage && onLoadMore ? (
        <button type="button" className={actionClass} onClick={onLoadMore}>
          Load more
        </button>
      ) : null}
    </div>
  );
}

/** Compare the same evidence as the result rows without selecting either record.
 * Keep the current record in view even when it no longer matches the query. */
function PickerComparison({
  items,
  current,
  highlighted,
}: {
  items: readonly ComboboxItem[];
  current: ComboboxItem | undefined;
  highlighted: string | undefined;
}) {
  const [expanded, setExpanded] = React.useState(false);
  const [pinned, setPinned] = React.useState<ComboboxItem>();
  const valid = (item: ComboboxItem) =>
    !item.presentation?.meta && !item.pending && !item.unavailable;
  const base =
    pinned ?? (current && valid(current) ? current : items.find(valid));
  if (!base) return null;
  const candidate =
    items.find(
      (item) => item.id === highlighted && item.id !== base.id && valid(item),
    ) ?? items.find((item) => item.id !== base.id && valid(item));
  if (!candidate && !pinned) return null;
  return (
    <div className="max-h-48 shrink-0 overflow-y-auto border-b border-border text-xs">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
        className="cursor-pointer px-2.5 py-1.5 font-medium text-link"
      >
        Compare records
      </button>
      {expanded && (
        <>
          <div className="grid grid-cols-2 divide-x divide-border bg-muted/40">
            {(candidate ? [base, candidate] : [base]).map((item, index) => (
              <div
                key={item.id}
                className="grid min-w-0 content-start gap-1 px-2.5 py-2 [overflow-wrap:anywhere]"
              >
                <span className="text-muted-foreground">
                  {current?.id === item.id
                    ? "Current"
                    : index === 0
                      ? "Reference"
                      : "Candidate"}
                </span>
                <div className="flex items-start gap-1.5">
                  <PickerVisual item={item} />
                  <strong className="min-w-0 font-medium">{item.name}</strong>
                </div>
                {item.secondary && <span>{item.secondary}</span>}
                {item.detail && (
                  <span className="text-muted-foreground">{item.detail}</span>
                )}
                {item.presentation?.status?.text}
                {item.presentation?.trailing?.map((chip) => (
                  <span
                    key={chip.spoken ?? chip.text}
                    className="font-mono tabular-nums"
                  >
                    {chip.spoken ?? chip.text}
                  </span>
                ))}
                {item.presentation?.disabledReason && (
                  <span className="text-urgency">
                    {item.presentation.disabledReason}
                  </span>
                )}
              </div>
            ))}
          </div>
          <div className="flex items-center justify-between gap-2 px-2.5 py-1.5">
            <span className="text-muted-foreground">
              Highlight a result to compare.
            </span>
            <button
              type="button"
              className="shrink-0 text-link"
              onClick={() => setPinned(pinned ? undefined : candidate)}
            >
              {pinned ? "Reset pair" : "Pin candidate"}
            </button>
          </div>
        </>
      )}{" "}
    </div>
  );
}

/** The popup owns result status and the create transition; the input owns focus. */
function SearchPickerPopup<TId extends string>({
  anchorRef,
  orderedItems,
  records,
  multiple,
  open,
  query,
  selectedId,
  current,
  highlighted,
  renderItem,
  clearable,
  hasValue,
  noun,
  clearLabel,
  clear,
  setQuery,
  changeOpen,
  isLoading,
  error,
  hasNextPage,
  isFetchingNextPage,
  onLoadMore,
  onRetry,
  emptyMessage,
  create,
  isCreating,
  header,
  footer,
  restingId,
}: {
  /** The row Enter picks while nothing is highlighted; drawn as active. */
  restingId?: TId;
  anchorRef: React.RefObject<HTMLDivElement | null>;
  orderedItems: ComboboxItem<TId>[];
  records: boolean;
  multiple: boolean;
  open: boolean;
  query: string;
  selectedId?: TId;
  current?: ComboboxItem<TId>;
  highlighted?: TId;
  renderItem?: (item: ComboboxItem<TId>) => React.ReactNode;
  clearable?: boolean;
  hasValue: boolean;
  noun: string;
  clearLabel: string;
  clear: () => void;
  setQuery: (query: string) => void;
  changeOpen: (open: boolean) => void;
  isLoading?: boolean;
  error?: string | null;
  hasNextPage?: boolean;
  isFetchingNextPage?: boolean;
  onLoadMore?: () => void;
  onRetry?: () => void;

  emptyMessage: string;
  create: CreatePickerItem<TId> | null;
  isCreating: boolean;
  header?: React.ReactNode;
  footer?: React.ReactNode;
}) {
  const listRef = React.useRef<HTMLDivElement>(null);
  const revealed = React.useRef(false);
  const layout = pickerRowLayout(orderedItems);
  React.useEffect(() => {
    if (!open) {
      revealed.current = false;
      return;
    }
    // Wait for the roster and selected-row attributes, then scroll only the
    // list. Repeated renders must not pull someone away from their browsing.
    if (query || isLoading || revealed.current || !selectedId) return;
    const frame = requestAnimationFrame(() => {
      const list = listRef.current;
      const selected = list?.querySelector<HTMLElement>("[data-selected]");
      if (!list || !selected) return;
      const bounds = list.getBoundingClientRect();
      const row = selected.getBoundingClientRect();
      list.scrollTop +=
        row.top - bounds.top - (list.clientHeight - row.height) / 2;
      revealed.current = true;
    });
    return () => cancelAnimationFrame(frame);
  }, [open, query, isLoading, selectedId, orderedItems]);
  const paging = usePickerPaging({
    hasNextPage,
    isFetchingNextPage,
    isLoading,
    error,
    onLoadMore,
    query,
    count: orderedItems.length,
  });
  return (
    <ComboboxPrimitive.Portal>
      <ComboboxPrimitive.Positioner
        side="bottom"
        sideOffset={4}
        align="start"
        collisionPadding={8}
        anchor={anchorRef}
        // Marks the portaled dropdown so cell-editor-overlay's click-outside
        // check (DOM containment) doesn't treat clicks in here as "outside".
        data-combobox-popup=""
        // z-[200]: paints above CellEditorOverlay (z-100).
        className="isolate z-[200]"
      >
        <ComboboxPrimitive.Popup
          className={cn(popupClass, popupWidthClass(records, layout))}
        >
          {header ? (
            <div className="flex shrink-0 flex-col gap-1.5 border-b border-border px-1.5 py-1.5">
              {header}
            </div>
          ) : null}
          {records && open && !multiple && !error && !isLoading ? (
            <PickerComparison
              items={orderedItems}
              current={current}
              highlighted={highlighted}
            />
          ) : null}
          {clearable && hasValue ? (
            <button
              type="button"
              aria-label={clearLabel}
              className="flex min-h-7.5 w-full shrink-0 items-center gap-2 border-b border-border px-2.5 text-start text-sm text-muted-foreground hover:bg-menu-focus hover:text-foreground max-sm:min-h-11"
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                clear();
                setQuery("");
                changeOpen(false);
              }}
            >
              <CloseIcon aria-hidden className="size-3.5" />
              {clearLabel}
            </button>
          ) : null}
          <ComboboxPrimitive.List
            ref={listRef}
            className={listClass}
            onScroll={paging.onScroll}
          >
            {orderedItems.map((item, index) => (
              <React.Fragment key={item.id}>
                <PickerRowPreamble
                  item={item}
                  previous={orderedItems[index - 1]}
                />
                <ComboboxPrimitive.Item
                  value={item}
                  disabled={item.presentation?.disabledReason != null}
                  aria-label={rowAriaLabel(item)}
                  className={cn(
                    rowClass(
                      item.presentation?.meta === true,
                      renderItem != null,
                    ),
                    // Enter picks this row; it reads active, never selected.
                    item.id === restingId && "bg-menu-focus text-foreground",
                  )}
                  style={rowStyle(item)}
                >
                  <span className="flex w-5 shrink-0 items-center justify-center">
                    <PickerVisual item={item} size={20} />
                  </span>
                  <PickerRowContent
                    item={item}
                    renderItem={renderItem}
                    layout={layout}
                    highlightTerms={splitHighlightTerms(query)}
                  />
                  <span className="flex w-3.5 shrink-0 items-center justify-center">
                    <ComboboxPrimitive.ItemIndicator>
                      <CheckIcon className="size-3.5" />
                    </ComboboxPrimitive.ItemIndicator>
                  </span>
                </ComboboxPrimitive.Item>
              </React.Fragment>
            ))}
            {create ? (
              <ComboboxPrimitive.Item
                value={create.row}
                disabled={isCreating}
                aria-label={`Create ${noun}: ${create.name}`}
                className={cn(
                  rowClass(false, false),
                  orderedItems.length > 0 && "mt-1",
                )}
              >
                <span className="flex w-5 shrink-0 items-center justify-center">
                  <AddIcon aria-hidden className="size-3.5" />
                </span>
                <span className="min-w-0 flex-1 break-words whitespace-normal">
                  {isCreating
                    ? `Creating ${noun}…`
                    : `Create ${noun}: ${create.name}`}
                </span>
              </ComboboxPrimitive.Item>
            ) : null}
          </ComboboxPrimitive.List>
          <PickerRosterStatus
            isLoading={isLoading}
            isFetchingNextPage={isFetchingNextPage}
            error={error}
            hasNextPage={hasNextPage}
            onLoadMore={onLoadMore ? paging.loadMore : undefined}
            onRetry={onRetry}
          />
          {/* The mounted `Combobox.Empty` part registers the popup's empty
              state; a plain element lets Escape close the parent dialog. */}
          <ComboboxPrimitive.Empty>
            {!isLoading &&
            !isFetchingNextPage &&
            !hasNextPage &&
            !error &&
            !create ? (
              <div className="shrink-0 border-t border-border px-2.5 py-2 text-sm text-muted-foreground">
                {emptyMessage}
              </div>
            ) : null}
          </ComboboxPrimitive.Empty>
          {footer ? (
            <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border px-1.5 py-1">
              {footer}
            </div>
          ) : records && orderedItems.length > 0 ? (
            <PickerKeyHints multiple={multiple} />
          ) : null}
        </ComboboxPrimitive.Popup>
      </ComboboxPrimitive.Positioner>
    </ComboboxPrimitive.Portal>
  );
}

// Base UI synchronizes these functions into its store; rerenders must not
// create new identities and recursively notify its subscribers.
const pickerItemLabel = (item: ComboboxItem) => item.name;
const pickerItemValue = (item: ComboboxItem) => item.id;
const pickerItemsEqual = (item: ComboboxItem, selected: ComboboxItem) =>
  item.id === selected.id;

/** A selected record or option inside a multiple field: Base UI's chip
 * parts, so Backspace in the empty input and arrow keys reach the chips. */
function SelectionChip({ item }: { item: ComboboxItem }) {
  const name = item.pending ? "Loading…" : item.name;
  return (
    <ComboboxPrimitive.Chip className="inline-flex h-5 max-w-40 shrink-0 items-center gap-1 rounded-chip bg-well ps-1 pe-0.5 text-xs outline-none data-highlighted:bg-menu-focus">
      <PickerVisual item={item} size={16} />
      <span className="min-w-0 truncate">{name}</span>
      <ComboboxPrimitive.ChipRemove
        aria-label={`Remove ${item.pending ? "selection" : item.name}`}
        // 16px glyph; a 24px desktop and 44px phone target around it.
        className="relative flex size-4 items-center justify-center rounded-chip text-muted-foreground before:absolute before:-inset-1 before:content-[''] hover:bg-sheet hover:text-foreground max-sm:before:-inset-[14px]"
      >
        <CloseIcon aria-hidden className="size-3" />
      </ComboboxPrimitive.ChipRemove>
    </ComboboxPrimitive.Chip>
  );
}

/**
 * The input is both the closed display and the open search field, so opening
 * an editor never introduces a second focus target. In `multiple` the input
 * only ever holds the query; selected rows are chips before it.
 */
function SearchPicker<TId extends string>({
  inputId,
  inputRef: fieldRef,
  "aria-describedby": ariaDescribedBy,
  "aria-invalid": ariaInvalid,
  records,
  label,
  multiple,
  items,
  values,
  setValues,
  onSearchChange,
  onOpenChange,
  onCreateNew,
  isLoading,
  error,
  hasNextPage,
  isFetchingNextPage,
  onLoadMore,
  onRetry,
  renderItem,
  compact,
  openOnMount,
  placeholder,
  clearable,
  disabled,
  className,
  header,
  footer,
  enterPicks,
}: ResolvedPickerProps<TId>) {
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState("");
  const [highlighted, setHighlighted] = React.useState<TId>();
  const [debouncedQuery] = useDebouncedValue(query, { wait: 150 });
  const anchorRef = React.useRef<HTMLDivElement>(null);
  const inputRef = React.useRef<HTMLInputElement>(null);
  const setInputRef = React.useCallback(
    (input: HTMLInputElement | null) => {
      inputRef.current = input;
      fieldRef?.(input);
    },
    [fieldRef],
  );
  const single = multiple ? undefined : values[0];

  const { ariaLabel, noun, clearLabel, placeholderDefault } = pickerNaming(
    records,
    label,
  );

  const inputValue = open || multiple ? query : selectedLabelOf(single);

  const visibleItems = React.useMemo(() => {
    // Server search owns the roster, but rows pinned ahead of it (a guess)
    // still have to match what is typed.
    const roster = onSearchChange
      ? items.filter(
          (item) =>
            (item.presentation?.group?.order ?? 0) >= 0 ||
            matchesPickerItem(item, query),
        )
      : items.filter((item) => matchesPickerItem(item, query));
    if (query.trim() !== "") return roster;
    const missing = values.filter(
      (value) => !value.pending && !roster.some((item) => item.id === value.id),
    );
    return missing.length > 0 ? [...missing, ...roster] : roster;
  }, [items, onSearchChange, query, values]);

  const orderedItems = React.useMemo(
    () => sortByGroup(visibleItems),
    [visibleItems],
  );

  React.useEffect(() => {
    if (open) onSearchChange?.(debouncedQuery);
  }, [debouncedQuery, onSearchChange, open]);

  const normalizedQuery = query.trim();
  const exactName = visibleItems.some(
    (item) =>
      item.name.trim().toLocaleLowerCase() ===
      normalizedQuery.toLocaleLowerCase(),
  );
  const parsedCode = parseShortcode(normalizedQuery);
  // The manifest prefix carries its dash ("PRD-").
  const entityPrefix = records ? records.codePrefix.replace(/-$/u, "") : null;
  const wrongPrefix =
    records != null &&
    parsedCode != null &&
    parsedCode.type !== records.codeType;
  const searchingForCode =
    normalizedQuery !== "" &&
    (parsedCode != null ||
      (entityPrefix != null &&
        normalizedQuery.toUpperCase().startsWith(`${entityPrefix}-`)));
  const searchSettled =
    onSearchChange == null ||
    normalizedQuery.toLocaleLowerCase() ===
      debouncedQuery.trim().toLocaleLowerCase();
  const canCreate =
    onCreateNew != null &&
    normalizedQuery !== "" &&
    !exactName &&
    !searchingForCode &&
    searchSettled &&
    !isLoading;

  const exposeDialog = useEnclosingDialogExposure(inputRef);
  const changeOpen = React.useCallback(
    (nextOpen: boolean) => {
      exposeDialog(nextOpen);
      setOpen(nextOpen);
      if (nextOpen) {
        setQuery("");
        onSearchChange?.("");
        requestAnimationFrame(() => inputRef.current?.focus());
      }
      onOpenChange?.(nextOpen);
    },
    [exposeDialog, onOpenChange, onSearchChange],
  );

  // Once per mount: a caller's search callback changes identity as its
  // results load, and re-opening would wipe the query being typed.
  const openedOnMount = React.useRef(false);
  React.useEffect(() => {
    if (!openOnMount || openedOnMount.current) return;
    openedOnMount.current = true;
    changeOpen(true);
  }, [openOnMount, changeOpen]);

  const emptyMessage = wrongPrefix
    ? `${normalizedQuery.toUpperCase()} is not a ${entityPrefix} code.`
    : `No ${noun} found.`;

  const clear = () => setValues([]);
  const addCreated = (item: ComboboxItem<TId>) =>
    setValues(multiple ? [...values, item] : [item]);

  const create = React.useMemo<CreatePickerItem<TId> | null>(
    () =>
      canCreate
        ? {
            name: normalizedQuery,
            // SAFETY: the sentinel id never leaves the picker; selecting it
            // runs `runCreate` instead of reaching `setValues`.
            row: { id: CREATE_ROW_ID as TId, name: normalizedQuery },
          }
        : null,
    [canCreate, normalizedQuery],
  );
  const listItems = React.useMemo(
    () => (create ? [...orderedItems, create.row] : orderedItems),
    [create, orderedItems],
  );
  const [isCreating, setIsCreating] = React.useState(false);
  const runCreate = async (name: string) => {
    if (!onCreateNew || isCreating) return;
    setIsCreating(true);
    changeOpen(false);
    try {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
      addCreated(await onCreateNew(name));
      setQuery("");
    } catch {
      // SILENT: every `onCreate` implementation (useEntityCommands.create's
      // mutateAsync, or the vendor picker's local echo) already surfaces its
      // own failure toast; this catch only reopens the combobox with the
      // typed name so the person can retry.
      changeOpen(true);
      setQuery(name);
    } finally {
      setIsCreating(false);
    }
  };

  const input = (
    <ComboboxPrimitive.Input
      id={inputId}
      ref={setInputRef}
      onKeyDown={(event) => {
        // A closed combobox would otherwise clear the saved selection and
        // consume Escape before the enclosing editor can dismiss itself.
        if (
          event.key === "Escape" &&
          !open &&
          event.currentTarget.closest('dialog, [role="dialog"]')
        ) {
          event.preventBaseUIHandler();
          return;
        }
        if (
          event.key !== "Enter" ||
          enterPicks === undefined ||
          multiple ||
          query.trim() !== "" ||
          highlighted !== undefined
        )
          return;
        const guess = orderedItems.find((item) => item.id === enterPicks);
        if (!guess) return;
        event.preventDefault();
        setValues([guess]);
        setQuery("");
        changeOpen(false);
      }}
      aria-label={ariaLabel}
      aria-describedby={ariaDescribedBy}
      aria-invalid={ariaInvalid || undefined}
      placeholder={
        single?.pending
          ? "Loading…"
          : multiple && values.length > 0
            ? undefined
            : (placeholder ?? placeholderDefault)
      }
      className={cn(
        // A floor so a field squeezed into a narrow cell (a recipe
        // ingredient row) keeps its text; the caret and clear give way.
        "h-full min-w-12 flex-1 border-0 bg-transparent p-0 shadow-none outline-none placeholder:text-muted-foreground",
        multiple && "min-w-16",
      )}
    />
  );

  const field = (
    <ComboboxPrimitive.InputGroup
      ref={anchorRef}
      {...compositeInputProps}
      className={cn(fieldFrameClass(compact), multiple && "flex-wrap py-0.5")}
    >
      {multiple ? (
        <ComboboxPrimitive.Chips className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
          {values.map((value) => (
            <SelectionChip key={value.id} item={value} />
          ))}
          {input}
        </ComboboxPrimitive.Chips>
      ) : (
        <>
          {open ? null : <SelectedLead value={single} />}
          {input}
        </>
      )}
      {open || multiple ? null : <SelectedTrailing value={single} />}
      {clearable && values.length > 0 ? (
        <ComboboxPrimitive.Clear
          aria-label={clearLabel}
          // 24px wide like the caret; shrinks away in a squeezed field, where
          // the popup keeps its Clear row.
          className="flex h-full w-6 min-w-0 shrink items-center justify-center overflow-hidden text-muted-foreground transition-colors hover:text-foreground max-sm:min-h-11 max-sm:w-11"
          onMouseDown={(event) => event.preventDefault()}
          onClick={(event) => {
            event.stopPropagation();
            clear();
            setQuery("");
          }}
        >
          <CloseIcon aria-hidden className="size-3.5" />
        </ComboboxPrimitive.Clear>
      ) : null}
      <ComboboxPrimitive.Trigger
        aria-label={`Show ${noun} options`}
        className="flex h-full w-6 min-w-0 shrink items-center justify-center overflow-hidden max-sm:w-11"
      >
        <CaretGlyph open={open} />
      </ComboboxPrimitive.Trigger>
    </ComboboxPrimitive.InputGroup>
  );

  const popup = (
    <SearchPickerPopup
      restingId={
        enterPicks !== undefined &&
        !multiple &&
        query.trim() === "" &&
        highlighted === undefined
          ? enterPicks
          : undefined
      }
      anchorRef={anchorRef}
      orderedItems={orderedItems}
      records={records != null}
      multiple={multiple}
      open={open}
      query={query}
      selectedId={values[0]?.id}
      current={single}
      highlighted={highlighted}
      renderItem={renderItem}
      clearable={clearable}
      hasValue={values.length > 0}
      noun={noun}
      clearLabel={clearLabel}
      clear={clear}
      setQuery={setQuery}
      changeOpen={changeOpen}
      isLoading={isLoading}
      error={error}
      hasNextPage={hasNextPage}
      isFetchingNextPage={isFetchingNextPage}
      onLoadMore={onLoadMore}
      onRetry={onRetry}
      emptyMessage={emptyMessage}
      create={create}
      isCreating={isCreating}
      header={header}
      footer={footer}
    />
  );

  const shared = {
    items: listItems,
    filteredItems: listItems,
    filter: null,
    inputValue,
    onInputValueChange: (nextQuery: string) => {
      if (isCreating || (!open && !multiple)) return;
      setQuery(nextQuery);
    },
    itemToStringLabel: pickerItemLabel,
    itemToStringValue: pickerItemValue,
    isItemEqualToValue: pickerItemsEqual,
    open,
    onOpenChange: changeOpen,
    openOnInputClick: true,
    modal: false,
    autoHighlight: query.trim() !== "",
    onItemHighlighted: (item: ComboboxItem<TId> | undefined) =>
      setHighlighted(item?.id),
    disabled,
  } as const;

  return (
    <div className={cn("w-full min-w-0", className)}>
      {multiple ? (
        <ComboboxPrimitive.Root<ComboboxItem<TId>, true>
          {...shared}
          multiple
          value={values}
          onValueChange={(next) => {
            if (next.some(isCreateRow)) {
              if (create) void runCreate(create.name);
              return;
            }
            setValues(next);
            setQuery("");
          }}
        >
          {field}
          {popup}
        </ComboboxPrimitive.Root>
      ) : (
        <ComboboxPrimitive.Root<ComboboxItem<TId>>
          {...shared}
          value={single ?? null}
          onValueChange={(next) => {
            if (isCreateRow(next)) {
              if (create) void runCreate(create.name);
              return;
            }
            setValues(next ? [next] : []);
            setQuery("");
            changeOpen(false);
          }}
        >
          {field}
          {popup}
        </ComboboxPrimitive.Root>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Inline presentation
// ---------------------------------------------------------------------------

/** A roster this short reads at a glance; longer ones get a search input. */
const INLINE_SEARCH_THRESHOLD = 8;

/**
 * The search picker's list rendered in place: Base UI's inline combobox, so
 * arrow keys, typeahead and selection behave as in the popup. Used where the
 * editor is already open (a Filters panel row), so a closed field would only
 * be a second step.
 */
function InlinePicker<TId extends string>({
  inputId,
  inputRef: fieldRef,
  "aria-describedby": ariaDescribedBy,
  records,
  label,
  checklist = false,
  multiple,
  items,
  values,
  setValues,
  onSearchChange,
  isLoading,
  error,
  hasNextPage,
  isFetchingNextPage,
  onLoadMore,
  onRetry,
  renderItem,
  disabled,
  className,
  header,
  footer,
}: ResolvedPickerProps<TId>) {
  const [query, setQuery] = React.useState("");
  const [debouncedQuery] = useDebouncedValue(query, { wait: 150 });
  const { ariaLabel, noun } = pickerNaming(records, label);
  const searchable =
    onSearchChange != null ||
    records != null ||
    items.length > INLINE_SEARCH_THRESHOLD;
  React.useEffect(() => {
    onSearchChange?.(debouncedQuery);
  }, [debouncedQuery, onSearchChange]);
  const visibleItems = React.useMemo(() => {
    // Server search owns the roster, but rows pinned ahead of it (a guess)
    // still have to match what is typed.
    const roster = onSearchChange
      ? items.filter(
          (item) =>
            (item.presentation?.group?.order ?? 0) >= 0 ||
            matchesPickerItem(item, query),
        )
      : items.filter((item) => matchesPickerItem(item, query));
    if (query.trim() !== "") return roster;
    // A picked record the roster has not loaded still shows, so it can be
    // unchecked.
    const missing = values.filter(
      (value) => !value.pending && !roster.some((item) => item.id === value.id),
    );
    return missing.length > 0 ? [...missing, ...roster] : roster;
  }, [items, onSearchChange, query, values]);
  const orderedItems = React.useMemo(
    () => sortByGroup(visibleItems),
    [visibleItems],
  );
  const paging = usePickerPaging({
    hasNextPage,
    isFetchingNextPage,
    isLoading,
    error,
    onLoadMore,
    query,
    count: orderedItems.length,
  });
  const layout = pickerRowLayout(orderedItems);
  const shared = {
    inline: true,
    open: true,
    items: orderedItems,
    filteredItems: orderedItems,
    filter: null,
    inputValue: query,
    onInputValueChange: (next: string) => setQuery(next),
    itemToStringLabel: pickerItemLabel,
    itemToStringValue: pickerItemValue,
    isItemEqualToValue: pickerItemsEqual,
    autoHighlight: query.trim() !== "",
    disabled,
  } as const;
  const body = (
    <>
      {header ? (
        <div className="flex flex-col gap-1.5 pb-1.5">{header}</div>
      ) : null}
      {searchable ? (
        <div className="relative flex items-center pb-1">
          <SearchIcon
            aria-hidden
            className="pointer-events-none absolute start-2 size-3.5 text-muted-foreground"
          />
          <ComboboxPrimitive.Input
            id={inputId}
            ref={fieldRef}
            aria-label={ariaLabel}
            aria-describedby={ariaDescribedBy}
            placeholder={`Search ${noun}…`}
            className={cn(
              fieldFrameClass(true),
              "h-7 ps-7 outline-none placeholder:text-muted-foreground",
            )}
          />
        </div>
      ) : (
        // A short roster has no search field, but the input still owns
        // keyboard focus and arrow-key navigation; without it no option is
        // reachable from the keyboard.
        <ComboboxPrimitive.Input
          id={inputId}
          ref={fieldRef}
          aria-label={ariaLabel}
          aria-describedby={ariaDescribedBy}
          readOnly
          className="sr-only"
        />
      )}
      <ComboboxPrimitive.List
        onScroll={paging.onScroll}
        className="max-h-64 overflow-y-auto overscroll-contain rounded-control outline-none [input:focus-visible+&]:ring-2 [input:focus-visible+&]:ring-ring"
      >
        {orderedItems.map((item, index) => (
          <React.Fragment key={item.id}>
            <PickerRowPreamble item={item} previous={orderedItems[index - 1]} />
            <ComboboxPrimitive.Item
              value={item}
              disabled={item.presentation?.disabledReason != null}
              aria-label={rowAriaLabel(item)}
              className={cn(
                rowClass(item.presentation?.meta === true, renderItem != null),
                checklist && "min-h-6 py-0",
              )}
              style={rowStyle(item)}
            >
              {checklist && (
                <span
                  aria-hidden
                  className="flex size-3.5 shrink-0 items-center justify-center rounded-chip border border-input-border in-aria-selected:border-foreground in-aria-selected:bg-foreground in-aria-selected:text-background"
                >
                  <ComboboxPrimitive.ItemIndicator>
                    <CheckIcon className="size-3" />
                  </ComboboxPrimitive.ItemIndicator>
                </span>
              )}
              {(!checklist || !renderItem) && (
                <span
                  className={cn(
                    "flex shrink-0 items-center justify-center",
                    checklist ? "w-4" : "w-5",
                  )}
                >
                  <PickerVisual item={item} size={checklist ? 16 : 20} />
                </span>
              )}
              <PickerRowContent
                item={item}
                renderItem={renderItem}
                layout={layout}
                highlightTerms={splitHighlightTerms(query)}
              />
              {!checklist && (
                <span className="flex w-3.5 shrink-0 items-center justify-center">
                  <ComboboxPrimitive.ItemIndicator>
                    <CheckIcon className="size-3.5" />
                  </ComboboxPrimitive.ItemIndicator>
                </span>
              )}
            </ComboboxPrimitive.Item>
          </React.Fragment>
        ))}
      </ComboboxPrimitive.List>
      <PickerRosterStatus
        isLoading={isLoading}
        isFetchingNextPage={isFetchingNextPage}
        error={error}
        hasNextPage={hasNextPage}
        onLoadMore={onLoadMore ? paging.loadMore : undefined}
        onRetry={onRetry}
      />
      {!isLoading &&
      !isFetchingNextPage &&
      !hasNextPage &&
      !error &&
      orderedItems.length === 0 ? (
        <div className="px-1.5 py-1.5 text-xs text-muted-foreground">
          No {noun} found.
        </div>
      ) : null}
      {footer ? (
        <div className="flex items-center justify-between gap-2 pt-1">
          {footer}
        </div>
      ) : null}
    </>
  );
  return (
    <div className={cn("flex w-full min-w-0 flex-col", className)}>
      {multiple ? (
        <ComboboxPrimitive.Root<ComboboxItem<TId>, true>
          {...shared}
          multiple
          value={values}
          onValueChange={(next) => setValues(next)}
        >
          {body}
        </ComboboxPrimitive.Root>
      ) : (
        <ComboboxPrimitive.Root<ComboboxItem<TId>>
          {...shared}
          value={values[0] ?? null}
          onValueChange={(next) => setValues(next ? [next] : [])}
        >
          {body}
        </ComboboxPrimitive.Root>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Choose mode
// ---------------------------------------------------------------------------

/**
 * Base UI `Select`, not a read-only Combobox: Combobox's root `readOnly`
 * blocks selection itself, and its input treats Home/End as caret movement.
 * `Select` gives the native-select keyboard contract — arrows, Home/End,
 * letter typeahead, Enter/Space — with no soft keyboard on a phone.
 */
function ChoosePicker<TId extends string>({
  inputId,
  inputRef,
  "aria-describedby": ariaDescribedBy,
  "aria-invalid": ariaInvalid,
  records,
  label,
  items,
  values,
  setValues,
  onOpenChange,
  openOnMount,
  renderItem,
  compact,
  placeholder,
  clearable,
  disabled,
  className,
  header,
  footer,
}: ResolvedPickerProps<TId>) {
  const [open, setOpen] = React.useState(openOnMount ?? false);
  const anchorRef = React.useRef<HTMLDivElement>(null);
  const value = values[0];
  const { ariaLabel, clearLabel, placeholderDefault } = pickerNaming(
    records,
    label,
  );
  const labels = React.useMemo(
    () => items.map((item) => ({ value: item.id, label: item.name })),
    [items],
  );
  const orderedItems = React.useMemo(() => sortByGroup(items), [items]);
  const layout = pickerRowLayout(orderedItems);

  return (
    <div className={cn("w-full min-w-0", className)}>
      <SelectPrimitive.Root<string>
        items={labels}
        value={value?.id ?? null}
        onValueChange={(id) => {
          const next = items.find((item) => item.id === id);
          setValues(next ? [next] : []);
        }}
        open={open}
        onOpenChange={(nextOpen) => {
          setOpen(nextOpen);
          onOpenChange?.(nextOpen);
        }}
        modal={false}
        disabled={disabled}
      >
        <div
          ref={anchorRef}
          {...compositeInputProps}
          className={fieldFrameClass(compact)}
        >
          <SelectPrimitive.Trigger
            id={inputId}
            ref={inputRef}
            aria-label={ariaLabel}
            aria-describedby={ariaDescribedBy}
            aria-invalid={ariaInvalid || undefined}
            className="flex min-w-0 flex-1 items-center gap-1.5 self-stretch text-start outline-none"
          >
            <SelectedLead value={value} />
            <span
              className={cn(
                "min-w-0 flex-1 truncate",
                (!value || value.pending) && "text-muted-foreground",
              )}
            >
              {value?.pending
                ? "Loading…"
                : value
                  ? selectedLabelOf(value)
                  : (placeholder ?? placeholderDefault)}
            </span>
            <SelectedTrailing value={value} />
            {/* Room for the Clear button, which sits over the trigger's end
                just before the caret, as in the search field. */}
            {clearable && value ? (
              <span aria-hidden className="w-6 shrink-0 max-sm:w-11" />
            ) : null}
            <span className="flex h-full min-w-6 shrink-0 items-center justify-center max-sm:min-w-11">
              <CaretGlyph open={open} />
            </span>
          </SelectPrimitive.Trigger>
          {clearable && value ? (
            <button
              type="button"
              aria-label={clearLabel}
              disabled={disabled}
              className="absolute inset-y-0 end-6 flex w-6 items-center justify-center text-muted-foreground transition-colors hover:text-foreground max-sm:end-11 max-sm:w-11"
              onClick={() => setValues([])}
            >
              <CloseIcon aria-hidden className="size-3.5" />
            </button>
          ) : null}
        </div>
        <SelectPrimitive.Portal>
          <SelectPrimitive.Positioner
            side="bottom"
            sideOffset={4}
            align="start"
            collisionPadding={8}
            anchor={anchorRef}
            alignItemWithTrigger={false}
            data-combobox-popup=""
            className="isolate z-[200]"
          >
            <SelectPrimitive.Popup
              className={cn(
                popupClass,
                popupWidthClass(records != null, layout),
              )}
            >
              {header ? (
                <div className="flex shrink-0 flex-col gap-1.5 border-b border-border px-1.5 py-1.5">
                  {header}
                </div>
              ) : null}
              <SelectPrimitive.List className={listClass}>
                {orderedItems.map((item, index) => (
                  <React.Fragment key={item.id}>
                    <PickerRowPreamble
                      item={item}
                      previous={orderedItems[index - 1]}
                    />
                    <SelectPrimitive.Item
                      value={item.id}
                      label={item.name}
                      disabled={item.presentation?.disabledReason != null}
                      aria-label={rowAriaLabel(item)}
                      className={rowClass(
                        item.presentation?.meta === true,
                        renderItem != null,
                      )}
                      style={rowStyle(item)}
                    >
                      <span className="flex w-5 shrink-0 items-center justify-center">
                        <PickerVisual item={item} size={20} />
                      </span>
                      <PickerRowContent
                        item={item}
                        renderItem={renderItem}
                        layout={layout}
                      />
                      <span className="flex w-3.5 shrink-0 items-center justify-center">
                        <SelectPrimitive.ItemIndicator>
                          <CheckIcon className="size-3.5" />
                        </SelectPrimitive.ItemIndicator>
                      </span>
                    </SelectPrimitive.Item>
                  </React.Fragment>
                ))}
              </SelectPrimitive.List>
              {footer ? (
                <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border px-1.5 py-1">
                  {footer}
                </div>
              ) : null}
            </SelectPrimitive.Popup>
          </SelectPrimitive.Positioner>
        </SelectPrimitive.Portal>
      </SelectPrimitive.Root>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Segmented mode
// ---------------------------------------------------------------------------

/**
 * Every option inline as one bordered button group — for a handful of view
 * modes or formats where seeing all choices is the point. Arrow keys move
 * between segments; a segment is never deselected.
 */
function SegmentedPicker<TId extends string>({
  inputId,
  inputRef,
  "aria-describedby": ariaDescribedBy,
  "aria-invalid": ariaInvalid,
  records,
  label,
  items,
  values,
  setValues,
  iconOnlyOnPhone,
  disabled,
  className,
}: ResolvedPickerProps<TId>) {
  const { ariaLabel } = pickerNaming(records, label);
  const value = values[0];
  return (
    <ToggleGroup
      aria-label={ariaLabel}
      aria-describedby={ariaDescribedBy}
      aria-invalid={ariaInvalid || undefined}
      className={cn(
        "w-fit",
        ariaInvalid && "rounded-full ring-1 ring-destructive",
        className,
      )}
      variant="pill"
      size="sm"
      value={value ? [value.id] : []}
      disabled={disabled}
      onValueChange={(ids: string[]) => {
        const next = items.find((item) => item.id === ids[0]);
        if (next) setValues([next]);
      }}
    >
      {items.map((item, index) => (
        <ToggleGroupItem
          key={item.id}
          // The first segment takes the field's id so a `<label htmlFor>` and
          // form error focus land on the group's entry point.
          id={index === 0 ? inputId : undefined}
          ref={index === 0 ? inputRef : undefined}
          value={item.id}
          aria-label={rowAriaLabel(item)}
          // A disabled choice stays visible; its reason is the caller's line.
          disabled={item.presentation?.disabledReason != null}
          // Phone touch floor; desktop segments stay compact (DESIGN.md).
          className="min-h-11 min-w-11 gap-1.5 md:min-h-0 md:min-w-0"
        >
          <PickerVisual item={item} size={16} />
          <span
            className={cn(
              iconOnlyOnPhone && (item.icon || item.thumb) && "max-md:sr-only",
            )}
          >
            {item.presentation?.rowLabel ?? item.name}
          </span>
          {/* An option's `hint` (a count) trails its segment, as in the lists. */}
          {item.presentation?.trailing?.map((chip) => (
            <span
              key={chip.text}
              aria-hidden
              className="text-muted-foreground tabular-nums"
            >
              {chip.text}
            </span>
          ))}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}
