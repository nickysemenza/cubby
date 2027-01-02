import { type VendorId } from "@cubby/schemas/identifiers";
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

function makeVendorDb() {
  const query = vi.fn(async () => ({
    command: "SELECT",
    rowCount: VENDOR_ROWS.length,
    oid: 0,
    fields: [],
    rows: VENDOR_ROWS.map((row) => [...row]),
  }));
  const pool = fromPartial<pg.Pool>({ query });
  const client = drizzle({ client: pool });
  const db = createDatabase(() => ({
    client,
    withConnection: (fn) => fn(client),
  }));
  return { db };
}

describe("senderProofVendors pass-scoped cache", () => {
  afterEach(() => {
    vi.restoreAllMocks();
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
