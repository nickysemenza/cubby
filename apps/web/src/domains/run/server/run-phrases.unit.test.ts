import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it } from "vite-plus/test";

import {
  runOutcomeLine,
  runWhatLine,
  type RunPhraseRow,
  runStateReason,
  sanitizeRunErrorText,
  type RunPhraseContext,
} from "./run-phrases";

describe("runWhatLine", () => {
  it("distinguishes an investigation from automatic repair", () => {
    const what = (mode: string) =>
      runWhatLine(
        fromPartial<RunPhraseRow>({
          purpose: "purchase_repair",
          input: { mode },
        }),
        fromPartial<RunPhraseContext>({}),
      );
    expect(what("investigate")).toContain("Nothing is applied automatically");
    expect(what("repair")).toContain("applying reversible repairs");
  });
});

describe("runOutcomeLine", () => {
  it("counts a repair's direct writes", () => {
    const outcome = (updated: number, dispatchError: string | null = null) =>
      runOutcomeLine(
        {
          ...fromPartial<RunPhraseRow>({
            purpose: "purchase_repair",
            status: "completed",
            dispatchError,
          }),
          ordersSeen: 0,
          imported: 0,
          skipped: 0,
          updated,
        },
        { ...fromPartial<RunPhraseContext>({}), outcomeCounts: null },
      );
    expect(outcome(1)).toBe("1 change made");
    expect(outcome(1, "Synthetic model overload")).toBe(
      "1 change made before Pi stopped",
    );
    expect(outcome(0)).toBe("Nothing changed");
  });
});

describe("sanitizeRunErrorText", () => {
  it("strips raw Drizzle SQL dumps while preserving concise causes", () => {
    expect(
      sanitizeRunErrorText(
        'Failed query: select "id", "shortcode" from "ScopeState" where "stage" = $1\nparams: ["working"]',
      ),
    ).toBe("Database query failed");

    expect(
      sanitizeRunErrorText(
        'Failed query: select "id" from "Email"\nparams: []\ncause: canceling statement due to statement timeout',
      ),
    ).toBe("canceling statement due to statement timeout");

    expect(
      sanitizeRunErrorText(
        'Database fault: Failed query: insert into "Run" values ($1) SQLSTATE 57014',
      ),
    ).toBe("Database fault: Database statement timed out");

    expect(
      sanitizeRunErrorText(
        'Connection terminated unexpectedly (Failed query: select 1 from "Run")',
      ),
    ).toBe("Connection terminated unexpectedly");

    expect(sanitizeRunErrorText("OAuth token expired")).toBe(
      "OAuth token expired",
    );
  });

  it("never leaks raw SQL in runStateReason", () => {
    const reason = runStateReason(
      {
        status: "failed",
        purpose: "mail_import",
        cause: null,
        actorUserId: "synthetic-member",
        actorName: "Member",
        vendorId: null,
        failureCode: "database_error",
        dispatchError:
          'Failed query: select "id" from "Email" where "ledgerPartyId" = $1 params: ["abc"]',
        ordersSeen: 0,
        imported: 0,
        updated: 0,
        skipped: 0,
        progress: null,
        input: null,
        trigger: "member",
      },
      fromPartial<RunPhraseContext>({
        displayStatus: "failed",
        stalled: false,
        wallTime: "1m",
        successorCode: null,
        outcomeCounts: null,
        workProgress: null,
      }),
    );
    expect(reason).toBe("Database query failed");
    expect(reason).not.toContain("Failed query");
    expect(reason).not.toContain("select");
  });
});
