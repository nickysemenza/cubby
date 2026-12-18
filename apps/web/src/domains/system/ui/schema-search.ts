import { entitySchema } from "@cubby/schemas/entity";
import { z } from "zod";

import { entityRecordsInputSchema } from "~/contracts/entity-records.schema";
import { schemaSheetSchema } from "~/entity/platform/schema-sheet";

export const schemaViewSchema = z.enum([
  ...schemaSheetSchema.options,
  "records",
]);
export type SchemaView = z.infer<typeof schemaViewSchema>;

export const schemaSearchSchema = z.object({
  ...entityRecordsInputSchema.omit({ direction: true, ids: true }).partial()
    .shape,
  recordsDirection: z.enum(["asc", "desc"]).optional(),
  // Single flattened level-2 view switcher; `entities` is the default and stays off the URL.
  view: schemaViewSchema.optional().catch(undefined),
  entity: entitySchema.optional().catch(undefined),
});
