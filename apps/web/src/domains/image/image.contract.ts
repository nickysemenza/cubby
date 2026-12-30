import { imageFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/image";
import {
  PDF_MARKDOWN_MAX_CHARS,
  getImageByIdSchema,
  imageBrowserDeleteInput,
  imageBrowserDeleteOut,
  imageBrowserUpdateInput,
  imageHashIndexSchema,
  setPerceptualHashesInputSchema,
  setPerceptualHashesOutputSchema,
  projectImageSummariesInput,
  projectImageSummariesOut,
  imageAttachExistingInput,
  imageAttachExistingOutput,
} from "@cubby/schemas/image";
import {
  imageRecordSightingsInput,
  imageRecordSightingsOut,
} from "@cubby/schemas/image-sighting";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { z } from "zod";

import { defineContract, mutation, query } from "~/contracts/define";
import {
  buildLocalPhotoAnalysisSchema,
  localPhotoAnalysisSchema,
} from "~/domains/photo-import/photo-import.contract";

export const imageContract = defineContract(
  "image",
  {
    recordSightings: mutation({
      native: true,
      exposure: "view",
      note: "Photos-library sighting sync",
      input: imageRecordSightingsInput,
      output: imageRecordSightingsOut,
      invalidates: ["image"],
    }),
    readDocumentText: query({
      readPolicy: "strong",
      exposure: "capability",
      description: `Read up to ${countLabel(PDF_MARKDOWN_MAX_CHARS, "character", { formatted: true })} of Markdown extracted from an uploaded PDF using its IMG shortcode. Conversion also makes the text available to the search index.`,
      input: getImageByIdSchema,
      output: z.object({ markdown: z.string(), tokens: z.number() }),
    }),
    analysis: query({
      native: true,
      note: "Native photo diagnostics",
      input: z.object({ id: z.string() }),
      output: localPhotoAnalysisSchema.nullable(),
      cache: { tags: [] },
    }),
    recordAnalysis: mutation({
      native: true,
      exposure: "view",
      note: "Native on-device photo analysis sync",
      // A fresh instance (not `localPhotoAnalysisSchema`): see the builder's
      // doc comment in photo-import.contract.ts — reusing the same object here
      // would collapse the commit contract's inlined per-image analysis field
      // into a shared, positionally-named component.
      input: z.object({
        id: z.string(),
        analysis: buildLocalPhotoAnalysisSchema(),
      }),
      output: z.object({ saved: z.boolean() }),
    }),
    update: mutation({
      note: "entity.update on an image",
      input: imageBrowserUpdateInput,
      output: imageFieldEnvelopeSchemas.detail,
      invalidates: ["image"],
    }),
    attachExisting: mutation({
      native: { method: "attachExistingImage" },
      exposure: "capability",
      description:
        "Attach an existing uploaded image without re-uploading it. Galleries append and restore detached links; specify role cover for a Cookbook or logo for a Vendor to replace the current singular image. Repeating the current attachment is idempotent.",
      input: imageAttachExistingInput,
      output: imageAttachExistingOutput,
      invalidates: ["image"],
    }),
    delete: mutation({
      note: "entity.delete on images",
      input: imageBrowserDeleteInput,
      output: imageBrowserDeleteOut,
      invalidates: ["image"],
    }),
    projectSummaries: query({
      input: projectImageSummariesInput,
      output: projectImageSummariesOut,
    }),
    hashIndex: query({
      native: true,
      exposure: "view",
      note: "Native deduplication index",
      input: z.undefined(),
      output: imageHashIndexSchema,
      cache: { tags: [] },
    }),
    setPerceptualHashes: mutation({
      native: true,
      exposure: "view",
      note: "Native perceptual-hash sync for the deduplication index",
      input: setPerceptualHashesInputSchema,
      output: setPerceptualHashesOutputSchema,
    }),
  },
  { exposure: "view" },
);
