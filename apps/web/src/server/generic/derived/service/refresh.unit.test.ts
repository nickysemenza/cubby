import { fromPartial } from "@total-typescript/shoehorn";
import { drizzle } from "drizzle-orm/node-postgres";
import type pg from "pg";
import { describe, expect, it, vi } from "vite-plus/test";

import { createDatabase } from "~/server/db/database-runtime";
import { storedDerived } from "~/server/db/derived-declarations";
import { refreshDerivedForWrite } from "~/server/generic/derived/service/refresh";

const PURCHASE_ID = "00000000-0000-4000-8000-000000000001";
const emailUuid = (index: number) =>
  `00000000-0000-4000-8000-${String(index + 100).padStart(12, "0")}`;

function mockRefreshDb(
  respond: (sqlText: string, params: unknown[]) => { value: string }[],
) {
  return createDatabase(() => {
    const pgClient = fromPartial<pg.Client>({
      query: async (config: string | pg.QueryConfig, values?: unknown[]) => {
        const text = typeof config === "string" ? config : config.text;
        const params =
          typeof config === "string"
            ? (values ?? [])
            : (config.values ?? values ?? []);
        const rows = respond(text, params);
        return {
          rows,
          rowCount: rows.length,
          command: "SELECT",
          oid: 0,
          fields: [],
        };
      },
    });
    const client = drizzle({ client: pgClient });
    return { client, withConnection: (fn) => fn(client) };
  });
}

describe("refreshDerivedForWrite emailProjection reconciliation", () => {
  it("reconciles exact linked emails on a routine Purchase write without escalating to BroadDerivedWrite", async () => {
    const linked = [emailUuid(1), emailUuid(2)];
    const db = mockRefreshDb((text) => {
      if (text.includes('"EmailPurchaseLink"')) {
        return linked.map((value) => ({ value }));
      }
      if (text.includes('FROM "Email"')) {
        return linked.map((value) => ({ value }));
      }
      return [];
    });
    const emailState = vi.fn(async () => {});
    const emailQuality = storedDerived("email", "dataQuality")!;
    const computes = {
      [emailQuality.compute]: vi.fn(async () => new Map()),
    };

    const outcome = await refreshDerivedForWrite(
      db,
      computes,
      [{ table: "Purchase", ids: [PURCHASE_ID], columns: ["orderId"] }],
      { reconcilers: { emailState } },
    );

    expect(outcome.broad).not.toContain("email.emailProjection");
    expect(emailState).toHaveBeenCalledExactlyOnceWith(db, linked);
  });

  it("reconciles bounded bursts of up to 500 emails by exact ID and skips >500 broad batches", async () => {
    const batch300 = Array.from({ length: 300 }, (_, i) => emailUuid(i));
    const db300 = mockRefreshDb((text) => {
      if (text.includes('FROM "Email"')) {
        return batch300.map((value) => ({ value }));
      }
      return [];
    });
    const emailState = vi.fn(async () => {});

    const okOutcome = await refreshDerivedForWrite(
      db300,
      {},
      [{ table: "Email", ids: batch300, columns: ["checksum"] }],
      { reconcilers: { emailState } },
    );
    expect(emailState).toHaveBeenCalledExactlyOnceWith(db300, batch300);
    expect(okOutcome.refreshed).toBeGreaterThanOrEqual(300);

    const batch501 = Array.from({ length: 501 }, (_, i) => emailUuid(i));
    const db501 = mockRefreshDb((text) => {
      if (text.includes('FROM "Email"')) {
        return batch501.map((value) => ({ value }));
      }
      return [];
    });
    const emailStateBroad = vi.fn(async () => {});

    await refreshDerivedForWrite(
      db501,
      {},
      [{ table: "Email", ids: batch501, columns: ["checksum"] }],
      { reconcilers: { emailState: emailStateBroad } },
    );
    expect(emailStateBroad).not.toHaveBeenCalled();
  });
});
