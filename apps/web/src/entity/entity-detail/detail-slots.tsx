import type { PageSurface } from "@cubby/schemas/record-page";
import type { FunctionComponent, LazyExoticComponent } from "react";

import { getEntityWebPlugin } from "~/entity/plugin-registry";

import type { DetailRecordOf, GenericDetailEntity } from "./detail-record";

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
  /** Quiet commands in the section's heading: Add, Change…. */
  headerAction?: LazyExoticComponent<DetailSlotComponent<E>>;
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
