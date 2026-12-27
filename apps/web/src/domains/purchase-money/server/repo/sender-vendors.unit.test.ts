import { parseShortcodeFor, type VendorId } from "@cubby/schemas/identifiers";
import type { SenderAttribution } from "@cubby/schemas/mail-coverage";
import { fromPartial } from "@total-typescript/shoehorn";
import { drizzle } from "drizzle-orm/node-postgres";
import type pg from "pg";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import * as senderAttributionRead from "~/domains/purchase-money/server/repo/sender-attribution-read";
import { createDatabase } from "~/server/db/database-runtime";

import { createSenderProofCache, senderProofVendors } from "./sender-vendors";

const ALPHA_ID = "11111111-1111-4111-8111-111111111111" as VendorId;
const BETA_ID = "22222222-2222-4222-8222-222222222222" as VendorId;
const GAMMA_ID = "33333333-3333-4333-8333-333333333333" as VendorId;

const VENDOR_ROWS = [
  [
    ALPHA_ID,
    "VEN-ALPH2",
    "Synthetic Alpha",
    ["Alpha"],
    "https://alpha.example",
  ],
  [BETA_ID, "VEN-BETA2", "Synthetic Beta", [], "https://beta.example"],
  [
    GAMMA_ID,
    "VEN-GAMA2",
    "Synthetic Gamma",
    [],
    "https://gamma.example/storefront",
  ],
] as const;

const attribution = (
  sender: string,
  state: SenderAttribution["state"],
  vendorId: SenderAttribution["vendorId"] = null,
): SenderAttribution => ({
  sender,
  state,
  origin: state === "verified" ? "member" : null,
  vendorId,
  vendors: [],
  evidenceCount: 0,
  evidence: [],
});

function makeVendorDb(
  rows: readonly (readonly unknown[])[] = VENDOR_ROWS,
  failNextVendorQuery?: () => Error | null,
) {
  let vendorQueries = 0;
  const query = vi.fn(async () => {
    vendorQueries += 1;
    const error = failNextVendorQuery?.();
    if (error) throw error;
    return {
      command: "SELECT",
      rowCount: rows.length,
      oid: 0,
      fields: [],
      rows: rows.map((row) => [...row]),
    };
  });
  const pool = fromPartial<pg.Pool>({ query });
  const client = drizzle({ client: pool });
  const db = createDatabase(() => ({
    client,
    withConnection: (fn) => fn(client),
  }));
  return { db, getVendorQueries: () => vendorQueries };
}

describe("senderProofVendors pass-scoped cache", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("looks up a normalized sender once across repeated calls and matches unshared results", async () => {
    const { db, getVendorQueries } = makeVendorDb();
    const readSpy = vi
      .spyOn(senderAttributionRead, "readSenderAttributions")
      .mockImplementation(async (_db, addresses = []) =>
        addresses.map((address) => attribution(address, "unmapped")),
      );

    const cache = createSenderProofCache();
    const first = await senderProofVendors(
      db,
      ["Alpha <Orders@Alpha.Example>", "orders@alpha.example"],
      undefined,
      cache,
    );
    const second = await senderProofVendors(
      db,
      ["ORDERS@ALPHA.EXAMPLE"],
      undefined,
      cache,
    );

    expect(readSpy).toHaveBeenCalledTimes(1);
    expect(readSpy).toHaveBeenCalledWith(db, ["orders@alpha.example"]);
    expect(getVendorQueries()).toBe(1);

    const unshared = await senderProofVendors(db, ["ORDERS@ALPHA.EXAMPLE"]);
    expect([...first.entries()]).toEqual([...unshared.entries()]);
    expect([...second.entries()]).toEqual([...unshared.entries()]);
  });

  it("looks up only unseen addresses on overlapping batches and returns only requested senders", async () => {
    const { db, getVendorQueries } = makeVendorDb();
    const readSpy = vi
      .spyOn(senderAttributionRead, "readSenderAttributions")
      .mockImplementation(async (_db, addresses = []) =>
        addresses.map((address) =>
          address === "billing@gamma.example"
            ? attribution(
                address,
                "verified",
                parseShortcodeFor("vendor", "VEN-GAMA2"),
              )
            : attribution(address, "unmapped"),
        ),
      );

    const cache = createSenderProofCache();
    await senderProofVendors(
      db,
      ["orders@alpha.example", "orders@beta.example"],
      undefined,
      cache,
    );
    const second = await senderProofVendors(
      db,
      ["orders@beta.example", "billing@gamma.example"],
      undefined,
      cache,
    );

    expect(readSpy.mock.calls.map(([, addrs]) => addrs)).toEqual([
      ["orders@alpha.example", "orders@beta.example"],
      ["billing@gamma.example"],
    ]);
    expect(getVendorQueries()).toBe(2);

    const unshared = await senderProofVendors(db, [
      "orders@beta.example",
      "billing@gamma.example",
    ]);
    expect([...second.entries()]).toEqual([...unshared.entries()]);
    expect(second.has("orders@alpha.example")).toBe(false);
    expect(second.get("orders@beta.example")?.ownSite).toBe(true);
    expect(second.get("billing@gamma.example")?.ownSite).toBe(false);
  });

  it("remembers negative results (no vendor) and does not look them up again", async () => {
    const { db, getVendorQueries } = makeVendorDb();
    const readSpy = vi
      .spyOn(senderAttributionRead, "readSenderAttributions")
      .mockImplementation(async (_db, addresses = []) =>
        addresses.map((address) => {
          if (address === "excluded@alpha.example")
            return attribution(address, "excluded");
          if (address === "shared@alpha.example")
            return attribution(address, "shared");
          if (address === "disputed@alpha.example")
            return attribution(address, "disputed");
          return attribution(address, "unmapped");
        }),
      );

    const negative = [
      "excluded@alpha.example",
      "shared@alpha.example",
      "disputed@alpha.example",
      "nobody@unknown.example",
      "person@gmail.com",
    ];
    const cache = createSenderProofCache();
    const first = await senderProofVendors(db, negative, undefined, cache);
    const queriesAfterFirst = getVendorQueries();
    const second = await senderProofVendors(db, negative, undefined, cache);

    expect(readSpy).toHaveBeenCalledTimes(1);
    expect(getVendorQueries()).toBe(queriesAfterFirst);
    expect([...first.entries()]).toEqual([]);
    expect([...second.entries()]).toEqual([]);
    for (const address of negative) {
      expect(cache.get(address)).toBeNull();
    }

    const unshared = await senderProofVendors(db, negative);
    expect([...second.entries()]).toEqual([...unshared.entries()]);
  });

  it("does not cache a failed lookup or partial result and retries on the next call", async () => {
    let shouldFailVendorQuery = false;
    const { db } = makeVendorDb(VENDOR_ROWS, () =>
      shouldFailVendorQuery ? new Error("synthetic vendor query error") : null,
    );
    const readSpy = vi
      .spyOn(senderAttributionRead, "readSenderAttributions")
      .mockRejectedValueOnce(new Error("synthetic attribution error"))
      .mockImplementation(async (_db, addresses = []) =>
        addresses.map((address) => attribution(address, "unmapped")),
      );

    const cache = createSenderProofCache();
    await expect(
      senderProofVendors(db, ["orders@alpha.example"], undefined, cache),
    ).rejects.toThrow("synthetic attribution error");
    expect(cache.size).toBe(0);

    // Retry succeeds and populates cache.
    const alpha = await senderProofVendors(
      db,
      ["orders@alpha.example"],
      undefined,
      cache,
    );
    expect(alpha.get("orders@alpha.example")?.id).toBe(ALPHA_ID);

    // A later failure during the vendor query leaves the earlier hit intact
    // and does not store the failed unseen sender.
    shouldFailVendorQuery = true;
    await expect(
      senderProofVendors(
        db,
        ["orders@alpha.example", "orders@beta.example"],
        undefined,
        cache,
      ),
    ).rejects.toMatchObject({
      cause: expect.objectContaining({
        message: "synthetic vendor query error",
      }),
    });
    expect(cache.has("orders@alpha.example")).toBe(true);
    expect(cache.has("orders@beta.example")).toBe(false);

    shouldFailVendorQuery = false;
    const retried = await senderProofVendors(
      db,
      ["orders@alpha.example", "orders@beta.example"],
      undefined,
      cache,
    );
    expect(retried.get("orders@alpha.example")?.id).toBe(ALPHA_ID);
    expect(retried.get("orders@beta.example")?.id).toBe(BETA_ID);
    expect(readSpy.mock.calls.map(([, addrs]) => addrs)).toEqual([
      ["orders@alpha.example"],
      ["orders@alpha.example"],
      ["orders@beta.example"],
      ["orders@beta.example"],
    ]);
  });

  it("bypasses the cache when explicit known attributions are passed", async () => {
    const { db } = makeVendorDb();
    const readSpy = vi
      .spyOn(senderAttributionRead, "readSenderAttributions")
      .mockImplementation(async (_db, addresses = []) =>
        addresses.map((address) => attribution(address, "excluded")),
      );

    const cache = createSenderProofCache();
    expect(
      (await senderProofVendors(db, ["orders@alpha.example"], undefined, cache))
        .size,
    ).toBe(0);
    expect(cache.get("orders@alpha.example")).toBeNull();

    // `known: []` requests website-only fallback without reading or overwriting `cache`.
    const fallback = await senderProofVendors(
      db,
      ["orders@alpha.example"],
      [],
      cache,
    );
    expect(fallback.get("orders@alpha.example")?.id).toBe(ALPHA_ID);
    expect(cache.get("orders@alpha.example")).toBeNull();
    expect(readSpy).toHaveBeenCalledTimes(1);
  });
});
