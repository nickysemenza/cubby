import type { LocationShortcode } from "@cubby/schemas/identifiers";
import {
  infLocationListOut,
  type LocationTreeNode,
} from "@cubby/schemas/location";
import { buildKernelContext } from "tooling/scenarios/context";
import { expectStatementBudget } from "tooling/test/statement-budget";
import { TEST_HOME_SHORTCODE, withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { locationHandlers } from "~/domains/location/server/operations.server";
import { readLocationById } from "~/domains/location/server/repo/crud";
import { buildLocationTree } from "~/domains/location/server/repo/tree";
import { systemPrincipal } from "~/server/http/authenticate";
import {
  createInventoryFixture,
  createLocationFixture,
  createProductFixture,
  makeLocationInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

// The whole tree reads in a flat number of statements, and every node carries
// the same scalar fields a single-location detail read returns.
describe("location.makeTree", () => {
  const ctx = withTestDb();

  const place = (name: string, parentId: LocationShortcode) =>
    createLocationFixture(
      ctx.db,
      makeLocationInput({ name, parentId }),
      ctx.actor,
    );

  const seed = async (rooms: number, offset = 0) => {
    const items = [];
    for (let r = offset; r < offset + rooms; r++) {
      const room = await place(`Synthetic room ${r}`, TEST_HOME_SHORTCODE);
      for (let b = 0; b < 2; b++) {
        const bin = await place(`Synthetic bin ${r}.${b}`, room.id);
        const product = await createProductFixture(
          ctx.db,
          makeProductInput({ name: `Synthetic item ${r}.${b}` }),
          ctx.actor,
        );
        const item = await createInventoryFixture(
          ctx.db,
          {
            productId: product.id,
            locationId: bin.id,
            amount: { value: 1, unit: "each" },
            placement: "stock",
          },
          ctx.actor,
        );
        items.push({
          ...bin,
          itemId: item.id,
          productId: product.id,
          productName: product.name,
        });
      }
    }
    return items;
  };

  const makeTree = () =>
    locationHandlers.operations.makeTree({
      data: undefined,
      request: {
        principal: systemPrincipal(
          buildKernelContext(ctx.db, ctx.actor.userId),
        ),
        headers: new Headers(),
        signal: new AbortController().signal,
      },
    });

  it("returns the detail contract in a flat statement budget", async () => {
    const bins = await seed(3);
    const result = await expectStatementBudget(makeTree, {
      statements: 13,
      parameters: 200,
    });
    if (!result.ok) throw new Error(result.error.message);
    const roots = infLocationListOut.parse(result.data);
    const flatten = (nodes: readonly LocationTreeNode[]): LocationTreeNode[] =>
      nodes.flatMap((node) => [node, ...flatten(node.children ?? [])]);
    const bin = flatten(roots).find((node) => node.id === bins[0]!.id);
    expect(bin).toMatchObject({
      directItemCount: 1,
      totalItemCount: 1,
      inventoryItems: [
        expect.objectContaining({
          id: bins[0]!.itemId,
          productId: bins[0]!.productId,
          productName: bins[0]!.productName,
        }),
      ],
    });
    expect(bin?.fields.dataQuality).toMatchObject({
      result: { kind: expect.any(String) },
    });

    // More rooms, same statements: no per-node reads.
    await seed(3, 3);
    await expectStatementBudget(makeTree, { statements: 13, parameters: 400 });
  });

  it("carries each node's own columns as its detail read does", async () => {
    const [bin] = await seed(1);
    const tree = await buildLocationTree(ctx.db);
    type Node = (typeof tree)[number];
    const walk = (node: Node): Node[] => [
      node,
      ...(node.children ?? []).flatMap(walk),
    ];
    const node = tree.flatMap(walk).find((row) => row.id === bin!.id);
    const detail = await readLocationById(ctx.db, bin!.entityId);
    const scalars = (row: Node | undefined) => ({
      id: row?.id,
      name: row?.name,
      aliases: row?.aliases,
      tags: row?.tags,
      notes: row?.notes,
      type: row?.type,
      aiDescription: row?.aiDescription,
      lastBulkInventory: row?.lastBulkInventory,
      createdAt: row?.createdAt,
      updatedAt: row?.updatedAt,
      directItemCount: row?.directItemCount,
      totalItemCount: row?.totalItemCount,
    });
    expect(scalars(node)).toEqual(scalars(detail));
  });
});
