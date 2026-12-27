import { plainDate } from "@cubby/schemas/base-entity";
import type { UserId } from "@cubby/schemas/identifiers";
import { normalizeOrderKey } from "@cubby/schemas/purchase-order-identity";
import { shipmentTrackingComparisonKey } from "@cubby/schemas/shipment-fields";
import { and, eq } from "drizzle-orm";

import {
  bareWord,
  isMailIdentifier,
  printsOrderNumber,
} from "~/domains/purchase-import/server/policy/mail-order-proof";
import {
  readMailImportSettings,
  receiptLookupConnections,
  supportsReceiptLookup,
} from "~/domains/purchase-import/server/repo/mail-import-settings";
import { senderAuthentication } from "~/domains/retailer-capture/server/policy/mail-authentication";
import { trackingNumbersInUrl } from "~/domains/shipment/server/repo/tracking-portals";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import { distinctSenderDomain, senderAddress } from "~/lib/vendor/domains";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries as getDb } from "~/server/db/repository-access.boundary";
import { ledgerParty } from "~/server/db/retained-tables";
import { createAppError } from "~/server/errors/app-error";

import { originalChecksum } from "./checksum";
import { normalizeMessage } from "./normalize";
import { gmailProviderForUser } from "./provider";
import { mailReadContent } from "./read-content";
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
  | { kind: "merchant"; value: string; date: string };

export type InvestigationGmailContext = {
  db: Database;
  userId: UserId;
  connect?: typeof gmailProviderForUser;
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
  GmailPreview;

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

export async function findInvestigationConnection(
  ctx: InvestigationGmailContext,
  { mailboxId, connectionId, anchor }: MailboxReference,
  lock = false,
) {
  const { db, userId } = ctx;
  const sharedQuery = searchQuery(anchor, true);
  // Consent updates lock settings before the mailbox connection.
  const settings =
    lock && sharedQuery ? await readMailImportSettings(db, true) : null;
  const [connection, duplicate] = await receiptLookupConnections(
    db,
    mailboxId,
    lock,
  );
  if (
    !connection ||
    duplicate ||
    connection.connectionId !== connectionId ||
    !supportsReceiptLookup(connection)
  )
    return null;
  if (connection.userId === userId) return connection;
  if (!sharedQuery || !(await isInvestigationMember(ctx, lock))) return null;
  const grants = (settings ?? (await readMailImportSettings(db)))
    .householdReceiptLookupConnections;
  return grants.includes(connectionId) ? connection : null;
}

export async function currentInvestigationConnection(
  ctx: InvestigationGmailContext,
  candidate: MailboxReference,
  lock = false,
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

function matches(
  anchor: InvestigationGmailAnchor,
  preview: GmailPreview,
  links: readonly { href: string }[],
) {
  const text = [preview.subject, preview.text].join("\n");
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
  return (
    text
      .split(/\s+/u)
      .some(
        (word) =>
          bareWord(word) === bareWord(anchor.value) ||
          bareWord(word) === bareWord(key),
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
  const authenticatedDomain =
    address && senderAuthentication(normalized.mail.headers, address) === "pass"
      ? distinctSenderDomain(address)
      : null;
  if (
    connection.userId !== userId &&
    anchor.kind === "order" &&
    (!authenticatedDomain ||
      !orderDomains(anchor).includes(authenticatedDomain))
  )
    return null;
  const { bodyText: text, links } = mailReadContent(normalized.mail, {});
  const preview = {
    sender: from,
    subject,
    receivedAt: normalized.mail.internalDate,
    text,
  };
  if (!matches(anchor, preview, links)) return null;
  return {
    candidate: {
      ...preview,
      mailboxId: connection.mailboxId,
      messageId,
      connectionId: connection.connectionId,
      anchor,
      checksum: await originalChecksum(normalized),
    },
    message,
    links,
    authenticatedDomain,
  };
}

function fitPreview(
  candidate: InvestigationGmailCandidate,
): InvestigationGmailCandidate {
  const at =
    candidate.text
      ?.toLowerCase()
      .indexOf(candidate.anchor.value.toLowerCase()) ?? -1;
  const start = Math.max(0, at - 450);
  return {
    ...candidate,
    sender: candidate.sender?.slice(0, 320) ?? null,
    subject: candidate.subject?.slice(0, 240) ?? null,
    text: candidate.text?.slice(start, start + PREVIEW_CHARS) ?? null,
  };
}

async function isInvestigationMember(
  ctx: InvestigationGmailContext,
  lock = false,
) {
  const query = getDb(ctx.db)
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
  const [member] = lock ? await query.for("share") : await query;
  return !!member;
}

export async function searchInvestigationGmail(
  ctx: InvestigationGmailContext,
  {
    anchor,
    signal,
  }: { anchor: InvestigationGmailAnchor; signal?: AbortSignal },
): Promise<InvestigationGmailCandidate[]> {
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
  for (const mailbox of mailboxes.slice(0, MAX_MAILBOXES)) {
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
      if (read) candidates.push(fitPreview(read.candidate));
      if (candidates.length === MAX_MESSAGES) break;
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
  if (candidate.anchor.kind === "merchant" || candidate.anchor.ownOnly)
    return { ...anchor, ownOnly: true };
  if (
    anchor.kind === "order" &&
    candidate.anchor.kind === "tracking" &&
    orderDomains(anchor).length === 0 &&
    read.authenticatedDomain
  )
    return { ...anchor, senderDomains: [read.authenticatedDomain] };
  return anchor;
}
