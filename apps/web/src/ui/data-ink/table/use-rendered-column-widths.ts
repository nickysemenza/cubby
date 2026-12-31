import type { RowData } from "@tanstack/react-table";
import {
  type RefObject,
  useLayoutEffect,
  useEffectEvent,
  useMemo,
  useState,
} from "react";

import type { CellFit } from "./cell-fit";
import { isLockedColumn, MIN_COLUMN_WIDTH } from "./column-layout";
import type { CubbyTable } from "./table-features";

// Bound the amount of rich cell DOM measured on a mount or horizontal scroll.
// Four rows left a wider value on the fifth cut beside spare room; twelve scroll
// as fast. Bounded local tables (`completeLocalData`) sample more so a later
// group's longer badge is not clipped.
const SAMPLE_ROWS = 12;
const LOCAL_SAMPLE_ROWS = 25;
const HEADER_CAP = { full: 160, tight: 96 } as const satisfies Record<
  CellFit,
  number
>;
/** What a tight cell's narrower side padding (`table.css`) gives back. */
const TIGHT_PADDING_SAVED = 8;
const EDITOR = "input,textarea,[contenteditable=true]";
const SCROLLING = "data-table-scrolling";
const INHERITED_TYPOGRAPHY = [
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "font-stretch",
  "font-variant",
  "font-variant-numeric",
  "font-variant-ligatures",
  "font-feature-settings",
  "font-variation-settings",
  "letter-spacing",
  "word-spacing",
  "text-transform",
  "direction",
  "white-space",
];

/** Measure painted primitives without editing live cells or their drafts. */
type TypographyCache = Map<string, readonly string[]>;

function naturalCell(cell: HTMLElement, cache: TypographyCache) {
  const clone = cell.cloneNode(true);
  if (!(clone instanceof HTMLElement)) return null;
  clone.removeAttribute("id");
  clone.style.cssText =
    "display:block;position:static;width:max-content;min-width:0;max-width:none;inset:auto;";
  // Offscreen clones leave the live table's ancestor chain. Keep resolved
  // typography, including footer weight and numeric variants, for honest fit.
  const classKey = JSON.stringify([
    cell.parentElement?.parentElement?.tagName,
    cell.className,
    cell.style.font,
  ]);
  let values = cache.get(classKey);
  if (!values) {
    const typography = getComputedStyle(cell);
    values = INHERITED_TYPOGRAPHY.map((property) =>
      typography.getPropertyValue(property),
    );
    cache.set(classKey, values);
  }
  INHERITED_TYPOGRAPHY.forEach((property, index) =>
    clone.style.setProperty(property, values[index]!),
  );
  // Hover-only controls must never change the column fit. Value edits keep the
  // previous fit until their display renderer returns.
  for (const pencil of clone.querySelectorAll(
    "[data-cell-edit-pencil], button[aria-label^='Reorder '], [title='Drag to resize · double-click to reset']",
  ))
    pencil.remove();
  // Fits only grow, so a 48px loading bar would hold every lazily loaded
  // column at 57px after its "0" arrives. Skipping the whole cell instead
  // left a column with a lasting busy mark at its header's width.
  for (const busy of clone.querySelectorAll("[aria-busy='true']"))
    busy.remove();
  // A code's middle is hidden behind a drawn "…"; fit that form.
  for (const elided of clone.querySelectorAll("[data-fit-elide]"))
    elided.remove();
  for (const element of clone.querySelectorAll<HTMLElement>("*")) {
    element.removeAttribute("id");
    element.style.maxWidth = "none";
    element.style.contain = "none";
    if (
      element.matches(
        "[data-cell-frame], [data-cell-value], .truncate, .w-full",
      )
    ) {
      element.style.width = "max-content";
      element.style.flex = "0 0 auto";
    }
  }
  return clone;
}

type FitSample = {
  header: boolean;
  clone: HTMLElement;
};

type PendingCell = {
  id: string;
  cell: HTMLElement;
  key: string;
  signature: string | undefined;
};

/** The offscreen clone that measures one cell. */
function fitSample(
  cell: HTMLElement,
  cache: TypographyCache,
): FitSample | null {
  const clone = naturalCell(cell, cache);
  if (!clone) return null;
  // Wrapping chip clusters fill whatever width the column has; on one line
  // they would claim the column's whole maximum. Fit their first chip, or a
  // single relation column shrinks to its header and clips its only chip.
  for (const wrap of clone.querySelectorAll("[data-cell-wrap]")) {
    for (const chip of [...wrap.querySelectorAll("[data-chip]")].slice(1))
      chip.remove();
    for (const more of wrap.querySelectorAll("[data-chip-overflow]"))
      more.remove();
  }
  return { header: cell.tagName === "TH", clone };
}

/** One column's natural width, and the data scope it was read in. */
type Fit = { scope: string; width: number };
type Fits = Readonly<Record<string, Fit>>;

/**
 * Widths only grow within a scope. Another scope's width holds until this
 * one measures the column, so a sort or filter keeps its columns still.
 */
function grownFits(
  fits: Fits,
  scope: string,
  widths: Readonly<Record<string, number>>,
): Fits {
  const changed = Object.entries(widths).filter(([id, width]) => {
    const current = fits[id];
    return current?.scope !== scope || width > current.width;
  });
  return changed.length === 0
    ? fits
    : {
        ...fits,
        ...Object.fromEntries(
          changed.map(([id, width]) => [id, { scope, width }]),
        ),
      };
}

const widthsOf = (fits: Fits) =>
  Object.fromEntries(
    Object.entries(fits).map(([id, { width }]) => [id, width]),
  );

function dataRowIndex(row: HTMLElement | null) {
  const index = row?.dataset.cellRow?.trim();
  return index && Number.isFinite(Number(index)) ? index : undefined;
}

export function renderedColumnFitScope<TData extends RowData>(
  table: CubbyTable<TData>,
) {
  return JSON.stringify([
    // Hiding a column is not a new data scope: it returns at its own width.
    table
      .getAllLeafColumns()
      .map((column) => column.id)
      .sort(),
    table.state.columnFilters,
    table.state.sorting,
    table.state.pagination?.pageIndex,
    table.getRowModel().rows[0]?.id,
  ]);
}

/**
 * In-session content widths are separate from deliberate TanStack resizing.
 * One inert, offscreen batch samples headers and at most a screen of rendered rows;
 * widths only grow within the current data/query scope, including enrichment.
 *
 * Clones always measure at full padding. A value in its short form counts
 * toward the tight widths only, so the full widths stay what the table would
 * need with every value whole.
 */
export function useRenderedColumnWidths<TData extends RowData>(
  table: CubbyTable<TData>,
  container: RefObject<HTMLElement | null>,
  scope: string,
  enabled: boolean,
  cellFit: CellFit,
): Readonly<Record<CellFit, Readonly<Record<string, number>>>> {
  const [fits, setFits] = useState<Readonly<Record<CellFit, Fits>>>({
    full: {},
    tight: {},
  });
  const columnsKey = table
    .getVisibleLeafColumns()
    .map((column) => column.id)
    .join(",");
  const completeLocalData = Boolean(table.options.meta?.completeLocalData);
  const currentColumn = useEffectEvent((id: string) => table.getColumn(id));

  useLayoutEffect(() => {
    const pane = container.current;
    if (!enabled || !pane) return;
    const host = document.createElement("div");
    host.setAttribute("aria-hidden", "true");
    // Dense value styles key off the table; the clones must measure that form.
    host.dataset.slot = "table";
    host.inert = true;
    host.style.cssText =
      "position:fixed;left:-100000px;top:0;width:max-content;visibility:hidden;pointer-events:none;";
    const typography = new Map<string, readonly string[]>();
    let frame = 0;
    let stopped = false;
    let dirty = false;
    // Fits only grow within this scope. Unchanged cells have already
    // contributed their width, including virtual rows that have unmounted.
    let measured = new WeakMap<HTMLElement, string>();
    const measuredRows = new Map<string, string>();
    const measure = () => {
      const sourceTable = pane.querySelector("table");
      if (!sourceTable) return;
      // Expanded children truncate instead of refitting: their wider
      // content dropped a column the moment a parent opened.
      const bodyRows = sourceTable.querySelectorAll<HTMLElement>(
        ":scope > tbody > tr[data-cell-row]:not([data-row-nested])",
      );
      // A skeleton has only headers: fitting to them collapsed the identity to
      // its label until the rows arrived, and the columns jumped on load.
      if (bodyRows.length === 0) return;
      const sampleLimit = completeLocalData ? LOCAL_SAMPLE_ROWS : SAMPLE_ROWS;
      const rows = Array.from(bodyRows).slice(0, sampleLimit);
      const values = rows.flatMap((row) => [
        ...row.querySelectorAll<HTMLElement>(":scope > td[data-column-id]"),
      ]);
      // Keep an offscreen column's declared width until its values are painted.
      const painted = new Set(values.map((cell) => cell.dataset.columnId));
      const labels = sourceTable.querySelectorAll<HTMLElement>(
        ":scope > thead > tr > th[data-column-id], :scope > tfoot > tr > td[data-column-id]",
      );
      const cells = [
        ...Array.from(labels).filter((cell) =>
          painted.has(cell.dataset.columnId),
        ),
        ...values,
      ];
      const pending: PendingCell[] = [];
      for (const cell of cells) {
        const id = cell.dataset.columnId;
        if (!id) continue;
        const index = dataRowIndex(cell.parentElement);
        const key = `${index ?? ""}:${id}`;
        if (measured.get(cell) === key) continue;
        const column = currentColumn(id);
        if (!column || isLockedColumn(column) || cell.querySelector(EDITOR))
          continue;
        const signature =
          index === undefined
            ? undefined
            : `${cell.querySelectorAll("img,svg,[data-chip],[aria-busy='true']").length}:${cell.textContent ?? ""}`;
        if (signature !== undefined && measuredRows.get(key) === signature) {
          measured.set(cell, key);
          continue;
        }
        pending.push({ id, cell, key, signature });
      }
      // Unrelated mutations (including rows outside the sample) must not
      // force layout just to discover that every contribution is cached.
      if (
        pending.length === 0 ||
        sourceTable.getBoundingClientRect().width === 0
      )
        return;
      host.className = sourceTable.className;
      const fragment = document.createDocumentFragment();
      const samples: Array<FitSample & PendingCell> = [];
      // Normalization includes resolved typography. Identical renderings in
      // this batch share geometry; font and content changes start a new batch.
      const clones = new Map<string, HTMLElement>();
      for (const entry of pending) {
        const sample = fitSample(entry.cell, typography);
        if (!sample) continue;
        const key = sample.clone.outerHTML;
        let clone = clones.get(key);
        if (!clone) {
          clone = sample.clone;
          clones.set(key, clone);
          fragment.append(clone);
        }
        samples.push({ ...entry, ...sample, clone });
      }
      if (samples.length === 0) return;
      // All writes precede all layout reads; remove the inert batch only after
      // the reads finish. No React components or network requests are mounted.
      host.replaceChildren(fragment);
      if (!host.isConnected) document.body.append(host);
      // Only a full table draws every value whole. In a tight one, a column of
      // short forms keeps the full width last read while the table was full.
      const shortened = new Set(
        samples
          .filter(({ cell }) => cell.querySelector("[data-tight-form]"))
          .map(({ id }) => id),
      );
      const widths: Record<CellFit, Record<string, number>> = {
        full: {},
        tight: {},
      };
      const claim = (fit: CellFit, sample: FitSample, id: string) => {
        const column = currentColumn(id);
        if (!column) return;
        const padded = fit === "tight" ? TIGHT_PADDING_SAVED : 0;
        // Headers are one line; a label past the cap truncates with its title.
        const natural = Math.min(
          Math.ceil(sample.clone.getBoundingClientRect().width) - padded,
          sample.header ? HEADER_CAP[fit] : Number.POSITIVE_INFINITY,
        );
        widths[fit][id] = Math.max(
          widths[fit][id] ?? column.columnDef.minSize ?? MIN_COLUMN_WIDTH,
          Math.min(natural, column.columnDef.maxSize ?? 320),
        );
      };
      for (const sample of samples) {
        if (sample.clone.getBoundingClientRect().width === 0) continue;
        measured.set(sample.cell, sample.key);
        if (sample.signature !== undefined) {
          measuredRows.set(sample.key, sample.signature);
        }
        if (!shortened.has(sample.id)) claim("full", sample, sample.id);
        // While full, a value's whole form would hold a later tight column wide.
        if (cellFit === "tight") claim("tight", sample, sample.id);
      }
      host.replaceChildren();
      setFits((previous) => {
        const next = {
          full: grownFits(previous.full, scope, widths.full),
          tight: grownFits(previous.tight, scope, widths.tight),
        };
        return next.full === previous.full && next.tight === previous.tight
          ? previous
          : next;
      });
    };
    const schedule = () => {
      dirty = true;
      if (!frame && !pane.hasAttribute(SCROLLING)) {
        frame = requestAnimationFrame(() => {
          frame = 0;
          if (pane.hasAttribute(SCROLLING)) return;
          dirty = false;
          measure();
        });
      }
    };
    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (
          mutation.target instanceof HTMLElement &&
          mutation.target.tagName === "TBODY"
        )
          continue;
        const element =
          mutation.target instanceof Element
            ? mutation.target
            : mutation.target.parentElement;
        const cell = element?.closest("th[data-column-id],td[data-column-id]");
        if (!(cell instanceof HTMLElement) || !pane.contains(cell)) continue;
        // A new mount can finish rendering before its first fit. Let its final
        // signature decide whether the previous DOM node's fit still applies.
        const key = measured.get(cell);
        if (key === undefined) continue;
        measured.delete(cell);
        measuredRows.delete(key);
      }
      schedule();
    });
    // Hover, focus and fitted CSS variables do not change natural width.
    observer.observe(pane, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["contenteditable"],
    });
    const scrollObserver = new MutationObserver(() => {
      if (dirty && !pane.hasAttribute(SCROLLING)) schedule();
    });
    scrollObserver.observe(pane, {
      attributes: true,
      attributeFilter: [SCROLLING],
    });
    // Fit the first painted rows in the same commit as the pane geometry.
    // Later mutations still batch on a frame and stay off the scroll path.
    if (!pane.hasAttribute(SCROLLING)) measure();
    else schedule();
    if (document.fonts?.status === "loading")
      void document.fonts.ready.then(() => {
        if (!stopped) {
          measured = new WeakMap();
          measuredRows.clear();
          typography.clear();
          schedule();
        }
      });
    return () => {
      host.remove();
      stopped = true;
      observer.disconnect();
      scrollObserver.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [container, scope, enabled, columnsKey, completeLocalData, cellFit]);

  return useMemo(
    () => ({ full: widthsOf(fits.full), tight: widthsOf(fits.tight) }),
    [fits],
  );
}
