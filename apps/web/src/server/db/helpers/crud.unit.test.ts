import { describe, expect, it } from "vite-plus/test";

import type { Database } from "~/server/db/database";
import { updateAndReturn } from "~/server/db/helpers/crud";
import { location } from "~/server/db/schema";

describe("updateAndReturn guard", () => {
  it("refuses unfiltered updates when where is undefined before executing SQL", async () => {
    let touchedDb = false;
    const guardDb = new Proxy(
      {},
      {
        get() {
          touchedDb = true;
          throw new Error("DB must not be touched for unfiltered UPDATE");
        },
      },
    ) as unknown as Database;

    await expect(
      updateAndReturn(guardDb, location, { notes: "blocked" }, undefined),
    ).rejects.toThrow("Refusing unfiltered UPDATE");
    expect(touchedDb).toBe(false);
  });
});
