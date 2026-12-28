import { describe, expect, it } from "vite-plus/test";

import { compiledConnectedRoutes } from "./connected-records";

describe("compiledConnectedRoutes direct-relationship filtering", () => {
  it("filters 1-hop routes by allowedDirectRelations while keeping multi-hop indirect routes", async () => {
    // Location has both `parent` and `children` 1-hop routes to `entity:location`.
    const all = await compiledConnectedRoutes("location", "entity:location");
    const directKeys = new Set(
      all
        .filter((route) => route.hops === 1)
        .flatMap((route) =>
          route.nodes[1]?.via ? [route.nodes[1].via.relationshipKey] : [],
        ),
    );
    expect(directKeys.size).toBeGreaterThanOrEqual(2);
    const [kept] = [...directKeys];
    expect(kept).toBeDefined();

    const filtered = await compiledConnectedRoutes(
      "location",
      "entity:location",
      [kept!],
    );
    const filteredDirectKeys = new Set(
      filtered
        .filter((route) => route.hops === 1)
        .flatMap((route) =>
          route.nodes[1]?.via ? [route.nodes[1].via.relationshipKey] : [],
        ),
    );
    expect([...filteredDirectKeys]).toEqual([kept]);
  });

  it("drops all 1-hop routes when allowedDirectRelations is empty while retaining multi-hop routes", async () => {
    const filtered = await compiledConnectedRoutes(
      "location",
      "entity:location",
      [],
    );
    expect(filtered.every((route) => route.hops > 1)).toBe(true);
  });
});
