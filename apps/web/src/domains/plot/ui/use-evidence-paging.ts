import { cn } from "cn";
import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

import type { SortState } from "~/ui/primitives/sortable-head";

import {
  computeEvidencePageSummary,
  EVIDENCE_PAGE_SIZE,
  stepEvidenceRowIndex,
} from "./plot-evidence-inspector-model";

const FOCUS_OUTLINE =
  "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring";

/**
 * Page and active-row state for one evidence table, back to the first page
 * whenever `sliceKey` changes. `pageIndex` feeds the query; once its rows are
 * known, `view` gives the table, row and pagination-bar props, including the
 * keyboard: ↑/↓/j/k rows, Enter open, [/]/PgUp/PgDn page.
 */
export function useEvidencePaging(sliceKey: string) {
  const [paging, setPaging] = useState<{
    sliceKey: string;
    pageIndex: number;
    activeRowIndex: number | null;
  }>({ sliceKey, pageIndex: 0, activeRowIndex: null });
  if (paging.sliceKey !== sliceKey) {
    setPaging({ sliceKey, pageIndex: 0, activeRowIndex: null });
  }
  const pageIndex = paging.sliceKey === sliceKey ? paging.pageIndex : 0;
  const activeRowIndex =
    paging.sliceKey === sliceKey ? paging.activeRowIndex : null;
  const rowRefs = useRef<Array<HTMLTableRowElement | null>>([]);
  const focusRequest = useRef<{
    sliceKey: string;
    pageIndex: number;
    origin: Element | null;
  } | null>(null);
  const reset = useCallback(() => {
    focusRequest.current = null;
    setPaging({ sliceKey, pageIndex: 0, activeRowIndex: null });
  }, [sliceKey]);
  const setActiveRowIndex = (activeRowIndex: number | null) =>
    setPaging((previous) => ({ ...previous, activeRowIndex }));

  const view = ({
    itemCount,
    totalCount,
    pageSize = EVIDENCE_PAGE_SIZE,
    stale = false,
    nextCursor,
    onNextCursor,
  }: {
    itemCount: number;
    totalCount: number | null;
    pageSize?: number;
    stale?: boolean;
    /** Set by cursor-paged reads, whose cursor alone says whether a page follows. */
    nextCursor?: string | null;
    onNextCursor?: (cursor: string, pageIndex: number) => void;
  }) => {
    const summary = computeEvidencePageSummary({
      pageIndex,
      pageSize,
      itemCount,
      totalCount,
    });
    const pageSummary =
      nextCursor === undefined
        ? summary
        : { ...summary, hasNext: nextCursor !== null };

    const turn = (step: 1 | -1, activeRow: number | null) => {
      if (step === 1 ? !pageSummary.hasNext : !pageSummary.hasPrev) return;
      if (step === 1 && nextCursor) onNextCursor?.(nextCursor, pageIndex);
      const nextPageIndex = Math.max(0, pageIndex + step);
      focusRequest.current =
        activeRow === null
          ? null
          : {
              sliceKey,
              pageIndex: nextPageIndex,
              origin: document.activeElement,
            };
      setPaging({
        sliceKey,
        pageIndex: nextPageIndex,
        activeRowIndex: activeRow,
      });
    };
    const stepRow = (step: 1 | -1) => {
      const next = stepEvidenceRowIndex(activeRowIndex, step, itemCount);
      setActiveRowIndex(next);
      if (next !== null) rowRefs.current[next]?.focus();
    };

    const onKeyDown = (event: KeyboardEvent<HTMLTableElement>) => {
      const target = event.target as HTMLElement | null;
      if (
        stale ||
        target?.tagName === "INPUT" ||
        target?.tagName === "TEXTAREA" ||
        target?.isContentEditable
      )
        return;

      if (event.key === "ArrowDown" || event.key === "j") {
        event.preventDefault();
        stepRow(1);
      } else if (event.key === "ArrowUp" || event.key === "k") {
        event.preventDefault();
        stepRow(-1);
      } else if (event.key === "Enter" && activeRowIndex !== null) {
        const rowEl = rowRefs.current[activeRowIndex];
        const link = rowEl?.querySelector<HTMLAnchorElement>("a[href]");
        if (link && event.target === rowEl) {
          event.preventDefault();
          link.click();
        }
      } else if (
        (event.key === "[" || event.key === "PageUp") &&
        pageSummary.hasPrev
      ) {
        event.preventDefault();
        turn(-1, 0);
      } else if (
        (event.key === "]" || event.key === "PageDown") &&
        pageSummary.hasNext
      ) {
        event.preventDefault();
        turn(1, 0);
      }
    };

    const focusableRow = (index: number) => ({
      ref: (el: HTMLTableRowElement | null) => {
        rowRefs.current[index] = el;
        const request = focusRequest.current;
        if (!el || index !== 0 || !request || stale) return;
        if (request.sliceKey !== sliceKey || request.pageIndex !== pageIndex) {
          focusRequest.current = null;
          return;
        }
        focusRequest.current = null;
        const { activeElement, body } = el.ownerDocument;
        if (activeElement === request.origin || activeElement === body) {
          el.focus();
        }
      },
      tabIndex: 0,
      onFocus: () => setActiveRowIndex(index),
    });

    return {
      onKeyDown,
      isActive: (index: number) => activeRowIndex === index,
      /** A row that only takes focus: readings without a record to open. */
      readingRow: (index: number) => ({
        ...focusableRow(index),
        className: cn(
          "text-xs",
          FOCUS_OUTLINE,
          activeRowIndex === index && "bg-well/70",
        ),
      }),
      /** A selectable row that links to its record. */
      recordRow: (index: number) => ({
        ...focusableRow(index),
        "data-state": activeRowIndex === index ? "selected" : undefined,
        onClick: () => setActiveRowIndex(index),
        className: FOCUS_OUTLINE,
      }),
      pagination: {
        pageSummary,
        totalCount,
        onPrev: () => turn(-1, null),
        onNext: () => turn(1, null),
      },
    };
  };

  return { pageIndex, reset, view };
}

/** A server-sorted table's column sort: newest first until a header is clicked. */
export function useEvidenceSort<Field extends string>(
  sliceKey: string,
  {
    initial,
    descFirst,
    onChange,
  }: {
    initial: Field;
    descFirst: (field: Field) => boolean;
    onChange: () => void;
  },
) {
  const [sort, setSort] = useState<SortState<Field>>({
    key: initial,
    direction: "desc",
  });
  useEffect(
    () => setSort({ key: initial, direction: "desc" }),
    [initial, sliceKey],
  );
  return {
    sort,
    onSort: (key: Field) => {
      onChange();
      setSort((current) => ({
        key,
        direction: (
          current.key === key ? current.direction === "asc" : descFirst(key)
        )
          ? "desc"
          : "asc",
      }));
    },
  };
}
