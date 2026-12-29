import { parseEntityId } from "@cubby/schemas/identifiers";
import type { R2EventNotification } from "@cubby/schemas/queue-messages";
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it, vi } from "vite-plus/test";

import type { Database } from "~/server/db";

import {
  handleR2EventNotifications,
  type R2EventHandlerPorts,
} from "./r2-event-handler";

function makeEvent(
  overrides: Partial<R2EventNotification> = {},
): R2EventNotification {
  return {
    account: "synthetic-account",
    action: "PutObject",
    bucket: "cubby-media",
    object: {
      key: "cubby/images/sample-1.jpg",
      size: 1024,
      eTag: "etag-1",
    },
    eventTime: "2026-12-04T00:00:00Z",
    ...overrides,
  };
}

describe("handleR2EventNotifications", () => {
  it("verifies unverified UPLOADED rows and schedules metadata extraction idempotently", async () => {
    const ack = vi.fn();
    const retry = vi.fn();
    const row = {
      id: parseEntityId("image", "00000000-0000-4000-8000-000000000001"),
      key: "cubby/images/sample-1.jpg",
      status: "UPLOADED" as const,
      contentType: "image/jpeg",
      size: 1024,
      width: null,
      height: null,
      detectedContentType: null,
      sha256: null,
      storageStatus: "unverified" as const,
      verifiedAt: null,
    };
    const ports: R2EventHandlerPorts = {
      getImageForR2EventByKey: vi.fn(async () => row),
      verifyImageRows: vi.fn(async () => [
        {
          imageId: row.id,
          storageStatus: "available" as const,
          renderStatus: "verified" as const,
        },
      ]),
      publishImageMetadataExtraction: vi.fn(async () => undefined),
    };

    const wrote = await handleR2EventNotifications(
      fromPartial<Database>({}),
      [{ event: makeEvent(), message: { body: makeEvent(), ack, retry } }],
      {
        bucketName: "cubby-media",
        keyPrefix: "cubby",
        captureException: vi.fn(),
      },
      ports,
    );

    expect(wrote).toBe(true);
    expect(ports.verifyImageRows).toHaveBeenCalledWith(expect.anything(), [
      row,
    ]);
    expect(ports.publishImageMetadataExtraction).toHaveBeenCalledWith(
      expect.anything(),
      row.id,
      "image/jpeg",
      "r2.objectCreate",
    );
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it("retries metadata delivery without reverifying bytes after a queue failure", async () => {
    const id = parseEntityId("image", "00000000-0000-4000-8000-000000000001");
    let verifiedAt: Date | null = null;
    const verifyImageRows = vi.fn(async () => {
      verifiedAt = new Date();
      return [];
    });
    const publishImageMetadataExtraction = vi.fn(async () => undefined);
    publishImageMetadataExtraction.mockRejectedValueOnce(
      new Error("queue unavailable"),
    );
    const ports: R2EventHandlerPorts = {
      getImageForR2EventByKey: async (_db, key) => ({
        id,
        key,
        status: "UPLOADED",
        verifiedAt,
        storageStatus: "available",
        contentType: "image/jpeg",
        size: 1,
        width: null,
        height: null,
        detectedContentType: null,
        sha256: null,
      }),
      verifyImageRows,
      publishImageMetadataExtraction,
    };
    const options = {
      bucketName: "cubby-media",
      keyPrefix: "cubby",
      captureException: vi.fn(),
    };
    const db = fromPartial<Database>({});
    const event = makeEvent();
    const message = { body: event, ack: vi.fn(), retry: vi.fn() };
    await handleR2EventNotifications(db, [{ event, message }], options, ports);
    expect(message.retry).toHaveBeenCalledTimes(1);
    expect(message.ack).not.toHaveBeenCalled();
    await handleR2EventNotifications(db, [{ event, message }], options, ports);
    expect(verifyImageRows).toHaveBeenCalledTimes(1);
    expect(publishImageMetadataExtraction).toHaveBeenCalledTimes(2);
    expect(message.ack).toHaveBeenCalledTimes(1);
  });

  it("ignores PENDING staging rows past the retry budget and already-verified duplicates", async () => {
    const ackPending = vi.fn();
    const ackVerified = vi.fn();
    const retry = vi.fn();
    const ports: R2EventHandlerPorts = {
      getImageForR2EventByKey: vi
        .fn()
        .mockResolvedValueOnce({
          id: parseEntityId("image", "00000000-0000-4000-8000-000000000002"),
          key: "cubby/images/pending.jpg",
          status: "PENDING",
          contentType: "image/jpeg",
          size: 512,
          width: null,
          height: null,
          detectedContentType: null,
          sha256: null,
          storageStatus: "unverified",
          verifiedAt: null,
        })
        .mockResolvedValueOnce({
          id: parseEntityId("image", "00000000-0000-4000-8000-000000000003"),
          key: "cubby/images/verified.jpg",
          status: "UPLOADED",
          contentType: "image/jpeg",
          size: 512,
          width: 100,
          height: 100,
          detectedContentType: "image/jpeg",
          sha256: "abc",
          storageStatus: "available",
          verifiedAt: new Date("2026-12-04T00:00:00Z"),
        }),
      verifyImageRows: vi.fn(async () => []),
      publishImageMetadataExtraction: vi.fn(async () => undefined),
    };

    const wrote = await handleR2EventNotifications(
      fromPartial<Database>({}),
      [
        {
          event: makeEvent({ object: { key: "cubby/images/pending.jpg" } }),
          message: { body: {}, attempts: 4, ack: ackPending, retry },
        },
        {
          event: makeEvent({ object: { key: "cubby/images/verified.jpg" } }),
          message: { body: {}, ack: ackVerified, retry },
        },
      ],
      {
        bucketName: "cubby-media",
        keyPrefix: "cubby",
        captureException: vi.fn(),
      },
      ports,
    );

    expect(wrote).toBe(false);
    expect(ports.verifyImageRows).not.toHaveBeenCalled();
    expect(ackPending).toHaveBeenCalledTimes(1);
    expect(ackVerified).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it("redelivers a notification that races a still-PENDING staging row", async () => {
    const ack = vi.fn();
    const retry = vi.fn();
    const ports: R2EventHandlerPorts = {
      getImageForR2EventByKey: vi.fn(async () => ({
        id: parseEntityId("image", "00000000-0000-4000-8000-000000000004"),
        key: "cubby/images/racing.jpg",
        status: "PENDING" as const,
        contentType: "image/jpeg",
        size: 512,
        width: null,
        height: null,
        detectedContentType: null,
        sha256: null,
        storageStatus: "unverified" as const,
        verifiedAt: null,
      })),
      verifyImageRows: vi.fn(async () => []),
      publishImageMetadataExtraction: vi.fn(async () => undefined),
    };

    await handleR2EventNotifications(
      fromPartial<Database>({}),
      [
        {
          event: makeEvent({ object: { key: "cubby/images/racing.jpg" } }),
          message: { body: {}, attempts: 2, ack, retry },
        },
      ],
      {
        bucketName: "cubby-media",
        keyPrefix: "cubby",
        captureException: vi.fn(),
      },
      ports,
    );

    expect(ack).not.toHaveBeenCalled();
    expect(retry).toHaveBeenCalledWith({ delaySeconds: 20 });
    expect(ports.verifyImageRows).not.toHaveBeenCalled();
  });

  it("coalesces AI Search sync triggers for document creates and deletes but ignores image events", async () => {
    const ackCreate = vi.fn();
    const ackDelete = vi.fn();
    const ackImage = vi.fn();
    const retry = vi.fn();
    const triggerDocumentSearchSync = vi.fn(async () => undefined);
    const pdfRow = {
      id: parseEntityId("image", "00000000-0000-4000-8000-000000000005"),
      key: "cubby/documents/P-0123/manual.pdf",
      status: "UPLOADED" as const,
      contentType: "application/pdf",
      size: 2048,
      width: null,
      height: null,
      detectedContentType: null,
      sha256: null,
      storageStatus: "unverified" as const,
      verifiedAt: null,
    };
    const ports: R2EventHandlerPorts = {
      getImageForR2EventByKey: vi.fn(async (_db, key) => {
        return key === pdfRow.key ? pdfRow : null;
      }),
      verifyImageRows: vi.fn(async () => [
        {
          imageId: pdfRow.id,
          storageStatus: "available" as const,
          renderStatus: "verified" as const,
        },
      ]),
      publishImageMetadataExtraction: vi.fn(async () => undefined),
      triggerDocumentSearchSync,
    };

    const wrote = await handleR2EventNotifications(
      fromPartial<Database>({}),
      [
        {
          event: makeEvent({
            action: "PutObject",
            object: { key: pdfRow.key, size: 2048, eTag: "etag-pdf" },
          }),
          message: { body: {}, ack: ackCreate, retry },
        },
        {
          event: makeEvent({
            action: "DeleteObject",
            object: { key: "cubby/documents/P-0123/old-manual.pdf" },
          }),
          message: { body: {}, ack: ackDelete, retry },
        },
        {
          event: makeEvent({
            action: "DeleteObject",
            object: { key: "cubby/images/removed-photo.jpg" },
          }),
          message: { body: {}, ack: ackImage, retry },
        },
      ],
      {
        bucketName: "cubby-media",
        keyPrefix: "cubby",
        captureException: vi.fn(),
      },
      ports,
    );

    expect(wrote).toBe(true);
    expect(triggerDocumentSearchSync).toHaveBeenCalledTimes(1);
    expect(triggerDocumentSearchSync).toHaveBeenCalledWith("r2.documents");
    expect(ackCreate).toHaveBeenCalledTimes(1);
    expect(ackDelete).toHaveBeenCalledTimes(1);
    expect(ackImage).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });
});
