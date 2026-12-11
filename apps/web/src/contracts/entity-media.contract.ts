import {
  entityDisplayImagesInput,
  entityDisplayImagesOutput,
  entityMediaMutationResult,
  setCoverPreferenceInput,
  setImageHiddenInput,
  setImageSubjectsInput,
  setShipmentItemsInput,
} from "@cubby/schemas/entity-media";

import { ENTITY_ROOT_TAGS } from "~/contracts/cache-policy";
import { defineContract, mutation, query } from "~/contracts/define";

/** Canonical media lookup and root-local curation controls for entity views. */
export const entityMediaContract = defineContract(
  "entityMedia",
  {
    displayImages: query({
      input: entityDisplayImagesInput,
      output: entityDisplayImagesOutput,
      cache: { tags: [["relatedData"], ...ENTITY_ROOT_TAGS] },
    }),
    setCoverPreference: mutation({
      native: {
        method: "setEntityCoverPreference",
        doc: "Pin or unpin a display cover image or persist useOriginal for an entity.",
      },
      note: "Interactive UI curation control for pinning or clearing a record cover",
      input: setCoverPreferenceInput,
      output: entityMediaMutationResult,
      invalidates: ["image", "connections"],
    }),
    setImageHidden: mutation({
      native: {
        method: "setEntityImageHidden",
        doc: "Hide or restore a borrowed image on an entity.",
      },
      note: "Interactive UI curation control for hiding a borrowed photo on one record",
      input: setImageHiddenInput,
      output: entityMediaMutationResult,
      invalidates: ["image", "connections"],
    }),
    setImageSubjects: mutation({
      note: "Interactive UI curation control for tagging subjects depicted in a multi-subject photo",
      input: setImageSubjectsInput,
      output: entityMediaMutationResult,
      invalidates: ["image", "connections"],
    }),
    setShipmentItems: mutation({
      note: "Interactive UI curation control for scoping parcel-level products on split shipments",
      input: setShipmentItemsInput,
      output: entityMediaMutationResult,
      invalidates: ["shipment", "image"],
    }),
  },
  { exposure: "view" },
);
