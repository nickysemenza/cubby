import { entitySchema } from "@cubby/schemas/entity";
import { z } from "zod";

import { entityRecordsInputSchema } from "~/contracts/entity-records.schema";
import { schemaSheetSchema } from "~/entity/platform/schema-sheet";

export const schemaTabSchema = z.enum(["schema", "records"]);

export const schemaSearchSchema = z.object({
  ...entityRecordsInputSchema.omit({ direction: true }).partial().shape,
  recordsDirection: z.enum(["asc", "desc"]).optional(),
  // The schema sheet is the default and stays off the URL.
  tab: schemaTabSchema.optional().catch(undefined),
  entity: entitySchema.optional().catch(undefined),
  // Schema sub-sheet; the entities sheet is the default and stays off the URL.
  sheet: schemaSheetSchema.optional().catch(undefined),
});
