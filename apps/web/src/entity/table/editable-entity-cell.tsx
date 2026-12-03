"use client";

import { PencilIcon } from "@phosphor-icons/react/dist/csr/Pencil";
import { XIcon } from "@phosphor-icons/react/dist/csr/X";
import { cn } from "cn";
import type React from "react";
import { useCallback, useState } from "react";

import { entityLabel } from "~/entity/entities";
import { Picker } from "~/entity/picker/picker";
import { useSelectedPickerItems } from "~/entity/picker/selected-items";
import type { FieldSuggestionSource } from "~/entity/suggestions/field-suggestion";
import { useFieldGuess } from "~/entity/suggestions/field-suggestion-apply";
import { Button } from "~/ui/primitives/button";
import { useDenseCell } from "~/ui/values/stacked-value";

import type {
  ComboboxItem,
  PickerEntity,
} from "../../ui/combobox/combobox-types";
import type { CellClipboardSpec } from "../../ui/data-table/cell-clipboard";
import { CellEditTrigger } from "../../ui/data-table/cell-edit-trigger";
import { CellEditorOverlay } from "../../ui/data-table/cell-editor-overlay";
import {
  CellFrame,
  CELL_RAIL_BUTTON_CLASS,
} from "../../ui/data-table/cell-frame";
import {
  cellEditGroup,
  cellEditPencil,
  useCellSurface,
} from "../../ui/data-table/cell-surface";
import { useRowActive } from "../../ui/data-table/row-activity";
import type { SearchProviderProps } from "../picker/with-search-hook";
import { useCellEditState, useEditorCommit } from "./editable-cell";

const NO_ITEMS: readonly ComboboxItem[] = [];

export interface EditableEntityCellProps<TId extends string> {
  /** Current related entity as a combobox item (null = unset). */
  value: ComboboxItem<TId> | null;
  /** Save the new id (null only when `clearable`). */
  onSave: (id: TId | null) => Promise<void>;
  /** WithLocationSearch / WithIngredientSearch / ... — injected so unit tests can stub it. */
  SearchProvider: (props: SearchProviderProps<TId>) => React.ReactNode;
  scope?: SearchProviderProps<TId>["scope"];
  /** Combobox placeholder noun, e.g. "location", "ingredient". */
  label: PickerEntity;
  /** Allow saving null (clear the relation). Without it, an empty selection is a no-op cancel. */
  clearable?: boolean;
  /** Hide rows from the dropdown (e.g. a location can't be its own parent). */
  filterItems?: (item: ComboboxItem<TId>) => boolean;
  renderValue: (value: ComboboxItem<TId> | null) => React.ReactNode;
  /**
   * Display-mode shape. "wrap" (default): the whole rendered value is the
   * edit trigger. "pencil": the rendered value stays outside the trigger
   * (so links inside it remain navigable — interactive-inside-interactive is
   * invalid) and a small always-faint pencil button is the trigger and
   * clipboard target.
   */
  trigger?: "wrap" | "pencil";
  /** Enable cmd-C / cmd-V on the focused trigger. */
  clipboard?: CellClipboardSpec<ComboboxItem<TId> | null>;
  /** When the field's `control.suggest` exists — Cubby's stored guess is read
   * only while the editor is open and pinned first in its picker. */
  suggest?: FieldSuggestionSource;
}

/**
 * Editable cell for a single related entity, backed by an async entity search.
 * Sibling of `EditableCell` (which only supports static option lists) — same
 * trigger / overlay / commit-on-pick / optimistic-display semantics, but the
 * editor is the shared Base UI `Picker`, fed by a `With*Search` render-prop
 * provider.
 */
export function EditableEntityCell<TId extends string>({
  value,
  onSave,
  SearchProvider,
  scope,
  label,
  clearable,
  filterItems,
  renderValue,
  trigger = "wrap",
  clipboard,
  suggest,
}: EditableEntityCellProps<TId>) {
  const displayValue = value;
  const edit = useCellEditState(clipboard);
  const rowActive = useRowActive();
  const dense = useDenseCell();
  const surface = useCellSurface();

  const editor = edit.isEditing && (
    <CellEditorOverlay
      anchorEl={edit.triggerRef.current}
      onRequestCancel={edit.requestCancel}
    >
      <EditableEntityEditor
        value={value}
        onSave={onSave}
        SearchProvider={SearchProvider}
        scope={scope}
        label={label}
        clearable={clearable}
        filterItems={filterItems}
        suggest={suggest}
        onCancel={edit.cancel}
        onCommit={edit.cancel}
      />
    </CellEditorOverlay>
  );

  if (trigger === "pencil" && dense) {
    return (
      <>
        <CellFrame
          overlay
          trailing={
            <CellEditTrigger
              ref={edit.triggerRef}
              onStartEdit={edit.open}
              clipboard={edit.clipboard}
              hidePencilIcon
              aria-label={`Edit ${entityLabel(label).toLowerCase()}`}
              className={cn(CELL_RAIL_BUTTON_CLASS, "justify-center p-0")}
            >
              <PencilIcon className="size-3 text-muted-foreground" />
            </CellEditTrigger>
          }
        >
          {renderValue(displayValue)}
        </CellFrame>
        {editor}
      </>
    );
  }

  if (trigger === "pencil") {
    return (
      <span className={cellEditGroup({ surface })}>
        <span className="min-w-0 truncate">{renderValue(displayValue)}</span>
        <CellEditTrigger
          ref={edit.triggerRef}
          onStartEdit={edit.open}
          clipboard={edit.clipboard}
          hidePencilIcon
          aria-label={`Edit ${entityLabel(label).toLowerCase()}`}
          className={cellEditPencil({ surface })}
        >
          {/* Idle rows keep the trigger (editor anchor, clipboard) but not its glyph. */}
          {rowActive && <PencilIcon className="size-3 text-muted-foreground" />}
        </CellEditTrigger>
        {editor}
      </span>
    );
  }

  return (
    <>
      <CellEditTrigger
        ref={edit.triggerRef}
        onStartEdit={edit.open}
        clipboard={edit.clipboard}
      >
        {renderValue(displayValue)}
      </CellEditTrigger>
      {editor}
    </>
  );
}

/**
 * Commit-on-pick (matches `EditableCell`'s select/date editors): selecting an
 * item in the combobox — including toggling the current item off to clear when
 * `clearable` — saves + closes immediately, no separate ✓ confirm step.
 * Picking the SAME item, or clearing a non-clearable relation, closes without a
 * write; a save rejection appears inline and keeps the editor open with the attempted
 * selection intact. The ✗ button stays as the explicit mouse cancel affordance
 * (Escape via the overlay also works). `Picker` closes its
 * own dropdown on select, so the whole editor folds away in one gesture.
 */
function EditableEntityEditor<TId extends string>({
  value,
  onSave,
  SearchProvider,
  scope,
  label,
  clearable,
  filterItems,
  suggest,
  onCancel,
  onCommit,
}: {
  value: ComboboxItem<TId> | null;
  onSave: (id: TId | null) => Promise<void>;
  SearchProvider: (props: SearchProviderProps<TId>) => React.ReactNode;
  scope?: SearchProviderProps<TId>["scope"];
  label: PickerEntity;
  clearable?: boolean;
  filterItems?: (item: ComboboxItem<TId>) => boolean;
  suggest?: FieldSuggestionSource;
  onCancel: () => void;
  onCommit: (value: ComboboxItem<TId> | null) => void;
}) {
  const [selected, setSelected] = useState<ComboboxItem<TId> | null>(value);
  // Picker closes its dropdown synchronously on click (before
  // the awaited save resolves), so a fast second pick would otherwise fire a
  // concurrent onSave whose last-to-resolve wins regardless of click order. The
  // pointer-events gate on the wrapper below is the visual affordance;
  // useEditorCommit's pendingRef is the hard guard (CSS pointer-events isn't
  // enforced by keyboard interaction or jsdom).
  const guess = useFieldGuess(suggest);
  const { isGuess, accept, pinItems } = guess;
  const guessRows = useSelectedPickerItems(label, guess.ids, NO_ITEMS);
  // Picking Cubby's guess accepts it; any other record is an ordinary edit.
  const saveId = useCallback(
    (next: ComboboxItem<TId> | null) =>
      isGuess(next?.id) ? accept() : onSave(next?.id ?? null),
    [isGuess, accept, onSave],
  );
  const { isPending, commit } = useEditorCommit<ComboboxItem<TId> | null>({
    onSave: saveId,
    onCommit,
    onCancel,
  });

  const handlePick = useCallback(
    (next: ComboboxItem<TId> | null) => {
      // Reflect the attempted selection in the combobox immediately (kept even
      // on the unchanged / rejected paths so the widget shows what was clicked).
      setSelected(next);
      // Unchanged, or cleared on a non-clearable relation → plain cancel.
      void commit(next, {
        unchanged: next?.id === value?.id || (next === null && !clearable),
      });
    },
    [value, clearable, commit],
  );

  return (
    <div className="flex w-full flex-col gap-1">
      <div className="inline-flex w-full items-center gap-1">
        {/* Mid-save pick gate — mirrors EditableDateEditor's isPending wrapper. */}
        <div
          className={cn(
            "min-w-0 flex-1",
            isPending && "pointer-events-none opacity-50",
          )}
        >
          <SearchProvider scope={scope}>
            {({
              items,
              onSearchChange,
              isLoading,
              onCreateNew,
              onOpenChange,
            }) => (
              <Picker
                // No `label`: the entity key ("ledgerParty") is not prose;
                // Picker derives its noun from the entity's display label.
                entity={label}
                items={pinItems([
                  // SAFETY: guess rows are records of this picker's entity.
                  ...(guessRows as ComboboxItem<TId>[]),
                  ...(filterItems ? items.filter(filterItems) : items),
                ])}
                // SAFETY: the guess id is one of the pinned rows above, all
                // records of this picker's entity.
                // Enter fills an empty field with the guess; it never replaces a value.
                enterPicks={
                  selected ? undefined : (guess.ids[0] as TId | undefined)
                }
                onSearchChange={onSearchChange}
                isLoading={isLoading}
                value={selected}
                setValue={handlePick}
                onCreateNew={onCreateNew}
                onOpenChange={onOpenChange}
                // Open + focus the search input on mount. Focus-only: the entity
                // search input is internal state, so a type-to-edit seed char isn't
                // threaded here.
                openOnMount
                compact
                clearable={clearable}
              />
            )}
          </SearchProvider>
        </div>
        <Button
          size="icon"
          variant="ghost"
          onClick={onCancel}
          disabled={isPending}
          aria-label="Cancel editing"
        >
          <XIcon className="size-3.5" />
        </Button>
      </div>
    </div>
  );
}
