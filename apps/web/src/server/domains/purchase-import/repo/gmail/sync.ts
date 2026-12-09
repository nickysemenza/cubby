import {
  mailboxCoverage,
  type MailboxCoverage,
  type MailboxPage,
  type MailboxScopedQuery,
} from "@cubby/schemas/mailbox-research";

import { normalizeHistoryPage } from "~/server/domains/purchase-import/repo/gmail/normalize";
import type { GmailProvider } from "~/server/domains/purchase-import/repo/gmail/types";
import {
  eligibleMailSearchQuery,
  hasExcludedGmailLabel,
} from "~/server/domains/purchase-import/repo/gmail/vendor-mail-scope";

export const GMAIL_PAGE_SIZE = 25;

/** The later of two Gmail history ids; a cursor never moves backwards. */
export const maxHistoryId = (
  current: string | null,
  candidate: string | undefined,
): string | null => {
  if (!candidate) return current;
  if (!current) return candidate;
  try {
    return BigInt(candidate) > BigInt(current) ? candidate : current;
  } catch {
    return candidate > current ? candidate : current;
  }
};

/** Persist this baseline before calling listGmailPage, including first connection. */
export async function initializeMailboxCoverage(
  provider: GmailProvider,
  scopedQueries: readonly MailboxScopedQuery[],
): Promise<MailboxCoverage> {
  const profile = await provider.getProfile();
  return mailboxCoverage.parse({
    version: 1,
    baselineHistoryId: profile.historyId,
    broad: { pageToken: null, completed: false },
    scoped: [
      ...new Map(
        scopedQueries.map((query) => [
          query.key,
          { ...query, pageToken: null, completed: false, messageCount: 0 },
        ]),
      ).values(),
    ],
    history: {
      historyId: profile.historyId,
      pageToken: null,
      targetHistoryId: null,
    },
  });
}

/**
 * The coverage to commit for a processed page: a targeted page adds the
 * Emails it retained to its search and stamps the search's finish time.
 * Deterministic but for `now`, so a replayed page commits the same counts.
 */
export function creditScopedPage(
  page: Pick<MailboxPage, "nextCoverage" | "scopedKey"> &
    Partial<Pick<MailboxPage, "messageIds">>,
  retained: number,
  now: Date,
  runId?: MailboxCoverage["scoped"][number]["runId"],
): MailboxCoverage {
  const next = mailboxCoverage.parse(page.nextCoverage);
  const position = next.scoped.find((query) => query.key === page.scopedKey);
  if (!position) return next;
  if (runId) position.runId = runId;
  position.emailCount = (position.emailCount ?? 0) + retained;
  if (position.messageCount !== undefined && page.messageIds)
    position.messageCount += page.messageIds.length;
  if (position.completed) position.completedAt = now.toISOString();
  // Re-parse so key order matches a stored read; the checkpoint compares JSON.
  return mailboxCoverage.parse(next);
}

/**
 * The page as frozen in `Run.progress`. Its coverage keeps only what the page
 * advances (its own scoped query and the history lane), never
 * the mailbox's whole query roster: two roster copies made a frozen page
 * ~850 KB, read and parsed by every step of the page, and the background
 * Worker ran out of memory. `rebaseMailboxPage` reads nothing else, and the
 * checkpoint rebases onto the cursor's full coverage.
 */
export function frozenMailboxPage(
  page: MailboxPage,
  more: boolean,
): MailboxPage {
  const slice = (coverage: MailboxCoverage): MailboxCoverage => ({
    ...coverage,
    scoped: coverage.scoped.filter((query) => query.key === page.scopedKey),
  });
  return {
    ...page,
    startCoverage: slice(page.startCoverage),
    nextCoverage: slice(page.nextCoverage),
    more,
  };
}

/** Preserve intervening lanes while refusing to rewind this page's own position. */
export function rebaseMailboxPage({
  page,
  coverage,
  restoreScopedQuery,
}: {
  page: MailboxPage;
  coverage: MailboxCoverage;
  restoreScopedQuery: boolean;
}): MailboxPage | null {
  if (coverage.baselineHistoryId !== page.startCoverage.baselineHistoryId)
    return null;
  const next = mailboxCoverage.parse(coverage);
  if (page.broad) {
    if (next.broad.completed)
      return { ...page, startCoverage: coverage, nextCoverage: coverage };
    if (next.broad.pageToken !== page.startCoverage.broad.pageToken)
      return null;
    next.broad = page.nextCoverage.broad;
  } else if (page.scopedKey) {
    const before = page.startCoverage.scoped.find(
      (query) => query.key === page.scopedKey,
    );
    const after = page.nextCoverage.scoped.find(
      (query) => query.key === page.scopedKey,
    );
    const current = next.scoped.find((query) => query.key === page.scopedKey);
    if (
      !restoreScopedQuery &&
      before &&
      after &&
      after.query === before.query &&
      (!current ||
        (before.query === current.query &&
          (current.completed || current.pageToken !== before.pageToken)))
    ) {
      // Every frozen message was handled before rebasing. Preserve the shared
      // position without restoring a pruned search or crediting this page twice.
      const { scopedKey: _settledKey, ...settled } = page;
      return { ...settled, startCoverage: coverage, nextCoverage: coverage };
    }
    if (
      !before ||
      !after ||
      (current
        ? JSON.stringify(current) !== JSON.stringify(before)
        : !restoreScopedQuery)
    )
      return null;
    // A later unattended pass may prune a stopped control's query. Only its
    // explicit frozen scope may restore it; other query progress stays current.
    next.scoped = current
      ? next.scoped.map((query) =>
          query.key === page.scopedKey ? after : query,
        )
      : [...next.scoped, after];
  } else {
    if (
      JSON.stringify(next.history) !==
      JSON.stringify(page.startCoverage.history)
    ) {
      const frozenThrough =
        page.nextCoverage.history.targetHistoryId ??
        page.nextCoverage.history.historyId;
      // A completed history cursor covers every event through this numeric ID.
      // An opaque in-flight page token alone cannot prove the retained range settled.
      if (
        !restoreScopedQuery &&
        [next.history.historyId, frozenThrough].every((id) =>
          /^\d+$/.test(id),
        ) &&
        BigInt(next.history.historyId) >= BigInt(frozenThrough)
      )
        return { ...page, startCoverage: coverage, nextCoverage: coverage };
      return null;
    }
    next.history = page.nextCoverage.history;
  }
  return { ...page, startCoverage: coverage, nextCoverage: next };
}

/** One provider page. The caller durably commits nextCoverage after processing it. */
export async function listGmailPage(
  provider: GmailProvider,
  mailboxId: string,
  startCoverage: MailboxCoverage,
  discovery: "new_mail" | "targeted" | "broad" = "new_mail",
  scopedKeys?: readonly string[],
): Promise<MailboxPage> {
  if (!mailboxId.trim() || mailboxId === "me")
    throw new Error("A stable Google account id is required");
  const nextCoverage = mailboxCoverage.parse(startCoverage);
  if (discovery !== "new_mail") {
    const scoped =
      discovery === "targeted"
        ? nextCoverage.scoped.find(
            (query) =>
              !query.completed &&
              (!scopedKeys || scopedKeys.includes(query.key)),
          )
        : undefined;
    const position = discovery === "broad" ? nextCoverage.broad : scoped;
    if (!position || position.completed)
      return { messageIds: [], events: [], startCoverage, nextCoverage };
    const request: Parameters<GmailProvider["listMessages"]>[0] = {
      query: eligibleMailSearchQuery(scoped?.query ?? ""),
      maxResults: scoped ? GMAIL_PAGE_SIZE : 100,
    };
    if (position.pageToken) request.pageToken = position.pageToken;
    const page = await provider.listMessages(request);
    position.pageToken = page.nextPageToken ?? null;
    position.completed = !page.nextPageToken;
    const messageIds = [
      ...new Set(
        (page.messages ?? []).map((message) => message.id).filter(Boolean),
      ),
    ];
    return {
      messageIds,
      events: [],
      startCoverage,
      nextCoverage,
      ...(scoped
        ? { scopedKey: scoped.key }
        : {
            broad: true,
            broadListing: {
              listed: messageIds.length,
              estimate: page.resultSizeEstimate,
            },
          }),
    };
  }
  const position = nextCoverage.history;
  const request: Parameters<GmailProvider["listHistory"]>[0] = {
    startHistoryId: position.historyId,
    maxResults: GMAIL_PAGE_SIZE,
  };
  if (position.pageToken) request.pageToken = position.pageToken;
  const page = await provider.listHistory(request);
  position.targetHistoryId = maxHistoryId(
    position.targetHistoryId ?? position.historyId,
    page.historyId,
  );
  position.pageToken = page.nextPageToken ?? null;
  if (!position.pageToken) {
    position.historyId = position.targetHistoryId ?? position.historyId;
    position.targetHistoryId = null;
  }
  const events = normalizeHistoryPage(mailboxId, page).map((event) => ({
    ...event,
    labelIds: [...event.labelIds],
  }));
  // Skip newly added messages already carrying SENT/DRAFT/SPAM/TRASH so outbound
  // sent mail and drafts are never fetched. Keep labels_added events so existing
  // messages moved to Trash/Spam still get marked excluded.
  const fetchableEvents = events.filter(
    (event) =>
      event.kind !== "message_deleted" &&
      !(
        event.kind === "message_added" && hasExcludedGmailLabel(event.labelIds)
      ),
  );
  return {
    messageIds: [...new Set(fetchableEvents.map((event) => event.messageId))],
    events,
    startCoverage,
    nextCoverage,
  };
}
