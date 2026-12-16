import {
  attachFileResponse,
  createFileUploadResponse,
} from "@cubby/schemas/image";
import { asc, eq } from "drizzle-orm";
import { buildEntity } from "tooling/factories/build";
import { withTestDb } from "tooling/test/test-setup";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { getDb } from "~/server/db/helpers/core";
import { entityAttachment, image } from "~/server/db/schema";
import { productionImageStoragePorts } from "~/server/domains/image/repo/image-storage";
import { createMealWithEntityId } from "~/server/domains/meal/repo/crud";
import { requireActor } from "~/server/http/request-context";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import { callMcpTool } from "~/server/testing/mcp-test-utils";
import { createTestRequestContext } from "~/server/testing/request-context";

import { batchOutputSchema } from "./batch";
import { createMcpServer } from "./server";

const storage = {
  objects: new Map<string, Buffer>(),
  download: vi.fn<(key: string) => Promise<void>>(),
  upload: vi.fn<(key: string) => Promise<void>>(),
};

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
    await storage.download(key);
    const bytes = storage.objects.get(key);
    return bytes
      ? new Response(new Uint8Array(bytes), {
          headers: { "content-length": String(bytes.length) },
        })
      : new Response(null, { status: 404 });
  });
  vi.spyOn(ports, "upload").mockImplementation(async ({ key, body }) => {
    await storage.upload(key);
    storage.objects.set(key, Buffer.from(body));
  });
  vi.spyOn(ports, "deleteObject").mockImplementation(async (key) => {
    storage.objects.delete(key);
  });
}

const photo = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGNo+A8AAgIBgG5WixMAAAAASUVORK5CYII=",
  "base64",
);
const uploadBatch = batchOutputSchema(createFileUploadResponse);
const attachBatch = batchOutputSchema(attachFileResponse);

describe("MCP file batches", () => {
  const ctx = withTestDb("mcp");
  let queue: ReturnType<typeof captureBackgroundQueue>;

  beforeEach(() => {
    stubStorage();
    storage.objects.clear();
    storage.download.mockReset();
    storage.upload.mockReset();
    queue = captureBackgroundQueue();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    queue.restore();
  });

  it("overlaps staged meal photos, publishes in order, and replays by index", async () => {
    const meal = await createMealWithEntityId(
      ctx.db,
      buildEntity("meal", {
        date: "2026-12-01",
        name: "Synthetic photo batch meal",
      }),
      ctx.actor,
    );
    const request = requireActor(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const call = (action: string, items: object[], key: string) =>
      callMcpTool(
        createMcpServer(),
        "image",
        { action, input: { items } },
        {
          ...request,
          headers: new Headers({ "idempotency-key": key }),
        },
      );
    const filenames = ["first.png", "second.png"];
    const uploads = filenames.map((filename) => ({
      entityId: meal.output.id,
      filename,
      contentType: "image/png",
      size: photo.length,
    }));
    const firstPresign = await call(
      "create_file_upload",
      uploads,
      "synthetic-photo-presign",
    );
    const staged = uploadBatch.parse(firstPresign.structuredContent);
    expect(staged.summary.succeeded).toBe(2);
    expect(
      (await call("create_file_upload", uploads, "synthetic-photo-presign"))
        .structuredContent,
    ).toEqual(firstPresign.structuredContent);
    const items = staged.results.map((result) => {
      if (result.status !== "succeeded" || !result.item)
        throw new Error("Expected a full staging result");
      storage.objects.set(
        new URL(result.item.uploadUrl).pathname.slice(1),
        photo,
      );
      return { entityId: meal.output.id, uploadId: result.item.uploadId };
    });

    // Hold the first staged GET until the second photo has reached its PUT.
    // In-flight preparation is observable independently of publication order.
    const secondPut = Promise.withResolvers<void>();
    storage.download.mockImplementation(async (key) => {
      if (key.endsWith("/first.png")) await secondPut.promise;
    });
    storage.upload.mockImplementation(async (key) => {
      if (key.endsWith("/second.png")) secondPut.resolve();
    });
    const attach = call("attach_file", items, "synthetic-photo-attach");
    const [result] = await Promise.all([
      attach,
      vi
        .waitFor(
          () =>
            expect(storage.upload).toHaveBeenCalledWith(
              expect.stringMatching(/\/second\.png$/),
            ),
          { timeout: 10_000 },
        )
        .finally(() => secondPut.resolve()),
    ]);
    const attached = attachBatch.parse(result.structuredContent);
    expect(attached.summary.succeeded).toBe(2);
    const gallery = await getDb(ctx.db)
      .select({
        shortcode: image.shortcode,
        filename: image.filename,
        sha256: image.sha256,
      })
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
    expect(gallery.every(({ sha256 }) => sha256?.length === 64)).toBe(true);
    expect(storage.objects.size).toBe(2);
    expect([...storage.objects.values()]).toEqual([photo, photo]);

    const replay = await call("attach_file", items, "synthetic-photo-attach");
    expect(replay.structuredContent).toEqual(attached);
    expect(storage.download).toHaveBeenCalledTimes(2);
    expect(storage.upload).toHaveBeenCalledTimes(2);
  }, 30_000);
});
