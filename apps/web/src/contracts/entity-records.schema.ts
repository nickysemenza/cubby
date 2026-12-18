import { dateTime } from "@cubby/schemas/codec";
import { dataQualityStatus } from "@cubby/schemas/data-quality";
import { displayImagesField } from "@cubby/schemas/display-images";
import { entitySchema } from "@cubby/schemas/entity";
import { valueListFilterFields } from "@cubby/schemas/filter-sentinel-fields";
import { sortDirection } from "@cubby/schemas/pagination";
import { z } from "zod";

const entityRecordSortSchema = z.enum([
  "name",
  "kind",
  "id",
  "hasImage",
  "missing",
  "createdAt",
  "updatedAt",
]);
const missingCount = z.coerce.number().int().min(0);
const date = z.iso.date().optional();
export const entityRecordsInputSchema = z.object({
  q: z.string().max(200).optional(),
  /** Exactly these records, for a report that names its rows by shortcode. */
  ids: z.array(z.string().max(64)).max(200).optional(),
  ...valueListFilterFields("kinds", z.array(entitySchema).optional()),
  image: z.enum(["has", "none"]).optional(),
  missingMin: missingCount.optional(),
  missingMax: missingCount.optional(),
  createdFrom: date,
  createdTo: date,
  updatedFrom: date,
  updatedTo: date,
  orderBy: entityRecordSortSchema.default("updatedAt"),
  direction: sortDirection.default("desc"),
  page: z.coerce.number().int().positive().default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});
export type EntityRecordsInput = z.infer<typeof entityRecordsInputSchema>;
export const entityRecordSchema = z.object({
  id: z.string(),
  kind: entitySchema,
  name: z.string(),
  /** Unresolved quality checks; null when not assessed. */
  missing: z.number().int().min(0).nullable(),
  qualityStatus: dataQualityStatus.nullable(),
  hasImage: z.boolean(),
  createdAt: dateTime,
  updatedAt: dateTime,
  displayImages: displayImagesField,
});

export const entityRecordsOutputSchema = z.object({
  items: z.array(entityRecordSchema),
  totalCount: z.number().int().nonnegative(),
});
