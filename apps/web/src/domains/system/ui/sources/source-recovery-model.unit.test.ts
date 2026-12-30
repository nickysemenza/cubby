import { describe, expect, it } from "vite-plus/test";

import {
  canClearProviderBlock,
  normalizeSourceId,
  parseRetryUntilIso,
  recoveryDestinationForGroup,
  sourceIdForDiagnosticKind,
  sourceIdForFocusKey,
} from "./source-recovery-model";

const NOW_ISO = "2026-12-17T18:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);

describe("source-recovery-model", () => {
  it("maps diagnostic kinds and focus keys (including colon-containing provider kinds) to unified sources", () => {
    expect(sourceIdForDiagnosticKind("mail_import")).toBe("gmail");
    expect(sourceIdForDiagnosticKind("account_sync")).toBe("gmail");
    expect(sourceIdForDiagnosticKind("provider:gmail")).toBe("gmail");
    expect(sourceIdForDiagnosticKind("shop_sync")).toBe("shop");
    expect(sourceIdForDiagnosticKind("provider:shop")).toBe("shop");
    expect(sourceIdForDiagnosticKind("parcel_sync")).toBe("parcel");
    expect(sourceIdForDiagnosticKind("google_calendar_sync")).toBe(
      "google_calendar",
    );
    expect(sourceIdForDiagnosticKind("provider:caldav")).toBe("calendar_feed");
    expect(sourceIdForDiagnosticKind("provider:openai")).toBe("ai");
    expect(sourceIdForDiagnosticKind("duplicateSettledMoney")).toBeNull();
    expect(sourceIdForDiagnosticKind("maintenance")).toBeNull();
    expect(sourceIdForDiagnosticKind("file_import")).toBeNull();
    expect(sourceIdForDiagnosticKind("order_export_import")).toBe(
      "order_export",
    );

    expect(sourceIdForFocusKey("pass:provider:openai:provider_blocked")).toBe(
      "ai",
    );
    expect(sourceIdForFocusKey("pass:mail_import:run_failed")).toBe("gmail");
    expect(
      sourceIdForFocusKey("integrity:mail_import:integrity_violation"),
    ).toBeNull();
    expect(sourceIdForFocusKey("recompute:mail_import:backlog")).toBeNull();
  });

  it("normalizes source IDs and friendly aliases", () => {
    expect(normalizeSourceId("mail")).toBe("gmail");
    expect(normalizeSourceId("google-calendar")).toBe("google_calendar");
    expect(normalizeSourceId("calendar")).toBe("calendar_feed");
    expect(normalizeSourceId("shop")).toBe("shop");
    expect(normalizeSourceId("unknown_source")).toBeNull();
    expect(normalizeSourceId("constructor")).toBeNull();
    expect(normalizeSourceId("toString")).toBeNull();
  });

  it("routes source stuck groups to Sources and system/integrity groups to Pipelines", () => {
    expect(
      recoveryDestinationForGroup({
        type: "pass",
        kind: "mail_import",
        reason: "run_failed",
      }),
    ).toEqual({
      to: "/system/sources",
      search: { source: "gmail", focus: "pass:mail_import:run_failed" },
      sourceId: "gmail",
    });

    expect(
      recoveryDestinationForGroup({
        type: "integrity",
        kind: "duplicateSettledMoney",
        reason: "integrity_violation",
      }),
    ).toEqual({
      to: "/system/pipelines",
      search: {
        focus: "integrity:duplicateSettledMoney:integrity_violation",
      },
      sourceId: null,
    });
  });

  it("parses retry timestamps and enforces active rate limits and funding waits", () => {
    const futureIso = "2026-12-17T18:10:00.000Z";
    const pastIso = "2026-12-17T17:50:00.000Z";

    expect(
      parseRetryUntilIso(`Rate limited (streak 3) until ${futureIso}`),
    ).toBe(futureIso);
    expect(parseRetryUntilIso("No timestamp here")).toBeNull();

    // Active rate limit is enforced (cannot clear).
    expect(
      canClearProviderBlock({
        status: "rate_limited",
        blockedUntil: futureIso,
        nowMs: NOW_MS,
      }),
    ).toBe(false);

    // Funding wait and quiet hours cannot be bypassed.
    expect(
      canClearProviderBlock({
        status: "funding",
        blockedUntil: pastIso,
        nowMs: NOW_MS,
      }),
    ).toBe(false);
    expect(
      canClearProviderBlock({
        failureClass: "funding_wait",
        blockedUntil: pastIso,
        nowMs: NOW_MS,
      }),
    ).toBe(false);
    expect(
      canClearProviderBlock({
        status: "quiet_hours",
        blockedUntil: pastIso,
        nowMs: NOW_MS,
      }),
    ).toBe(false);

    for (const blockedUntil of [null, undefined, "invalid"]) {
      expect(
        canClearProviderBlock({
          status: "rate_limited",
          blockedUntil,
          nowMs: NOW_MS,
        }),
      ).toBe(false);
    }
    expect(
      canClearProviderBlock({
        failureClass: "rate_limited",
        blockedUntil: pastIso,
        nowMs: NOW_MS,
      }),
    ).toBe(true);
    expect(
      canClearProviderBlock({ blockedUntil: pastIso, nowMs: NOW_MS }),
    ).toBe(false);

    // Only an expired rate-limit block may be cleared.
    expect(
      canClearProviderBlock({
        status: "rate_limited",
        blockedUntil: pastIso,
        nowMs: NOW_MS,
      }),
    ).toBe(true);
  });
});
