import { testEntityId } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import type { Database } from "~/server/db";

import type { ImportImageRow } from "./photo-import";
import {
  type PhotoImportCommitPorts,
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
      withBoundStagedImages(verified, committed.ports, async () => "ok"),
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
      withBoundStagedImages(again, rolledBack.ports, async () => {
        throw new Error("route refused");
      }),
    ).rejects.toThrow("route refused");
    expect(rolledBack.deleted).toEqual([again[0]?.boundKey]);
  });

  it("treats a staged row whose key moved as changed", () => {
    const row = pendingRow("IMG-AAAA");
    expect(sameStagedRow(row, row)).toBe(true);
    expect(sameStagedRow({ ...row, key: "cubby/images/other.jpg" }, row)).toBe(
      false,
    );
  });
});
