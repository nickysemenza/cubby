import { testEntityId } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import { photoImportCommitInputSchema } from "~/domains/photo-import/photo-import.contract";
import type { Database } from "~/server/db";

import type { ImportImageRow } from "./photo-import";
import {
  type PhotoImportCommitPorts,
  commitPhotoImport,
  productionPhotoImportCommitPorts,
  sameStagedRow,
  verifyStagedImages,
  withBoundStagedImages,
} from "./photo-import-commit";

const database = {} as Database;
const sha256 = "a".repeat(64);

const pendingRow = (code: string): ImportImageRow => ({
  id: testEntityId("image", code),
  shortcode: code,
  key: `cubby/staged/${code}.jpg`,
  filename: `${code}.jpg`,
  contentType: "image/jpeg",
  size: 4,
  status: "PENDING",
  sha256: null,
  width: null,
  height: null,
  renderStatus: null,
  storageStatus: null,
});

function harness(rows: ImportImageRow[], tampered = new Set<string>()) {
  const uploaded: string[] = [];
  const deleted: string[] = [];
  let next = 0;
  const ports: PhotoImportCommitPorts = {
    ...productionPhotoImportCommitPorts,
    getImages: async () => rows,
    lockImages: async () => rows,
    withTransaction: (db, operation) => operation(db),
    getObject: async (key) =>
      new Response(new Uint8Array([1, 2, 3, tampered.has(key) ? 9 : 4])),
    inspect: async (bytes) => ({
      contentType: "image/jpeg",
      width: 4,
      height: 3,
      detectedContentType: "image/jpeg",
      sha256: bytes[3] === 4 ? sha256 : "b".repeat(64),
      renderStatus: "verified",
      storageStatus: "available",
      verifiedAt: new Date(),
    }),
    generateKey: (filename) => `cubby/images/${next++}-${filename}`,
    upload: async ({ key }) => {
      uploaded.push(key);
    },
    deleteObject: async (key) => {
      deleted.push(key);
    },
  };
  return { ports, uploaded, deleted };
}

const items = (codes: string[]) =>
  codes.map((imageId) => ({ imageId, sha256, width: 4, height: 3 }));

describe("photo import staged-key binding", () => {
  it("binds each verified PENDING upload to a fresh server-owned key", async () => {
    const row = pendingRow("IMG-AAAA");
    const { ports, uploaded } = harness([row]);
    const [verified] = await verifyStagedImages(
      database,
      items([row.shortcode]),
      { reuseAllowed: true },
      ports,
    );
    expect(verified?.boundKey).toBe("cubby/images/0-IMG-AAAA.jpg");
    expect(verified?.boundKey).not.toBe(row.key);
    expect(uploaded).toEqual([verified?.boundKey]);
  });

  it("drops copies already bound when a later staged image fails verification", async () => {
    const good = pendingRow("IMG-AAAA");
    const bad = pendingRow("IMG-BBBB");
    const { ports, deleted } = harness([good, bad], new Set([bad.key]));
    await expect(
      verifyStagedImages(
        database,
        items([good.shortcode, bad.shortcode]),
        { reuseAllowed: true },
        ports,
      ),
    ).rejects.toMatchObject({ reason: "IMAGE_PRECONDITION_FAILED" });
    expect(deleted).toEqual(["cubby/images/0-IMG-AAAA.jpg"]);
  });

  it("cleans a bound copy when a different selection disallows reuse", async () => {
    const pending = pendingRow("IMG-2222");
    const reused: ImportImageRow = {
      ...pendingRow("IMG-3333"),
      status: "UPLOADED",
      sha256,
      width: 4,
      height: 3,
      renderStatus: "verified",
      storageStatus: "available",
    };
    const { ports, uploaded, deleted } = harness([pending, reused]);
    const input = photoImportCommitInputSchema.parse({
      creates: [],
      images: [pending, reused].map(({ shortcode }) => ({
        clientId: shortcode,
        imageId: shortcode,
        destination: { kind: "unattached" },
        duplicateDecision: "keepBoth",
        analysis: {
          analysisVersion: 1,
          analyzedAt: "2026-09-17T12:00:00.000Z",
          capturedAt: null,
          sha256,
          contentType: "image/jpeg",
          width: 4,
          height: 3,
          classifications: [],
          recognizedText: [],
          featurePrint: { revision: "1", data: "AA==" },
          provenance: {
            source: "photoLibrary",
            localIdentifier: shortcode,
            filename: `${shortcode}.jpg`,
          },
        },
      })),
    });
    ports.withTransaction = async () => {
      throw new Error("Invalid reuse must fail before the transaction");
    };
    await expect(
      commitPhotoImport(
        { db: database } as Parameters<typeof commitPhotoImport>[0],
        input,
        {} as Parameters<typeof commitPhotoImport>[2],
        ports,
      ),
    ).rejects.toMatchObject({ reason: "IMAGE_PRECONDITION_FAILED" });
    expect(uploaded).toEqual(["cubby/images/0-IMG-2222.jpg"]);
    expect(deleted).toEqual(uploaded);
  });

  it("cleans a copy when storage accepts the upload but its response fails", async () => {
    const pending = pendingRow("IMG-2222");
    const { ports, uploaded, deleted } = harness([pending]);
    const upload = ports.upload;
    ports.upload = async (options) => {
      await upload(options);
      throw new Error("Lost response");
    };
    await expect(
      verifyStagedImages(
        database,
        items([pending.shortcode]),
        { reuseAllowed: true },
        ports,
      ),
    ).rejects.toThrow("Lost response");
    expect(uploaded).toHaveLength(1);
    expect(deleted).toEqual(uploaded);
  });

  it("retires the staged object on commit and the copy on rollback", async () => {
    const row = pendingRow("IMG-AAAA");
    const committed = harness([row]);
    const verified = await verifyStagedImages(
      database,
      items([row.shortcode]),
      { reuseAllowed: true },
      committed.ports,
    );
    await expect(
      withBoundStagedImages(
        database,
        verified,
        committed.ports,
        async () => "ok",
      ),
    ).resolves.toBe("ok");
    // A reused presigned PUT can only recreate the staged key, which no row
    // references once the image moved onto its bound copy.
    expect(committed.deleted).toEqual([row.key]);

    const rolledBack = harness([row]);
    const again = await verifyStagedImages(
      database,
      items([row.shortcode]),
      { reuseAllowed: true },
      rolledBack.ports,
    );
    await expect(
      withBoundStagedImages(database, again, rolledBack.ports, async () => {
        throw new Error("route refused");
      }),
    ).rejects.toThrow("route refused");
    expect(rolledBack.deleted).toEqual([again[0]?.boundKey]);
  });

  it("keeps the adopted original when a queue send fails after commit", async () => {
    const row = pendingRow("IMG-AAAA");
    const live = [row];
    const { ports, deleted } = harness(live);
    const verified = await verifyStagedImages(
      database,
      items([row.shortcode]),
      { reuseAllowed: true },
      ports,
    );
    const boundKey = verified[0]?.boundKey;
    if (!boundKey) throw new Error("Missing verified copy");

    await expect(
      withBoundStagedImages(database, verified, ports, async () => {
        live[0] = { ...row, key: boundKey, status: "UPLOADED" };
        throw new Error("Location queue send failed");
      }),
    ).rejects.toThrow("Location queue send failed");
    expect(deleted).toEqual([]);
  });

  it("treats a staged row whose key moved as changed", () => {
    const row = pendingRow("IMG-AAAA");
    expect(sameStagedRow(row, row)).toBe(true);
    expect(sameStagedRow({ ...row, key: "cubby/images/other.jpg" }, row)).toBe(
      false,
    );
  });
});

it("refuses a reused source that loses its exact hash or available bytes before the lock", () => {
  const uploaded: ImportImageRow = {
    ...pendingRow("IMG-2222"),
    status: "UPLOADED",
    sha256,
    renderStatus: "verified",
    storageStatus: "available",
  };
  expect(sameStagedRow(uploaded, uploaded)).toBe(true);
  expect(sameStagedRow({ ...uploaded, sha256: "b".repeat(64) }, uploaded)).toBe(
    false,
  );
  expect(
    sameStagedRow({ ...uploaded, storageStatus: "missing" }, uploaded),
  ).toBe(false);
});
