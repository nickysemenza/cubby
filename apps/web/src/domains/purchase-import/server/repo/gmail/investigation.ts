import { plainDate } from "@cubby/schemas/base-entity";
import type { investigationAnchor } from "@cubby/schemas/browser-repair";
import type { LedgerPartyId, UserId } from "@cubby/schemas/identifiers";
import type { investigationReceiptQuery } from "@cubby/schemas/purchase-agent-services";
import { normalizeOrderKey } from "@cubby/schemas/purchase-order-identity";
import { shipmentTrackingComparisonKey } from "@cubby/schemas/shipment-fields";
import { and, asc, eq, isNotNull } from "drizzle-orm";
import type { z } from "zod";

import {
  mailHasFinancialReversal,
  mailLifecycleEvent,
} from "~/domains/purchase-import/server/policy/mail-lifecycle";
import {
  isMailIdentifier,
  printsOrderNumber,
} from "~/domains/purchase-import/server/policy/mail-order-proof";
import { normalizeMailAddress } from "~/domains/purchase-import/server/policy/mail-owner";
import {
  readMailImportSettings,
  receiptLookupConnections,
  supportsReceiptLookup,
} from "~/domains/purchase-import/server/repo/mail-import-settings";
import { extractMailKeys } from "~/domains/purchase-import/server/repo/mail-rule-evidence";
import { senderAuthentication } from "~/domains/retailer-capture/server/policy/mail-authentication";
import { printedAmountRowLabel } from "~/domains/retailer-capture/server/policy/printed-order";
import { trackingNumbersInUrl } from "~/domains/shipment/server/repo/tracking-portals";
import { normalizeEvidenceText } from "~/lib/evidence-text";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import { distinctSenderDomain, senderAddress } from "~/lib/vendor/domains";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  repositoryActiveSavepointOwner,
  repositoryOnSavepointRelease,
  repositoryQueries as getDb,
  repositorySavepointParent,
} from "~/server/db/repository-access.boundary";
import { ledgerParty } from "~/server/db/retained-tables";
import { createAppError } from "~/server/errors/app-error";

import { printedTrackingNumbers } from "./carrier-email-parsers";
import { originalChecksum } from "./checksum";
import { normalizeMessage } from "./normalize";
import { gmailProviderForUser } from "./provider";
import { mailReadContent } from "./read-content";
import { redactShopifyOrderLinks } from "./shopify-order-links";
import { GmailApiError, type GmailProvider } from "./types";
import {
  eligibleMailSearchQuery,
  hasExcludedGmailLabel,
  mailSearchDateRange,
} from "./vendor-mail-scope";

type ExactAnchor = (
  | { kind: "tracking"; value: string }
  | { kind: "order"; value: string; senderDomains?: readonly string[] }
) & { ownOnly?: true };

/** Server-derived from the bound target or verified through a previous exact hit. */
export type InvestigationGmailAnchor =
  | ExactAnchor
  | z.output<typeof investigationReceiptQuery>
  | { kind: "merchant"; value: string; date: string };

export type InvestigationGmailContext = {
  db: Database;
  userId: UserId;
  connect?: typeof gmailProviderForUser;
};
type ReceiptScope = {
  senderDomain: string | null | undefined;
  sellerNames: readonly string[];
  items: readonly string[];
  anchors: readonly z.output<typeof investigationAnchor>[];
};
type Connection = Awaited<ReturnType<typeof receiptLookupConnections>>[number];

export type InvestigationGmailOriginal = {
  mailboxId: string;
  messageId: string;
  connectionId: string;
  anchor: InvestigationGmailAnchor;
  checksum: string;
};

type GmailPreview = {
  sender: string | null;
  subject: string | null;
  receivedAt: string | null;
  text: string | null;
};

/** Keep server-side within the initiating investigation. Expose only a run-local reference and preview. */
export type InvestigationGmailCandidate = InvestigationGmailOriginal &
  GmailPreview & {
    reversal: boolean;
    senderDomain: string | null;
    claimedSender: string | null;
    reversalOrderKeys?: readonly string[];
  };

const MAX_MAILBOXES = 4;
const MAX_MESSAGES = 8;
const PREVIEW_CHARS = 1800;

export function investigationOriginalUnavailable() {
  return createAppError(
    "MAIL_REQUEST_REFUSED",
    "The selected Gmail original is unavailable for this investigation.",
  );
}

function orderDomains(anchor: InvestigationGmailAnchor) {
  if (anchor.kind !== "order") return [];
  return [...new Set(anchor.senderDomains ?? [])]
    .filter(
      (domain) =>
        /^[a-z0-9]+(?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/u.test(domain) &&
        distinctSenderDomain(domain) === domain,
    )
    .slice(0, 5);
}

function searchQuery(anchor: InvestigationGmailAnchor, shared: boolean) {
  if (anchor.kind === "receipt")
    return eligibleMailSearchQuery(
      mailSearchDateRange(
        anchor.terms.map((term) => `"${term}"`).join(" "),
        anchor,
      ),
    );
  if (shared && anchor.kind !== "merchant" && anchor.ownOnly) return null;
  if (anchor.kind === "merchant") {
    if (
      shared ||
      !/^[\p{L}\p{N}][\p{L}\p{N} .&'’-]{2,79}$/u.test(anchor.value) ||
      !plainDate.safeParse(anchor.date).success
    )
      return null;
    return eligibleMailSearchQuery(
      mailSearchDateRange(`"${anchor.value}"`, {
        from: shiftPlainDate(anchor.date, -2),
        to: shiftPlainDate(anchor.date, 2),
      }),
    );
  }
  const value =
    anchor.kind === "order" ? normalizeOrderKey(anchor.value) : anchor.value;
  if (
    anchor.kind === "tracking"
      ? !/^[A-Z0-9][A-Z0-9 -]{8,47}$/iu.test(value) ||
        !/\d/u.test(value) ||
        shipmentTrackingComparisonKey(value).length < 9
      : !isMailIdentifier(value)
  )
    return null;
  const domains = shared && anchor.kind === "order" ? orderDomains(anchor) : [];
  if (shared && anchor.kind === "order" && !domains.length) return null;
  const scope = domains.length
    ? ` {${domains.map((domain) => `from:${domain}`).join(" ")}}`
    : "";
  return eligibleMailSearchQuery(`"${value}"${scope}`);
}

type MailboxReference = Pick<
  InvestigationGmailOriginal,
  "mailboxId" | "connectionId" | "anchor"
>;

/**
 * How a lookup locks the live members. `share` coexists with Gmail publication,
 * which holds the mailbox owner `FOR SHARE` while it waits for a captured Run.
 * `no key update` is only for a caller that admits a Mail import in the same
 * transaction: admission needs that strength, and must not upgrade to it after
 * `AppSettings` is locked.
 */
export type InvestigationPartyLockMode = "share" | "no key update";

type HeldInvestigationParties = {
  parties: ReadonlyMap<LedgerPartyId, string>;
  mode: InvestigationPartyLockMode;
};

/**
 * Live member parties already locked in this transaction or an enclosing
 * transaction (across nested savepoints), and how strongly. Re-querying under
 * `READ COMMITTED` after `AppSettings` is locked could try to lock a newly
 * added member out of order. Keyed by the savepoint that owns the locks, so a
 * rollback drops the entry with them.
 */
const heldInvestigationParties = new WeakMap<
  object,
  HeldInvestigationParties
>();

/** The strongest entry held by the open savepoint or any that encloses it. */
function heldPartiesFor(db: Database): HeldInvestigationParties | undefined {
  let strongest: HeldInvestigationParties | undefined;
  let owner = repositoryActiveSavepointOwner(db);
  while (owner) {
    const held = heldInvestigationParties.get(owner);
    if (held?.mode === "no key update") return held;
    strongest ??= held;
    owner = repositorySavepointParent(owner);
  }
  return strongest;
}

function recordHeldInvestigationParties(
  owner: object,
  held: HeldInvestigationParties,
): void {
  const existing = heldInvestigationParties.get(owner);
  heldInvestigationParties.set(
    owner,
    existing
      ? {
          parties: new Map([...existing.parties, ...held.parties]),
          mode:
            existing.mode === "no key update" || held.mode === "no key update"
              ? "no key update"
              : "share",
        }
      : held,
  );
  if (!existing) {
    repositoryOnSavepointRelease(owner, (parentOwner) => {
      const current = heldInvestigationParties.get(owner);
      if (current) recordHeldInvestigationParties(parentOwner, current);
    });
  }
}

/**
 * Lock every live household member in one ascending id-ordered statement before
 * locking `AppSettings`, matching the global `LedgerParty (ASC id) ->
 * AppSettings` lock order used by Email admission.
 */
async function lockInvestigationParties(
  { db, userId }: InvestigationGmailContext,
  mode: InvestigationPartyLockMode,
): Promise<ReadonlySet<LedgerPartyId> | null> {
  const client = getDb(db);
  const held = heldPartiesFor(db);
  if (held?.mode === "share" && mode === "no key update")
    throw new Error(
      "Cannot upgrade held investigation party locks from share to no key update in the same transaction",
    );
  let parties = held?.parties;
  if (!parties) {
    // Read before the query: the savepoint open now owns the locks it takes.
    const owner = repositoryActiveSavepointOwner(db);
    const rows = await client
      .select({ id: ledgerParty.id, userId: ledgerParty.userId })
      .from(ledgerParty)
      .where(
        and(
          eq(ledgerParty.kind, "member"),
          isNotNull(ledgerParty.userId),
          notDeleted(ledgerParty),
        ),
      )
      .orderBy(asc(ledgerParty.id))
      .for(mode);
    parties = new Map(
      rows.flatMap((party) =>
        party.userId ? [[party.id, party.userId] as const] : [],
      ),
    );
    if (owner && parties.size > 0)
      recordHeldInvestigationParties(owner, { parties, mode });
  }
  return [...parties.values()].includes(userId)
    ? new Set(parties.keys())
    : null;
}

export async function findInvestigationConnection(
  ctx: InvestigationGmailContext,
  { mailboxId, connectionId, anchor }: MailboxReference,
  /** `true` locks the members `share`. */
  lock: boolean | InvestigationPartyLockMode = false,
) {
  const { db, userId } = ctx;
  const sharedQuery = searchQuery(anchor, true);
  // Lock all live member LedgerParty rows in ascending id order before
  // locking AppSettings so receipt lookup follows the same global
  // LedgerParty -> AppSettings hierarchy as automatic Mail import admission.
  const heldParties = lock
    ? await lockInvestigationParties(ctx, lock === true ? "share" : lock)
    : null;
  if (lock && (!heldParties || heldParties.size === 0)) return null;
  const settings = lock ? await readMailImportSettings(db, true) : null;
  // Lock only `account` across all live-member connections for this mailboxId
  // so global duplicate-mailbox detection stays intact without taking any
  // LedgerParty lock after AppSettings, then verify the matched party was
  // already locked before AppSettings.
  const [connection, duplicate] = heldParties
    ? await receiptLookupConnections(db, mailboxId, {
        lock: true,
        lockParty: false,
      })
    : await receiptLookupConnections(db, mailboxId);
  if (
    !connection ||
    duplicate ||
    connection.connectionId !== connectionId ||
    !supportsReceiptLookup(connection)
  )
    return null;
  if (heldParties && !heldParties.has(connection.ledgerPartyId)) return null;
  if (connection.userId === userId) return connection;
  if (!sharedQuery || !(await isInvestigationMember(ctx))) return null;
  const grants = (settings ?? (await readMailImportSettings(db)))
    .householdReceiptLookupConnections;
  return grants.includes(connectionId) ? connection : null;
}

export async function currentInvestigationConnection(
  ctx: InvestigationGmailContext,
  candidate: MailboxReference,
  lock: boolean | InvestigationPartyLockMode = false,
) {
  const connection = await findInvestigationConnection(ctx, candidate, lock);
  if (!connection) throw investigationOriginalUnavailable();
  return connection;
}

function openInvestigationMailbox(
  { db, connect = gmailProviderForUser }: InvestigationGmailContext,
  { userId, mailboxId }: Connection,
  signal?: AbortSignal,
) {
  return connect(db, userId, mailboxId, { readOnly: true, signal });
}

const RECEIPT_LINE =
  /\b(?:invoice|receipt|order (?:confirmation|date|number|#|total|details|summary)|pre[ -]?order|payment (?:received|confirmation)|amount (?:paid|due|charged)|(?:grand |order )?total\s*:?\s*(?:[A-Z]{3}\s*|[$€£])\s*\d+(?:[.,]\d+)?|shipping (?:update|confirmation|delay|date|estimate|status)|shipped|dispatch(?:ed| date)|tracking (?:number|#)|estimated (?:shipping|delivery)|(?:your|this) (?:order|package)|(?:order|payment) (?:cancelled|canceled|refunded))\b/iu;
const evidenceKey = (value: string) =>
  normalizeEvidenceText(value).toLowerCase();

function matchesReceiptQuery(
  anchor: Extract<InvestigationGmailAnchor, { kind: "receipt" }>,
  preview: GmailPreview,
) {
  if (anchor.from || anchor.to) {
    if (!preview.receivedAt) return false;
    const day = householdLocalDate(new Date(preview.receivedAt));
    if ((anchor.from && day < anchor.from) || (anchor.to && day > anchor.to))
      return false;
  }
  const subjectAndBody = [preview.subject, preview.text].join("\n");
  const searchable = evidenceKey([preview.sender, subjectAndBody].join("\n"));
  return (
    anchor.terms.every((term) => searchable.includes(evidenceKey(term))) &&
    (RECEIPT_LINE.test(subjectAndBody) ||
      mailLifecycleEvent(preview.subject, preview.text ?? "") !== null)
  );
}

function matches(
  anchor: InvestigationGmailAnchor,
  preview: GmailPreview,
  links: readonly { href: string }[],
) {
  const text = [preview.subject, preview.text].join("\n");
  if (anchor.kind === "receipt") return matchesReceiptQuery(anchor, preview);
  if (anchor.kind === "merchant") {
    if (!preview.receivedAt) return false;
    const day = householdLocalDate(new Date(preview.receivedAt));
    return (
      day >= shiftPlainDate(anchor.date, -2) &&
      day <= shiftPlainDate(anchor.date, 2) &&
      [preview.sender, text]
        .join("\n")
        .toLowerCase()
        .includes(anchor.value.toLowerCase())
    );
  }
  if (anchor.kind === "order")
    return printsOrderNumber(normalizeOrderKey(anchor.value), text, []);
  const key = shipmentTrackingComparisonKey(anchor.value);
  if (!key) return false;
  return (
    printedTrackingNumbers(text).some(
      (number) => shipmentTrackingComparisonKey(number) === key,
    ) ||
    links.some(({ href }) =>
      trackingNumbersInUrl(href).some(
        (number) => shipmentTrackingComparisonKey(number) === key,
      ),
    )
  );
}

async function readCandidate(
  provider: GmailProvider,
  connection: Connection,
  userId: UserId,
  messageId: string,
  anchor: InvestigationGmailAnchor,
) {
  const message = await provider
    .getMessage(messageId)
    .catch((error: unknown) => {
      if (error instanceof GmailApiError && error.status === 404) return null;
      throw error;
    });
  if (
    !message ||
    message.id !== messageId ||
    hasExcludedGmailLabel(message.labelIds)
  )
    return null;
  const normalized = normalizeMessage(connection.mailboxId, message);
  const { from = null, subject = null } = normalized.mail.headers;
  const address = senderAddress(from);
  const authenticated =
    !!address &&
    senderAuthentication(normalized.mail.headers, address) === "pass";
  const claimedDomain = address ? distinctSenderDomain(address) : null;
  const authenticatedDomain = authenticated ? claimedDomain : null;
  if (
    connection.userId !== userId &&
    ((anchor.kind === "receipt" && !authenticated) ||
      (anchor.kind === "order" &&
        (!authenticatedDomain ||
          !orderDomains(anchor).includes(authenticatedDomain))))
  )
    return null;
  const {
    bodyText: text,
    links,
    truncated,
  } = mailReadContent(normalized.mail, {});
  const preview = {
    sender: from,
    subject,
    receivedAt: normalized.mail.internalDate,
    text,
  };
  if (!matches(anchor, preview, links)) return null;
  const reversal = mailHasFinancialReversal(subject, text ?? "");
  const reversalOrderKeys =
    reversal && !truncated
      ? extractMailKeys({
          sender: from,
          subject,
          text: text ?? "",
          links: links.map(({ href }) => href),
        }).orderKeys
      : undefined;
  return {
    candidate: {
      ...preview,
      mailboxId: connection.mailboxId,
      messageId,
      connectionId: connection.connectionId,
      anchor,
      checksum: await originalChecksum(normalized),
      reversal,
      claimedSender:
        claimedDomain ?? (address ? normalizeMailAddress(address) : null),
      reversalOrderKeys,
      senderDomain: authenticatedDomain,
    },
    message,
    links,
  };
}

// Match whole bookkeeping labels and require a price cell. A money amount
// elsewhere in the message can be private or unrelated to the receipt.
const BREAKDOWN_LABEL =
  /^(?:sub ?total|(?:order |grand )?total|(?:(?:estimated|sales) )?tax(?:es)?|shipping(?: (?:and|&) handling| fees?)?|delivery(?: fees?)?|(?:(?:service|processing|handling) )?fees?|discount|tip|gratuity)$/iu;
const isBreakdownLabel = (line: string) =>
  BREAKDOWN_LABEL.test(
    evidenceKey(line)
      .replace(/[:|]+$/u, "")
      .trimEnd(),
  );

function receiptExcerpt(
  text: string | null,
  queryTerms: readonly string[],
  items: readonly string[],
) {
  const terms = [...queryTerms.map(evidenceKey), ...items];
  const lines =
    text
      ?.split(/\r?\n/u)
      .map((row) => row.trim())
      .filter(Boolean) ?? [];
  const labels = lines.map(printedAmountRowLabel);
  return (
    lines
      .filter((line, index) => {
        const label = labels[index];
        if (label && isBreakdownLabel(label)) return true;
        if (labels[index + 1] === "" && isBreakdownLabel(line)) return true;
        if (label === "") {
          const previous = lines[index - 1] ?? "";
          if (
            isBreakdownLabel(previous) ||
            items.includes(evidenceKey(previous))
          )
            return true;
        }
        return (
          RECEIPT_LINE.test(line) ||
          terms.some((term) => evidenceKey(line).includes(term))
        );
      })
      .map((line) => {
        const at =
          terms
            .map((term) => line.toLowerCase().indexOf(term))
            .find((index) => index >= 0) ?? 0;
        const start = Math.max(0, at - 100);
        return line.slice(start, start + 360);
      })
      .join("\n")
      .slice(0, PREVIEW_CHARS) || null
  );
}

function fitPreview(
  candidate: InvestigationGmailCandidate,
  items: readonly string[],
): InvestigationGmailCandidate {
  const text = redactShopifyOrderLinks(candidate.text);
  const preview = {
    ...candidate,
    sender: candidate.sender?.slice(0, 320) ?? null,
    subject: redactShopifyOrderLinks(candidate.subject)?.slice(0, 240) ?? null,
  };
  if (candidate.anchor.kind === "receipt") {
    return {
      ...preview,
      text: receiptExcerpt(text, candidate.anchor.terms, items),
    };
  }
  const at =
    text?.toLowerCase().indexOf(candidate.anchor.value.toLowerCase()) ?? -1;
  const start = Math.max(0, at - 450);
  return {
    ...preview,
    text: text?.slice(start, start + PREVIEW_CHARS) ?? null,
  };
}

async function isInvestigationMember(ctx: InvestigationGmailContext) {
  const [member] = await getDb(ctx.db)
    .select({ id: ledgerParty.id })
    .from(ledgerParty)
    .where(
      and(
        eq(ledgerParty.userId, ctx.userId),
        eq(ledgerParty.kind, "member"),
        notDeleted(ledgerParty),
      ),
    )
    .limit(1);
  return !!member;
}

export async function searchInvestigationGmail(
  ctx: InvestigationGmailContext,
  {
    anchor,
    scope,
    signal,
  }: {
    anchor: InvestigationGmailAnchor;
    scope?: ReceiptScope;
    signal?: AbortSignal;
  },
): Promise<InvestigationGmailCandidate[]> {
  const itemTerms =
    scope?.items.map(evidenceKey).filter((term) => term.length >= 3) ?? [];
  const contextTerms = [
    ...itemTerms,
    ...(scope?.sellerNames
      .map(evidenceKey)
      .filter((term) => term.length >= 3) ?? []),
  ];
  const ownQuery = searchQuery(anchor, false);
  if (!ownQuery) return [];
  if (!(await isInvestigationMember(ctx)))
    throw investigationOriginalUnavailable();
  const sharedQuery = searchQuery(anchor, true);
  const [connections, settings] = await Promise.all([
    receiptLookupConnections(ctx.db),
    sharedQuery ? readMailImportSettings(ctx.db) : null,
  ]);
  const granted = new Set(settings?.householdReceiptLookupConnections);
  const mailboxCounts = new Map<string, number>();
  for (const { mailboxId } of connections)
    mailboxCounts.set(mailboxId, (mailboxCounts.get(mailboxId) ?? 0) + 1);
  const mailboxes = connections
    .filter(
      (connection) =>
        mailboxCounts.get(connection.mailboxId) === 1 &&
        supportsReceiptLookup(connection) &&
        (connection.userId === ctx.userId ||
          granted.has(connection.connectionId)),
    )
    .sort(
      (a, b) =>
        Number(b.userId === ctx.userId) - Number(a.userId === ctx.userId),
    );
  const timeout = AbortSignal.timeout(20_000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const candidates: InvestigationGmailCandidate[] = [];
  const selected = mailboxes.slice(0, MAX_MAILBOXES);
  for (const [index, mailbox] of selected.entries()) {
    // Leave at least one result slot per eligible mailbox on a free-text search.
    const limit =
      anchor.kind === "receipt"
        ? MAX_MESSAGES - (selected.length - index - 1)
        : MAX_MESSAGES;
    requestSignal.throwIfAborted();
    const connection = await currentInvestigationConnection(ctx, {
      ...mailbox,
      anchor,
    });
    const query = connection.userId === ctx.userId ? ownQuery : sharedQuery;
    if (!query) continue;
    const provider = await openInvestigationMailbox(
      ctx,
      connection,
      requestSignal,
    );
    const page = await provider.listMessages({
      query,
      maxResults: MAX_MESSAGES,
    });
    const ids = [...new Set(page.messages?.map(({ id }) => id))].slice(
      0,
      MAX_MESSAGES,
    );
    for (const id of ids) {
      const read = await readCandidate(
        provider,
        connection,
        ctx.userId,
        id,
        anchor,
      );
      if (read) {
        const { candidate, links } = read;
        if (anchor.kind === "receipt" && scope) {
          const text = evidenceKey(
            [candidate.sender, candidate.subject, candidate.text].join("\n"),
          );
          if (
            !(
              candidate.senderDomain &&
              candidate.senderDomain === scope.senderDomain
            ) &&
            !contextTerms.some((term) => text.includes(term)) &&
            !scope.anchors.some((clue) => matches(clue, candidate, links))
          )
            continue;
        }
        candidates.push(fitPreview(candidate, itemTerms));
      }
      if (candidates.length >= limit) break;
    }
    if (candidates.length === MAX_MESSAGES) break;
  }
  // A connection or consent can change while the provider is reading the mailboxes.
  for (const candidate of new Map(
    candidates.map((candidate) => [candidate.connectionId, candidate]),
  ).values())
    await currentInvestigationConnection(ctx, candidate);
  return candidates;
}

export async function selectedInvestigationOriginal(
  ctx: InvestigationGmailContext,
  candidate: InvestigationGmailOriginal,
  signal?: AbortSignal,
) {
  if (!searchQuery(candidate.anchor, false))
    throw investigationOriginalUnavailable();
  const connection = await currentInvestigationConnection(ctx, candidate);
  const provider = await openInvestigationMailbox(ctx, connection, signal);
  const read = await readCandidate(
    provider,
    connection,
    ctx.userId,
    candidate.messageId,
    candidate.anchor,
  );
  if (!read || read.candidate.checksum !== candidate.checksum)
    throw investigationOriginalUnavailable();
  const current = await currentInvestigationConnection(ctx, candidate);
  if (current.ledgerPartyId !== connection.ledgerPartyId)
    throw investigationOriginalUnavailable();
  return { ...read, connection, provider };
}

/** An exact hit can supply a new exact search term if the same live original prints it. */
export async function verifyInvestigationGmailPivot(
  ctx: InvestigationGmailContext,
  {
    candidate,
    anchor,
    signal,
  }: {
    candidate: InvestigationGmailOriginal;
    anchor: ExactAnchor;
    signal?: AbortSignal;
  },
): Promise<ExactAnchor> {
  if (!searchQuery(anchor, false)) throw investigationOriginalUnavailable();
  const read = await selectedInvestigationOriginal(ctx, candidate, signal);
  if (!matches(anchor, read.candidate, read.links))
    throw investigationOriginalUnavailable();
  if (
    candidate.anchor.kind === "merchant" ||
    (candidate.anchor.kind !== "receipt" && candidate.anchor.ownOnly)
  )
    return { ...anchor, ownOnly: true };
  if (
    anchor.kind === "order" &&
    (candidate.anchor.kind === "tracking" ||
      candidate.anchor.kind === "receipt") &&
    orderDomains(anchor).length === 0 &&
    read.candidate.senderDomain
  )
    return { ...anchor, senderDomains: [read.candidate.senderDomain] };
  return anchor;
}
