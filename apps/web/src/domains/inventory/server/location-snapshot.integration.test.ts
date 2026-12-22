import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { createInventoryEntry } from "~/domains/inventory/server/repo/crud";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import {
  createLocationFixture,
  createProductFixture,
  makeLocationInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import { inventoryHandlers } from "./operations.server";

// Failure mode: a recount offers to move something installed, or a product that is not in the bin.
describe("location snapshot", () => {
  const ctx = withTestDb();

  it("lists stock its products hold elsewhere", async () => {
    const location = (name: string) =>
      createLocationFixture(ctx.db, makeLocationInput({ name }), ctx.actor);
    const product = (name: string) =>
      createProductFixture(
        ctx.db,
        makeProductInput({ name, model: null }),
        ctx.actor,
      );
    const [bin, shelf, wall] = [
      await location("Synthetic bin"),
      await location("Synthetic shelf"),
      await location("Synthetic wall"),
    ];
    const [shared, local, absent] = [
      await product("Synthetic shared lamp"),
      await product("Synthetic local lamp"),
      await product("Synthetic absent lamp"),
    ];
    const stock = (
      { entityId: productId }: typeof shared,
      { entityId: locationId }: typeof bin,
      value: number,
      placement: "stock" | "installed" = "stock",
    ) =>
      createInventoryEntry(
        ctx.db,
        {
          productId,
          locationId,
          placement,
          amount: { value, unit: "each" },
          ownershipMode: "inherit",
          ownerLedgerPartyId: null,
        },
        ctx.actor,
      );
    await stock(shared, bin, 1);
    await stock(shared, shelf, 3);
    await stock(shared, wall, 1, "installed");
    await stock(local, bin, 1);
    await stock(absent, shelf, 1);

    const result = await inventoryHandlers.operations.locationSnapshot({
      data: { locationId: bin.id },
      request: {
        principal: systemPrincipal(
          requireActor(
            createTestRequestContext(ctx.db, {
              auth: { userId: ctx.actor.userId },
            }),
          ),
        ),
        headers: new Headers(),
        signal: new AbortController().signal,
      },
    });
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    const snapshot = result.data;

    expect(snapshot.items).toHaveLength(2);
    expect(snapshot.elsewhere).toMatchObject([
      {
        productId: shared.id,
        strays: [
          {
            location: { id: shelf.id, name: "Synthetic shelf" },
            ambiguousQuantity: true,
          },
        ],
      },
    ]);
    expect(snapshot.elsewhere?.[0]?.strays).toHaveLength(1);
  });
});
