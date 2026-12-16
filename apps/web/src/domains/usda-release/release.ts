import {
  dataTypeEnum,
  type FoodSummaryCompact,
  fdcId,
  foodSummary,
} from "@cubby/schemas/usda-food";
import { z } from "zod";

// The R2 layout of one USDA release. Shards hold plain `FoodSummary` records, so
// they outlive any change to the release Durable Object's table layout: a new
// schema generation reloads the same shards (ADR 0008).
const RELEASE_MANIFEST_FILE = "manifest.json";

export const releaseId = z
  .string()
  .regex(/^\d{4}-\d{2}$/u, "USDA release id is YYYY-MM");
export type ReleaseId = z.infer<typeof releaseId>;

export const shardKey = (release: ReleaseId, index: number) =>
  `${release}/shard-${String(index).padStart(5, "0")}.ndjson.gz`;

export const manifestKey = (release: ReleaseId) =>
  `${release}/${RELEASE_MANIFEST_FILE}`;

// The key that groups a branded food's revisions and answers a barcode lookup:
// the published digits zero-padded to GTIN-14. No check-digit rule — FDC's
// `gtin_upc` values are ingested as published (`barcodeDigits`), and a 12-digit
// UPC-A, its 13-digit reprint, and a leading-zero-stripped copy must collide.
export const usdaBarcodeKey = (digits: string): string | null => {
  const trimmed = digits.trim();
  return /^\d{1,14}$/u.test(trimmed) ? trimmed.padStart(14, "0") : null;
};

// One gzipped NDJSON line. `food` is always the current food revision;
// `supersededFdcIds` are the older revisions of the same barcoded food, which
// resolve to it.
export const releaseShardLine = z.object({
  food: foodSummary,
  supersededFdcIds: z.array(fdcId),
});
export type ReleaseShardLine = z.infer<typeof releaseShardLine>;

export const releaseManifest = z.object({
  release: releaseId,
  shardCount: z.number().int().positive(),
  foodsByDataType: z.partialRecord(dataTypeEnum, z.number().int().min(0)),
  supersededCount: z.number().int().min(0),
});
export type ReleaseManifest = z.infer<typeof releaseManifest>;

// Stable namespace generation. Schema changes migrate the existing object in
// place so loaded releases and in-flight shard progress survive deployments.
const USDA_RELEASE_GENERATION = 1;

export const usdaReleaseObjectName = (release: ReleaseId) =>
  `${release}.g${USDA_RELEASE_GENERATION}`;

export const releaseFromObjectName = (name: string): ReleaseId => {
  const match = /^(\d{4}-\d{2})\.g(\d+)$/u.exec(name);
  if (!match?.[1] || Number(match[2]) !== USDA_RELEASE_GENERATION) {
    throw new Error(
      `USDA release object name ${JSON.stringify(name)} is not <YYYY-MM>.g${USDA_RELEASE_GENERATION}`,
    );
  }
  return match[1];
};

const MAX_SEARCH_PAGE_SIZE = 1000;

/**
 * One text search of a USDA release. `dataTypeFilter` wins over `dataTypes`,
 * which wins over `foodsOnly` (the four user-facing food types).
 */
export const foodSearchArgs = z.object({
  nameFilter: z.string().optional(),
  dataTypeFilter: dataTypeEnum.optional(),
  dataTypes: z.array(dataTypeEnum).optional(),
  foodsOnly: z.boolean().optional(),
  orderBy: z
    .enum(["description", "data_type", "fdc_id", "relevance"])
    .default("description"),
  direction: z.enum(["asc", "desc"]).default("asc"),
  pageIndex: z.number().int().min(0).default(0),
  pageSize: z.number().int().min(1).max(MAX_SEARCH_PAGE_SIZE).default(10),
});
export type FoodSearchArgs = z.output<typeof foodSearchArgs>;

export const releaseStatus = z.object({
  release: z.string(),
  state: z.enum(["loading", "ready", "failed"]),
  shardsLoaded: z.number().int(),
  shardCount: z.number().int().nullable(),
  error: z.string().nullable(),
  databaseBytes: z.number(),
  startedAt: z.string(),
  readyAt: z.string().nullable(),
});
export type ReleaseStatus = z.infer<typeof releaseStatus>;

export const releaseCounts = releaseManifest.pick({
  release: true,
  foodsByDataType: true,
  supersededCount: true,
});
export type ReleaseCounts = z.infer<typeof releaseCounts>;

export type FoodSearchPage = { data: FoodSummaryCompact[]; count: number };
