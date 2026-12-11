import { entityRefSchema } from "@cubby/schemas/entity";
import {
  entityProvenanceGraphInput,
  entityProvenanceGraphOutput,
  fieldExplanationInput,
  fieldExplanationOutput,
  imageChainExplanation,
} from "@cubby/schemas/field-explanation";

import { ENTITY_ROOT_TAGS } from "~/contracts/cache-policy";
import { defineContract, query } from "~/contracts/define";

export const fieldExplanationContract = defineContract(
  "fieldExplanation",
  {
    explain: query({
      native: true,
      description:
        "Explain a named field from its schema and supplied record context. This may use the decision model; review the explanation as guidance, not a write authorization.",
      modelBacked: true,
      input: fieldExplanationInput,
      output: fieldExplanationOutput,
      cache: { tags: ENTITY_ROOT_TAGS, profile: "live-status" },
    }),
    imageChain: query({
      native: {
        method: "displayImageChain",
        doc: "View a record's display-image sources in precedence order without editing them.",
      },
      description:
        "A record's display images by precedence level: its own, then each borrowed source in declared order.",
      input: entityRefSchema,
      output: imageChainExplanation,
      cache: { tags: ENTITY_ROOT_TAGS, profile: "live-status" },
    }),
    provenanceGraph: query({
      native: {
        method: "entityProvenanceGraph",
        doc: "Authorized, cursor-paginated entity-level fact provenance graph for Concentric Influence Rings and Layer-Peel X-Ray.",
      },
      description:
        "Authorized, cursor-paginated entity-level fact provenance graph aggregating field precedence layers, display image chain, RecordKeys, and Purchaser/Funder/Beneficiary/Physical Owner attributions.",
      input: entityProvenanceGraphInput,
      output: entityProvenanceGraphOutput,
      cache: { tags: ENTITY_ROOT_TAGS, profile: "live-status" },
    }),
  },
  { exposure: "capability" },
);
