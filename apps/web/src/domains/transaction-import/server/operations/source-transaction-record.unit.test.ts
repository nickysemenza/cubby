import { buildActorContext } from "@cubby/schemas/context";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { testUserId } from "@cubby/schemas/testing";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import * as statementHistory from "~/domains/transaction-import/server/repo/statement-history";
import * as triageFunnel from "~/server/ai/triage-funnel";
import { WorkDeferredError } from "~/server/errors/work-errors";
import { systemPrincipal } from "~/server/http/authenticate";

import { sourceTransactionRecordHandlers } from "./source-transaction-record.server";

describe("sourceTransactionRecord.apply AI triage fallback", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("loads cached AI triage answers with zero paid budget when funding stops", async () => {
    const cachedMap = new Map<string, unknown>([
      ["statement_kind:synthetic-subject", { kind: "purchase" }],
    ]);
    const judge = {
      statementKind: vi.fn(),
      p2pCounterparty: vi.fn(),
      duplicate: vi.fn(),
    };
    vi.spyOn(
      statementHistory,
      "planStatementHistoryAiPrompts",
    ).mockResolvedValue({
      kindSubjects: ["synthetic-subject"],
      p2pSubjects: [],
      duplicateSubjects: [],
    });
    const resolveSpy = vi
      .spyOn(triageFunnel, "resolveBankTriagePrompts")
      .mockRejectedValueOnce(
        new WorkDeferredError(
          "Synthetic funding refusal",
          new Date("2027-01-01T00:00:00Z"),
          "provider_capacity",
        ),
      )
      .mockResolvedValueOnce(cachedMap);
    const judgeSpy = vi
      .spyOn(triageFunnel, "createBankTriageJudge")
      .mockReturnValue(judge);
    const acceptSpy = vi
      .spyOn(statementHistory, "acceptStatementHistory")
      .mockResolvedValue({
        accepted: 1,
        attached: 0,
        alreadyBooked: 0,
        skipped: {},
        nextAfter: null,
      });

    const db = {} as Parameters<
      typeof statementHistory.acceptStatementHistory
    >[0];
    const actorContext = buildActorContext(testUserId("synthetic-user"), "web");
    const result = await sourceTransactionRecordHandlers.operations.apply({
      data: {
        history: {
          accounts: "all",
          preview: false,
        },
      },
      request: {
        principal: systemPrincipal({
          db,
          actorContext,
          auth: { userId: "synthetic-user", sessionId: "synthetic-session" },
          headers: new Headers(),
          currentParty: async () => ({
            id: parseEntityId(
              "ledgerParty",
              "00000000-0000-4000-8000-000000000001",
            ),
            shortcode: parseShortcodeFor("ledgerParty", "LPY-SYNT"),
          }),
        } as never),
        headers: new Headers(),
        signal: new AbortController().signal,
      },
    });

    expect(result).toMatchObject({ ok: true });
    expect(resolveSpy).toHaveBeenCalledTimes(2);
    expect(resolveSpy.mock.calls[1]?.[2]).toEqual({
      maxCostMicros: 0,
      spentCostMicros: { value: 0 },
    });
    expect(judgeSpy).toHaveBeenCalledWith(db, {
      preloaded: cachedMap,
    });
    expect(acceptSpy).toHaveBeenCalledWith(
      db,
      actorContext,
      { accounts: "all", preview: false },
      expect.objectContaining({
        bookAlways: true,
        aiTriage: {
          judge,
          budget: { maxCostMicros: 0, spentCostMicros: { value: 0 } },
        },
      }),
    );
  });
});
