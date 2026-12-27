import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout } from "node:timers/promises";

import { buildActorContext } from "@cubby/schemas/context";
import type { UserId } from "@cubby/schemas/identifiers";
import { testUserId } from "@cubby/schemas/testing";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { productionImageStoragePorts } from "~/domains/image/server/repo/image-storage";
import { photoImportContract } from "~/domains/photo-import/photo-import.contract";
import { productionPhotoImportCommitPorts } from "~/domains/photo-import/server/repo/photo-import-commit";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  image,
  imageSighting,
  photoRunImage,
  run,
  user,
} from "~/server/db/schema";
import { requireActor } from "~/server/http/request-context";
import { purchaseAgentToolCatalog } from "~/server/mcp/agent-tool-catalog";
import { createMcpServer } from "~/server/mcp/server";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import { callMcpTool } from "~/server/testing/mcp-test-utils";
import { createTestRequestContext } from "~/server/testing/request-context";

const ctx = withTestDb("mcp");
const objects = new Map<string, Buffer>();
// Synthetic 16×16 RGB PNG with an eXIf chunk containing DateTimeOriginal
// 2024:03:15 10:30:00 and OffsetTimeOriginal -07:00.
const photo = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAU2VYSWZJSSoACAAAAAEAaYcEAAEAAAAaAAAAAAAAAAIAA5ACABQAAAA4AAAAEZACAAcAAABMAAAAAAAAADIwMjQ6MDM6MTUgMTA6MzA6MDAALTA3OjAwANaaHbQAAAGWSURBVHicDctBAQAhCABBIxiBCEYwgu99EcEIRjACEYhgBCIQgQh385/WGr0hjdGYjdXQxm6cxm1YwxuvEY1sVKO1Tu9IZ3RmZ3W0szunczvW8c7rRCc71f8gdEGEIUxhCSps4QhXMMGFJ4SQQskfBn0ggzGYgzXQwR6cwR3YwAdvEIMc1PjDpE9kMiZzsiY62ZMzuROb+ORNYpKTmn9Y9IUsxmIu1kIXe3EWd2ELX7xFLHJR6w9KV0QZylSWospWjnIVU1x5SiiplP5h0zeyGZu5WRvd7M3Z3I1tfPM2sclN7T8c+kEO4zAP66CHfTiHe7CDH94hDnmo84dLv8hlXOZlXfSyL+dyL3bxy7vEJS91/2B0Q4xhTGMZamzjGNcww41nhJFG2R+c7ogznOksR53tHOc65rjznHDSKf/Doz/kMR7zsR762I/zuA97+OM94pGPen8IeiDBCGawAg12cIIbWODBCyLIoOIPSU8kGclMVqLJTk5yE0s8eUkkmVT+oeiFFKOYxSq02MUpbmGFF6+IIosqPnqcShDzV1upAAAAAElFTkSuQmCC",
  "base64",
);
const file = {
  clientId: "synthetic-photo",
  filename: "synthetic-photo.png",
  contentType: "image/png",
  size: photo.length,
  width: 16,
  height: 16,
  sha256: createHash("sha256").update(photo).digest("hex"),
};
const expectedCapture = {
  capturedAt: "2024-03-15T10:30:00-07:00",
  capturedAtOffsetMinutes: -420,
};

let queue: ReturnType<typeof captureBackgroundQueue>;
let bucket: ReturnType<typeof createServer>;
let activeReads = 0;
let peakReads = 0;

beforeEach(async () => {
  queue = captureBackgroundQueue();
  objects.clear();
  activeReads = 0;
  peakReads = 0;
  bucket = createServer((request, response) => {
    if (
      request.method !== "PUT" ||
      request.headers["content-type"] !== file.contentType
    ) {
      response.writeHead(400).end();
      return;
    }
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      objects.set(request.url!.slice(1), Buffer.concat(chunks));
      response.writeHead(200).end();
    });
  });
  bucket.listen(0, "127.0.0.1");
  await once(bucket, "listening");
  const address = bucket.address();
  if (!address || typeof address === "string")
    throw new Error("Local upload server did not bind");
  vi.spyOn(
    productionImageStoragePorts.objectStorage,
    "generatePresignedUploadUrl",
  ).mockImplementation(
    async ({ key }) => `http://127.0.0.1:${address.port}/${key}`,
  );
  vi.spyOn(productionPhotoImportCommitPorts, "getObject").mockImplementation(
    async (key) => {
      activeReads++;
      peakReads = Math.max(peakReads, activeReads);
      await setTimeout(15);
      activeReads--;
      const bytes = objects.get(key);
      return bytes
        ? new Response(new Uint8Array(bytes))
        : new Response(null, { status: 404 });
    },
  );
  vi.spyOn(productionPhotoImportCommitPorts, "upload").mockImplementation(
    async ({ key, body }) => {
      objects.set(key, Buffer.from(body));
    },
  );
  vi.spyOn(productionPhotoImportCommitPorts, "deleteObject").mockImplementation(
    async (key) => {
      objects.delete(key);
    },
  );
  await insertFieldsFixture(ctx.db, "ledgerParty", {
    name: "Synthetic Photo Uploader",
    kind: "member",
    userId: ctx.actor.userId,
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  queue.restore();
  await new Promise<void>((resolve) => bucket.close(() => resolve()));
});

function call(
  action: string,
  input: object,
  userId: UserId = ctx.actor.userId,
  agentId?: string,
) {
  const request = createTestRequestContext(ctx.db, { auth: { userId } });
  return callMcpTool(
    createMcpServer(),
    "run",
    { action, input },
    requireActor({
      ...request,
      actorContext: buildActorContext(userId, "mcp", { agentId }),
    }),
  );
}

async function createExternalRun(imageCount: number) {
  const clientBatchId = crypto.randomUUID();
  const input = { processor: "external", clientBatchId, imageCount };
  const result = await call("create_run", input);
  expect(result.isError ? result.content : null).toBeNull();
  return {
    input,
    clientBatchId,
    ...photoImportContract.ops.createRun.output.parse(result.structuredContent),
  };
}

it("uploads the first batch from a device-free member session, preserves EXIF and replays", async () => {
  const { input, runId, clientBatchId } = await createExternalRun(3);
  expect((await call("create_run", input)).structuredContent).toEqual({
    runId,
  });
  const files = [
    photo,
    Buffer.concat([photo, Buffer.from([1])]),
    Buffer.concat([photo, Buffer.from([2])]),
  ];
  const items = files.map((bytes, i) => ({
    ...file,
    clientId: i ? `photo-${i}` : file.clientId,
    size: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  }));
  const duplicate = { ...file, clientId: "duplicate" };
  expect(
    (
      await call("stage_upload", {
        runId,
        clientBatchId,
        items: [file, duplicate],
      })
    ).isError,
  ).toBe(true);
  const stageInput = { runId, clientBatchId, items };
  const stage = await call("stage_upload", stageInput);
  expect(stage.isError ? stage.content : null).toBeNull();
  const staged = photoImportContract.ops.stageUpload.output.parse(
    stage.structuredContent,
  );
  expect((await call("stage_upload", stageInput)).structuredContent).toEqual(
    staged,
  );
  expect(
    (await call("stage_upload", { runId, clientBatchId, items: [duplicate] }))
      .isError,
  ).toBe(true);
  const uploaded = await Promise.all(
    staged.items.map(async (item, position) => {
      if (item.kind !== "upload") throw new Error("Expected a new upload URL");
      const put = await fetch(item.uploadUrl, {
        method: "PUT",
        headers: { "Content-Type": file.contentType },
        body: new Uint8Array(files[position]!),
      });
      expect(put.ok).toBe(true);
      return {
        clientId: item.clientId,
        imageId: item.imageId,
        position,
        sha256: items[position]!.sha256,
        width: file.width,
        height: file.height,
        expectedCapture,
      };
    }),
  );
  const finalizeInput = { runId, clientBatchId, images: uploaded };
  const badOffset = await call("finalize_upload", {
    ...finalizeInput,
    images: [
      {
        ...uploaded[0],
        expectedCapture: { ...expectedCapture, capturedAtOffsetMinutes: 0 },
      },
    ],
  });
  expect(badOffset.isError).toBe(true);
  expect(JSON.stringify(badOffset.content)).toContain("UTC offset");
  expect(objects.size).toBe(3);

  const result = await call("finalize_upload", finalizeInput);
  expect(result.isError ? result.content : null).toBeNull();
  const finalized = photoImportContract.ops.finalizeUpload.output.parse(
    result.structuredContent,
  );
  const imageIds = uploaded.map(({ imageId }) => imageId);
  expect(finalized.finalized).toEqual(imageIds);
  expect(peakReads).toBe(3);
  expect(objects.size).toBe(3);
  const [saved] = await getDb(ctx.db)
    .select({
      capturedAt: image.capturedAt,
      offset: image.capturedAtOffsetMinutes,
      key: image.key,
      capturedBy: image.capturedByPartyId,
    })
    .from(image)
    .where(eq(image.shortcode, imageIds[0]!));
  expect(saved?.capturedAt?.toISOString()).toBe("2024-03-15T17:30:00.000Z");
  expect(saved?.offset).toBe(-420);
  expect(saved?.capturedBy).toBeNull();
  expect(objects.get(saved!.key)).toEqual(photo);
  expect(await getDb(ctx.db).select().from(imageSighting)).toHaveLength(0);
  const [storedRun] = await getDb(ctx.db)
    .select()
    .from(run)
    .where(eq(run.shortcode, runId));
  expect(storedRun?.deviceId).toBeNull();

  expect((await call("seal_batch", { runId, clientBatchId })).isError).not.toBe(
    true,
  );
  const replay = await call("finalize_upload", finalizeInput);
  expect(replay.isError ? replay.content : null).toBeNull();
  expect(replay.structuredContent).toMatchObject({
    finalized: [],
    alreadyFinalized: imageIds,
  });
  expect(
    await getDb(ctx.db)
      .select()
      .from(photoRunImage)
      .where(eq(photoRunImage.runId, storedRun!.id)),
  ).toHaveLength(3);
  expect((await call("stage_upload", stageInput)).isError).toBe(true);
});

it("requires an active Pi connection for hosted runs and excludes upload actions from Pi", async () => {
  const clientBatchId = crypto.randomUUID();
  const hosted = await call("create_run", {
    processor: "cubby",
    clientBatchId,
    imageCount: 1,
  });
  expect(hosted.isError).toBe(true);
  expect(JSON.stringify(hosted.content)).toContain("Connect the Cubby agent");
  await createExternalRun(1);
  expect(
    (
      await call(
        "create_run",
        { processor: "external", clientBatchId, imageCount: 1 },
        ctx.actor.userId,
        "pi:synthetic",
      )
    ).isError,
  ).toBe(true);
  const tool = purchaseAgentToolCatalog("photo_inventory").find(
    (tool) => tool.name === "run",
  );
  expect(tool).toBeDefined();
  const catalog = JSON.stringify(tool);
  for (const action of [
    "create_run",
    "admit_batch",
    "stage_upload",
    "finalize_upload",
    "seal_batch",
  ])
    expect(catalog).not.toContain(action);
});

it("rejects another member, a different batch's receipt, and unsupported file fields", async () => {
  const { runId, clientBatchId } = await createExternalRun(1);
  const other = testUserId("00000000-0000-4000-8000-000000000099");
  await getDb(ctx.db).insert(user).values({
    id: other,
    name: "Synthetic Other Member",
    email: "synthetic-other@example.test",
    emailVerified: true,
  });
  await insertFieldsFixture(ctx.db, "ledgerParty", {
    name: "Synthetic Other Member",
    kind: "member",
    userId: other,
  });
  const batch = { runId, clientBatchId };
  for (const [action, input] of [
    ["admit_batch", { ...batch, imageCount: 1 }],
    ["stage_upload", { ...batch, items: [file] }],
    ["seal_batch", batch],
  ] as const)
    expect((await call(action, input, other)).isError).toBe(true);

  const wrongField = await call("stage_upload", {
    ...batch,
    items: [{ ...file, deviceId: "unverified-device" }],
  });
  expect(wrongField.isError).toBe(true);
  const staged = await call("stage_upload", { ...batch, items: [file] });
  const [item] = photoImportContract.ops.stageUpload.output.parse(
    staged.structuredContent,
  ).items;
  if (item?.kind !== "upload") throw new Error("Expected a new upload URL");
  const selected = {
    imageId: item.imageId,
    clientId: file.clientId,
    sha256: file.sha256,
    width: file.width,
    height: file.height,
    position: 0,
  };
  expect(
    (await call("finalize_upload", { ...batch, images: [selected] }, other))
      .isError,
  ).toBe(true);
  expect(
    (
      await call("finalize_upload", {
        ...batch,
        images: [{ ...selected, library: {} }],
      })
    ).isError,
  ).toBe(true);
  expect(
    (
      await call("stage_upload", {
        ...batch,
        items: [{ ...file, filename: "changed.png" }],
      })
    ).isError,
  ).toBe(true);

  const additional = {
    runId,
    clientBatchId: crypto.randomUUID(),
    imageCount: 1,
  };
  const admitted = await call("admit_batch", additional);
  expect(admitted.structuredContent).toMatchObject({ positionOffset: 1 });
  expect(
    (await call("admit_batch", additional)).structuredContent,
  ).toMatchObject({ positionOffset: 1 });
  expect(
    (
      await call("finalize_upload", {
        runId,
        clientBatchId: additional.clientBatchId,
        images: [{ ...selected, position: 1 }],
      })
    ).isError,
  ).toBe(true);
  expect(peakReads).toBe(0);
});
