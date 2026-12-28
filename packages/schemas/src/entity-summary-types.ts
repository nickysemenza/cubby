import type { Entity } from "./entity-core";
import type { CompiledEntityPresentation } from "./entity-definitions/definition/presentation-schema";
import type {
  GeneratedDetailSlotIdMap,
  GeneratedListSlotIdMap,
  GeneratedRecordSectionIdMap,
} from "./generated/entity-literal-types.gen";

type EntityNames = { singular: string; plural: string | null };
export type EntitySummary = EntityNames &
  CompiledEntityPresentation & {
    primarySearch: { key: string; placeholder: string } | null;
    bulkUpdate: { fields: readonly string[] } | null;
    /**
     * The kernel serves `merge`, so the generic merge verb applies.
     */
    merge: boolean;
  };
export type DetailSlotId<E extends Entity> = GeneratedDetailSlotIdMap[E];
/** A section of `E`'s resolved record page: the only thing a link may target. */
export type RecordSectionId<E extends Entity> = GeneratedRecordSectionIdMap[E];
export type ListSlotId<E extends Entity> = GeneratedListSlotIdMap[E];
