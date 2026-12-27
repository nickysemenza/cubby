import type { DetailSummaryLayout } from "@cubby/schemas/entity-definitions/definition-constants";
import type { FunctionComponent, LazyExoticComponent } from "react";

import type { DetailRecordOf, GenericDetailEntity } from "./detail-record";

/** Counted link from a Summary view back into a specific Full Record tab. */
export interface FullRecordBridgeItem {
  id: string;
  label: string;
  count?: number;
}

/** Domain content receives the same record as the overview. */
interface EntitySummaryProps<E extends GenericDetailEntity> {
  entity: E;
  record: DetailRecordOf<E>;
  layout: DetailSummaryLayout;
  /** Jump to another section on this record. */
  onOpenFullRecord: (sectionId?: string) => void;
  /** Related sections and their known counts. */
  fullRecordLinks: readonly FullRecordBridgeItem[];
}

export type EntitySummaryComponent<E extends GenericDetailEntity> =
  FunctionComponent<EntitySummaryProps<E>>;

export type LazyEntitySummaryComponent<E extends GenericDetailEntity> =
  LazyExoticComponent<EntitySummaryComponent<E>>;

/** A tool inside the standard Full Record tabs, never a replacement page. */
export interface RecordToolTab<E extends GenericDetailEntity> {
  id: string;
  title: string;
  component: LazyExoticComponent<
    FunctionComponent<{
      record: DetailRecordOf<E>;
      onOpenSummary: () => void;
    }>
  >;
}
