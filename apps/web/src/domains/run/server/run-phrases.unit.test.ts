import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it } from "vite-plus/test";

import {
  derivePushSubtitle,
  deriveWorkIdentity,
  runOutcomeLine,
  runWhatLine,
  runWhyLine,
  type PushSubtitleRunRow,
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
  });
});

describe("deriveWorkIdentity and runWhyLine", () => {
  const baseRow = (overrides: Partial<RunPhraseRow> = {}): RunPhraseRow => ({
    purpose: "mail_import",
    trigger: "discovery",
    cause: "source_discovered",
    status: "running",
    input: null,
    progress: null,
    actorUserId: "synthetic-member",
    actorName: "Robin Synthetic",
    vendorId: null,
    failureCode: null,
    dispatchError: null,
    ordersSeen: 0,
    imported: 0,
    updated: 0,
    skipped: 0,
    ...overrides,
  });

  it("tells dual-goal Run purposes apart by input and progress and maps upkeep runs to System upkeep", () => {
    expect(
      deriveWorkIdentity(
        baseRow({
          purpose: "mail_discovery",
          progress: { discoveryScope: { kind: "mailbox", mode: "new_mail" } },
        }),
      ),
    ).toMatchObject({
      goalId: "read_new_mail",
      goalLabel: "Read new mail",
    });

    expect(
      deriveWorkIdentity(
        baseRow({
          purpose: "mail_discovery",
          progress: { discoveryScope: { kind: "mailbox", mode: "broad" } },
        }),
      ),
    ).toMatchObject({
      goalId: "find_old_order_email",
      goalLabel: "Find old order email",
    });

    expect(
      deriveWorkIdentity(
        baseRow({
          purpose: "shop_sync",
          input: {
            kind: "shop_sync",
            mode: "tracking",
            from: "2026-01-01",
            to: "2026-01-02",
          },
        }),
      ),
    ).toMatchObject({
      goalId: "parcels",
      goalLabel: "Parcels",
    });

    expect(
      deriveWorkIdentity(
        baseRow({
          purpose: "shop_sync",
          input: {
            kind: "shop_sync",
            mode: "incremental",
            from: "2026-01-01",
            to: "2026-01-02",
          },
        }),
      ),
    ).toMatchObject({
      goalId: "shop_order_history",
      goalLabel: "Shop order history",
    });

    expect(
      deriveWorkIdentity(
        baseRow({
          purpose: "purchase_repair",
          input: { kind: "included_product_research", targetKind: "product" },
        }),
      ),
    ).toMatchObject({
      goalId: "research_products",
      goalLabel: "Research products",
    });

    expect(
      deriveWorkIdentity(
        baseRow({
          purpose: "purchase_repair",
          input: { kind: "purchase_repair", targetKind: "purchase" },
        }),
      ),
    ).toMatchObject({
      goalId: "itemize_purchases",
      goalLabel: "Itemize purchases",
    });

    expect(
      deriveWorkIdentity(baseRow({ purpose: "maintenance" })),
    ).toMatchObject({
      goalId: "system_upkeep",
      goalLabel: "System upkeep",
    });
  });

  it("derives mail_import reasons from selection and never assumes new mail or re-check when absent", () => {
    const mailInput = (extra: Record<string, unknown> = {}) => ({
      kind: "mail_research",
      sources: [{ orderMailId: crypto.randomUUID(), checksum: "a".repeat(64) }],
      ...extra,
    });

    expect(
      runWhyLine(
        baseRow({ input: mailInput({ selection: "new_mail" }) }),
        fromPartial<RunPhraseContext>({}),
      )?.title,
    ).toBe("Checked in new mail");

    expect(
      runWhyLine(
        baseRow({ input: mailInput({ selection: "confirmed_sender" }) }),
        fromPartial<RunPhraseContext>({}),
      )?.title,
    ).toBe("Matched a confirmed sender");

    expect(
      runWhyLine(
        baseRow({ input: mailInput({ selection: "recheck" }) }),
        fromPartial<RunPhraseContext>({}),
      )?.title,
    ).toBe("Re-checked after new evidence");

    expect(
      runWhyLine(
        baseRow({ input: mailInput({ selection: "backlog" }) }),
        fromPartial<RunPhraseContext>({}),
      )?.title,
    ).toBe("Queued from retained mail");

    // Older Run with evidenceRevision but no selection stays neutral.
    const olderReason = runWhyLine(
      baseRow({ input: mailInput({ evidenceRevision: "b".repeat(64) }) }),
      fromPartial<RunPhraseContext>({}),
    )?.title;
    expect(olderReason).toBe("From retained mail");
    expect(olderReason).not.toContain("new mail");
    expect(olderReason).not.toContain("Re-checked");

    // Unknown selection stays neutral.
    expect(
      runWhyLine(
        baseRow({ input: mailInput({ selection: "unexpected_mode" }) }),
        fromPartial<RunPhraseContext>({}),
      )?.title,
    ).toBe("From retained mail");

    // Product capture retry keeps cause "scheduled" and reads predecessor link.
    expect(
      deriveWorkIdentity(
        baseRow({
          purpose: "product_enrichment",
          trigger: "scheduled",
          cause: "scheduled",
        }),
        {
          predecessor: {
            entity: "run",
            code: "RUN-SYN01",
            label: "product_enrichment",
          },
        },
      ),
    ).toMatchObject({
      goalId: "research_products",
      reason: "Retry of RUN-SYN01",
    });
  });
});

describe("derivePushSubtitle", () => {
  const pushRow = (
    id: string,
    overrides: Partial<PushSubtitleRunRow> = {},
  ): PushSubtitleRunRow => ({
    id,
    purpose: "mail_import",
    trigger: "discovery",
    cause: "source_discovered",
    input: null,
    progress: null,
    vendorId: null,
    parentRunId: null,
    predecessorRunId: null,
    ...overrides,
  });

  const mailInput = (extra: Record<string, unknown> = {}) => ({
    kind: "mail_research",
    sources: [{ orderMailId: crypto.randomUUID(), checksum: "c".repeat(64) }],
    ...extra,
  });

  it("derives honest, age-free subtitles across selection, lineage, mixed and missing evidence", () => {
    const newMail = pushRow("r-new", {
      input: mailInput({ selection: "new_mail" }),
    });
    const recheck = pushRow("r-recheck", {
      input: mailInput({ selection: "recheck" }),
    });
    const sender = pushRow("r-sender", {
      input: mailInput({ selection: "confirmed_sender" }),
    });
    const backlog = pushRow("r-backlog", {
      input: mailInput({ selection: "backlog" }),
    });
    const legacyRev = pushRow("r-legacy", {
      input: mailInput({ evidenceRevision: "d".repeat(64) }),
    });
    const shop = pushRow("r-shop", {
      purpose: "shop_sync",
      trigger: "scheduled",
      cause: "scheduled",
      input: {
        kind: "shop_sync",
        mode: "incremental",
        from: "2026-01-01",
        to: "2026-01-02",
      },
    });
    const retryOfRecheck = pushRow("r-retry", {
      input: mailInput(),
      predecessorRunId: "r-recheck",
    });
    const discoveryBroad = pushRow("d-broad", {
      purpose: "mail_discovery",
      trigger: "scheduled",
      progress: { discoveryScope: { kind: "mailbox", mode: "broad" } },
    });
    const childOfBroad = pushRow("r-broad-child", {
      input: mailInput(),
      parentRunId: "d-broad",
    });
    const conflictingRetry = pushRow("r-conflict", {
      input: mailInput(),
      predecessorRunId: "r-conflict-mid",
    });
    const conflictingMid = pushRow("r-conflict-mid", {
      input: mailInput({ selection: "new_mail" }),
      predecessorRunId: "r-recheck",
    });

    const rows = [
      newMail,
      recheck,
      sender,
      backlog,
      legacyRev,
      shop,
      retryOfRecheck,
      discoveryBroad,
      childOfBroad,
      conflictingRetry,
      conflictingMid,
    ];

    expect(derivePushSubtitle(["r-new"], rows)).toBe("From a new-mail check");
    expect(derivePushSubtitle(["r-recheck"], rows)).toBe(
      "From a mail re-check",
    );
    expect(derivePushSubtitle(["r-sender"], rows)).toBe(
      "From a confirmed sender",
    );
    expect(derivePushSubtitle(["r-backlog"], rows)).toBe("From retained mail");
    // Older Run with evidenceRevision only stays neutral.
    expect(derivePushSubtitle(["r-legacy"], rows)).toBe("From order email");
    expect(derivePushSubtitle(["r-shop"], rows)).toBe(
      "From Shop order history",
    );
    // Predecessor edge inherits selection; conflicting predecessors stay neutral.
    expect(derivePushSubtitle(["r-retry"], rows)).toBe("From a mail re-check");
    expect(derivePushSubtitle(["r-conflict"], rows)).toBe("From order email");
    // Parent discovery edge uses non-age wording.
    expect(derivePushSubtitle(["r-broad-child"], rows)).toBe(
      "From a mail search",
    );

    // Mixed reasons sharing one goal name the shared goal.
    expect(derivePushSubtitle(["r-new", "r-recheck"], rows)).toBe(
      "Import order email",
    );
    // Mixed goals say "From several sources".
    expect(derivePushSubtitle(["r-shop", "r-recheck"], rows)).toBe(
      "From several sources",
    );

    // Missing evidence omits the subtitle rather than guessing.
    expect(derivePushSubtitle([], rows)).toBeUndefined();
    expect(derivePushSubtitle([null], rows)).toBeUndefined();
    expect(derivePushSubtitle(["r-shop", null], rows)).toBeUndefined();
    expect(derivePushSubtitle(["r-missing"], rows)).toBeUndefined();

    // No subtitle ever claims email age ("old").
    for (const sample of [
      derivePushSubtitle(["r-new"], rows),
      derivePushSubtitle(["r-recheck"], rows),
      derivePushSubtitle(["r-sender"], rows),
      derivePushSubtitle(["r-backlog"], rows),
      derivePushSubtitle(["r-legacy"], rows),
      derivePushSubtitle(["r-broad-child"], rows),
      derivePushSubtitle(["r-new", "r-recheck"], rows),
      derivePushSubtitle(["r-shop", "r-recheck"], rows),
    ]) {
      expect(sample).not.toMatch(/\bold\b/iu);
    }
  });
});
