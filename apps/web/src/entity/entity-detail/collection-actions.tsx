import type { CollectionActionId } from "@cubby/schemas/entity-definitions/collection-actions";
import type { ReportRecordRow } from "@cubby/schemas/entity-report";
import type { FunctionComponent, LazyExoticComponent } from "react";

import { loadedEntityWebPlugins } from "~/entity/plugin-registry";

import type { DetailRecordOf, GenericDetailEntity } from "./detail-record";

/**
 * What a `collection` section hands an action: the loaded record, and for a `row` action the
 * row it was drawn on (`null` for a `section` action).
 */
export type CollectionActionProps<E extends GenericDetailEntity> = {
  record: DetailRecordOf<E>;
  item: ReportRecordRow | null;
};

export const collectionActionFor = (
  action: CollectionActionId,
): LazyExoticComponent<FunctionComponent<CollectionActionProps<never>>> => {
  for (const plugin of loadedEntityWebPlugins().values()) {
    const handler = plugin.collectionActions?.[action];
    if (handler) return handler;
  }
  throw new Error(
    `Collection action "${action}" has no loaded EntityWebPlugin handler`,
  );
};
