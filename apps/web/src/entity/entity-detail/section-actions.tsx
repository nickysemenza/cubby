import { entitySchema } from "@cubby/schemas/entity";
import type { ReportBlock } from "@cubby/schemas/entity-report";
import type { SectionActionId } from "@cubby/schemas/entity-section-actions";
import type { FunctionComponent, LazyExoticComponent } from "react";

import { getEntityWebPlugin } from "~/entity/plugin-registry";

import type { DetailRecordOf, GenericDetailEntity } from "./detail-record";

interface SectionActionProps<E extends GenericDetailEntity> {
  record: DetailRecordOf<E>;
  /** The server's word on the verb: its label and why it is unavailable. */
  action: NonNullable<
    Extract<ReportBlock, { kind: "records" }>["verbs"]
  >[number];
}

export type SectionActionComponent<E extends GenericDetailEntity> =
  FunctionComponent<SectionActionProps<E>>;

/** One entity's verbs through the erased map the page walks. */
export const sectionActionsFor = (
  entity: string,
): Readonly<
  Partial<
    Record<SectionActionId, LazyExoticComponent<SectionActionComponent<never>>>
  >
> => {
  const parsed = entitySchema.safeParse(entity);
  if (!parsed.success) return {};
  return getEntityWebPlugin(parsed.data)?.sectionActions ?? {};
};
