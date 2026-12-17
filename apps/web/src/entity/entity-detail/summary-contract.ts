import type { DetailSummaryLayout } from "@cubby/schemas/entity-definitions/definition-constants";
import type { FunctionComponent, LazyExoticComponent, ReactNode } from "react";

import type { DetailRecordOf, GenericDetailEntity } from "./detail-record";

/** Counted link from a Summary view back into a specific Full Record tab. */
export interface FullRecordBridgeItem {
  id: string;
  label: string;
  count?: number;
}

/** Props passed to every curated Summary renderer (generic or entity-specialized). */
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

/** Props passed to an entity-specialized Full Record renderer (e.g. Run Telemetry Deck). */
export interface EntityRecordProps<E extends GenericDetailEntity> {
  entity: E;
  record: DetailRecordOf<E>;
  /** Switch back to the Summary lens. */
  onOpenSummary: () => void;
  /** The generic declared-sections body, kept mountable for hash deep links. */
  fallbackRecordBody: ReactNode;
}

type EntityRecordComponent<E extends GenericDetailEntity> = FunctionComponent<
  EntityRecordProps<E>
>;

export type LazyEntityRecordComponent<E extends GenericDetailEntity> =
  LazyExoticComponent<EntityRecordComponent<E>>;
