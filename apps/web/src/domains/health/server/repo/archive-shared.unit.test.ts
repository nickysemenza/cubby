import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import { fromPartial } from "@total-typescript/shoehorn";
import type { SQL } from "drizzle-orm";
import { describe, expect, it } from "vite-plus/test";

import type { RepositoryQueryClient } from "~/server/db/repository-access.boundary";

import {
  HEART_RATE,
  SLEEP_ANALYSIS,
  acquireHealthTypeLocks,
  isLiveSampleSurvivor,
  orderedArrayLiteral,
} from "./archive-shared";

const SYNTH_MEMBER_ID = "00000000-0000-4000-8000-000000000001" as LedgerPartyId;

function extractLockIdentities(
  queries: readonly SQL[],
): Array<{ fn: string; identity: string }> {
  return queries.map((query) => {
    const chunks = query.queryChunks as Array<{
      value?: string[];
    }>;
    const rawSql = chunks
      .map((c) => (Array.isArray(c?.value) ? c.value.join("") : ""))
      .join("");
    const fn = rawSql.includes("pg_advisory_xact_lock_shared")
      ? "shared"
      : "exclusive";
    const identity = chunks.find(
      (c) => typeof c === "string",
    ) as unknown as string;
    return { fn, identity };
  });
}

describe("archive-shared helpers", () => {
  it("acquires canonical [SLEEP_ANALYSIS, HEART_RATE] lock order for either paired type", async () => {
    const makeRecorder = () => {
      const queries: SQL[] = [];
      const txClient = fromPartial<Pick<RepositoryQueryClient, "execute">>({
        execute: (query: SQL) => {
          queries.push(query);
          return Promise.resolve({ rows: [] }) as never;
        },
      });
      return { queries, txClient };
    };

    const forSleep = makeRecorder();
    await acquireHealthTypeLocks(
      forSleep.txClient,
      SYNTH_MEMBER_ID,
      SLEEP_ANALYSIS,
      { pairSleepAndHeartRate: true },
    );

    const forHeartRate = makeRecorder();
    await acquireHealthTypeLocks(
      forHeartRate.txClient,
      SYNTH_MEMBER_ID,
      HEART_RATE,
      { pairSleepAndHeartRate: true },
    );

    const expectedPair = [
      {
        fn: "exclusive",
        identity: JSON.stringify([
          "health-type",
          `${SYNTH_MEMBER_ID}/${SLEEP_ANALYSIS}`,
        ]),
      },
      {
        fn: "exclusive",
        identity: JSON.stringify([
          "health-type",
          `${SYNTH_MEMBER_ID}/${HEART_RATE}`,
        ]),
      },
    ];
    expect(extractLockIdentities(forSleep.queries)).toEqual(expectedPair);
    expect(extractLockIdentities(forHeartRate.queries)).toEqual(expectedPair);

    const unpairedHr = makeRecorder();
    await acquireHealthTypeLocks(
      unpairedHr.txClient,
      SYNTH_MEMBER_ID,
      HEART_RATE,
    );
    expect(extractLockIdentities(unpairedHr.queries)).toEqual([
      {
        fn: "exclusive",
        identity: JSON.stringify([
          "health-type",
          `${SYNTH_MEMBER_ID}/${HEART_RATE}`,
        ]),
      },
    ]);
  });

  it("evaluates live sample survivorship with lowercase normalization, hot shadowing, and active-month tombstones", () => {
    const hotSet = new Set(["aaaaaaaa-0000-4000-8000-000000000001"]);
    const tombstones = new Map<string, string | null>([
      ["aaaaaaaa-0000-4000-8000-000000000002", null],
      ["aaaaaaaa-0000-4000-8000-000000000003", "2025-02"],
    ]);

    expect(
      isLiveSampleSurvivor(
        "AAAAAAAA-0000-4000-8000-000000000001",
        "2025-01",
        hotSet,
        tombstones,
      ),
    ).toBe(false);
    expect(
      isLiveSampleSurvivor(
        "AAAAAAAA-0000-4000-8000-000000000002",
        "2025-01",
        hotSet,
        tombstones,
      ),
    ).toBe(false);
    expect(
      isLiveSampleSurvivor(
        "AAAAAAAA-0000-4000-8000-000000000003",
        "2025-01",
        hotSet,
        tombstones,
      ),
    ).toBe(false);
    expect(
      isLiveSampleSurvivor(
        "AAAAAAAA-0000-4000-8000-000000000003",
        "2025-02",
        hotSet,
        tombstones,
      ),
    ).toBe(true);
    expect(
      isLiveSampleSurvivor(
        "AAAAAAAA-0000-4000-8000-000000000004",
        "2025-01",
        hotSet,
        tombstones,
      ),
    ).toBe(true);
  });

  it("formats ordered Postgres array literals preserving NULLs, dates without Z, and escaping", () => {
    expect(
      orderedArrayLiteral([
        "plain",
        null,
        undefined,
        42,
        new Date("2025-01-15T12:34:56.789Z"),
        'a"b\\c',
      ]),
    ).toBe('{"plain",NULL,NULL,"42","2025-01-15T12:34:56.789","a\\"b\\\\c"}');
  });
});
