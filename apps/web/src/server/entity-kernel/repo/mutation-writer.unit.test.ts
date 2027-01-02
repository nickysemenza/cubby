import type { EntityId } from "@cubby/schemas/identifiers";
import { describe, expect, expectTypeOf, it, vi } from "vite-plus/test";

import type { Database, DrizzleTransaction } from "~/server/db";
import { defineMutationWriter } from "~/server/entity-kernel/repo/mutation-writer";

const artistId = "00000000-0000-4000-8000-000000000001" as EntityId<"artist">;
const fakeDb = {} as Database;
const fakeTx = {} as DrizzleTransaction;

describe("defineMutationWriter readById", () => {
  it("delegates full and partial reads to readById while preserving argument inference", async () => {
    const getById = vi.fn(async (_db: Database, id: EntityId<"artist">) => ({
      id: "ART-1",
      name: "Miles Davis",
      internalId: id,
    }));

    const createArtist = defineMutationWriter({
      entity: "artist",
      readById: getById,
      write: async (readOutput, db: Database, name: string, tag: number) => {
        expect(db).toBe(fakeDb);
        expect(name).toBe("Miles Davis");
        expect(tag).toBe(42);
        return readOutput({ entityId: artistId, shortcode: "ART-1" });
      },
    });

    expectTypeOf(createArtist).parameters.toEqualTypeOf<
      [db: Database, name: string, tag: number]
    >();

    const full = await createArtist(fakeDb, "Miles Davis", 42);
    expect(full).toEqual({
      entityId: artistId,
      output: { id: "ART-1", name: "Miles Davis", internalId: artistId },
    });
    expect(getById).toHaveBeenCalledWith(fakeDb, artistId);

    const partial = await createArtist.read(
      ["id", "name"],
      fakeDb,
      "Miles Davis",
      42,
    );
    expect(partial.output).toEqual({ id: "ART-1", name: "Miles Davis" });

    getById.mockClear();
    const idOnly = await createArtist.read(["id"], fakeDb, "Miles Davis", 42);
    expect(idOnly.output).toEqual({ id: "ART-1" });
    expect(getById).not.toHaveBeenCalled();
  });

  it("narrows ReaderDb readers to Database writers and accepts ReaderDb writers", async () => {
    const readerGetById = vi.fn(
      async (_db: Database | DrizzleTransaction, _id: EntityId<"device">) => ({
        id: "DEV-1",
        label: "Phone",
      }),
    );

    const dbOnlyWriter = defineMutationWriter({
      entity: "device",
      readById: readerGetById,
      write: async (readOutput, _db: Database, label: string) => {
        expect(label).toBe("Phone");
        return readOutput({
          entityId:
            "00000000-0000-4000-8000-000000000002" as EntityId<"device">,
        });
      },
    });

    const unionWriter = defineMutationWriter({
      entity: "device",
      readById: readerGetById,
      write: async (
        readOutput,
        _db: Database | DrizzleTransaction,
        code: string,
      ) => {
        expect(code).toBe("DEV-1");
        return readOutput({
          entityId:
            "00000000-0000-4000-8000-000000000002" as EntityId<"device">,
        });
      },
    });

    expectTypeOf(dbOnlyWriter).parameters.toEqualTypeOf<
      [db: Database, label: string]
    >();
    expectTypeOf(unionWriter).parameters.toEqualTypeOf<
      [db: Database | DrizzleTransaction, code: string]
    >();

    const fromTx = await unionWriter(fakeTx, "DEV-1");
    expect(fromTx.output).toEqual({ id: "DEV-1", label: "Phone" });
  });
});
