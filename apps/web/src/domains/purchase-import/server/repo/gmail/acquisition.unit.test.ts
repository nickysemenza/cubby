import { ledgerPartyId } from "@cubby/schemas/identifiers";
import {
  mergeMailboxQueries,
  orderedMailSearches,
  scopedPositionKey,
  summarizeMailSearchProgress,
  type MailSearchPriority,
} from "@cubby/schemas/mailbox-research";
/** Plausible failures: gather-all blocks progress; scoped completion skips archives;
 * history advances before the last page; expired history silently authorizes a scan;
 * scans starve newly arriving mail; unrelated or unreadable mail is archived. */
import { describe, expect, it, vi } from "vite-plus/test";

import {
  creditScopedPage,
  frozenMailboxPage,
  initializeMailboxCoverage,
  listGmailPage,
  rebaseMailboxPage,
} from "./sync";
import { recentChargeSearchKeys, type UnallocatedCharge } from "./targets";
import { GmailApiError, type GmailProvider } from "./types";

const gmail = (overrides: Partial<GmailProvider> = {}): GmailProvider => ({
  getProfile: async () => ({ historyId: "100" }),
  listMessages: async () => ({ messages: [] }),
  getMessage: async (id) => ({ id }),
  listHistory: async () => ({ historyId: "110" }),
  getAttachment: async () => ({}),
  ...overrides,
});

describe("durable Gmail page acquisition", () => {
  it("does not enumerate retained history for new-mail discovery", async () => {
    const listMessages = vi.fn(async () => ({ messages: [{ id: "old" }] }));
    const listHistory = vi.fn(async () => ({ historyId: "110" }));
    const provider = gmail({ listMessages, listHistory });
    const coverage = await initializeMailboxCoverage(provider, [
      { key: "vendor", query: "forge" },
    ]);
    const page = await listGmailPage(provider, "google-subject", coverage);
    expect(listMessages).not.toHaveBeenCalled();
    expect(listHistory).toHaveBeenCalledOnce();
    expect(page.nextCoverage.broad).toEqual(coverage.broad);
    expect(page.nextCoverage.scoped).toEqual(coverage.scoped);
  });

  it("captures a baseline, reads one prioritized page, then catches new mail before continuing", async () => {
    const calls: string[] = [];
    const provider = gmail({
      getProfile: async () => {
        calls.push("baseline");
        return { historyId: "100" };
      },
      listMessages: async ({ query }) => {
        calls.push(query);
        return { messages: [{ id: "archived" }], nextPageToken: "page-two" };
      },
      listHistory: async ({ startHistoryId }) => {
        calls.push(`history:${startHistoryId}`);
        return {
          historyId: "110",
          history: [{ id: "109", messagesAdded: [{ message: { id: "new" } }] }],
        };
      },
    });
    const coverage = await initializeMailboxCoverage(provider, [
      { key: "vendor", query: "{forge from:platform.example}" },
    ]);
    const page = await listGmailPage(
      provider,
      "google-subject",
      coverage,
      "targeted",
    );
    expect(calls).toEqual([
      "baseline",
      "({forge from:platform.example}) -in:spam -in:trash -in:sent -in:drafts",
    ]);
    expect(page.messageIds).toEqual(["archived"]);
    expect(page.nextCoverage.broad).toEqual({
      pageToken: null,
      completed: false,
    });
    const recent = await listGmailPage(
      provider,
      "google-subject",
      page.nextCoverage,
      "new_mail",
    );
    expect(recent.messageIds).toEqual(["new"]);
    expect(recent.nextCoverage.scoped[0]?.pageToken).toBe("page-two");
    expect(recent.nextCoverage.history.historyId).toBe("110");
  });

  it("targeted search never falls through to whole-mailbox history", async () => {
    const listMessages = vi.fn(
      async (_request: Parameters<GmailProvider["listMessages"]>[0]) => ({
        messages: [],
      }),
    );
    const provider = gmail({ listMessages });
    const coverage = await initializeMailboxCoverage(provider, [
      { key: "charge", query: '"FORGE"' },
    ]);
    const scoped = await listGmailPage(
      provider,
      "google-subject",
      coverage,
      "targeted",
    );
    expect(scoped.nextCoverage.scoped[0]?.completed).toBe(true);
    const done = await listGmailPage(
      provider,
      "google-subject",
      scoped.nextCoverage,
      "targeted",
    );
    expect(done.messageIds).toEqual([]);
    expect(listMessages).toHaveBeenCalledOnce();
    // An unattended frozen page may finish after another pass completed its query.
    // Keep that newer receipt/cursor, without counting the old page a second time.
    const rebased = rebaseMailboxPage({
      page: scoped,
      coverage: scoped.nextCoverage,
      restoreScopedQuery: false,
    });
    expect(rebased).not.toBeNull();
    if (!rebased)
      throw new Error("Completed query must settle its retained page");
    expect(creditScopedPage(rebased, 1, new Date())).toEqual(
      scoped.nextCoverage,
    );
    const partial = {
      ...coverage,
      scoped: coverage.scoped.map((query) => ({
        ...query,
        pageToken: "intervening-partial-page",
        emailCount: 40,
      })),
    };
    const settled = rebaseMailboxPage({
      page: scoped,
      coverage: partial,
      restoreScopedQuery: false,
    });
    expect(settled).not.toBeNull();
    if (!settled)
      throw new Error(
        "Handled page must preserve an intervening partial cursor",
      );
    expect(settled).not.toHaveProperty("scopedKey");
    expect(creditScopedPage(settled, 1, new Date())).toEqual(partial);
    const pruned = { ...partial, scoped: [] };
    const settledPruned = rebaseMailboxPage({
      page: scoped,
      coverage: pruned,
      restoreScopedQuery: false,
    });
    expect(settledPruned).not.toBeNull();
    if (!settledPruned)
      throw new Error("Handled page must not restore a pruned search");
    expect(settledPruned).not.toHaveProperty("scopedKey");
    expect(creditScopedPage(settledPruned, 1, new Date())).toEqual(pruned);
    expect(
      rebaseMailboxPage({
        page: scoped,
        coverage: {
          ...coverage,
          scoped: coverage.scoped.map((query) => ({
            ...query,
            emailCount: 40,
          })),
        },
        restoreScopedQuery: false,
      }),
    ).toBeNull();
    expect(
      rebaseMailboxPage({
        page: scoped,
        coverage: scoped.nextCoverage,
        restoreScopedQuery: true,
      }),
    ).toBeNull();
  });

  it("checkpoints history page tokens without advancing its start until all history pages are processed", async () => {
    const listHistory = vi
      .fn<GmailProvider["listHistory"]>()
      .mockResolvedValueOnce({ historyId: "120", nextPageToken: "history-two" })
      .mockResolvedValueOnce({ historyId: "119" });
    const provider = gmail({ listHistory });
    const coverage = await initializeMailboxCoverage(provider, []);
    const page = await listGmailPage(
      provider,
      "google-subject",
      coverage,
      "new_mail",
    );
    expect(page.nextCoverage.history).toEqual({
      historyId: "100",
      pageToken: "history-two",
      targetHistoryId: "120",
    });
    const completed = await listGmailPage(
      provider,
      "google-subject",
      page.nextCoverage,
      "new_mail",
    );
    expect(listHistory.mock.calls[1]?.[0]).toEqual({
      startHistoryId: "100",
      maxResults: 25,
      pageToken: "history-two",
    });
    expect(completed.nextCoverage.history).toEqual({
      historyId: "120",
      pageToken: null,
      targetHistoryId: null,
    });
    const recovered = rebaseMailboxPage({
      page,
      coverage: completed.nextCoverage,
      restoreScopedQuery: false,
    });
    expect(recovered).not.toBeNull();
    if (!recovered)
      throw new Error("Completed history must settle its retained page");
    expect(creditScopedPage(recovered, 0, new Date())).toEqual(
      completed.nextCoverage,
    );
    // An opaque page token alone does not prove the whole frozen range completed.
    expect(
      rebaseMailboxPage({
        page,
        coverage: page.nextCoverage,
        restoreScopedQuery: false,
      }),
    ).toBeNull();
    expect(
      rebaseMailboxPage({
        page,
        coverage: completed.nextCoverage,
        restoreScopedQuery: true,
      }),
    ).toBeNull();
  });

  it("an expired history cursor preserves scoped positions and requires separately authorized enumeration", async () => {
    const listMessages = vi.fn(async () => ({
      messages: [{ id: "archived" }],
    }));
    const getProfile = vi.fn(async () => ({ historyId: "200" }));
    const provider = gmail({
      listMessages,
      getProfile,
      listHistory: async () => {
        throw new GmailApiError({ status: 404, message: "expired" });
      },
    });
    const coverage = await initializeMailboxCoverage(provider, [
      { key: "vendor", query: "forge" },
    ]);
    coverage.scoped[0]!.pageToken = "scoped-page";
    coverage.broad = { pageToken: "old-page", completed: true };
    const checkpoint = structuredClone(coverage);
    await expect(
      listGmailPage(provider, "google-subject", coverage),
    ).rejects.toThrow("expired");
    expect(listMessages).not.toHaveBeenCalled();
    expect(getProfile).toHaveBeenCalledOnce();
    expect(coverage).toEqual(checkpoint);

    const scan = await listGmailPage(
      provider,
      "google-subject",
      coverage,
      "targeted",
    );
    expect(scan.messageIds).toEqual(["archived"]);
    expect(listMessages).toHaveBeenCalledWith({
      query: "(forge) -in:spam -in:trash -in:sent -in:drafts",
      maxResults: 25,
      pageToken: "scoped-page",
    });
    expect(scan.nextCoverage.broad).toEqual(checkpoint.broad);
    expect(scan.nextCoverage.history).toEqual(checkpoint.history);
  });
  it("promotes only current member charge leads without restarting or widening searches", async () => {
    const owner = ledgerPartyId.parse("11111111-2222-4333-8444-555555555555");
    const charge: UnallocatedCharge = {
      ledgerPartyId: owner,
      kind: "purchase",
      status: "posted",
      merchant: "Shop",
      rawDescription: null,
      transactionDate: "2026-06-02",
      postedDate: null,
      amount: 1200n,
    };
    const recent = recentChargeSearchKeys(
      [
        charge,
        {
          ...charge,
          merchant: " Shop ",
          transactionDate: "2026-06-29",
          status: "pending",
        },
        {
          ...charge,
          merchant: "Other",
          transactionDate: null,
          postedDate: "2026-06-11",
        },
        { ...charge, merchant: "Void", status: "void" },
        { ...charge, merchant: "Old", transactionDate: "2026-05-31" },
        { ...charge, merchant: "Refund", kind: "refund" },
        { ...charge, merchant: "Future", transactionDate: "2026-07-01" },
        {
          ...charge,
          merchant: "Elsewhere",
          ledgerPartyId: ledgerPartyId.parse(
            "22222222-2222-4333-8444-555555555555",
          ),
        },
      ],
      owner,
      "2026-06-30",
    );
    expect(recent).toEqual(["merchant:shop", "merchant:other"]);
    const targets = [
      "vendor:one",
      "merchant:other",
      "vendor:partial",
      "merchant:shop",
    ].map((key) => ({ key, query: key.slice(key.indexOf(":") + 1) }));
    const cursor = await initializeMailboxCoverage(gmail(), targets);
    cursor.scoped[1]!.completed = true;
    cursor.scoped[2]!.pageToken = "resume";
    const pending = orderedMailSearches(cursor, targets, recent)
      .filter((x) => x.state !== "done")
      .map((x) => x.query);
    expect(pending).toEqual([targets[2], targets[3], targets[0]]);
    const promoted = {
      ...cursor,
      scoped: orderedMailSearches(cursor, cursor.scoped, recent).map(
        (r) => r.query,
      ),
    };
    expect(
      orderedMailSearches(promoted, targets, [])
        .filter((r) => r.state !== "done")
        .map((r) => r.query),
    ).toEqual([targets[2], targets[0], targets[3]]);
    expect(summarizeMailSearchProgress(cursor, targets, recent)).toMatchObject({
      inProgress: targets[2],
      nextPending: [targets[3], targets[0]],
      charges: { completed: 1, total: 2 },
    });
    expect(mergeMailboxQueries(cursor, [targets[3]!], "selection")).toEqual(
      cursor,
    );
    expect(
      orderedMailSearches(cursor, targets.slice(0, 1), recent).map(
        (x) => x.query,
      ),
    ).toEqual([targets[0]]);
  });

  it("forecasts the same eligible Gmail searches while preserving continuations and snoozed positions", async () => {
    const target = (key: string) => ({
      key: `merchant:${key}`,
      query: `"${key}"`,
    });
    const continuing = target("continuing");
    const snoozed = target("snoozed");
    const ordinary = target("ordinary");
    const boosted = target("boosted");
    const targets = [continuing, snoozed, ordinary, boosted];
    const cursor = await initializeMailboxCoverage(gmail(), targets);
    cursor.scoped[0]!.pageToken = "next-page";
    const priorities: MailSearchPriority = new Map<
      string,
      { snoozed: true } | { score: number }
    >([
      [scopedPositionKey(continuing.key, continuing.query), { snoozed: true }],
      [scopedPositionKey(snoozed.key, snoozed.query), { snoozed: true }],
      [scopedPositionKey(boosted.key, boosted.query), { score: 240 }],
    ]);
    const pending = orderedMailSearches(cursor, targets, [], priorities)
      .filter(({ state, snoozed }) => state !== "done" && !snoozed)
      .map(({ query }) => query);
    expect(pending).toEqual([continuing, boosted, ordinary]);
    expect(
      summarizeMailSearchProgress(cursor, targets, [], priorities),
    ).toMatchObject({
      charges: { completed: 0, total: 4 },
      inProgress: continuing,
      nextPending: [boosted, ordinary],
    });
    expect(mergeMailboxQueries(cursor, targets)).toEqual(cursor);
    expect(
      orderedMailSearches(cursor, targets, [], priorities).at(-1)?.query,
    ).toEqual(snoozed);
  });

  it("adds new scoped objectives while preserving broad and existing scoped checkpoints", async () => {
    const coverage = await initializeMailboxCoverage(gmail(), [
      { key: "vendor", query: "forge" },
    ]);
    coverage.scoped[0]!.pageToken = "scoped-two";
    coverage.broad.pageToken = "broad-five";
    const updated = mergeMailboxQueries(coverage, [
      { key: "vendor", query: "forge" },
      { key: "charge", query: "platform" },
    ]);
    expect(updated.broad.pageToken).toBe("broad-five");
    expect(updated.scoped).toEqual([
      {
        key: "vendor",
        query: "forge",
        pageToken: "scoped-two",
        completed: false,
        messageCount: 0,
      },
      {
        key: "charge",
        query: "platform",
        pageToken: null,
        completed: false,
        messageCount: 0,
      },
    ]);
  });

  it("drops unfinished queries that are no longer targets and keeps completed ones", async () => {
    const coverage = await initializeMailboxCoverage(gmail(), [
      { key: "charge:retired", query: '"SHOP"' },
      { key: "charge:finished", query: '"OTHER"' },
    ]);
    coverage.scoped[0]!.pageToken = "stale-page";
    coverage.scoped[1]!.completed = true;
    const updated = mergeMailboxQueries(coverage, [
      { key: "merchant:shop", query: '"SHOP"' },
    ]);
    expect(updated.scoped.map((query) => query.key)).toEqual([
      "charge:finished",
      "merchant:shop",
    ]);
  });

  // Two copies of a ~2,500-query roster made a frozen page ~850 KB, parsed by
  // every step, and the background Worker ran out of memory.
  it("freezes only the coverage a page advances and checkpoints exactly as the full page", async () => {
    const provider = gmail({
      listMessages: vi.fn(async () => ({
        messages: [{ id: "synthetic-message" }],
        nextPageToken: "synthetic-next",
      })),
    });
    const coverage = await initializeMailboxCoverage(
      provider,
      Array.from({ length: 50 }, (_, index) => ({
        key: `merchant:synthetic-${index}`,
        query: `"SYNTHETIC ${index}"`,
      })),
    );
    const page = await listGmailPage(
      provider,
      "google-subject",
      coverage,
      "targeted",
      ["merchant:synthetic-7"],
    );
    const frozen = frozenMailboxPage(page, true);
    expect(frozen.startCoverage.scoped.map((query) => query.key)).toEqual([
      "merchant:synthetic-7",
    ]);
    expect(frozen.nextCoverage.scoped).toHaveLength(1);
    expect(frozen.more).toBe(true);
    // Another pass advanced a different query meanwhile.
    const cursor = {
      ...coverage,
      scoped: coverage.scoped.map((query) =>
        query.key === "merchant:synthetic-3"
          ? { ...query, pageToken: "intervening" }
          : query,
      ),
    };
    const checkpoint = (from: typeof page) => {
      const rebased = rebaseMailboxPage({
        page: from,
        coverage: cursor,
        restoreScopedQuery: false,
      });
      if (!rebased) throw new Error("Expected the page to rebase");
      return creditScopedPage(rebased, 1, new Date(0));
    };
    expect(checkpoint(frozen)).toEqual(checkpoint(page));
  });
});
