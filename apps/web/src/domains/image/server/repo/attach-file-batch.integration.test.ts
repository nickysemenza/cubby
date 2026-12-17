import {
  attachFileResponse,
  createFileUploadResponse,
} from "@cubby/schemas/image";
import { testShortcode } from "@cubby/schemas/testing";
import { asc, eq } from "drizzle-orm";
import { buildEntity } from "tooling/factories/build";
import { expectStatementBudget } from "tooling/test/statement-budget";
import { withTestDb } from "tooling/test/test-setup";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { productionImageStoragePorts } from "~/domains/image/server/repo/image-storage";
import { createMealWithEntityId } from "~/domains/meal/server/repo/crud";
import { getDb } from "~/server/db/helpers/core";
import { entityAttachment, image } from "~/server/db/schema";
import { requireActor } from "~/server/http/request-context";
import { batchOutputSchema } from "~/server/mcp/batch";
import { createMcpServer } from "~/server/mcp/server";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import { callMcpTool } from "~/server/testing/mcp-test-utils";
import { createTestRequestContext } from "~/server/testing/request-context";

const objects = new Map<string, Buffer>();
const uploaded = vi.fn<(key: string) => void>();

// Integration files share a module graph. The service may already hold the
// storage methods by reference when this file loads.
function stubStorage() {
  const ports = productionImageStoragePorts.objectStorage;
  vi.spyOn(ports, "generateImageKey").mockImplementation(
    (filename) => `tests/${crypto.randomUUID()}/${filename}`,
  );
  vi.spyOn(ports, "generatePresignedUploadUrl").mockImplementation(
    async ({ key }) => `https://uploads.example.test/${key}`,
  );
  vi.spyOn(ports, "getObject").mockImplementation(async (key) => {
    const bytes = objects.get(key);
    return bytes
      ? new Response(new Uint8Array(bytes), {
          headers: { "content-length": String(bytes.length) },
        })
      : new Response(null, { status: 404 });
  });
  vi.spyOn(ports, "upload").mockImplementation(async ({ key, body }) => {
    uploaded(key);
    objects.set(key, Buffer.from(body));
  });
  vi.spyOn(ports, "deleteObject").mockImplementation(async (key) => {
    objects.delete(key);
  });
}

const photo = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGNo+A8AAgIBgG5WixMAAAAASUVORK5CYII=",
  "base64",
);
const uploadBatch = batchOutputSchema(createFileUploadResponse);
const attachBatch = batchOutputSchema(attachFileResponse);

describe("image.attach_file set-based batch", () => {
  const ctx = withTestDb("mcp");
  let queue: ReturnType<typeof captureBackgroundQueue>;

  beforeEach(() => {
    stubStorage();
    objects.clear();
    uploaded.mockReset();
    queue = captureBackgroundQueue();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    queue.restore();
  });

  it("attaches six staged photos in flat statements, in order, and isolates a bad item", async () => {
    const meal = await createMealWithEntityId(
      ctx.db,
      buildEntity("meal", { date: "2026-12-01", name: "Synthetic batch meal" }),
      ctx.actor,
    );
    const request = requireActor(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    // No Idempotency-Key header: the set-based path serves headerless calls.
    const call = (action: string, items: object[]) =>
      callMcpTool(
        createMcpServer(),
        "image",
        { action, input: { items } },
        request,
      );
    const filenames = Array.from({ length: 6 }, (_, i) => `photo-${i}.png`);
    const staged = uploadBatch.parse(
      (
        await call(
          "create_file_upload",
          filenames.map((filename) => ({
            entityId: meal.output.id,
            filename,
            contentType: "image/png",
            size: photo.length,
          })),
        )
      ).structuredContent,
    );
    const items = staged.results.map((result) => {
      if (result.status !== "succeeded" || !result.item)
        throw new Error("Expected a full staging result");
      objects.set(new URL(result.item.uploadUrl).pathname.slice(1), photo);
      return {
        entityId: meal.output.id,
        uploadId: result.item.uploadId,
        idempotencyKey: `synthetic-${result.index}`,
      };
    });
    queue.messages.length = 0;

    const attached = attachBatch.parse(
      (
        await expectStatementBudget(() => call("attach_file", items), {
          statements: 60,
          parameters: 400,
        })
      ).structuredContent,
    );

    expect(attached.summary).toEqual({
      requested: 6,
      succeeded: 6,
      failed: 0,
    });
    const gallery = await getDb(ctx.db)
      .select({ shortcode: image.shortcode, filename: image.filename })
      .from(entityAttachment)
      .innerJoin(image, eq(entityAttachment.imageId, image.id))
      .where(eq(entityAttachment.entityId, meal.entityId))
      .orderBy(asc(entityAttachment.sortOrder));
    expect(gallery.map(({ filename }) => filename)).toEqual(filenames);
    expect(gallery.map(({ shortcode }) => shortcode)).toEqual(
      attached.results.map(
        (result) => result.status === "succeeded" && result.reference,
      ),
    );
    // The staged objects are consumed; each attachment owns its own copy.
    expect(objects.size).toBe(6);
    expect(
      queue.messages.filter(
        (message) => (message as { kind?: string }).kind === "image_metadata",
      ),
    ).toHaveLength(6);

    // A keyed replay returns each winner without new bytes, and a missing
    // upload fails alone.
    uploaded.mockClear();
    const replay = attachBatch.parse(
      (
        await call("attach_file", [
          ...items.slice(0, 2),
          {
            entityId: meal.output.id,
            uploadId: testShortcode("image", "missing-upload"),
          },
        ])
      ).structuredContent,
    );
    expect(replay.results.map((result) => result.status)).toEqual([
      "succeeded",
      "succeeded",
      "failed",
    ]);
    expect(
      replay.results
        .slice(0, 2)
        .map((result) => result.status === "succeeded" && result.item?.reused),
    ).toEqual([true, true]);
    expect(uploaded).not.toHaveBeenCalled();
  }, 30_000);
});
