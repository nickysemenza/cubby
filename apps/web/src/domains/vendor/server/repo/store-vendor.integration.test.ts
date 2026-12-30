import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { auditLog, vendor } from "~/server/db/schema";

import { findOrCreateStoreVendor } from "./store-vendor";

// Every store name and domain here is synthetic.
describe("findOrCreateStoreVendor", () => {
  const ctx = withTestDb();

  it("creates a new Vendor with website and an audit entry", async () => {
    const result = await withTransactionDatabase(ctx.db, (txDb) =>
      findOrCreateStoreVendor(txDb, ctx.actor, {
        name: "Acme Goods",
        domain: "acme-goods.test",
      }),
    );

    expect(result).not.toBeNull();
    expect(result?.created).toBe(true);

    const [saved] = await getDb(ctx.db)
      .select()
      .from(vendor)
      .where(and(eq(vendor.id, result!.id), notDeleted(vendor)));
    expect(saved?.name).toBe("Acme Goods");
    expect(saved?.website).toBe("https://acme-goods.test");

    const audits = await getDb(ctx.db)
      .select()
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "vendor"),
          eq(auditLog.entityId, result!.id),
        ),
      );
    expect(audits).toHaveLength(1);
    expect(audits[0]?.action).toBe("create");
    expect(audits[0]?.changes).toEqual({
      name: { from: null, to: "Acme Goods" },
      website: { from: null, to: "https://acme-goods.test" },
    });
  });

  it("reuses an exact-name ordinary Vendor without a website and audits the website fill", async () => {
    const existing = await insertWithShortcode(ctx.db, "vendor", {
      name: "Northwind Supply",
    });

    const result = await withTransactionDatabase(ctx.db, (txDb) =>
      findOrCreateStoreVendor(txDb, ctx.actor, {
        name: "northwind supply",
        domain: "northwindsupply.test",
      }),
    );

    expect(result).toEqual({ id: existing.id, created: false });

    const rows = await getDb(ctx.db)
      .select()
      .from(vendor)
      .where(notDeleted(vendor));
    const matching = rows.filter(
      (row) => row.name.toLowerCase() === "northwind supply",
    );
    expect(matching).toHaveLength(1);
    expect(matching[0]?.website).toBe("https://northwindsupply.test");

    const audits = await getDb(ctx.db)
      .select()
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "vendor"),
          eq(auditLog.entityId, existing.id),
        ),
      );
    expect(audits).toHaveLength(1);
    expect(audits[0]?.action).toBe("update");
    expect(audits[0]?.changes).toEqual({
      website: { from: null, to: "https://northwindsupply.test" },
    });
  });

  it("returns null without aborting the caller transaction on same-name different-website or browserDomains collisions", async () => {
    await insertWithShortcode(ctx.db, "vendor", {
      name: "Bramble Co",
      website: "https://other-bramble.test",
    });
    await insertWithShortcode(ctx.db, "vendor", {
      name: "Cedar Works",
      browserDomains: ["cedar-other.test"],
    });

    const outcome = await withTransactionDatabase(ctx.db, async (txDb) => {
      const differentWebsite = await findOrCreateStoreVendor(txDb, ctx.actor, {
        name: "Bramble Co",
        domain: "brambleco.test",
      });
      const hasBrowserDomains = await findOrCreateStoreVendor(txDb, ctx.actor, {
        name: "Cedar Works",
        domain: "cedarworks.test",
      });
      // Caller transaction remains usable after collisions.
      const created = await findOrCreateStoreVendor(txDb, ctx.actor, {
        name: "Alder Craft",
        domain: "aldercraft.test",
      });
      return { differentWebsite, hasBrowserDomains, created };
    });

    expect(outcome.differentWebsite).toBeNull();
    expect(outcome.hasBrowserDomains).toBeNull();
    expect(outcome.created?.created).toBe(true);
  });

  it("returns null on compact-spelling, alias, domain, and system Vendor collisions", async () => {
    await insertWithShortcode(ctx.db, "vendor", {
      name: "Ac Me",
    });
    await insertWithShortcode(ctx.db, "vendor", {
      name: "Holding Co",
      aliases: ["Linden Goods"],
    });
    await insertWithShortcode(ctx.db, "vendor", {
      name: "Different Name",
      website: "https://maplecraft.test",
    });
    await insertWithShortcode(ctx.db, "vendor", {
      name: "System Store",
      systemKey: "generic",
    });

    const outcome = await withTransactionDatabase(ctx.db, async (txDb) => {
      const compact = await findOrCreateStoreVendor(txDb, ctx.actor, {
        name: "Acme",
        domain: "acme.test",
      });
      const alias = await findOrCreateStoreVendor(txDb, ctx.actor, {
        name: "Linden Goods",
        domain: "lindengoods.test",
      });
      const domain = await findOrCreateStoreVendor(txDb, ctx.actor, {
        name: "Maple Craft",
        domain: "maplecraft.test",
      });
      const system = await findOrCreateStoreVendor(txDb, ctx.actor, {
        name: "System Store",
        domain: "systemstore.test",
      });
      return { compact, alias, domain, system };
    });

    expect(outcome).toEqual({
      compact: null,
      alias: null,
      domain: null,
      system: null,
    });
  });

  it("returns the existing Vendor and creates nothing on a second call or concurrent clips", async () => {
    const first = await withTransactionDatabase(ctx.db, (txDb) =>
      findOrCreateStoreVendor(txDb, ctx.actor, {
        name: "Quarry Tools",
        domain: "quarrytools.test",
      }),
    );
    const second = await withTransactionDatabase(ctx.db, (txDb) =>
      findOrCreateStoreVendor(txDb, ctx.actor, {
        name: "Quarry Tools",
        domain: "quarrytools.test",
      }),
    );

    expect(first?.created).toBe(true);
    expect(second).toEqual({ id: first!.id, created: false });

    const audits = await getDb(ctx.db)
      .select()
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "vendor"),
          eq(auditLog.entityId, first!.id),
        ),
      );
    expect(audits).toHaveLength(1);

    const [a, b] = await Promise.all([
      withTransactionDatabase(ctx.db, (txDb) =>
        findOrCreateStoreVendor(txDb, ctx.actor, {
          name: "Harbor Lamps",
          domain: "harborlamps.test",
        }),
      ),
      withTransactionDatabase(ctx.db, (txDb) =>
        findOrCreateStoreVendor(txDb, ctx.actor, {
          name: "Harbor Lamps",
          domain: "harborlamps.test",
        }),
      ),
    ]);
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(a!.id).toBe(b!.id);
    expect([a!.created, b!.created].filter(Boolean)).toHaveLength(1);
  });

  it("does not recreate a soft-deleted Vendor with the same name key and site, but still creates one on a different site", async () => {
    await insertWithShortcode(ctx.db, "vendor", {
      name: "Deleted Goods",
      website: "https://www.deleted-goods.test/",
      deletedAt: new Date(),
    });

    const sameSite = await withTransactionDatabase(ctx.db, (txDb) =>
      findOrCreateStoreVendor(txDb, ctx.actor, {
        name: "deleted goods",
        domain: "deleted-goods.test",
      }),
    );
    expect(sameSite).toBeNull();
    expect(
      await getDb(ctx.db)
        .select({ id: vendor.id })
        .from(vendor)
        .where(and(eq(vendor.name, "deleted goods"), notDeleted(vendor))),
    ).toHaveLength(0);

    const otherSite = await withTransactionDatabase(ctx.db, (txDb) =>
      findOrCreateStoreVendor(txDb, ctx.actor, {
        name: "Deleted Goods",
        domain: "other-deleted-goods.test",
      }),
    );
    expect(otherSite?.created).toBe(true);
  });
});
