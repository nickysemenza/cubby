"use client";

import type React from "react";
import { useCallback, useState } from "react";

import {
  useCellEditState,
  useEditorCommit,
} from "~/entity/table/editable-cell";
import {
  renderCellEditDisplay,
  useCellEditTriggerPresentation,
} from "~/ui/data-ink/table/cell-edit-trigger";
import { CellEditorOverlay } from "~/ui/data-ink/table/cell-editor-overlay";
import { InlineEditActions } from "~/ui/forms/inline-edit-actions";

import { TagInput } from "./recipe-form/tag-input";

const tagsEqual = (a: string[] | null, b: string[] | null): boolean =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.length === b.length &&
    a.every((tag, index) => tag === b[index]));

/** Normalize an edited tag list to the saved value: empty → null (clears). */
function toSaved(tags: string[]): string[] | null {
  return tags.length === 0 ? null : tags;
}

interface EditableTagsCellProps {
  value: string[] | null;
  onSave: (value: string[] | null) => Promise<void>;
  renderValue: (value: string[] | null) => React.ReactNode;
}

/**
 * Inline-editable tags cell — the recipe-tag analogue of
 * `EditableSelectCellInternal`. The pencil opens a `TagInput` editor
 * over the cell (its chips input uses Enter to add a chip, so commit is the
 * Check button; Escape cancels via the overlay). Composed from the generic
 * data-table cell shell (`renderCellEditDisplay` + `CellEditorOverlay` +
 * `useCellEditState`); lives in the recipe layer because `TagInput` is
 * recipe-domain.
 */
export function EditableTagsCell({
  value,
  onSave,
  renderValue,
}: EditableTagsCellProps) {
  const displayValue = value;
  const edit = useCellEditState();
  const presentation = useCellEditTriggerPresentation();

  return (
    <>
      {/* The tags' own "+N" is a button, so the edit button stands beside them. */}
      {renderCellEditDisplay(
        {
          mode: "pencil",
          ref: edit.triggerRef,
          onStartEdit: edit.open,
          children: renderValue(displayValue),
          pencilLabel: "Edit tags",
        },
        presentation,
      )}
      {edit.isEditing && (
        <CellEditorOverlay
          anchorEl={edit.triggerRef.current}
          onRequestCancel={edit.requestCancel}
        >
          <EditableTagsEditor
            value={value}
            onSave={onSave}
            onCancel={edit.cancel}
            onCommit={edit.cancel}
          />
        </CellEditorOverlay>
      )}
    </>
  );
}

function EditableTagsEditor({
  value,
  onSave,
  onCancel,
  onCommit,
}: {
  value: string[] | null;
  onSave: (value: string[] | null) => Promise<void>;
  onCancel: () => void;
  onCommit: (value: string[] | null) => void;
}) {
  const [editedTags, setEditedTags] = useState<string[]>(value ?? []);
  const { isPending, commit, clearFailure } = useEditorCommit<string[] | null>({
    onSave,
    onCommit,
    onCancel,
  });

  // Sync state from prop during render (React recommended pattern), mirroring
  // the select editor.
  const [prevValue, setPrevValue] = useState<string[] | null>(value);
  if (value !== prevValue) {
    setPrevValue(value);
    setEditedTags(value ?? []);
  }

  const handleSave = useCallback(async () => {
    const next = toSaved(editedTags);
    await commit(next, { unchanged: tagsEqual(next, value) });
  }, [editedTags, value, commit]);

  return (
    // oxlint-disable-next-line jsx-a11y/click-events-have-key-events jsx-a11y/no-static-element-interactions -- Inline table-editor controls own keyboard behavior; this wrapper only blocks the row click.
    <div
      className="inline-flex items-start gap-1"
      onClick={(e) => e.stopPropagation()}
    >
      <fieldset className="contents" disabled={isPending}>
        <TagInput
          value={editedTags}
          onChange={(tags) => {
            if (isPending) return;
            clearFailure();
            setEditedTags(tags);
          }}
          className="w-64"
          focusOnMount
          // Enter with text chips it; Enter again (empty input) commits — so the
          // whole edit is type → Enter → Enter without reaching for the ✓.
          onEmptyEnter={isPending ? undefined : () => void handleSave()}
        />
      </fieldset>
      <InlineEditActions
        onSave={() => void handleSave()}
        onCancel={onCancel}
        disabled={isPending}
      />
    </div>
  );
}
