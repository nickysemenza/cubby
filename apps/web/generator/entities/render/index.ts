import type { CompiledEntity, EntityArtifacts } from "../declarations.ts";
import { renderEntityEditValidationArtifacts } from "./edit-validation.ts";
import { renderFieldSchemaArtifacts } from "./field-schemas.ts";
import { renderFieldEnvelopeArtifacts } from "./field-envelopes.ts";
import { renderEntityMetadataArtifacts } from "./metadata.ts";
import { renderEntityDatabaseArtifacts } from "./database.ts";
import { renderEntityReadArtifacts } from "./read-contracts.ts";
import { renderEntitySchemaArtifacts } from "./schema-contracts.ts";
import { renderOptionGlyphs } from "./option-glyphs.ts";
import { renderFieldExplanationReference } from "./field-explanations-reference.ts";
import { renderStructuredValueSchemas } from "./structured-value-schemas.ts";
import { renderSwiftEntityCatalog } from "./swift-catalog.ts";
import { renderSwiftCalendarKindSpec } from "./swift-calendar-kind-spec.ts";
import { renderSwiftSharedConstants } from "./swift-shared-constants.ts";
import { renderDataQualityArtifacts } from "./data-quality.ts";
import { renderClassificationPolicyArtifacts } from "../classification-policies.ts";
import { renderImagePolicyArtifacts } from "./image-policy.ts";
import { renderRelatedViewArtifacts } from "./related-views.ts";
import { renderSchemaWrapperArtifacts } from "./schema-wrappers.ts";

export {
  kernelHttpActionsFor,
  entityOutputsFor,
  type KernelActions,
} from "./capabilities.ts";

/** One compiled declaration spine, projected by each artifact's owner. */
export const renderEntityArtifacts = (
  entities: readonly CompiledEntity[],
): EntityArtifacts[] => [
  ...renderRelatedViewArtifacts(entities),
  ...renderDataQualityArtifacts(entities),
  ...renderClassificationPolicyArtifacts(entities),
  ...renderSchemaWrapperArtifacts(entities),
  ...renderImagePolicyArtifacts(entities),
  ...renderFieldExplanationReference(entities),
  ...renderEntityMetadataArtifacts(entities),
  ...renderEntityDatabaseArtifacts(entities),
  ...renderFieldSchemaArtifacts(entities),
  ...renderFieldEnvelopeArtifacts(entities),
  ...renderEntityReadArtifacts(entities),
  ...renderEntitySchemaArtifacts(entities),
  ...renderEntityEditValidationArtifacts(entities),
  renderOptionGlyphs(entities),
  ...renderSwiftEntityCatalog(entities),
  ...renderStructuredValueSchemas(entities),
  ...renderSwiftSharedConstants(),
  ...renderSwiftCalendarKindSpec(),
];
