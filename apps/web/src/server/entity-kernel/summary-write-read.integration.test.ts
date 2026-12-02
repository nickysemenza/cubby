import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test-setup";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createInventoryEntry } from "~/server/domains/inventory/repo/crud";
import { createLedgerParty } from "~/server/domains/ledger-party/repo/ledger-party";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import {
  executeEntityAs,
  executeEntityMutationRead,
} from "~/server/entity-kernel/execute";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import {
  createLocationFixture,
  createProductIdentityFixture,
  makeLocationInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

// An output read must not become a prerequisite for the mutation or its audit.
describe("summary mutation output demand", () => {
  const ctx = withTestDb("mcp");
  let queue: ReturnType<typeof captureBackgroundQueue>;
  beforeEach(() => {
    queue = captureBackgroundQueue();
  });
  afterEach(() => queue.restore());
  // Non-column scalars retain normalized receipts; inherited reads remain dynamic.
  it("retains linked Project URLs through unrelated saves and clearing", async () => {
    const context = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const subject = await createRepoEntity(ctx, "project");
    const url = "https://drive.google.com/drive/folders/synthetic-folder";
    const result = await executeEntityMutationRead(
      context,
      {
        action: "update",
        entity: "project",
        id: subject.output.id,
        data: { googleDriveFolderUrl: url },
      },
      ["id", "googleDriveFolderUrl"],
    );
    expect(result.item).toMatchObject({ googleDriveFolderUrl: url });
    const read = async () =>
      (
        await executeEntityAs(context, "get", {
          entity: "project",
          id: subject.output.id,
          missing: "error",
        })
      ).item;

    await executeEntityMutationRead(
      context,
      {
        action: "update",
        entity: "project",
        id: subject.output.id,
        data: { notes: "Synthetic unrelated edit" },
      },
      ["id"],
    );

    expect(await read()).toMatchObject({ googleDriveFolderUrl: url });
    await executeEntityMutationRead(
      context,
      {
        action: "update",
        entity: "project",
        id: subject.output.id,
        data: { googleDriveFolderUrl: null },
      },
      ["id"],
    );
    expect(await read()).toMatchObject({
      googleDriveFolderUrl: null,
    });
  });

  it("returns the survivor of a summary Inventory ownership merge", async () => {
    const context = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const owner = await createLedgerParty(
      ctx.db,
      { name: "Synthetic summary owner", kind: "member", notes: null },
      ctx.actor,
    );
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic summary ownership product" }),
      ctx.actor,
    );
    const location = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Synthetic summary ownership shelf" }),
      ctx.actor,
    );
    const original = await createInventoryEntry(
      ctx.db,
      {
        productId: product.entityId,
        locationId: location.entityId,
        amount: { value: 1, unit: "each" },
        ownershipMode: "inherit",
      },
      ctx.actor,
    );
    const survivor = await createInventoryEntry(
      ctx.db,
      {
        productId: product.entityId,
        locationId: location.entityId,
        amount: { value: 2, unit: "each" },
        ownershipMode: "explicit",
        ownerLedgerPartyId: owner.entityId,
      },
      ctx.actor,
    );

    const result = await executeEntityMutationRead(
      context,
      {
        action: "update",
        entity: "inventory",
        id: parseShortcodeFor("inventory", original.id),
        data: {
          ownershipMode: "explicit",
          ownerLedgerPartyId: owner.output.id,
        },
      },
      ["id"],
    );
    expect(result.item).toMatchObject({ id: survivor.id });
    const read = await executeEntityAs(context, "get", {
      entity: "inventory",
      id: survivor.id,
      missing: "error",
    });
    expect(read.item).toMatchObject({ id: survivor.id });
  });
});
