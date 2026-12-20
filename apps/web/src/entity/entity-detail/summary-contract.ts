import type { DetailSummaryLayout } from "@cubby/schemas/entity-definitions/definition-constants";
import type { FunctionComponent, LazyExoticComponent } from "react";

import type { DetailRecordOf, GenericDetailEntity } from "./detail-record";

/** Counted link from a Summary view back into a specific Full Record tab. */
export interface FullRecordBridgeItem {
  id: string;
  label: string;
  count?: number;
}

/** The shared Summary and its optional domain content receive the same record. */
export interface EntitySummaryProps<E extends GenericDetailEntity> {
  entity: E;
  record: DetailRecordOf<E>;
  layout: DetailSummaryLayout;
  /** Switch directly to Full Record, optionally jumping to a specific band/tab id. */
  onOpenFullRecord: (sectionId?: string) => void;
  /** Counted Full Record sections for the bottom "In Full Record" bridge footer. */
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
