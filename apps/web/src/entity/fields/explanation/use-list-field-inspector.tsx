import { entityRoster } from "@cubby/schemas/entity-roster";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { useQueryClient } from "@tanstack/react-query";
import {
  type ComponentProps,
  type ReactNode,
  useCallback,
  useMemo,
  useRef,
  useState,
} from "react";
import { z } from "zod";

import { readRecordField } from "~/entity/entity-references";
import { fieldResolutionFor } from "~/entity/fields/field-resolution";
import { foldedGroupRowOf } from "~/entity/hooks/use-server-tree-children";
import { peekEntityMetadata } from "~/entity/metadata";
import {
  type FloatingInspectorLayout,
  useInspectorPin,
} from "~/ui/surfaces/floating-inspector";
import { useTableRowStep } from "~/ui/surfaces/side-panel";

import {
  type FieldInspectorTarget,
  type OpenFieldInspector,
  useOnlyFieldInspector,
} from "./field-inspector-context";
import { InspectorDraftProvider, useInspectorDrafts } from "./inspector-draft";
import { FieldInspectorPanel } from "./why-value";

/** A list row as its table or shelf addresses it. */
export interface InspectedRow {
  id: string;
  original: { id: string };
}

type Inspecting = {
  target: FieldInspectorTarget;
  rowId: string | null;
  columnId: string | null;
  opener: Element;
  /** The opener's table or card grid, so another list's rows never match. */
  scope: Element | null;
};

type InspectorLayoutProps = Pick<
  ComponentProps<typeof FloatingInspectorLayout>,
  "title" | "onClose" | "pin" | "wide" | "selection"
>;

/** The record preview a list shows while no field is inspected. */
interface ListPreview {
  title: string;
  onClose: () => void;
  content?: ReactNode;
  currentRowId?: string;
}

const DRAFT_NOTICE = "Save or cancel the open form before you change records.";

/**
 * A list's field inspector. A row click or J/K while it is open keeps the
 * field and moves to that record, reading the row's live value; an open draft
 * holds it where it is.
 */
export function useListFieldInspector({
  rows,
  onOpen,
  steps,
}: {
  rows: () => readonly InspectedRow[];
  /**
   * The list puts its record preview away for the field, then invokes
   * `proceed` once any unsaved docked editor has cleared or been discarded.
   */
  onOpen: (proceed: () => void) => void;
  /** Whether J/K can walk the host's rows. */
  steps: boolean;
}) {
  const queryClient = useQueryClient();
  const pin = useInspectorPin();
  const drafts = useInspectorDrafts();
  const [inspecting, setInspecting] = useState<Inspecting | null>(null);
  const [held, setHeld] = useState(false);
  if (held && !drafts.open) setHeld(false);
  const latest = useRef({ rows, onOpen, draftOpen: drafts.open, inspecting });
  latest.current = { rows, onOpen, draftOpen: drafts.open, inspecting };
  const close = useCallback(() => setInspecting(null), []);
  useOnlyFieldInspector(inspecting !== null, close);

  const open = useCallback<OpenFieldInspector>((target, opener) => {
    const current = latest.current;
    if (current.draftOpen) {
      setHeld(true);
      return;
    }
    const clickedRowId =
      opener.closest<HTMLElement>("[data-row-id]")?.dataset.rowId ?? null;
    const columnId =
      opener.closest<HTMLElement>("[data-column-id]")?.dataset.columnId ?? null;
    const scope = opener.closest("table");
    current.onOpen(() => {
      const latestRows = latest.current.rows();
      const matchedRow =
        (clickedRowId
          ? latestRows.find((row) => row.id === clickedRowId)
          : undefined) ??
        latestRows.find(
          (row) =>
            row.original.id === target.id && !foldedGroupRowOf(row.original),
        ) ??
        latestRows.find((row) => row.original.id === target.id);
      setInspecting({
        target,
        rowId: matchedRow?.id ?? null,
        columnId,
        opener,
        scope,
      });
    });
  }, []);

  /** True when the field inspector took the row, so no preview should open. */
  const retarget = useCallback((row: InspectedRow) => {
    const current = latest.current;
    if (!current.inspecting) return false;
    if (current.draftOpen) {
      setHeld(true);
      return true;
    }
    const { target } = current.inspecting;
    const { id } = row.original;
    const kind = parseShortcode(id)?.type;
    // A mixed list can step to a record without this field.
    if (kind && kind !== target.entity) {
      setInspecting(null);
      return false;
    }
    // The opener's own actions and anchors belong to the record it was on.
    const { entity, field, label, surface, scope } = target;
    setInspecting({
      ...current.inspecting,
      rowId: row.id,
      target: { entity, field, label, surface, scope, id },
    });
    return true;
  }, []);

  const current = inspecting
    ? rows().find(
        (row) =>
          row.id === inspecting.rowId &&
          row.original.id === inspecting.target.id,
      )
    : undefined;
  const target = useMemo(() => {
    if (!inspecting || !current) return inspecting?.target;
    const explanation = peekEntityMetadata(
      queryClient,
      inspecting.target.entity,
    )?.fields.fields.find(
      (field) => field.key === inspecting.target.field,
    )?.explanation;
    return {
      ...inspecting.target,
      resolution:
        fieldResolutionFor(
          current.original,
          inspecting.target.field,
          explanation?.projections?.list ?? explanation?.readPath ?? undefined,
        ) ?? inspecting.target.resolution,
    };
  }, [queryClient, inspecting, current]);
  const name =
    target && current
      ? readRecordField(
          current.original,
          entityRoster[target.entity].titleField,
          z.string().nullable().catch(null),
        )
      : null;

  const anchor = () => {
    if (!inspecting) return null;
    const row = inspecting.scope?.querySelector(
      "tr.table-record-row[data-current='true']",
    );
    const cell = inspecting.columnId
      ? row?.querySelector(
          `[data-column-id="${CSS.escape(inspecting.columnId)}"]`,
        )
      : null;
    return (
      cell ?? row ?? (inspecting.opener.isConnected ? inspecting.opener : null)
    );
  };
  // Closing clears the state before focus returns, so keep the last anchor.
  const lastAnchor = useRef(anchor);
  if (inspecting) lastAnchor.current = anchor;

  const layout: InspectorLayoutProps | null = target
    ? {
        title: `${target.label} · ${name ?? target.id}`,
        onClose: close,
        pin,
        wide: target.field === "dataQuality",
        selection: () => anchor()?.getBoundingClientRect() ?? null,
      }
    : null;
  const returnFocus = () => {
    const element = lastAnchor.current();
    return element instanceof HTMLButtonElement
      ? element
      : (element?.querySelector<HTMLElement>("button, a[href]") ?? null);
  };
  const content = target ? (
    <InspectorDraftProvider value={drafts.setDraft}>
      <ListFieldPanel
        target={target}
        name={name}
        steps={steps}
        draftOpen={drafts.open}
        notice={held ? DRAFT_NOTICE : null}
        onHeld={() => setHeld(true)}
        onClose={close}
      />
    </InspectorDraftProvider>
  ) : null;
  const host = useMemo(() => ({ open, target }), [open, target]);
  return {
    host,
    retarget,
    /** The inspector's props: the field, or else the list's own preview. */
    over: (preview: ListPreview) => {
      // A preview opened since the field closed returns focus by its own rule.
      if (!content && preview.content) lastAnchor.current = () => null;
      return {
        currentRowId: inspecting?.rowId ?? preview.currentRowId,
        inspector: {
          title: preview.title,
          onClose: preview.onClose,
          ...layout,
          content: content ?? preview.content,
          returnFocus,
        },
      };
    },
  };
}

function ListFieldPanel({
  steps,
  draftOpen,
  onHeld,
  ...panel
}: ComponentProps<typeof FieldInspectorPanel> & {
  steps: boolean;
  draftOpen: boolean;
  onHeld: () => void;
}) {
  const step = useTableRowStep();
  const go = (direction: -1 | 1) => () => {
    if (draftOpen) onHeld();
    else step(direction);
  };
  return (
    <FieldInspectorPanel
      {...panel}
      onPrev={steps ? go(-1) : undefined}
      onNext={steps ? go(1) : undefined}
    />
  );
}
