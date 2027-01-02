import { describe, expect, it } from "vite-plus/test";

import {
  updateEmailStateWhere,
  writeEmailStateWhere,
  writeUnreconciledEmailStateWhere,
} from "~/domains/email/server/repo/email-state-mutations";
import type { Database, DrizzleTransaction } from "~/server/db";

describe("email-state-mutations guard", () => {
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
      updateEmailStateWhere(
        guardDb,
        { classification: "unrelated" },
        undefined,
      ),
    ).rejects.toThrow("Refusing unfiltered UPDATE");
    await expect(
      writeEmailStateWhere(guardDb, { classification: "unrelated" }, undefined),
    ).rejects.toThrow("Refusing unfiltered UPDATE");
    await expect(
      writeUnreconciledEmailStateWhere(
        guardDb as unknown as DrizzleTransaction,
        { classification: "unrelated" },
        undefined,
      ),
    ).rejects.toThrow("Refusing unfiltered UPDATE");
    expect(touchedDb).toBe(false);
  });
});
