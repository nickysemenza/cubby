import type { ReportSlot } from "@cubby/schemas/entity-report";
import { type FunctionComponent, lazy } from "react";

import type { CollectionActionProps } from "~/entity/entity-detail/collection-actions";
import type {
  DetailRecordOf,
  GenericDetailEntity,
} from "~/entity/entity-detail/detail-record";
import type {
  DetailSlot,
  DetailSlotComponent,
} from "~/entity/entity-detail/detail-slots";
import type { SectionActionComponent } from "~/entity/entity-detail/section-actions";
import type { ListSlotComponent } from "~/entity/entity-list/list-slot-types";
import {
  implemented,
  type PresentationCoverage,
} from "~/entity/presentation-coverage";

/** `lazy` wants a default export; expose one named export as it. */
export const named = <M, K extends keyof M>(
  module: Promise<M>,
  name: K,
): Promise<{ default: M[K] }> => module.then((m) => ({ default: m[name] }));

type SlotModule<T> = Promise<{ default: T }>;

export const detailSlot = <E extends GenericDetailEntity>(
  load: () => SlotModule<DetailSlotComponent<E>>,
  applies?: (record: DetailRecordOf<E>) => boolean,
  indexTitle?: string,
  loadHeaderAction?: () => SlotModule<DetailSlotComponent<E>>,
): PresentationCoverage<DetailSlot<E>> =>
  implemented({
    component: lazy(load),
    applies,
    indexTitle,
    headerAction: loadHeaderAction && lazy(loadHeaderAction),
  });

/** Reports share one renderer on every entity; only the declared slot changes. */
export const reportDetailSlot = <E extends GenericDetailEntity>(
  report: ReportSlot,
) =>
  detailSlot<E>(() =>
    import("~/entity/entity-detail/report-slot").then(
      ({ EntityReportSlot }) => ({
        default: ({ record }: { record: DetailRecordOf<E> }) => (
          <EntityReportSlot slot={report} id={record.id} record={record} />
        ),
      }),
    ),
  );

export const listSlotsFrom =
  <Id extends string>(
    load: () => Promise<Readonly<Record<Id, ListSlotComponent>>>,
  ) =>
  (id: Id): PresentationCoverage<ListSlotComponent> =>
    implemented(
      lazy<ListSlotComponent>(() =>
        load().then((slots) => ({ default: slots[id] })),
      ),
    );

export const headerAction = <E extends GenericDetailEntity>(
  load: () => Promise<{ default: DetailSlotComponent<E> }>,
) => lazy(load);

export const sectionAction = <E extends GenericDetailEntity>(
  load: () => Promise<{ default: SectionActionComponent<E> }>,
) => lazy(load);

export const collectionAction = <E extends GenericDetailEntity>(
  load: () => Promise<{
    default: FunctionComponent<CollectionActionProps<E>>;
  }>,
) => lazy(load);
