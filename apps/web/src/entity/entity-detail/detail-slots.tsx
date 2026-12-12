import type { FunctionComponent, LazyExoticComponent } from "react";

import { getEntityWebPlugin } from "~/entity/plugin-registry";

import type { DetailRecordOf, GenericDetailEntity } from "./detail-record";

/** A slot renders one declared section body against the loaded record. */
export type DetailSlotComponent<E extends GenericDetailEntity> =
  FunctionComponent<{ record: DetailRecordOf<E> }>;

export interface DetailSlot<E extends GenericDetailEntity> {
  component: LazyExoticComponent<DetailSlotComponent<E>>;
  /**
   * Whether the section renders for this record at all — a garden section
   * on a product that grows nothing has no header to show. Synchronous on
   * purpose: it decides the section ledger before anything loads.
   */
  applies?(record: DetailRecordOf<E>): boolean;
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
