import type { Entity } from "@cubby/schemas/entity";

import type {
  CanonicalEditRequest,
  CanonicalEditResult,
} from "~/entity/editing/edit-validation-contract";
import type { EntityMetadataSlice } from "~/entity/generated/entity-metadata-types.gen";

import * as implementationImported from "./canonical-edit-validator.server";
import * as implementation from "./loader.server";
/** Annotated declarations keep server implementations outside the client checker.
 * The real handlers still demand-load and validate the canonical sources. */
export async function loadEntityMetadata(entity: Entity): Promise<{
  primary: EntityMetadataSlice;
  dependencies: EntityMetadataSlice[];
}> {
  return implementation.loadEntityMetadata(entity);
}
export async function validateEntityEditInput(
  input: CanonicalEditRequest,
): Promise<CanonicalEditResult> {
  const implementation = implementationImported;
  return implementation.validateEntityEditInput(input);
}
