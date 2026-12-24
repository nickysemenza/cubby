import { scoredEntities } from "@cubby/schemas/data-quality";
import { drizzle } from "drizzle-orm/node-postgres";
import { Client } from "pg";
import { describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { createDatabase } from "~/server/db/database-runtime";
import { storedDerived } from "~/server/db/derived-declarations";

import {
  enumerateOutdatedQuality,
  enumerateSnapshotPage,
  enumerateUnindexedSearchEntities,
} from "./rebuild";

type RecordedQuery = { text: string; values: unknown[] };

function createRecordingDb(
  respond: (query: RecordedQuery) => { rows: Record<string, unknown>[] } | void,
) {
  const queries: RecordedQuery[] = [];
  const client = new Client();
  const queryImpl = async (...args: unknown[]) => {
    const parsed = z
      .object({ text: z.string(), values: z.array(z.unknown()).optional() })
      .parse(args[0]);
    const text = parsed.text.trim();
    const values =
      parsed.values ?? (Array.isArray(args[1]) ? (args[1] as unknown[]) : []);
    const normalized = text.toLowerCase();
    if (
      normalized !== "begin" &&
      normalized !== "commit" &&
      normalized !== "rollback"
    ) {
      queries.push({ text, values });
    }
    const answer = respond({ text, values });
    const rows = answer?.rows ?? [];
    return { rows, rowCount: rows.length, command: "", oid: 0, fields: [] };
  };
  client.query = vi.fn(queryImpl);
  const drizzleClient = drizzle({ client, paramsInErrors: true });
  const db = createDatabase(() => ({
    client: drizzleClient,
    withConnection: (fn) => fn(drizzleClient),
  }));
  return { db, queries };
}

describe("enumerateSnapshotPage", () => {
  const declaration = storedDerived("email", "dataQuality")!;
  const cursorId = "00000000-0000-4000-8000-000000000010";

  it("binds the keyset cursor to both source.id and identity.id so Postgres pushes it into Entity_live_kind_id_idx", async () => {
    const { db, queries } = createRecordingDb(({ text }) => {
      if (text.includes("SELECT source.id")) {
        return { rows: [{ id: "00000000-0000-4000-8000-000000000020" }] };
      }
    });

    const ids = await enumerateSnapshotPage(db, declaration, cursorId, 50);

    expect(ids).toEqual(["00000000-0000-4000-8000-000000000020"]);
    const select = queries.find((q) => q.text.includes("SELECT source.id"));
    expect(select).toBeDefined();
    expect(select!.text).toMatch(/source\.id > \$\d+::uuid/);
    expect(select!.text).toMatch(/identity\.id > \$\d+::uuid/);
    expect(select!.values.filter((value) => value === cursorId)).toHaveLength(
      2,
    );
  });

  it("omits both keyset bounds when afterId is null", async () => {
    const { db, queries } = createRecordingDb(() => ({ rows: [] }));

    await enumerateSnapshotPage(db, declaration, null, 50);

    const select = queries.find((q) => q.text.includes("SELECT source.id"));
    expect(select).toBeDefined();
    expect(select!.text).not.toContain("source.id >");
    expect(select!.text).not.toContain("identity.id >");
  });
});

describe("enumerateOutdatedQuality", () => {
  const start = scoredEntities[0];
  const nextKind = scoredEntities[1];
  const isStatementTimeoutQuery = (q: RecordedQuery) =>
    q.text.includes("set_config") && q.text.includes("'statement_timeout'");

  it("probes QualitySnapshot for outdated rulesVersion first and skips the missing anti-join when full", async () => {
    const idA = "00000000-0000-4000-8000-000000000001";
    const idB = "00000000-0000-4000-8000-000000000002";
    const { db, queries } = createRecordingDb(({ text }) => {
      if (text.includes('q."rulesVersion" <')) {
        return { rows: [{ id: idA }, { id: idB }] };
      }
    });

    const result = await enumerateOutdatedQuality(db, start, undefined, 2);

    expect(result).toEqual({ kind: start, ids: [idA, idB] });
    const dataQueries = queries.filter((q) => !isStatementTimeoutQuery(q));
    expect(dataQueries).toHaveLength(1);
    expect(dataQueries[0]!.text).toContain('FROM "QualitySnapshot" q');
    expect(dataQueries[0]!.text).toContain('q."rulesVersion" <');
    expect(dataQueries[0]!.text).not.toMatch(/\bOR\b/);
    expect(dataQueries[0]!.text).not.toContain("NOT EXISTS");
  });

  it("runs the exact NOT EXISTS anti-join when outdated probe returns fewer than limit, without count-equality skipping", async () => {
    const afterId = "00000000-0000-4000-8000-000000000005";
    const missingId = "00000000-0000-4000-8000-000000000009";
    const { db, queries } = createRecordingDb(({ text }) => {
      if (text.includes('q."rulesVersion" <')) return { rows: [] };
      if (text.includes("NOT EXISTS")) return { rows: [{ id: missingId }] };
    });

    const result = await enumerateOutdatedQuality(db, start, afterId, 5);

    expect(result).toEqual({ kind: start, ids: [missingId] });
    const dataQueries = queries.filter((q) => !isStatementTimeoutQuery(q));
    expect(dataQueries).toHaveLength(2);
    expect(dataQueries[0]!.text).toContain('q."rulesVersion" <');
    expect(dataQueries[0]!.text).toMatch(/q\."entityId" > \$\d+::uuid/);
    expect(dataQueries[0]!.text).toMatch(/e\.id > \$\d+::uuid/);
    expect(dataQueries[1]!.text).toContain("NOT EXISTS");
    expect(dataQueries[1]!.text).toContain('q."entityId" = e.id');
    expect(dataQueries[1]!.text).toMatch(/e\.id > \$\d+::uuid/);
    expect(dataQueries[1]!.text).not.toContain("count(");
  });

  it("merges outdated and missing rows in ascending UUID order up to limit so cursor advancement never skips rows", async () => {
    const id1 = "00000000-0000-4000-8000-000000000001";
    const id2 = "00000000-0000-4000-8000-000000000002";
    const id3 = "00000000-0000-4000-8000-000000000003";
    const id9 = "00000000-0000-4000-8000-000000000009";
    const { db } = createRecordingDb(({ text }) => {
      if (text.includes('q."rulesVersion" <')) {
        return { rows: [{ id: id9 }] };
      }
      if (text.includes("NOT EXISTS")) {
        return { rows: [{ id: id1 }, { id: id2 }, { id: id3 }] };
      }
    });

    const result = await enumerateOutdatedQuality(db, start, undefined, 3);

    // Must return the 3 lowest UUIDs across both sets so advancing after=id3
    // still visits id9 on the next page instead of jumping past id3.
    expect(result).toEqual({ kind: start, ids: [id1, id2, id3] });
  });

  it("never carries the starting kind's cursor UUID into subsequent kinds", async () => {
    const afterId = "00000000-0000-4000-8000-0000000000ff";
    const foundId = "00000000-0000-4000-8000-000000000001";
    const { db, queries } = createRecordingDb(({ text, values }) => {
      if (values.includes(nextKind) && text.includes("NOT EXISTS")) {
        return { rows: [{ id: foundId }] };
      }
      return { rows: [] };
    });

    const result = await enumerateOutdatedQuality(db, start, afterId, 10);

    expect(result).toEqual({ kind: nextKind, ids: [foundId] });
    const nextKindQueries = queries.filter((q) => q.values.includes(nextKind));
    expect(nextKindQueries).toHaveLength(2);
    for (const q of nextKindQueries) {
      expect(q.values).not.toContain(afterId);
    }
  });
});

describe("enumerateUnindexedSearchEntities", () => {
  it("drives from Entity against SearchDocument_live_entity_key in id order with optional keyset cursor and statement timeout", async () => {
    const afterId = "00000000-0000-4000-8000-000000000010";
    const skippedId = "00000000-0000-4000-8000-000000000015";
    const foundId = "00000000-0000-4000-8000-000000000020";
    const { db, queries } = createRecordingDb(({ text }) => {
      if (text.includes('FROM "Entity" e')) {
        return { rows: [{ id: foundId }] };
      }
    });

    const ids = await enumerateUnindexedSearchEntities(
      db,
      "purchase",
      "Purchase",
      [skippedId],
      50,
      afterId,
    );

    expect(ids).toEqual([foundId]);
    expect(
      queries.some(
        (q) =>
          q.text.includes("set_config") &&
          q.text.includes("'statement_timeout'"),
      ),
    ).toBe(true);
    const select = queries.find((q) => q.text.includes('FROM "Entity" e'));
    expect(select).toBeDefined();
    expect(select!.text).toContain('sd."entityId" = e.id');
    expect(select!.text).toContain("ORDER BY e.id");
    expect(select!.text).toMatch(/e\.id > \$\d+::uuid/);
    expect(select!.text).toMatch(/source\.id > \$\d+::uuid/);
    expect(select!.text).toContain("e.id <> ALL(");
  });
});
