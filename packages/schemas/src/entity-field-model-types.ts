import type { Entity } from "./entity-core";
import type { suggestFieldKeys } from "./generated/entity-field-model.gen";
import type {
  GeneratedControlRendererId,
  GeneratedDetailRendererIdMap,
  GeneratedListRendererIdMap,
} from "./generated/entity-literal-types.gen";

export type ControlRendererId = GeneratedControlRendererId;
export type ListRendererId<E extends Entity> = GeneratedListRendererIdMap[E];
export type DetailRendererId<E extends Entity> =
  GeneratedDetailRendererIdMap[E];
export type GeneratedSuggestFieldKey = (typeof suggestFieldKeys)[number];
