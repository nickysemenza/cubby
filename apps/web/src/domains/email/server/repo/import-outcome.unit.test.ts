import { parseEntityId } from "@cubby/schemas/identifiers";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  loadEmailImportOutcomes,
  parseEmailImportOutcomeDetail,
} from "./import-outcome";

const EMAIL_A = "00000000-0000-4000-8000-000000000001";
const EMAIL_B = "00000000-0000-4000-8000-000000000002";

const SAMPLE_OUTCOME = {
  outcome: "imported" as const,
  category: null,
  executor: null,
  reason: null,
  waitingOn: null,
  runId: null,
};

describe("import-outcome", () => {
  it("parses projected outcome snapshots without querying the database", () => {
    expect(
      parseEmailImportOutcomeDetail({
        latestOutcomeDetail: SAMPLE_OUTCOME,
        projectionComputedAt: new Date("2026-09-01T12:05:00.000Z"),
      }),
    ).toEqual(SAMPLE_OUTCOME);
    expect(
      parseEmailImportOutcomeDetail({
        latestOutcomeDetail: SAMPLE_OUTCOME,
        projectionComputedAt: "2026-09-01T12:05:00.000Z",
      }),
    ).toEqual(SAMPLE_OUTCOME);
    expect(
      parseEmailImportOutcomeDetail({
        latestOutcomeDetail: SAMPLE_OUTCOME,
        projectionComputedAt: null,
      }),
    ).toBeNull();
    expect(
      parseEmailImportOutcomeDetail({
        latestOutcomeDetail: { outcome: "invalid_value" },
        projectionComputedAt: new Date(),
      }),
    ).toBeNull();
  });

  it("skips querying for empty input and deduplicates ids into one ANY($1::uuid[]) query", async () => {
    const whereSpy = vi.fn().mockResolvedValue([
      {
        id: EMAIL_A,
        latestOutcomeDetail: SAMPLE_OUTCOME,
        projectionComputedAt: new Date("2026-09-01T12:05:00.000Z"),
      },
      {
        id: EMAIL_B,
        latestOutcomeDetail: SAMPLE_OUTCOME,
        projectionComputedAt: null,
      },
    ]);
    const fromSpy = vi.fn().mockReturnValue({ where: whereSpy });
    const selectSpy = vi.fn().mockReturnValue({ from: fromSpy });
    const fakeTx = {
      rollback: vi.fn(),
      select: selectSpy,
    } as unknown as Parameters<typeof loadEmailImportOutcomes>[0];

    expect((await loadEmailImportOutcomes(fakeTx, [])).size).toBe(0);
    expect(selectSpy).not.toHaveBeenCalled();

    const result = await loadEmailImportOutcomes(fakeTx, [
      { id: parseEntityId("email", EMAIL_A) },
      { id: parseEntityId("email", EMAIL_A) },
      { id: parseEntityId("email", EMAIL_B) },
    ]);

    expect(selectSpy).toHaveBeenCalledTimes(1);
    expect(whereSpy).toHaveBeenCalledTimes(1);
    const rendered = new PgDialect().sqlToQuery(whereSpy.mock.calls[0]?.[0]);
    expect(rendered.sql).toContain("= ANY(");
    expect(rendered.sql).not.toContain(" IN (");
    expect(rendered.params).toEqual([`{${EMAIL_A},${EMAIL_B}}`]);
    expect(result.size).toBe(1);
    expect(result.get(EMAIL_A)).toEqual(SAMPLE_OUTCOME);
    expect(result.has(EMAIL_B)).toBe(false);
  });
});
