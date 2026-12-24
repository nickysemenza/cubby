import { orphanedOAuthClientsOut } from "@cubby/schemas/oauth";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import {
  createDatabase,
  type DatabaseClient,
} from "~/server/db/database-runtime";

import { countOrphanedOAuthClients } from "./oauth-consent";

function fakeDatabase(rows: Array<{ count: number }>) {
  const client = {
    select: () => ({
      from: () => ({
        where: async () => rows,
      }),
    }),
  } as unknown as DatabaseClient;
  return createDatabase(() => ({
    client,
    withConnection: (fn) => fn(client),
  }));
}

describe("countOrphanedOAuthClients MCP output contract", () => {
  it("returns an object satisfying both orphanedOAuthClientsOut and MCP structuredContent", async () => {
    const result = await countOrphanedOAuthClients(
      fakeDatabase([{ count: 3 }]),
    );
    expect(result).toEqual({ count: 3 });
    expect(orphanedOAuthClientsOut.parse(result)).toEqual({ count: 3 });
    expect(z.looseObject({}).parse(result)).toEqual({ count: 3 });
    expect(() => orphanedOAuthClientsOut.parse(3)).toThrow(/expected object/i);
  });

  it("defaults to count 0 when no row is returned", async () => {
    expect(await countOrphanedOAuthClients(fakeDatabase([]))).toEqual({
      count: 0,
    });
  });
});
