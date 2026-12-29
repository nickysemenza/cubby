"use client";

import type { Amount } from "@cubby/schemas/codec";
import {
  dateRangeSchema,
  dateRangeFromDates,
  type CalendarDateRange,
} from "@cubby/schemas/date-range";
import type { UnitMapping } from "@cubby/schemas/unitmapping";
import { cn } from "cn";
import { useId } from "react";
import type React from "react";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import type { FieldSuggestionSource } from "~/entity/suggestions/field-suggestion";
import { useFieldGuess } from "~/entity/suggestions/field-suggestion-apply";
import { focusOnMount } from "~/lib/hooks/focus-on-mount";
import { DatePickerInput } from "~/ui/data-ink/date-picker-input";
import { DateSpanInput } from "~/ui/data-ink/date-span-input";
import {
  type EditTriggerMode,
  renderCellEditDisplay,
  useCellEditTriggerPresentation,
} from "~/ui/data-ink/table/cell-edit-trigger";
import {
  CellEditorFailureContext,
  CellEditorPendingContext,
} from "~/ui/data-ink/table/cell-editor-overlay";
import { CellEditorOverlay } from "~/ui/data-ink/table/cell-editor-overlay";
import { InlineEditActions } from "~/ui/forms/inline-edit-actions";
import { NumberInput } from "~/ui/forms/number-input";
import { Picker } from "~/ui/forms/picker";
import type { PickerOption } from "~/ui/forms/picker-option";
import { CloseIcon } from "~/ui/icons/close.gen";
import { ResetIcon } from "~/ui/icons/reset.gen";
import { Button } from "~/ui/primitives/button";
import {
  showAmountAndPrice,
  tryFormatAmount,
} from "~/ui/primitives/format-amount";
import { Input } from "~/ui/primitives/input";
import { Textarea } from "~/ui/primitives/textarea";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "~/ui/primitives/tooltip";

export type { PickerOption };

type EditableTextConfig = {
  type: "text";
  prefix?: string;
  step?: string;
  placeholder?: string;
  /**
   * Text-only: render a multi-line <Textarea> editor instead of a single-line
   * <Input>. Commits on blur / Cmd+Enter, cancels on Escape (plain Enter
   * inserts a newline). No-op for `type: "number"`.
   */
  multiline?: boolean;
  rows?: number;
};

type EditableNumberConfig = {
  type: "number";
  prefix?: string;
  step?: string;
  placeholder?: string;
};

type EditableCurrencyConfig = {
  type: "currency";
  /**
   * Offer an explicit clear control beside Save/Cancel that saves null
   * directly, instead of requiring "empty the box, then Save". Needed for a
   * field with a fallback — `Product.price` overrides an Expense-derived
   * price, so an emptied box and a value that merely happens to equal the
   * fallback are visually identical. `label` names the state clearing lands
   * on (e.g. "Revert to $12.00 (derived)") and doubles as the button's
   * accessible name and tooltip, so the control reads as a choice rather
   * than an unlabelled "clear".
   */
  clearable?: { label: string };
};

type EditableSelectConfig = {
  type: "select";
  options: PickerOption[];
  placeholder?: string;
  /**
   * Offer the picker's clear affordance, so a nullable column can be returned
   * to null. Needed by any tri-state field — `Product.stockTracked` encodes
   * "undecided" as null, and without this the editor could only ever move a row
   * *out* of the undecided worklist, never back in.
   */
  clearable?: boolean;
  /** When the field's `control.suggest` exists — queries only while the
   * editor is open (`EditableSelectEditor` pins Cubby's stored guess first
   * in its picker), never at rest. */
  suggest?: FieldSuggestionSource;
};

type EditableDateConfig = {
  type: "date";
  clearable?: boolean;
  clearLabel?: string;
  clearDisabledReason?: string | undefined;
  placeholder?: string;
};

interface EditableCellCommonProps<T> {
  value: T | null;
  onSave: (value: T | null) => Promise<void>;
  renderValue: (value: T | null) => React.ReactNode;
  trigger?: EditTriggerMode;
  autoOpen?: boolean;
}

type EditableTextCellProps = EditableCellCommonProps<string> & {
  config: EditableTextConfig;
  /** Shared record state owns committed values after an awaited save. */
};

type EditableNumberCellProps = EditableCellCommonProps<number> & {
  config: EditableNumberConfig;
};

type EditableSelectCellProps<T extends string = string> =
  EditableCellCommonProps<T> & {
    config: EditableSelectConfig;
  };

type EditableDateCellProps = EditableCellCommonProps<string> & {
  config: EditableDateConfig;
};

type EditableCurrencyCellProps = EditableCellCommonProps<number> & {
  config: EditableCurrencyConfig;
};

type EditableCellProps =
  | EditableTextCellProps
  | EditableNumberCellProps
  | EditableSelectCellProps
  | EditableDateCellProps
  | EditableCurrencyCellProps;

function isSelectCellProps(
  props: EditableCellProps,
): props is EditableSelectCellProps {
  return props.config.type === "select";
}

function isDateCellProps(
  props: EditableCellProps,
): props is EditableDateCellProps {
  return props.config.type === "date";
}

function isTextCellProps(
  props: EditableCellProps,
): props is EditableTextCellProps {
  return props.config.type === "text";
}

export function EditableCell(props: EditableTextCellProps): React.ReactNode;
export function EditableCell(props: EditableNumberCellProps): React.ReactNode;
export function EditableCell<T extends string>(
  props: EditableSelectCellProps<T>,
): React.ReactNode;
export function EditableCell(props: EditableDateCellProps): React.ReactNode;
export function EditableCell(props: EditableCurrencyCellProps): React.ReactNode;
export function EditableCell(props: EditableCellProps) {
  const { autoOpen = false, trigger = "wrap" } = props;
  const [isEditing, setIsEditing] = useState(autoOpen);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const presentation = useCellEditTriggerPresentation();

  return (
    <>
      {renderCellEditDisplay(
        {
          mode: trigger,
          ref: triggerRef,
          onStartEdit: () => setIsEditing(true),
          highlightCoarsePencil: true,
          children: renderEditableValue(props),
        },
        presentation,
      )}
      {autoOpen && <AutoOpenEditor setIsEditing={setIsEditing} />}
      {isEditing && (
        <ActiveCellEditor
          triggerRef={triggerRef}
          setIsEditing={setIsEditing}
          cancelOnOutside={props.config.type !== "date"}
        >
          {(cancel) => renderEditableEditor(props, cancel)}
        </ActiveCellEditor>
      )}
    </>
  );
}

function renderEditableValue(props: EditableCellProps) {
  if (isTextCellProps(props) || isSelectCellProps(props)) {
    return props.renderValue(props.value);
  }
  if (isDateCellProps(props)) return renderMeasurement(props);
  return renderMeasurement(props);
}

function renderMeasurement<T>({
  value,
  renderValue,
}: Pick<EditableCellCommonProps<T>, "value" | "renderValue">) {
  return <span className="tabular-nums">{renderValue(value)}</span>;
}

function renderEditableEditor(props: EditableCellProps, cancel: () => void) {
  if (isSelectCellProps(props)) {
    const { config, value, onSave } = props;
    return (
      <EditableSelectEditor
        value={value}
        onSave={onSave}
        options={config.options}
        placeholder={config.placeholder ?? "Select..."}
        clearable={config.clearable}
        suggest={config.suggest}
        onCancel={cancel}
        onCommit={cancel}
      />
    );
  }

  if (isDateCellProps(props)) {
    const { config, value, onSave } = props;
    return (
      <EditableDateEditor
        value={value}
        onSave={onSave}
        placeholder={config.placeholder}
        clearable={config.clearable}
        clearLabel={config.clearLabel}
        clearDisabledReason={config.clearDisabledReason}
        onCancel={cancel}
        onCommit={cancel}
      />
    );
  }

  if (isTextCellProps(props)) {
    return (
      <EditableInputEditor
        value={props.value}
        onSave={props.onSave}
        config={props.config}
        parseValue={(value) => value}
        onCancel={cancel}
        onCommit={cancel}
      />
    );
  }

  return (
    <EditableInputEditor
      value={props.value}
      onSave={props.onSave}
      config={props.config}
      parseValue={(value) => {
        const parsed = Number.parseFloat(value);
        return Number.isNaN(parsed) ? null : parsed;
      }}
      onCancel={cancel}
      onCommit={cancel}
    />
  );
}

export function useCellEditState() {
  const [isEditing, setIsEditing] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const open = useCallback(() => {
    setIsEditing(true);
  }, []);

  const requestCancel = useCallback((focusOptions?: FocusOptions) => {
    setIsEditing(false);
    triggerRef.current?.focus(focusOptions);
  }, []);
  // Commit handlers pass the saved value; it must never become focus options.
  const cancel = useCallback(() => requestCancel(), [requestCancel]);

  return {
    isEditing,
    open,
    triggerRef,
    cancel,
    requestCancel,
  };
}

/**
 * The one commit body shared by every inline editor (input / select / date /
 * amount / entity / tags). Owns the mid-save lifecycle: an `isPending` flag for
 * disabling the widget, a `pendingRef` re-entrancy guard so a fast second commit
 * can't fire a concurrent `onSave` (previously only the entity editor had this —
 * generalizing it closes the same double-fire hazard everywhere), the
 * unchanged→cancel short-circuit, and inline error feedback that leaves the
 * editor open for a retry.
 *
 * Each editor keeps its own widget, draft state, and unchanged predicate — it
 * passes the predicate result as `opts.unchanged` at the call site.
 */
interface EditorCommit<T> {
  isPending: boolean;
  clearFailure: () => void;
  commit: (next: T, opts?: { unchanged?: boolean }) => Promise<void>;
}

export function useEditorCommit<T>(args: {
  onSave: (next: T) => Promise<void>;
  onCommit: (next: T) => void;
  onCancel: () => void;
}): EditorCommit<T> {
  const { onSave, onCommit, onCancel } = args;
  const [isPending, setIsPending] = useState(false);
  const reportPending = useContext(CellEditorPendingContext);
  const reportFailure = useContext(CellEditorFailureContext);
  useEffect(() => {
    reportPending(isPending);
    return () => reportPending(false);
  }, [isPending, reportPending]);
  const pendingRef = useRef(false);

  const commit = useCallback(
    async function save(next: T, opts?: { unchanged?: boolean }) {
      // Hard re-entrancy guard: a widget that closes synchronously on commit
      // (e.g. a combobox pick) could otherwise dispatch a second commit before
      // the first save resolves.
      if (pendingRef.current) return;
      if (opts?.unchanged) {
        onCancel();
        return;
      }

      pendingRef.current = true;
      setIsPending(true);
      reportFailure(null);
      try {
        await onSave(next);
        onCommit(next);
      } catch (err) {
        // Stay open with state intact so the user can retry or cancel.
        reportFailure({ error: err, retry: () => void save(next) });
      } finally {
        pendingRef.current = false;
        setIsPending(false);
      }
    },
    [onSave, onCommit, onCancel, reportFailure],
  );

  return { isPending, commit, clearFailure: () => reportFailure(null) };
}

function AutoOpenEditor({
  setIsEditing,
}: {
  setIsEditing: (editing: boolean) => void;
}) {
  useEffect(() => setIsEditing(true), [setIsEditing]);
  return null;
}

export function ActiveCellEditor({
  triggerRef,
  setIsEditing,
  cancelOnOutside = true,
  children,
}: {
  triggerRef: React.RefObject<HTMLButtonElement | null>;
  setIsEditing: (editing: boolean) => void;
  cancelOnOutside?: boolean;
  children: (cancel: () => void) => React.ReactNode;
}) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  // An auto-open editor first renders before its trigger ref has attached.
  useLayoutEffect(() => {
    setAnchor(triggerRef.current);
  }, [triggerRef]);

  const requestCancel = useCallback(
    (focusOptions?: FocusOptions) => {
      setIsEditing(false);
      triggerRef.current?.focus(focusOptions);
    },
    [setIsEditing, triggerRef],
  );
  const cancel = useCallback(() => requestCancel(), [requestCancel]);

  return (
    anchor && (
      <CellEditorOverlay
        anchorEl={anchor}
        onRequestCancel={requestCancel}
        cancelOnOutside={cancelOnOutside}
      >
        {children(cancel)}
      </CellEditorOverlay>
    )
  );
}

function EditableInputEditor<T>({
  value,
  onSave,
  config,
  parseValue,
  onCancel,
  onCommit,
}: {
  value: T | null;
  onSave: (value: T | null) => Promise<void>;
  config: EditableTextConfig | EditableNumberConfig | EditableCurrencyConfig;
  parseValue: (value: string) => T | null;
  onCancel: () => void;
  onCommit: (value: T | null) => void;
}) {
  const isCurrency = config.type === "currency";
  const inputType = isCurrency ? "number" : config.type;
  const prefix = isCurrency
    ? "$"
    : "prefix" in config
      ? config.prefix
      : undefined;
  const step = isCurrency ? "0.01" : "step" in config ? config.step : undefined;
  const placeholder = isCurrency
    ? "0.00"
    : "placeholder" in config
      ? config.placeholder
      : undefined;
  const multiline =
    !isCurrency && "multiline" in config ? config.multiline : false;
  const rows = !isCurrency && "rows" in config ? config.rows : undefined;
  const clearLabel =
    config.type === "currency" ? config.clearable?.label : undefined;

  const format: (v: T) => string = String;

  const [inputValue, setInputValue] = useState(() =>
    value !== null ? format(value) : "",
  );
  const { isPending, commit } = useEditorCommit<T | null>({
    onSave,
    onCommit,
    onCancel,
  });

  useEffect(() => {
    if (format && value !== null) {
      setInputValue(format(value));
    } else {
      setInputValue(value !== null ? String(value) : "");
    }
  }, [value, format]);

  const handleSave = useCallback(async () => {
    const trimmed = inputValue.trim();
    const parsed = trimmed === "" ? null : parseValue(trimmed);

    await commit(parsed, {
      unchanged: parsed === value || (parsed === null && value === null),
    });
  }, [inputValue, parseValue, value, commit]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === "Enter") {
        // Multiline: plain Enter inserts a newline; Cmd/Ctrl+Enter commits.
        if (multiline && !(e.metaKey || e.ctrlKey)) return;
        e.preventDefault();
        void handleSave();
      } else if (e.key === "Escape") {
        onCancel();
      }
    },
    [handleSave, onCancel, multiline],
  );

  return (
    // oxlint-disable-next-line jsx-a11y/click-events-have-key-events jsx-a11y/no-static-element-interactions -- Inline table-editor controls own keyboard behavior; this wrapper only blocks the row click.
    <div
      className={cn(
        "inline-flex gap-1",
        multiline ? "items-start" : "items-center",
      )}
      onClick={(e) => e.stopPropagation()}
      onMouseDownCapture={
        multiline
          ? (event) => {
              // Let Save and Cancel handle the click before focus can leave the draft.
              if (
                event.target instanceof Element &&
                event.target.closest("button")
              )
                event.preventDefault();
            }
          : undefined
      }
    >
      {prefix && (
        <span className="text-sm text-muted-foreground">{prefix}</span>
      )}
      {multiline ? (
        <Textarea
          value={inputValue}
          onChange={(e) => setInputValue(e.target.value)}
          onKeyDown={handleKeyDown}
          onBlur={(event) => {
            const next = event.relatedTarget;
            if (
              next instanceof Element &&
              (next.closest("[data-cell-edit-trigger]") ||
                event.currentTarget
                  .closest('[data-slot="cell-editor-overlay"]')
                  ?.contains(next))
            )
              return;
            void handleSave();
          }}
          className="w-64"
          rows={rows ?? 4}
          placeholder={placeholder}
          ref={focusOnMount}
          disabled={isPending}
        />
      ) : (
        <Input
          type={inputType}
          value={inputValue}
          onChange={(e) => setInputValue(e.target.value)}
          onKeyDown={handleKeyDown}
          className="h-7 w-32"
          step={step}
          placeholder={placeholder}
          ref={focusOnMount}
          disabled={isPending}
        />
      )}
      <InlineEditActions
        onSave={() => void handleSave()}
        onCancel={onCancel}
        disabled={isPending}
      />
      {clearLabel && value !== null && (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size="icon"
                variant="ghost"
                aria-label={clearLabel}
                onClick={() => void commit(null)}
                disabled={isPending}
              />
            }
          >
            <ResetIcon className="size-3.5" />
          </TooltipTrigger>
          <TooltipContent side="top">{clearLabel}</TooltipContent>
        </Tooltip>
      )}
    </div>
  );
}

function EditableSelectEditor({
  value,
  onSave,
  options,
  placeholder,
  clearable,
  suggest,
  onCancel,
  onCommit,
}: {
  value: string | null;
  onSave: (value: string | null) => Promise<void>;
  options: PickerOption[];
  placeholder: string;
  clearable?: boolean;
  suggest?: FieldSuggestionSource;
  onCancel: () => void;
  onCommit: (value: string | null) => void;
}) {
  const guess = useFieldGuess(suggest);
  const { pinOptions } = guess;
  const pinned = useMemo(() => pinOptions(options), [pinOptions, options]);
  const { isPending, commit } = useEditorCommit<string | null>({
    onSave,
    onCommit,
    onCancel,
  });

  const handlePick = useCallback(
    (next: string | null) => commit(next, { unchanged: next === value }),
    [value, commit],
  );

  return (
    // oxlint-disable-next-line jsx-a11y/click-events-have-key-events jsx-a11y/no-static-element-interactions -- Inline table-editor controls own keyboard behavior; this wrapper only blocks the row click.
    <div className="flex flex-col gap-1" onClick={(e) => e.stopPropagation()}>
      <div className="inline-flex items-center gap-1">
        <Picker
          options={pinned}
          // Enter fills an empty field with the guess; it never replaces a value.
          enterPicks={value == null || value === "" ? guess.ids[0] : undefined}
          value={value}
          onValueChange={(next) => void handlePick(next)}
          label={placeholder}
          placeholder={placeholder}
          disabled={isPending}
          className="w-48"
          openOnMount
          compact
          clearable={clearable}
        />
        <Button
          size="icon"
          variant="ghost"
          onClick={onCancel}
          disabled={isPending}
          aria-label="Cancel editing"
        >
          <CloseIcon className="size-3.5" />
        </Button>
      </div>
    </div>
  );
}

function EditableDateEditor({
  value,
  onSave,
  placeholder,
  clearable = true,
  clearLabel,
  clearDisabledReason,
  initialText,
  onCancel,
  onCommit,
}: {
  value: string | null;
  onSave: (value: string | null) => Promise<void>;
  placeholder?: string;
  clearable?: boolean;
  clearLabel?: string;
  clearDisabledReason?: string | undefined;
  initialText?: string;
  onCancel: () => void;
  onCommit: (value: string | null) => void;
}) {
  const { isPending, commit } = useEditorCommit<string | null>({
    onSave,
    onCommit,
    onCancel,
  });

  const handleChange = useCallback(
    (next: string | null) => commit(next, { unchanged: next === value }),
    [value, commit],
  );

  return (
    // oxlint-disable-next-line jsx-a11y/click-events-have-key-events jsx-a11y/no-static-element-interactions -- Inline table-editor controls own keyboard behavior; this wrapper only blocks the row click.
    <div
      className="inline-flex items-center gap-1"
      onClick={(e) => e.stopPropagation()}
    >
      <DatePickerInput
        value={value}
        onChange={(next) => void handleChange(next)}
        placeholder={placeholder}
        initialText={initialText}
        clearable={clearable}
        required={!clearable}
        focusOnMount
        className={cn("w-40", isPending && "pointer-events-none opacity-50")}
      />
      {clearable && clearLabel ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={isPending}
          onClick={() => void handleChange(null)}
        >
          {clearLabel}
        </Button>
      ) : null}
      {clearDisabledReason ? (
        <span className="text-xs text-muted-foreground">
          {clearDisabledReason}
        </span>
      ) : null}
    </div>
  );
}

interface EditableAmountCellProps {
  amount: Amount;
  /**
   * Omit entirely for an amount-only display (no price line). An ARRAY (even
   * empty) opts into the price display — showAmountAndPrice treats undefined
   * as "mappings still loading", so hosts that load mappings async must pass
   * `?? []`.
   */
  unitMappings?: UnitMapping[];
  onSave: (newAmount: Amount) => Promise<void>;
  /**
   * Wrap the display-mode content (e.g. in a detail-page link, mirroring
   * createNameColumn's editable renderValue). Edit mode is unaffected.
   */
  renderDisplay?: (content: React.ReactNode) => React.ReactNode;
  trigger?: EditTriggerMode;
}

export function EditableAmountCell({
  amount,
  unitMappings,
  onSave,
  renderDisplay,
  trigger = "wrap",
}: EditableAmountCellProps) {
  const edit = useCellEditState();
  const presentation = useCellEditTriggerPresentation();
  const display =
    unitMappings === undefined
      ? tryFormatAmount(amount)
      : showAmountAndPrice(amount, unitMappings);
  return (
    <>
      {renderCellEditDisplay(
        {
          mode: trigger,
          ref: edit.triggerRef,
          onStartEdit: edit.open,
          highlightCoarsePencil: true,
          children: renderDisplay ? renderDisplay(display) : display,
        },
        presentation,
      )}
      {edit.isEditing && (
        <CellEditorOverlay
          anchorEl={edit.triggerRef.current}
          onRequestCancel={edit.requestCancel}
        >
          <EditableAmountEditor
            amount={amount}
            onSave={onSave}
            onCancel={edit.cancel}
          />
        </CellEditorOverlay>
      )}
    </>
  );
}

function EditableAmountEditor({
  amount,
  onSave,
  onCancel,
}: Pick<EditableAmountCellProps, "amount" | "onSave"> & {
  onCancel: () => void;
}) {
  const [editingValue, setEditingValue] = useState(amount.value);
  const [editingUnit, setEditingUnit] = useState(amount.unit);
  const { isPending, commit, clearFailure } = useEditorCommit<Amount>({
    onSave,
    onCommit: onCancel,
    onCancel,
  });

  const save = useCallback(async () => {
    const newAmount = { value: editingValue, unit: editingUnit.trim() };
    await commit(newAmount, {
      unchanged:
        newAmount.value === amount.value && newAmount.unit === amount.unit,
    });
  }, [editingValue, editingUnit, amount, commit]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === "Enter") {
        e.preventDefault();
        void save();
      } else if (e.key === "Escape") {
        onCancel();
      }
    },
    [save, onCancel],
  );

  return (
    <div className="inline-flex items-center gap-2">
      <NumberInput
        size="xs"
        value={editingValue}
        onValueChange={(next) => {
          clearFailure();
          setEditingValue(next ?? 0);
        }}
        onKeyDown={handleKeyDown}
        className="w-20"
        step="any"
        ref={focusOnMount}
        disabled={isPending}
      />
      <Input
        type="text"
        value={editingUnit}
        onChange={(e) => setEditingUnit(e.target.value)}
        onKeyDown={handleKeyDown}
        className="h-7 w-20"
        placeholder="unit"
        disabled={isPending}
      />
      <InlineEditActions
        onSave={() => void save()}
        onCancel={onCancel}
        disabled={isPending}
      />
    </div>
  );
}

/** The outer cell owns the atomic save; the range picker edits a local draft. */
export function EditableDateRangeCell({
  value,
  onSave,
  renderValue,
  semantics,
}: {
  value: CalendarDateRange | null;
  onSave: (value: CalendarDateRange | null) => Promise<void>;
  renderValue: () => React.ReactNode;
  semantics: "deadline" | "period";
}) {
  const edit = useCellEditState();
  const presentation = useCellEditTriggerPresentation();
  return (
    <>
      {renderCellEditDisplay(
        {
          mode: "wrap",
          ref: edit.triggerRef,
          onStartEdit: edit.open,
          children: renderValue(),
        },
        presentation,
      )}
      {edit.isEditing && (
        <CellEditorOverlay
          anchorEl={edit.triggerRef.current}
          onRequestCancel={edit.requestCancel}
          cancelOnOutside={false}
        >
          <DateRangeCellEditor
            value={value}
            onSave={onSave}
            onCancel={edit.cancel}
            semantics={semantics}
          />
        </CellEditorOverlay>
      )}
    </>
  );
}

function DateRangeCellEditor({
  value,
  onSave,
  onCancel,
  semantics,
}: {
  value: CalendarDateRange | null;
  onSave: (value: CalendarDateRange | null) => Promise<void>;
  onCancel: () => void;
  semantics: "deadline" | "period";
}) {
  const id = useId();
  const [draft, setDraft] = useState(value);
  const { commit, isPending, clearFailure } = useEditorCommit({
    onSave: async (next: CalendarDateRange | null) =>
      onSave(dateRangeSchema.nullable().parse(next)),
    onCancel,
    onCommit: onCancel,
  });
  return (
    <div className="flex items-center gap-1" aria-busy={isPending}>
      <fieldset className="contents" disabled={isPending}>
        <DateSpanInput
          id={id}
          label="Dates"
          semantics={semantics}
          start={draft?.start ?? null}
          end={draft?.end ?? null}
          onChange={({ start, end }) => {
            if (isPending) return;
            clearFailure();
            setDraft(dateRangeFromDates(start, end));
          }}
        />
      </fieldset>
      <InlineEditActions
        onSave={() => void commit(draft)}
        onCancel={onCancel}
        disabled={isPending}
      />
    </div>
  );
}
