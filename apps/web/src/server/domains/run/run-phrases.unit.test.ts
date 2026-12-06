import { describe, expect, it } from "vitest";

import { runStateReason, sanitizeRunErrorText } from "./run-phrases";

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
        failureCode: "database_error",
        dispatchError:
          'Failed query: select "id" from "Email" where "ledgerPartyId" = $1 params: ["abc"]',
        startedAt: new Date("2026-12-01T10:00:00Z"),
        endedAt: new Date("2026-12-01T10:01:00Z"),
        retiredAt: null,
        ordersSeen: 0,
        imported: 0,
        updated: 0,
        skipped: 0,
        progress: null,
        input: null,
        trigger: "member",
      },
      {
        displayStatus: "failed",
        stalled: false,
        wallTime: "1m",
        successorCode: null,
        outcomeCounts: null,
        workProgress: null,
      },
    );
    expect(reason).toBe("Database query failed");
    expect(reason).not.toContain("Failed query");
    expect(reason).not.toContain("select");
  });
});
