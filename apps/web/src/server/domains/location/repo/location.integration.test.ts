import type { LocationShortcode } from "@cubby/schemas/identifiers";
import { parseEntityId, shortcode } from "@cubby/schemas/identifiers";
import { count, eq } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { raceUniqueInsert, TEST_HOME_ID, withTestDb } from "tooling/test-setup";
import { describe, expect, it } from "vitest";

import { getDb } from "~/server/db/helpers/core";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { getRelationalDb } from "~/server/db/relational";
import { location } from "~/server/db/schema";
import type { EntityMutationCommand } from "~/server/entity-kernel/contracts";
import { executeEntity } from "~/server/entity-kernel/execute";
import { insertPayloadWithIdentity } from "~/server/entity-kernel/repo/entity-identity-writer";
import { requireActor } from "~/server/http/request-context";
import { makeLocationInput } from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import { createLocation } from "./crud";

describe("createLocation name race", () => {
  const ctx = withTestDb();

  it("reports a concurrent same-name create as a duplicate instead of a raw unique violation", async () => {
    // Cross-request race, deterministically forced: a "winner" txn inserts the
    // same-named location and holds its lock open while our call runs. Our
    // INSERT blocks on the `Location_name_key` lock; once the winner commits it
    // raises a unique violation, which must surface as DUPLICATE_RECORD naming
    // the surviving location rather than an unclassified 500.
    const name = "Garage";
    const winnerCode = shortcode("LOC-RACE");

    const { loser: outcome } = await raceUniqueInsert(ctx, {
      winner: ({ releaseSignal, markWinnerReady }) =>
        getDb(ctx.db).transaction(async (tx) => {
          const row = await insertPayloadWithIdentity(
            tx,
            location,
            "location",
            {
              name,
              type: "room",
              shortcode: winnerCode,
              parentId: TEST_HOME_ID,
            },
          );
          markWinnerReady();
          await releaseSignal; // hold the txn (and its lock) open
          return row.id;
        }),
      loser: () =>
        createLocation(
          ctx.db,
          makeLocationInput({ name, parentId: null }),
          ctx.actor,
        ).then(
          () => null,
          (error) => error,
        ),
    });

    expect(outcome).toMatchObject({
      reason: "DUPLICATE_RECORD",
      message: expect.stringContaining(winnerCode),
    });

    const [countRow] = await getDb(ctx.db)
      .select({ count: count() })
      .from(location)
      .where(eq(location.name, name));
    expect(countRow!.count).toEqual(1);
  });
});

describe("location storage integrity", () => {
  const ctx = withTestDb();

  it("enforces the parent foreign key while keeping Home parentless", async () => {
    const home = await getRelationalDb(ctx.db).query.location.findFirst({
      where: {
        RAW: (table: PgTable) =>
          relationalSql(table, eq(location.id, TEST_HOME_ID)),
      },
      columns: { parentId: true },
    });
    expect(home?.parentId).toBeNull();

    await expect(
      getDb(ctx.db).transaction((tx) =>
        insertPayloadWithIdentity(tx, location, "location", {
          name: "Orphaned raw location",
          type: "area",
          shortcode: shortcode("LOC-2345"),
          parentId: parseEntityId(
            "location",
            "00000000-0000-4000-8000-000000000099",
          ),
        }),
      ),
    ).rejects.toMatchObject({ cause: { code: "23503" } });
  });
});

describe("location kernel — bulkUpdate (the guards, through the kernel)", () => {
  const ctx = withTestDb();
  const kernelContext = () =>
    requireActor(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
  const bulkUpdate = async (
    ids: LocationShortcode[],
    parentId: LocationShortcode | null,
  ) => {
    const command = {
      action: "bulkUpdate",
      entity: "location",
      ids,
      data: { parentId },
    } satisfies EntityMutationCommand;
    const result = await executeEntity(kernelContext(), command);
    if (result.action !== "bulkUpdate") throw new Error("unreachable");
    return result;
  };

  it("refuses a parent that is a descendant of the selection (cycle)", async () => {
    const room = await createLocation(
      ctx.db,
      makeLocationInput({ name: "Kernel Cycle Room" }),
      ctx.actor,
    );
    const shelf = await createLocation(
      ctx.db,
      makeLocationInput({ name: "Kernel Cycle Shelf", parentId: room.id }),
      ctx.actor,
    );

    await expect(bulkUpdate([room.id], shelf.id)).rejects.toMatchObject({
      reason: "LOCATION_CYCLE_DETECTED",
    });
  });
});
