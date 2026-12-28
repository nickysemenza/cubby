import type { Entity } from "@cubby/schemas/entity";

import type {
  CanonicalEditRequest,
  CanonicalEditResult,
} from "~/entity/editing/edit-validation-contract";
import type { EntityMetadataSlice } from "~/entity/generated/entity-metadata-types.gen";

/**
 * Type-only boundary for `#web/entity-kernel-metadata-boundary` so the browser
 * program never traces server metadata/validation implementations.
 */
export declare function loadEntityMetadata(entity: Entity): Promise<{
  primary: EntityMetadataSlice;
  dependencies: EntityMetadataSlice[];
}>;

export declare function validateEntityEditInput(
  input: CanonicalEditRequest,
): Promise<CanonicalEditResult>;
