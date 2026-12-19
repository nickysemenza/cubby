import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { and, desc, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { artistScaffold } from "~/domains/artist/server/repo/artist";
import { readProduct } from "~/domains/product/server/repo/crud";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { artist, auditLog } from "~/server/db/schema";

import { setProductArtists } from "./outing";

describe("product artist links, audit trail, and artist search", () => {
  const ctx = withTestDb();

  async function seedFixture() {
    const { db, actor } = ctx;
    const prod = await insertWithShortcode(db, "product", {
      name: "Synthetic Vinyl LP",
    });
    const first = await insertWithShortcode(db, "artist", {
      name: "Synthetic Band Alpha",
      aliases: ["SBA"],
    });
    const second = await insertWithShortcode(db, "artist", {
      name: "Synthetic Solo Beta",
      aliases: ["Beta Project"],
    });
    return {
      db,
      actor,
      productUuid: prod.id,
      productId: parseShortcodeFor("product", prod.shortcode),
      firstUuid: first.id,
      firstId: parseShortcodeFor("artist", first.shortcode),
      secondUuid: second.id,
      secondId: parseShortcodeFor("artist", second.shortcode),
    };
  }

  it("links artists, logs audit entries, skips unordered no-ops, and projects onto product detail", async () => {
    const { db, actor, productUuid, productId, firstId, secondId } =
      await seedFixture();

    const initial = await readProduct(db, productId);
    expect(initial?.linkedArtists).toEqual([]);

    const saved = await setProductArtists(
      db,
      { productId, artistIds: [secondId, firstId] },
      actor,
    );
    expect(saved.artistIds).toEqual([firstId, secondId]);
    expect(saved.auditEntryKey).toBeTruthy();

    const detail = await readProduct(db, productId);
    expect(detail?.linkedArtists).toEqual([
      { id: firstId, name: "Synthetic Band Alpha" },
      { id: secondId, name: "Synthetic Solo Beta" },
    ]);

    // Reordered + duplicate save is a no-op with no additional audit log entry.
    const noop = await setProductArtists(
      db,
      { productId, artistIds: [secondId, firstId, secondId] },
      actor,
    );
    expect(noop.artistIds).toEqual([firstId, secondId]);
    expect(noop.auditEntryKey).toBeNull();

    const audits = await getDb(db)
      .select()
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "product"),
          eq(auditLog.entityId, productUuid),
        ),
      )
      .orderBy(desc(auditLog.createdAt));

    expect(audits).toHaveLength(1);
    expect(audits[0]?.changes).toEqual({
      artistIds: { from: [], to: [firstId, secondId] },
    });
  });

  it("supports verified undo via auditEntryKey and refuses stale or deleted-endpoint undo", async () => {
    const { db, actor, productUuid, productId, firstId, firstUuid, secondId } =
      await seedFixture();

    const step1 = await setProductArtists(
      db,
      { productId, artistIds: [firstId] },
      actor,
    );
    expect(step1.auditEntryKey).toBeTruthy();

    const step2 = await setProductArtists(
      db,
      { productId, artistIds: [secondId] },
      actor,
    );
    expect(step2.auditEntryKey).toBeTruthy();

    // Undoing step1 after step2 intervened must fail as stale.
    await expect(
      setProductArtists(
        db,
        {
          productId,
          artistIds: [],
          undoEntryKey: step1.auditEntryKey ?? undefined,
        },
        actor,
      ),
    ).rejects.toMatchObject({ reason: "RECORD_WORK_STALE" });

    // Undoing step2 restores [firstId] and records an undo audit entry.
    const undone = await setProductArtists(
      db,
      {
        productId,
        artistIds: [firstId],
        undoEntryKey: step2.auditEntryKey ?? undefined,
      },
      actor,
    );
    expect(undone.artistIds).toEqual([firstId]);
    expect(undone.auditEntryKey).toBeTruthy();

    const detail = await readProduct(db, productId);
    expect(detail?.linkedArtists).toEqual([
      { id: firstId, name: "Synthetic Band Alpha" },
    ]);

    const latestAudit = await getDb(db)
      .select()
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "product"),
          eq(auditLog.entityId, productUuid),
        ),
      )
      .orderBy(desc(auditLog.createdAt))
      .limit(1);
    expect(latestAudit[0]?.writeSource).toBe("repair_undo");

    // Soft-delete first artist after clearing it, then verify undo refuses dead endpoint.
    const cleared = await setProductArtists(
      db,
      { productId, artistIds: [] },
      actor,
    );
    await getDb(db)
      .update(artist)
      .set({ deletedAt: new Date() })
      .where(eq(artist.id, firstUuid));

    await expect(
      setProductArtists(
        db,
        {
          productId,
          artistIds: [firstId],
          undoEntryKey: cleared.auditEntryKey ?? undefined,
        },
        actor,
      ),
    ).rejects.toThrow(/not found|deleted/i);
  });

  it("filters artists by name and alias in list search", async () => {
    const { db, firstId, secondId } = await seedFixture();

    const byName = await artistScaffold.read(db, {
      filters: { search: "solo beta" },
      sorts: [{ orderBy: "name", direction: "asc" }],
      pagination: { pageIndex: 0, pageSize: 20 },
    });
    expect(byName.data.map((item) => item.id)).toEqual([secondId]);

    const byAlias = await artistScaffold.read(db, {
      filters: { search: "SBA" },
      sorts: [{ orderBy: "name", direction: "asc" }],
      pagination: { pageIndex: 0, pageSize: 20 },
    });
    expect(byAlias.data.map((item) => item.id)).toEqual([firstId]);
  });
});
