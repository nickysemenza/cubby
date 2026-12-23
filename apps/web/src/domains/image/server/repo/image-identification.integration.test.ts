import { imageShortcode, parseEntityId } from "@cubby/schemas/identifiers";
import {
  IMAGE_IDENTIFICATION_PROMPT_REVISION,
  IMAGE_IDENTIFICATION_RESULT_SCHEMA_REVISION,
} from "@cubby/schemas/image-identification";
import { rawImageDetail } from "@cubby/schemas/image-raw-read";
import { RETIRED_VISION_DECISION_MODEL } from "@cubby/schemas/values/ai/models";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { findOrCreateVendor } from "~/domains/vendor/server/repo/vendor";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  aiAnalysis,
  entityAttachment,
  image,
  product,
} from "~/server/db/schema";
import { findLexicalSearchCandidates } from "~/server/generic/search/service/search.service";

import { readDocumentSource, retainDocumentText } from "./document-text";
import { createUploadedImageRecord, imageScaffold } from "./image";
import { loadImageAnalysisSummaries } from "./image-analysis-summary";
import {
  loadImageIdentifications,
  readImageIdentification,
  readReusableImageIdentification,
  imageIdentificationCategories,
  imageIdentificationCandidates,
} from "./image-identification";

// Retained suggestions must not leak replaced sources or deleted catalog targets into pages.
const ctx = withTestDb();
it("lists current observations and removes deleted targets and replaced sources", async () => {
  const target = await insertWithShortcode(ctx.db, "product", {
    name: "Synthetic blue drill",
    brandId: await findOrCreateVendor(ctx.db, "Synthetic"),
    kind: "durable",
  });
  const source = await createUploadedImageRecord(ctx.db, {
    key: `tests/${crypto.randomUUID()}.jpg`,
    filename: "sample.jpg",
    contentType: "image/jpeg",
    size: 512,
  });
  const hash = "a".repeat(64);
  await getDb(ctx.db)
    .update(image)
    .set({ sha256: hash })
    .where(eq(image.id, source.id));
  await getDb(ctx.db)
    .insert(aiAnalysis)
    .values({
      entityKind: "image",
      entityId: source.id,
      feature: "image-identification",
      provider: "cloudflare",
      // The previous model: its suggestions stay visible but aren't reused.
      model: RETIRED_VISION_DECISION_MODEL,
      promptVersion: String(IMAGE_IDENTIFICATION_PROMPT_REVISION),
      resultSchemaRevision: IMAGE_IDENTIFICATION_RESULT_SCHEMA_REVISION,
      inputFingerprint: JSON.stringify({
        feature: "image-identification",
        sourceContentHash: hash,
      }),
      result: {
        subject: "single_object",
        category: "Tools",
        outcome: "suggestions",
        candidates: [
          {
            productId: target.shortcode,
            name: "Synthetic drill",
            probability: 0.8,
          },
        ],
        considered: 1,
        truncated: false,
      },
    });
  expect(
    (await loadImageIdentifications(ctx.db, [source.shortcode])).get(
      source.shortcode,
    )?.result.candidates,
  ).toEqual([
    { productId: target.shortcode, name: target.name, probability: 0.8 },
  ]);
  expect(
    await readReusableImageIdentification(
      ctx.db,
      parseEntityId("image", source.id),
    ),
  ).toBeNull();
  const page = await imageScaffold.read(ctx.db, {
    filters: {},
    sorts: [],
    pagination: { pageIndex: 0, pageSize: 25 },
  });
  const listed = page.data
    .map((row) => rawImageDetail.parse(row))
    .find((row) => row.id === source.shortcode);
  expect(listed?.analysisSummary?.identification?.candidates).toEqual([
    { productId: target.shortcode, name: target.name, probability: 0.8 },
  ]);
  await getDb(ctx.db)
    .update(product)
    .set({ deletedAt: new Date() })
    .where(eq(product.id, target.id));
  expect(
    (await readImageIdentification(ctx.db, parseEntityId("image", source.id)))
      ?.result,
  ).toMatchObject({ outcome: "no_candidates", candidates: [] });
  await getDb(ctx.db)
    .update(image)
    .set({ sha256: "b".repeat(64) })
    .where(eq(image.id, source.id));
  expect(await loadImageIdentifications(ctx.db, [source.shortcode])).toEqual(
    new Map(),
  );
});

it("retrieves a live category and never compares the source against itself", async () => {
  const category = await insertWithShortcode(ctx.db, "productCategory", {
    name: "Synthetic tools",
  });
  const target = await insertWithShortcode(ctx.db, "product", {
    name: "Synthetic drill",
    brandId: await findOrCreateVendor(ctx.db, "Synthetic"),
    categoryId: category.id,
  });
  const source = await createUploadedImageRecord(ctx.db, {
    key: `tests/${crypto.randomUUID()}.jpg`,
    filename: "sample.jpg",
    contentType: "image/jpeg",
    size: 512,
  });
  const hash = "a".repeat(64);
  await getDb(ctx.db)
    .update(image)
    .set({ sha256: hash })
    .where(eq(image.id, source.id));
  await getDb(ctx.db).insert(entityAttachment).values({
    entityKind: "product",
    entityId: target.id,
    imageId: source.id,
    purpose: "item",
  });
  expect(await imageIdentificationCategories(ctx.db)).toContainEqual({
    id: category.id,
    name: category.name,
  });
  const result = await imageIdentificationCandidates(ctx.db, {
    imageId: parseEntityId("image", source.id),
    sourceHash: hash,
    categoryId: category.id,
    preferredIds: [],
  });
  expect(result.candidates).toHaveLength(1);
  expect(result.candidates[0]).toMatchObject({
    productId: target.shortcode,
    imageUrl: null,
  });
});

describe("document text", () => {
  it("retains a legacy PDF's text and makes it searchable on the first conversion", async () => {
    const file = await createUploadedImageRecord(ctx.db, {
      key: "documents/synthetic-pump.pdf",
      filename: "pump.pdf",
      contentType: "application/pdf",
      size: 512,
    });
    const code = imageShortcode.parse(file.shortcode);
    const source = await readDocumentSource(ctx.db, code);
    expect(source.cached).toBeNull();
    const text = {
      markdown: "Replace the synthetic impeller bushing.",
      tokens: 8,
    };
    await retainDocumentText(ctx.db, source.id, source.fingerprint, text);
    expect((await readDocumentSource(ctx.db, code)).cached).toEqual(text);
    const hits = await findLexicalSearchCandidates(ctx.db, {
      query: "impeller",
      entityKinds: ["image"],
    });
    expect(hits.map((hit) => hit.id)).toContain(code);
    await expect(
      retainDocumentText(ctx.db, source.id, "stale-fingerprint", text),
    ).rejects.toThrow("changed");
  });
});

describe("image analysis summaries", () => {
  // History must not displace the newest live local row, including malformed
  // newest results. Missing keys default to empty arrays, explicit null is
  // invalid, and exact timestamp ties use descending IDs.
  it("selects newest local summary evidence without changing null or missing semantics", async () => {
    const images: Awaited<ReturnType<typeof createUploadedImageRecord>>[] = [];
    for (let index = 0; index < 7; index++)
      images.push(
        await createUploadedImageRecord(ctx.db, {
          key: `tests/synthetic-summary-${index}.jpg`,
          filename: `synthetic-${index}.jpg`,
          contentType: "image/jpeg",
          size: 512,
        }),
      );
    let sequence = 0;
    const add = (
      index: number,
      result: unknown,
      extra: Partial<typeof aiAnalysis.$inferInsert> = {},
    ) =>
      getDb(ctx.db)
        .insert(aiAnalysis)
        .values({
          entityKind: "image",
          entityId: images[index]!.id,
          feature: "photo-local-analysis",
          model: "synthetic-local",
          promptVersion: String(sequence++),
          inputFingerprint: "synthetic-input",
          result: result === null ? sql`'null'::jsonb` : result,
          createdAt: new Date("2024-01-02T00:00:00Z"),
          ...extra,
        });
    await add(
      0,
      { classifications: [{ identifier: "Older", confidence: 1 }] },
      { createdAt: new Date("2024-01-01T00:00:00Z") },
    );
    await add(0, {
      classifications: [{ identifier: "Newest", confidence: 0.9 }],
      recognizedText: [{ text: "SYNTHETIC", confidence: 0.8 }],
      featurePrint: "unused",
    });
    await add(
      0,
      { classifications: [{ identifier: "Deleted", confidence: 1 }] },
      { createdAt: new Date("2024-01-03T00:00:00Z"), deletedAt: new Date() },
    );
    await add(
      0,
      { classifications: [{ identifier: "Other feature", confidence: 1 }] },
      {
        feature: "synthetic-other",
        createdAt: new Date("2024-01-04T00:00:00Z"),
      },
    );
    await add(
      1,
      { classifications: [{ identifier: "Do not resurrect", confidence: 1 }] },
      { createdAt: new Date("2024-01-01T00:00:00Z") },
    );
    await add(1, null);
    await add(2, {});
    await add(3, { classifications: null, recognizedText: [] });
    const [lowId, highId] = [crypto.randomUUID(), crypto.randomUUID()].sort();
    await add(
      4,
      { classifications: [{ identifier: "Tie lower", confidence: 1 }] },
      { id: lowId },
    );
    await add(
      4,
      { classifications: [{ identifier: "Tie higher", confidence: 1 }] },
      { id: highId },
    );
    await add(5, {
      classifications: [{ identifier: "Not requested", confidence: 1 }],
    });

    const result = await loadImageAnalysisSummaries(ctx.db, [
      ...images.slice(0, 5).map((row) => row.shortcode),
      images[0]!.shortcode,
      images[6]!.shortcode,
    ]);
    expect([...result.keys()].sort()).toEqual(
      [images[0]!.shortcode, images[2]!.shortcode, images[4]!.shortcode].sort(),
    );
    expect(result.get(images[0]!.shortcode)).toEqual({
      description: null,
      classifications: ["Newest"],
      recognizedText: "SYNTHETIC",
    });
    expect(result.get(images[2]!.shortcode)).toEqual({
      description: null,
      classifications: [],
      recognizedText: null,
    });
    expect(result.get(images[4]!.shortcode)?.classifications).toEqual([
      "Tie higher",
    ]);
  });
});
