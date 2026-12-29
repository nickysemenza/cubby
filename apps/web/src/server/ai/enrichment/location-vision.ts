import type {
  ApproveDetectedInventoryItemInput,
  ApproveDetectedInventoryItemOut,
  RawDetectedInventory as DetectedInventory,
  DetectedInventoryItem,
  RawDetectedItem as DetectedItem,
  LocationDescription,
} from "@cubby/schemas/ai";
/**
 * Service for AI-powered enrichment of locations and inventory.
 *
 * Handles multi-step orchestration: fetching images, calling the AI client, persisting results.
 */
import type { ActorContext } from "@cubby/schemas/context";
import {
  type LocationId,
  type ProductId,
  type ProductShortcode,
  parseEntityId,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import { EMPTY_MUTATION_SIDE_EFFECTS } from "@cubby/schemas/mutation-side-effects";
import { rawProductCategorySummary } from "@cubby/schemas/product-category-fields";
import {
  getMiscDisplayName,
  isMiscProduct,
} from "@cubby/schemas/values/constants";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import {
  getInventoryByLocationIds,
  insertInventoryEntry,
} from "~/domains/inventory/server/repo/crud";
import { assertReceivable } from "~/domains/inventory/server/repo/receive";
import { readLocationAiDescription } from "~/domains/location/server/repo/ai-description";
import {
  findLocationsNeedingAiDescription,
  readLocationById,
} from "~/domains/location/server/repo/crud";
import {
  readProductById,
  createProvenProduct,
} from "~/domains/product/server/repo/crud";
import { findProductByNameWithBrandClaim } from "~/domains/product/server/repo/lookup";
import { fieldWorkStopped } from "~/domains/run/server/repo/execution-read";
import { resolveProductBrandName } from "~/domains/vendor/server/repo/product-brand";
import { withDirectAnswer } from "~/server/ai/direct-answer";
import {
  locationDescriptionInput,
  orderLocationDescriptionPhotos,
} from "~/server/ai/fields/analysis";
import { fieldAnswerHash } from "~/server/ai/fields/repo/field-answer";
import { appendPhotoInventoryObservation } from "~/server/ai/fields/repo/photo-evidence";
import {
  modelAskSpecFor,
  structuredModelInput,
  type ModelInput,
} from "~/server/ai/model-ask-spec";
import { type AiCallOwner } from "~/server/ai/policy/call-owner";
import {
  buildLocationAnalysisFingerprint,
  LOCATION_DESCRIPTION_FEATURE,
  LOCATION_INVENTORY_DETECTION_FEATURE,
} from "~/server/ai/policy/features";
import {
  answerRequestIdentityOf,
  buildAnswerEnvelope,
  readModelAnswer,
  readNewestAnswer,
} from "~/server/ai/repo/model-answer";
import { getAiClient } from "~/server/clients/ai";
import type { Database } from "~/server/db";
import {
  databaseForTransaction,
  getDb,
  runBeforeCommitDatabase,
} from "~/server/db/helpers/core";
import { withTransaction } from "~/server/db/helpers/core";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  answer as answerTable,
  entityAttachment,
  image as imageTable,
  location as locationTable,
} from "~/server/db/schema";
import { AppError } from "~/server/errors/app-error";
import { recordChange } from "~/server/generic/changes/repo/change";
import { semanticProductCandidates } from "~/server/generic/embedding/service/semantic-search.service";
import {
  resolveLiveShortcode,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import {
  canonicalJson,
  jsonSnapshot,
  sha256CanonicalJson,
} from "~/server/lib/canonical-json";
import { createLogger } from "~/server/observability/log";
import { enqueueBackgroundJob } from "~/server/worker/background-jobs";
import { assertWorkflowEffect } from "~/server/workflows/runs/execution";

type Publication = <T>(work: (tx: Database) => Promise<T>) => Promise<T>;
const directPublish =
  (db: Database): Publication =>
  (work) =>
    withTransaction(db, (tx) => work(databaseForTransaction(tx)));
const log = createLogger("ai.analysis");

const MAX_ANALYSIS_IMAGES = 5;
const DETECTED_ITEM_MATCH_BATCH_SIZE = 3;
const SEMANTIC_PRODUCT_RERANK_THRESHOLD = 0.5;
const SEMANTIC_PRODUCT_COSINE_THRESHOLD = 0.72;

export interface LocationVisionAiPort {
  describeLocation: ReturnType<typeof getAiClient>["describeLocation"];
  detectInventoryItems: ReturnType<typeof getAiClient>["detectInventoryItems"];
}

const productionLocationVisionAiPort: LocationVisionAiPort = {
  describeLocation: (...args) => getAiClient().describeLocation(...args),
  detectInventoryItems: (...args) =>
    getAiClient().detectInventoryItems(...args),
};

/**
 * The images a detection reads. `imageIds` narrows to those attached images
 * (shortcodes, as `LocationOut.images[].id` returns them); an id the location
 * does not hold is ignored, so a stale id reads as "no images" rather than
 * analyzing someone else's photo.
 */
function selectDetectionImages<T extends { id: string }>(
  images: readonly T[],
  imageIds?: readonly string[],
): T[] {
  const chosen = imageIds
    ? images.filter((image) => imageIds.includes(image.id))
    : images;
  return chosen.slice(0, MAX_ANALYSIS_IMAGES);
}

export class LocationHasNoImagesToAnalyzeError extends Error {
  constructor() {
    super("Location has no images to analyze");
    this.name = "LocationHasNoImagesToAnalyzeError";
  }
}

const locationPublicationRevision = z.object({ sourceAnswerHash: z.string() });
const detectionCategory = rawProductCategorySummary.omit({ feature: true });
type ProductCategorySummary = z.infer<typeof detectionCategory>;

interface DetectedProductMatch {
  id: ProductId;
  shortcode: ProductShortcode;
  name: string;
  brandName: string | null;
  category: ProductCategorySummary | null;
}

// Router inputs use a public location shortcode. This service receives the
// resolved UUID because its repository writes and AI records remain internal.
type ApproveDetectedInventoryItemRequest = Omit<
  ApproveDetectedInventoryItemInput,
  "locationId"
> & {
  locationId: LocationId;
};

function itemProductName(item: DetectedInventoryItem): string {
  if (item.isMisc && !isMiscProduct(item.name)) {
    return `misc: ${item.name}`;
  }
  return item.name;
}

function normalizedProductName(name: string): string {
  return getMiscDisplayName(name).trim().toLowerCase();
}

const INVENTORY_NAME_STOPWORDS = new Set([
  "a",
  "an",
  "and",
  "for",
  "general",
  "purpose",
  "the",
]);

function inventoryNameTokens(name: string): Set<string> {
  const normalized = normalizedProductName(name)
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .map((token) => token.trim())
    .filter((token) => token.length > 1 && !INVENTORY_NAME_STOPWORDS.has(token))
    .map((token) =>
      token.endsWith("s") && token.length > 3 ? token.slice(0, -1) : token,
    );
  return new Set(normalized);
}

function isDetectedItemCoveredByInventoryName(
  detectedName: string,
  inventoryName: string,
): boolean {
  const detectedTokens = inventoryNameTokens(detectedName);
  const inventoryTokens = inventoryNameTokens(inventoryName);

  if (detectedTokens.size < 2 || inventoryTokens.size < 2) return false;

  let shared = 0;
  for (const token of detectedTokens) {
    if (inventoryTokens.has(token)) shared++;
  }

  return shared === detectedTokens.size;
}

/** The model and tier that answered: a call can stop below its declared tier. */
function answeringModel(feature: { model: string; tier: string }) {
  const by = { model: feature.model, tier: feature.tier };
  return {
    by,
    observe: {
      onAnswered: (model: string) => {
        by.model = model;
      },
      onProduced: ({ tier }: { tier: string }) => {
        by.tier = tier;
      },
    },
  };
}

function cacheMetadata(
  status: "hit" | "miss",
  feature: typeof LOCATION_DESCRIPTION_FEATURE,
  model: string | null,
  inputFingerprint: string,
) {
  return {
    status,
    feature: feature.feature,
    model: model ?? feature.model,
    promptVersion: feature.promptVersion,
    inputFingerprint,
  };
}

function detectionCacheMetadata(
  status: "hit" | "miss",
  model: string | null,
  inputFingerprint: string,
) {
  return {
    status,
    feature: LOCATION_INVENTORY_DETECTION_FEATURE.feature,
    model: model ?? LOCATION_INVENTORY_DETECTION_FEATURE.model,
    promptVersion: LOCATION_INVENTORY_DETECTION_FEATURE.promptVersion,
    inputFingerprint,
  };
}

/**
 * The description plus where it came from. The provenance travels with the
 * answer because the UI labels it: which model read the shelf, when it read
 * it, and whether this call re-read it or replayed a stored analysis. A cache
 * hit can be months old, so `analyzedAt` is the stored row's timestamp rather
 * than the time of this request.
 */
export interface LocationDescriptionResult extends LocationDescription {
  cache: ReturnType<typeof cacheMetadata>;
  analyzedAt: Date;
  /**
   * The description that stood before this run (null for the first). The run itself replaces it,
   * so a client can only show "what it was" because the server says it in the same answer.
   */
  previousDescription: string | null;
}

class ObsoleteLocationAnalysisError extends Error {
  constructor() {
    super("Location inputs changed during analysis");
  }
}

/** Provider work finishes before this transaction; only current inputs may publish. */
async function publishLocationAnalysis(
  fenced: Publication,
  locationId: LocationId,
  imageCodes: readonly string[],
  currentFingerprint: (tx: Database) => Promise<string>,
  expected: string,
  write: (tx: Database) => Promise<void>,
  ownerLock: "share" | "no key update" = "share",
) {
  await fenced(async (tx) => {
    await getDb(tx)
      .select({ id: locationTable.id })
      .from(locationTable)
      .where(eq(locationTable.id, locationId))
      .for(ownerLock);
    // Attachment writers lock the owner first. Image removals lock images
    // before attachments; keep that same order while publishing analysis.
    const images = await getDb(tx)
      .select({ id: imageTable.id })
      .from(imageTable)
      .where(
        and(
          inArray(imageTable.shortcode, [...imageCodes]),
          isNull(imageTable.deletedAt),
        ),
      )
      .orderBy(imageTable.id)
      .for("share");
    if (images.length)
      await getDb(tx)
        .select({ id: entityAttachment.id })
        .from(entityAttachment)
        .where(
          and(
            eq(entityAttachment.entityId, locationId),
            inArray(
              entityAttachment.imageId,
              images.map((image) => image.id),
            ),
          ),
        )
        .orderBy(entityAttachment.id)
        .for("share");
    const checkInputs = async (database: Database) => {
      if ((await currentFingerprint(database)) !== expected)
        throw new ObsoleteLocationAnalysisError();
    };
    await checkInputs(tx);
    await write(tx);
    await runBeforeCommitDatabase(tx, checkInputs, "fence");
  });
}

/**
 * Analyze location photos and generate a description of contents.
 * Persists the description to the location record.
 */
export async function describeLocation(
  db: Database,
  locationId: LocationId,
  owner: AiCallOwner,
  ai: LocationVisionAiPort = productionLocationVisionAiPort,
  /** The executing Job's fence; a member request owns no Job. */
  fenced: Publication = directPublish(db),
): Promise<LocationDescriptionResult> {
  return (await analyzeLocationDescription(db, locationId, owner, ai, fenced))
    .result;
}

export async function backfillLocationDescription(
  db: Database,
  locationId: LocationId,
  ai: LocationVisionAiPort = productionLocationVisionAiPort,
): Promise<{ inputHash: string | null; produced: boolean }> {
  try {
    const { inputHash, produced } = await analyzeLocationDescription(
      db,
      locationId,
      { interactive: false },
      ai,
      directPublish(db),
      true,
    );
    return { inputHash, produced };
  } catch (error) {
    if (
      error instanceof ObsoleteLocationAnalysisError ||
      error instanceof LocationHasNoImagesToAnalyzeError ||
      (error instanceof AppError && error.reason === "LOCATION_NOT_FOUND")
    )
      return { inputHash: null, produced: false };
    throw error;
  }
}

async function readDescriptionSource(db: Database, locationId: LocationId) {
  const location = await readLocationById(db, locationId);
  const images = orderLocationDescriptionPhotos(
    (location.images ?? []).slice(0, MAX_ANALYSIS_IMAGES),
  );
  if (!images.length) throw new LocationHasNoImagesToAnalyzeError();
  return { name: location.name, images };
}

async function analyzeLocationDescription(
  db: Database,
  locationId: LocationId,
  owner: AiCallOwner,
  ai: LocationVisionAiPort,
  fenced: Publication,
  backfill = false,
) {
  const { name, images } = await readDescriptionSource(db, locationId);
  const feature = LOCATION_DESCRIPTION_FEATURE;
  const inputFingerprint = buildLocationAnalysisFingerprint(feature, {
    locationName: name,
    images,
  });
  const kind = modelAskSpecFor(feature);
  const canonicalInput = locationDescriptionInput(name, images);
  const input = {
    ...canonicalInput,
    // Older interactive answers hashed shortcode order but sent attachment
    // order. They are only safe to replay if there was a single photo.
    ...(images.length > 1 && {
      revision: { ...canonicalInput.revision, photoOrder: "shortcode" },
    }),
  };
  const envelope = buildAnswerEnvelope(kind, input);
  const requestIdentity = answerRequestIdentityOf(envelope);
  // The old background producer sent the canonical request and its retained
  // answers can still serve it, including requests with multiple photos.
  const cached =
    (await readModelAnswer(db, kind, input)) ??
    (await readNewestAnswer(
      db,
      await fieldAnswerHash(
        feature.feature,
        feature.promptVersion,
        canonicalInput,
      ),
    ));
  let modelAnswer = cached;
  if (!modelAnswer) {
    await withDirectAnswer(
      db,
      {
        ...kind,
        produce: async () => {
          const answered = answeringModel(feature);
          const result = await ai.describeLocation(
            images.map((photo) => photo.url),
            name,
            {
              db,
              ...owner,
              operation: backfill ? feature.feature : "locationDescription",
              ...(backfill && { funding: "included" as const }),
              applicationCache: false,
              entity: { entityKind: "location", entityId: locationId },
              ...answered.observe,
            },
          );
          return {
            output: {
              value: jsonSnapshot.parse(result),
              model: answered.by.model,
            },
            ...answered.by,
          };
        },
      },
      input,
      { runId: owner.runId },
    );
    modelAnswer = (await readModelAnswer(db, kind, input)) ?? undefined;
    if (!modelAnswer)
      throw new Error("The location description answer disappeared");
  }
  const source = modelAnswer;
  const modelOutput = kind.output.parse(source.output);
  const result = feature.schema.parse(modelOutput.value);
  let previousDescription: string | null = null;
  await publishLocationAnalysis(
    (work) =>
      fenced(async (tx) => {
        await assertWorkflowEffect(tx);
        if (owner.runId && (await fieldWorkStopped(tx, owner.runId, true)))
          throw new Error("The requesting run was cancelled or retired");
        return work(tx);
      }),
    locationId,
    images.map((photo) => photo.id),
    async (tx) => {
      try {
        const current = await readDescriptionSource(tx, locationId);
        return canonicalJson(
          jsonSnapshot.parse(
            locationDescriptionInput(current.name, current.images),
          ),
        );
      } catch (error) {
        if (
          error instanceof LocationHasNoImagesToAnalyzeError ||
          (error instanceof AppError && error.reason === "LOCATION_NOT_FOUND")
        )
          throw new ObsoleteLocationAnalysisError();
        throw error;
      }
    },
    canonicalJson(jsonSnapshot.parse(canonicalInput)),
    async (tx) => {
      previousDescription = await readLocationAiDescription(tx, locationId);
      const recordKey = `location:${locationId}`;
      const [previous] = await repositoryQueries(tx)
        .select({
          inputHash: answerTable.inputHash,
          revision: answerTable.revision,
        })
        .from(answerTable)
        .where(
          and(
            eq(answerTable.recordKey, recordKey),
            eq(answerTable.feature, feature.feature),
          ),
        )
        .orderBy(desc(answerTable.createdAt))
        .limit(1);
      if (
        previous?.inputHash !== source.inputHash &&
        locationPublicationRevision.safeParse(previous?.revision).data
          ?.sourceAnswerHash !== source.inputHash
      ) {
        // The location lock serializes publications. Including the preceding
        // answer allows the same photo set to become current again after an edit.
        await repositoryQueries(tx)
          .insert(answerTable)
          .values({
            inputHash: await sha256CanonicalJson([
              "location-description-publication",
              recordKey,
              source.inputHash,
              previous?.inputHash ?? null,
            ]),
            requestIdentity,
            outputRevision: envelope.outputRevision,
            recordKey,
            feature: feature.feature,
            producer: source.producer,
            promptVersion: source.promptVersion,
            output: modelOutput,
            model: source.model,
            tier: source.tier,
            runId: owner.runId ?? null,
            revision: jsonSnapshot.parse({
              ...canonicalInput.revision,
              sourceAnswerHash: source.inputHash,
            }),
            createdAt: sql`clock_timestamp()`,
          });
        await recordChange(tx, {
          kind: "projection",
          categories: ["location"],
        });
      }
    },
    "no key update",
  );
  return {
    inputHash: source.inputHash,
    produced: !cached,
    result: {
      ...result,
      cache: cacheMetadata(
        cached ? "hit" : "miss",
        feature,
        modelOutput.model,
        inputFingerprint,
      ),
      analyzedAt: source.createdAt,
      previousDescription,
    },
  };
}

async function matchDetectedItems(
  db: Database,
  locationId: LocationId,
  items: DetectedInventoryItem[],
  owner: AiCallOwner,
): Promise<{
  items: DetectedItem[];
  semanticUnavailable?: import("@cubby/schemas/ai").OptionalAiUnavailable;
}> {
  let semanticUnavailable:
    | import("@cubby/schemas/ai").OptionalAiUnavailable
    | undefined;
  const existingInventory = await getInventoryByLocationIds(db, [locationId]);
  const existingProductIds = new Set(
    existingInventory.map((entry) => entry.product.id),
  );
  const existingNames = new Set(
    existingInventory.map((entry) => normalizedProductName(entry.product.name)),
  );
  const existingInventoryNames = existingInventory.map(
    (entry) => entry.product.name,
  );

  const unmatchedItems = items.flatMap((item) => {
    const productName = itemProductName(item);
    if (
      existingNames.has(normalizedProductName(productName)) ||
      existingInventoryNames.some((existingName) =>
        isDetectedItemCoveredByInventoryName(productName, existingName),
      )
    ) {
      return [];
    }
    return [{ item, productName }];
  });

  const suggestions: DetectedItem[] = [];
  // Product matching makes database and semantic-search calls. Preserve source
  // ordering while issuing a small, bounded window instead of serial N+1 work.
  for (
    let index = 0;
    index < unmatchedItems.length;
    index += DETECTED_ITEM_MATCH_BATCH_SIZE
  ) {
    const batch = unmatchedItems.slice(
      index,
      index + DETECTED_ITEM_MATCH_BATCH_SIZE,
    );
    const matchedItems = await Promise.all(
      batch.map(async ({ item, productName }): Promise<DetectedItem | null> => {
        const exactMatched = await findProductByNameWithBrandClaim(
          db,
          productName,
          item.manufacturer,
        );
        const exactMatchedId = exactMatched
          ? await resolveLiveShortcode(db, exactMatched.id, "product")
          : null;
        let matched: DetectedProductMatch | null =
          exactMatched && exactMatchedId
            ? {
                id: parseEntityId("product", exactMatchedId),
                shortcode: exactMatched.id,
                name: exactMatched.name,
                brandName: exactMatched.brandName,
                category: exactMatched.category,
              }
            : null;
        if (!matched) {
          const semantic = await semanticProductCandidates(
            db,
            productName,
            3,
            owner,
          );
          if (!Array.isArray(semantic)) semanticUnavailable ??= semantic;
          const semanticMatch = Array.isArray(semantic)
            ? semantic[0]
            : undefined;
          const semanticShortcode =
            semanticMatch?.item.entityKind === "product"
              ? parseShortcodeFor("product", semanticMatch.item.id)
              : null;
          const semanticEntityId = semanticShortcode
            ? await resolveLiveShortcode(db, semanticShortcode, "product")
            : null;
          if (
            semanticMatch &&
            semanticEntityId &&
            semanticMatch.similarity >=
              (semanticMatch.reranked
                ? SEMANTIC_PRODUCT_RERANK_THRESHOLD
                : SEMANTIC_PRODUCT_COSINE_THRESHOLD) &&
            semanticMatch.item.entityKind === "product" &&
            semanticShortcode != null
          ) {
            matched = {
              id: parseEntityId("product", semanticEntityId),
              shortcode: semanticShortcode,
              name: semanticMatch.item.name,
              brandName: semanticMatch.item.subtitle ?? item.manufacturer,
              category:
                detectionCategory.safeParse(semanticMatch.item.typeHint).data ??
                null,
            };
          }
        }
        if (matched && existingProductIds.has(matched.shortcode)) return null;

        return {
          ...item,
          name: productName,
          matchedProduct: matched
            ? {
                id: matched.shortcode,
                name: matched.name,
                brandName: matched.brandName,
                category: matched.category,
              }
            : null,
        };
      }),
    );
    suggestions.push(
      ...matchedItems.filter((item): item is DetectedItem => item !== null),
    );
  }
  return {
    items: suggestions,
    ...(semanticUnavailable ? { semanticUnavailable } : {}),
  };
}

/**
 * The detection plus when the shelf was actually read — see
 * {@link LocationDescriptionResult}. `cache` already named the model and the
 * hit/miss; the timestamp is what makes a hit readable as "read in March"
 * rather than "read now".
 */
export interface DetectedInventoryResult extends DetectedInventory {
  analyzedAt: Date;
}

/**
 * Detect inventory items from location photos.
 * Appends the observation as evidence and returns detected items for review.
 */
export async function detectInventoryItems(
  db: Database,
  locationId: LocationId,
  owner: AiCallOwner,
  imageIds?: readonly string[],
  ai: LocationVisionAiPort = productionLocationVisionAiPort,
  /** The executing Job's fence; a member request owns no Job. */
  fenced: Publication = directPublish(db),
): Promise<DetectedInventoryResult> {
  const location = await readLocationById(db, locationId);

  const images = selectDetectionImages(location.images ?? [], imageIds);
  if (images.length === 0) {
    throw new LocationHasNoImagesToAnalyzeError();
  }

  const inputFingerprint = buildLocationAnalysisFingerprint(
    LOCATION_INVENTORY_DETECTION_FEATURE,
    { locationName: location.name, images },
  );
  const kind = modelAskSpecFor(LOCATION_INVENTORY_DETECTION_FEATURE);
  const input: ModelInput = structuredModelInput(
    LOCATION_INVENTORY_DETECTION_FEATURE,
    LOCATION_INVENTORY_DETECTION_FEATURE.request(
      images.map((photo) => photo.url),
      location.name,
    ),
    { inputFingerprint },
  );
  const cached = await readModelAnswer(db, kind, input);
  const answer = await withDirectAnswer(
    db,
    {
      ...kind,
      produce: async () => {
        const answered = answeringModel(LOCATION_INVENTORY_DETECTION_FEATURE);
        const result = await ai.detectInventoryItems(
          images.map((photo) => photo.url),
          location.name,
          {
            db,
            ...owner,
            operation: "locationInventoryDetection",
            applicationCache: false,
            entity: { entityKind: "location", entityId: locationId },
            ...answered.observe,
          },
        );
        return {
          output: { value: z.json().parse(result), model: answered.by.model },
          ...answered.by,
        };
      },
    },
    input,
    { runId: owner.runId, record: { entity: "location", id: locationId } },
  );
  const raw = LOCATION_INVENTORY_DETECTION_FEATURE.schema.parse(answer.value);
  const cacheStatus = cached ? "hit" : "miss";
  const analyzedAt = cached?.createdAt ?? new Date();
  await publishLocationAnalysis(
    fenced,
    locationId,
    images.map((photo) => photo.id),
    async (tx) => {
      const current = await readLocationById(tx, locationId);
      return buildLocationAnalysisFingerprint(
        LOCATION_INVENTORY_DETECTION_FEATURE,
        {
          locationName: current.name,
          images: selectDetectionImages(current.images ?? [], imageIds),
        },
      );
    },
    inputFingerprint,
    async (tx) => {
      await appendPhotoInventoryObservation(tx, {
        locationId,
        runId: owner.runId,
        fingerprint: inputFingerprint,
        sourceSnapshot: {
          locationName: location.name,
          images: images.map((photo) => ({
            id: photo.id,
            url: photo.url,
            updatedAt: photo.updatedAt.toISOString(),
          })),
        },
        result: z.json().parse(raw),
      });
    },
  );

  const cache = detectionCacheMetadata(
    cacheStatus,
    answer.model,
    inputFingerprint,
  );
  log.info("analysis", {
    ...cache,
    entityKind: "location",
    entityId: locationId,
  });

  return {
    ...raw,
    ...(await matchDetectedItems(db, locationId, raw.items, owner)),
    cache,
    analyzedAt,
  };
}

export async function approveDetectedInventoryItem(
  db: Database,
  input: ApproveDetectedInventoryItemRequest,
  actor: ActorContext,
): Promise<ApproveDetectedInventoryItemOut> {
  return withTransaction(db, async (tx) => {
    const txDb = databaseForTransaction(tx);
    const productName = itemProductName(input.item);
    let productId: ProductId | null = input.productId
      ? await resolveOrThrow(txDb, "product", input.productId)
      : null;
    let productShortcode = input.productId ?? null;
    let productNameForToast: string;
    let createdProduct = false;

    if (productId) {
      const product = await readProductById(txDb, productId);
      productNameForToast = product.name;
    } else {
      const matched = await findProductByNameWithBrandClaim(
        txDb,
        productName,
        input.item.manufacturer,
      );
      if (matched) {
        productId = await resolveOrThrow(txDb, "product", matched.id);
        productShortcode = matched.id;
        productNameForToast = matched.name;
      } else {
        const created = await createProvenProduct(
          tx,
          {
            name: productName,
            brandId: await resolveProductBrandName(
              txDb,
              input.item.manufacturer,
            ),
          },
          { kind: "vision" },
          actor,
        );
        productId = created.id;
        productShortcode = parseShortcodeFor("product", created.shortcode);
        productNameForToast = created.name;
        createdProduct = true;
      }
    }

    await assertReceivable(tx, {
      productId,
      locationId: input.locationId,
      action: { kind: "create" },
    });
    const createdInventory = await insertInventoryEntry(
      txDb,
      {
        productId,
        locationId: input.locationId,
        amount: {
          value: Math.max(input.item.estimatedQuantity, 1),
          unit: input.item.unit,
        },
      },
      actor,
    );

    return {
      inventoryId: createdInventory.shortcode,
      productId: productShortcode!,
      productName: productNameForToast,
      createdProduct,
      sideEffects: EMPTY_MUTATION_SIDE_EFFECTS,
    };
  });
}

/** Select the locations the description backfill will publish, as one
 * snapshot so progress and the published set agree. */
export const selectLocationDescriptionBackfill = async (
  db: Database,
): Promise<LocationId[]> => {
  const locations = await findLocationsNeedingAiDescription(db);
  return locations.map((location) => location.id);
};

/** Enqueue each selected location's description analysis job onto BACKGROUND_QUEUE. */
export const enqueueLocationDescriptionBackfill = async (
  _db: Database,
  locationIds: readonly LocationId[],
): Promise<{ enqueued: number; total: number }> => {
  let enqueued = 0;
  for (const id of locationIds) {
    if (
      !(await enqueueBackgroundJob({
        version: 4,
        kind: "record_analysis",
        entity: "location",
        recordId: id,
      }))
    )
      break;
    enqueued++;
  }
  return { enqueued, total: locationIds.length };
};
