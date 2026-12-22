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
  const [pageIndex, setPageIndex] = useState(0);
  const [activeRowIndex, setActiveRowIndex] = useState<number | null>(null);
  const rowRefs = useRef<Array<HTMLTableRowElement | null>>([]);
  const reset = useCallback(() => {
    setPageIndex(0);
    setActiveRowIndex(null);
  }, []);
  useEffect(reset, [reset, sliceKey]);

  const view = ({
    itemCount,
    totalCount,
    pageSize = EVIDENCE_PAGE_SIZE,
    nextCursor,
    onNextCursor,
  }: {
    itemCount: number;
    totalCount: number | null;
    pageSize?: number;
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
      setPageIndex((current) => Math.max(0, current + step));
      setActiveRowIndex(activeRow);
    };
    const stepRow = (step: 1 | -1) => {
      const next = stepEvidenceRowIndex(activeRowIndex, step, itemCount);
      setActiveRowIndex(next);
      if (next !== null) rowRefs.current[next]?.focus();
    };

    const onKeyDown = (event: KeyboardEvent<HTMLTableElement>) => {
      const target = event.target as HTMLElement | null;
      if (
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
