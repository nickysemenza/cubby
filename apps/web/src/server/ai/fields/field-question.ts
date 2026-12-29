/**
 * A field question: the record's stored basis and field columns, its
 * precedents and the fully prepared model questions. Its hash keys the
 * field's `Answer`, so an unchanged question reuses the stored answer.
 */
import { supportedDecisionModelSchema } from "@cubby/schemas/values/ai/models";
import { z } from "zod";

import type { GarmentPhoto } from "~/domains/product/server/repo/garment-evidence";
import { preparedQuestion } from "~/server/ai/evaluation-inputs";
import { precedentSchema } from "~/server/ai/fields/repo/precedents";

import type { ItemizationEvidence } from "./repo/itemization-evidence";
import type { SavedSuggestionContext } from "./repo/saved-context";

const fieldAskInput = z.object({
  entity: z.string(),
  field: z.string(),
  recordId: z.uuid(),
  /** The record's stored basis and field columns, by column key. */
  row: z.record(z.string(), z.json()),
  precedents: z.array(precedentSchema),
  includedModel: supportedDecisionModelSchema.optional(),
  questions: z.array(preparedQuestion).optional(),
});
export type FieldAskInput = z.infer<typeof fieldAskInput> & {
  /** In-memory view of the facts that produced this question. */
  savedContext?: SavedSuggestionContext;
  /** Saved facts of an itemization review, in place of `row`. */
  itemization?: ItemizationEvidence;
  /** Current, server-loaded photo evidence. Never supplied by the client. */
  garmentPhotos?: GarmentPhoto[];
};

/** One producer call's result, stored as the question's `Answer`. */
export type Produced<O> = {
  output: O;
  model?: string | null;
  tier?: string | null;
  costMicros?: number | null;
  /** The provider's raw response. */
  raw?: string | null;
};
