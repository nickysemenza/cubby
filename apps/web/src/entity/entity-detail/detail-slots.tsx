import type { PageSurface } from "@cubby/schemas/record-page";
import {
  type FunctionComponent,
  type LazyExoticComponent,
  useEffect,
  useRef,
} from "react";

import type { EntityEditDialogRequest } from "~/entity/editing/entity-edit-dialog";
import { getEntityWebPlugin } from "~/entity/plugin-registry";

import type { DetailRecordOf, GenericDetailEntity } from "./detail-record";

/** Live read state a custom section reports to the page planner, even while hidden. */
export interface SectionLoadReport {
  state: "pending" | "error" | "empty" | "ready";
  count?: number;
  hasMore?: boolean;
  /** Stale error alongside `state: "ready"`, or the error for `state: "error"`. */
  error?: unknown;
  /** Retries the section's failed read. */
  retry?: () => void;
  /** One line that stands for the section while it is folded. */
  summary?: string;
}

/** Where a record page draws a custom section, and how much of it. */
export interface CustomSectionPlace {
  surface: PageSurface;
  /** Rows to draw here; null draws everything. */
  rows: number | null;
  /** Whether the work was under way when the page opened. Fixed for the visit. */
  opening: "live" | "finished";
  /**
   * The DOM id for a part of this section, so a link can land on it and an
   * inspector beside the same record never repeats it.
   */
  anchor: (part: string) => string;
  /** Opens the section's full view. */
  onOpenAll: () => void;
  /** Registers this section's current read state, count, overflow and retry handler. */
  reportLoad?: (load: SectionLoadReport) => void;
}

/** Reports a custom section's read state without re-triggering on fresh retry closures. */
export function useReportSectionLoad(
  place: Pick<CustomSectionPlace, "reportLoad"> | undefined,
  load: SectionLoadReport | null,
) {
  const report = place?.reportLoad;
  const retryRef = useRef(load?.retry);
  retryRef.current = load?.retry;
  const state = load?.state;
  const count = load?.count;
  const hasMore = load?.hasMore;
  const error = load?.error;
  const summary = load?.summary;
  const hasRetry = load?.retry !== undefined;
  useEffect(() => {
    if (!report || state === undefined) return;
    report({
      state,
      count,
      hasMore,
      error,
      summary,
      retry: hasRetry ? () => retryRef.current?.() : undefined,
    });
  }, [report, state, count, hasMore, error, summary, hasRetry]);
}

/**
 * A slot renders one declared section body against the loaded record.
 * SECTIONS-SHIM: `place` is absent on an old page; then it is always given.
 */
export type DetailSlotComponent<E extends GenericDetailEntity> =
  FunctionComponent<{ record: DetailRecordOf<E>; place?: CustomSectionPlace }>;

export interface DetailSlot<E extends GenericDetailEntity> {
  component: LazyExoticComponent<DetailSlotComponent<E>>;
  /**
   * Whether the section renders for this record at all — a garden section
   * on a product that grows nothing has no header to show. Synchronous on
   * purpose: it decides the section ledger before anything loads.
   */
  applies?(
    record: DetailRecordOf<E>,
    opening?: CustomSectionPlace["opening"],
  ): boolean;
  /**
   * Optional reactive visibility hook when whether the section has anything to
   * show depends on an async read (e.g. Run evidence). Return false to omit
   * the section frame cleanly.
   */
  useVisible?(
    record: DetailRecordOf<E>,
    opening?: CustomSectionPlace["opening"],
  ): boolean;
  /** The body draws headed parts of its own, so the page only names the region. */
  untitled?: boolean;
  /**
   * Checks this section already reports in its own words. A failing one keeps
   * its explanation in the heading instead of repeating the verdict in a row.
   */
  statedChecks?: readonly string[];
  /** Quiet commands in the section's heading, such as Change…. Never Add: see `create`. */
  headerAction?: LazyExoticComponent<DetailSlotComponent<E>>;
  /**
   * The request that adds a record here, for a section declaring
   * `whenEmpty: "create:<entity>"`. The page draws Add wherever this member
   * may create one.
   */
  create?(record: DetailRecordOf<E>): EntityEditDialogRequest;
  /** Button text for `create` when plain "Add" would be ambiguous beside other commands. */
  createLabel?: string;
  /** Band title for a slot whose declared section has no title of its own. */
  indexTitle?: string;
}

/** The slots for one entity, read from its loaded `EntityWebPlugin`. */
export const detailSlotsFor = (
  entity: GenericDetailEntity,
): Readonly<Record<string, DetailSlot<never>>> | undefined => {
  const coverage = getEntityWebPlugin(entity)?.detailSlots;
  if (!coverage) return undefined;
  return Object.fromEntries(
    Object.entries(coverage).map(([id, disposition]) => {
      if (disposition.kind !== "implemented") {
        throw new Error(`Web detail slot ${entity}.${id} is not implemented`);
      }
      return [id, disposition.implementation];
    }),
  );
};
