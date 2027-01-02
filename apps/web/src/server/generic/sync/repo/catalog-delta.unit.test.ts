import { describe, expect, it } from "vite-plus/test";

import {
  encodeCatalogDeltaCursor,
  parseCatalogDeltaCursor,
} from "./catalog-delta";

describe("catalog delta cursor encoding and parsing", () => {
  it("round-trips 8-part incremental cursors", () => {
    const cursor = {
      mode: "incremental" as const,
      schemaVersion: 3,
      memberKey: "LPY-SYNTHETIC",
      envFingerprint: "0123456789abcdef",
      xid: 42_000n,
      revision: 9_876n,
      retainedRevision: 1_234n,
    };

    const encoded = encodeCatalogDeltaCursor(cursor);
    expect(encoded.split(":")).toHaveLength(8);
    expect(parseCatalogDeltaCursor(encoded)).toEqual(cursor);
  });

  it("round-trips 9-part bootstrap cursors", () => {
    const cursor = {
      mode: "bootstrap" as const,
      schemaVersion: 3,
      memberKey: "LPY-SYNTHETIC",
      envFingerprint: "0123456789abcdef",
      ceilingXid: 99_000n,
      bootstrapMinRetainedRevision: 500n,
      xid: 42_000n,
      revision: 9_876n,
    };

    const encoded = encodeCatalogDeltaCursor(cursor);
    expect(encoded.split(":")).toHaveLength(9);
    expect(parseCatalogDeltaCursor(encoded)).toEqual(cursor);
  });

  it("rejects malformed versions, tokens, part counts, and out-of-range integers", () => {
    expect(parseCatalogDeltaCursor("")).toBeNull();
    expect(parseCatalogDeltaCursor("v2:1:LPY:abc:i:1:1:0")).toBeNull();
    expect(parseCatalogDeltaCursor("v1:0:LPY:abc:i:1:1:0")).toBeNull();
    expect(parseCatalogDeltaCursor("v1:bad:LPY:abc:i:1:1:0")).toBeNull();
    expect(parseCatalogDeltaCursor("v1:1:bad space:abc:i:1:1:0")).toBeNull();
    expect(parseCatalogDeltaCursor("v1:1:LPY:abc:i:1")).toBeNull();
    expect(
      parseCatalogDeltaCursor(
        "v1:3:LPY-SYNTHETIC:0123456789abcdef:i:42000:9876",
      ),
    ).toBeNull();
    expect(parseCatalogDeltaCursor("v1:1:LPY:abc:i:1:1:0:99")).toBeNull();
    expect(parseCatalogDeltaCursor("v1:1:LPY:abc:b:1:1:1")).toBeNull();
    expect(
      parseCatalogDeltaCursor("v1:1:LPY:abc:i:1:9223372036854775808:0"),
    ).toBeNull();
    expect(
      parseCatalogDeltaCursor("v1:1:LPY:abc:i:18446744073709551616:1:0"),
    ).toBeNull();
  });
});
