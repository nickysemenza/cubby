import { MAIL_ATTACHMENT_MAX_BYTES } from "@cubby/schemas/mailbox-research";
import { sha256Hex } from "@cubby/shared/sha256";

export const INBOUND_EMAIL_PROVIDER = "inbound" as const;

/** Safe Worker memory and storage bounds for inbound MIME ingestion. */
export const INBOUND_EMAIL_MAX_RAW_BYTES = 10 * 1024 * 1024;
export const INBOUND_EMAIL_MAX_ATTACHMENTS = 10;
export const INBOUND_EMAIL_MAX_ATTACHMENT_BYTES = MAIL_ATTACHMENT_MAX_BYTES;
export const INBOUND_EMAIL_MAX_TOTAL_ATTACHMENT_BYTES = 8 * 1024 * 1024;
export const INBOUND_EMAIL_MAX_BODY_CHARS = 500_000;
export const INBOUND_EMAIL_MAX_HEADERS_BYTES = 128 * 1024;
export const INBOUND_EMAIL_MAX_MIME_DEPTH = 16;
export const INBOUND_EMAIL_MAX_RFC822_DEPTH = 3;

const VALID_TAG = /^[a-z0-9][a-z0-9._-]{0,63}$/u;
const VALID_DOMAIN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/u;
const VALID_LOCAL = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/u;
const VALID_AUTHSERV_ID =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/u;

const PURCHASE_INBOUND_TAGS = new Set([
  "purchase",
  "purchases",
  "order",
  "orders",
  "receipt",
  "receipts",
]);

export type InboundTagRoute = "purchase" | "untagged" | "tagged_other";

export function classifyInboundTag(tag: string | null): InboundTagRoute {
  if (tag === null) return "untagged";
  return PURCHASE_INBOUND_TAGS.has(tag) ? "purchase" : "tagged_other";
}

/** Extract and normalize an RFC 5321/5322 addr-spec, failing closed on malformed input. */
function normalizeEmailAddress(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 320 || /[\r\n\0]/u.test(trimmed))
    return null;

  let addr = trimmed;
  const angleStart = trimmed.indexOf("<");
  const angleEnd = trimmed.lastIndexOf(">");
  if (angleStart !== -1 || angleEnd !== -1) {
    if (angleStart === -1 || angleEnd === -1 || angleEnd <= angleStart)
      return null;
    // Reject multiple angle-bracketed addresses in a single envelope/header field.
    if (
      trimmed.indexOf("<", angleStart + 1) !== -1 ||
      trimmed.indexOf(">", angleStart + 1) !== angleEnd
    )
      return null;
    addr = trimmed.slice(angleStart + 1, angleEnd).trim();
  }

  const normalized = addr.toLowerCase();
  const atIndex = normalized.indexOf("@");
  if (atIndex <= 0 || atIndex !== normalized.lastIndexOf("@")) return null;
  const local = normalized.slice(0, atIndex);
  const domain = normalized.slice(atIndex + 1);
  if (local.length > 64 || domain.length > 253) return null;
  if (!VALID_LOCAL.test(local) || !VALID_DOMAIN.test(domain)) return null;
  if (local.startsWith(".") || local.endsWith(".") || local.includes(".."))
    return null;
  return `${local}@${domain}`;
}

function splitEmail(address: string): { local: string; domain: string } {
  const at = address.indexOf("@");
  return {
    local: address.slice(0, at),
    domain: address.slice(at + 1),
  };
}

/**
 * Parse `INBOUND_EMAIL_ALLOWED_SENDERS` into a map of
 * verified forwarding sender -> target household member email.
 *
 * Supports comma/semicolon/newline-separated entries of either:
 * - `member@example.com` (maps to itself)
 * - `forwarder@example.net=member@example.com` (alias mapped to member email)
 */
export function parseAllowedInboundSenders(
  raw: string | null | undefined,
): ReadonlyMap<string, string> {
  const allowed = new Map<string, string>();
  if (!raw) return allowed;
  for (const token of raw.split(/[\s,;]+/u)) {
    const entry = token.trim();
    if (!entry) continue;
    const eqIndex = entry.indexOf("=");
    if (eqIndex === -1) {
      const normalized = normalizeEmailAddress(entry);
      if (normalized) allowed.set(normalized, normalized);
      continue;
    }
    const sender = normalizeEmailAddress(entry.slice(0, eqIndex));
    const member = normalizeEmailAddress(entry.slice(eqIndex + 1));
    if (sender && member) allowed.set(sender, member);
  }
  return allowed;
}

export type InboundRecipientResult =
  | {
      ok: true;
      inboxAddress: string;
      recipientAddress: string;
      tag: string | null;
    }
  | { ok: false; reason: string };

/**
 * Verify `message.to` against `INBOUND_EMAIL_ADDRESS`, accepting optional
 * `+tag` subaddressing (`inbox+recipe@cubby.nickysemenza.com`) or an optional
 * `X-Cubby-Tag` header when `+tag` is absent.
 */
export function parseInboundRecipient(
  to: string | null | undefined,
  configuredInbox: string | null | undefined,
  tagHeader?: string | null,
): InboundRecipientResult {
  const inboxAddress = normalizeEmailAddress(configuredInbox);
  if (!inboxAddress) {
    return { ok: false, reason: "Inbound email address is not configured." };
  }
  const base = splitEmail(inboxAddress);
  if (base.local.includes("+")) {
    return {
      ok: false,
      reason: "Configured inbound email address must not include a +tag.",
    };
  }

  const recipientAddress = normalizeEmailAddress(to);
  if (!recipientAddress) {
    return { ok: false, reason: "Recipient address is invalid." };
  }
  const incoming = splitEmail(recipientAddress);
  if (incoming.domain !== base.domain) {
    return { ok: false, reason: "Recipient domain is not accepted." };
  }

  let tag: string | null = null;
  if (incoming.local === base.local) {
    const candidateHeaderTag = tagHeader?.trim().toLowerCase() ?? "";
    if (candidateHeaderTag && VALID_TAG.test(candidateHeaderTag)) {
      tag = candidateHeaderTag;
    }
  } else if (incoming.local.startsWith(`${base.local}+`)) {
    const subaddressTag = incoming.local.slice(base.local.length + 1);
    if (!VALID_TAG.test(subaddressTag)) {
      return { ok: false, reason: "Recipient subaddress tag is invalid." };
    }
    tag = subaddressTag;
  } else {
    return { ok: false, reason: "Recipient address is not accepted." };
  }

  return { ok: true, inboxAddress, recipientAddress, tag };
}

type AuthEntry = {
  method: string;
  result: string;
  props: Map<string, string>;
};

/**
 * Strip RFC 5322 comments `( ... )` outside quoted strings and return the
 * topmost `Authentication-Results` header (before any top-level comma joining
 * lower, untrusted headers from upstream hops).
 */
function extractTopAuthenticationResults(raw: string): string {
  let result = "";
  let inQuotes = false;
  let commentDepth = 0;
  let escaped = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (escaped) {
      if (inQuotes) result += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && (inQuotes || commentDepth > 0)) {
      if (inQuotes) result += ch;
      escaped = true;
      continue;
    }
    if (commentDepth > 0) {
      if (ch === "(") commentDepth += 1;
      else if (ch === ")") commentDepth -= 1;
      continue;
    }
    if (inQuotes) {
      result += ch;
      if (ch === '"') inQuotes = false;
      continue;
    }
    if (ch === "(") {
      commentDepth = 1;
      result += " ";
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      result += ch;
      continue;
    }
    // Fetch Headers joins multiple Authentication-Results headers with ", ".
    // Stop at the first top-level comma so spoofed lower headers are ignored.
    if (ch === ",") break;
    result += ch;
  }
  return result.trim();
}

function splitTopLevel(input: string, delimiter: string): string[] {
  const parts: string[] = [];
  let current = "";
  let inQuotes = false;
  let escaped = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && inQuotes) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    if (!inQuotes && ch === delimiter) {
      parts.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function tokenizeProps(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inQuotes = false;
  let escaped = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && inQuotes) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && /\s/u.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

function parseAuthEntries(raw: string): {
  authservId: string | null;
  entries: AuthEntry[];
} {
  const top = extractTopAuthenticationResults(raw);
  if (!top) return { authservId: null, entries: [] };
  const segments = splitTopLevel(top, ";");
  const authservId = segments[0]?.trim().toLowerCase() ?? "";
  if (!authservId || !VALID_AUTHSERV_ID.test(authservId)) {
    return { authservId: null, entries: [] };
  }

  const entries: AuthEntry[] = [];
  for (const segment of segments.slice(1)) {
    if (!segment || segment.toLowerCase() === "none") continue;
    const tokens = tokenizeProps(segment);
    const first = tokens[0];
    if (!first) continue;
    const eq = first.indexOf("=");
    if (eq <= 0) continue;
    const method = first.slice(0, eq).toLowerCase();
    const result = first.slice(eq + 1).toLowerCase();
    const props = new Map<string, string>();
    for (const token of tokens.slice(1)) {
      const propEq = token.indexOf("=");
      if (propEq <= 0) continue;
      const key = token.slice(0, propEq).toLowerCase();
      const value = token
        .slice(propEq + 1)
        .trim()
        .toLowerCase();
      if (key && value) props.set(key, value);
    }
    entries.push({ method, result, props });
  }
  return { authservId, entries };
}

function domainAligns(signingDomain: string, senderDomain: string): boolean {
  const d = signingDomain.replace(/\.$/u, "").toLowerCase();
  const s = senderDomain.replace(/\.$/u, "").toLowerCase();
  if (!VALID_DOMAIN.test(d) || !VALID_DOMAIN.test(s)) return false;
  return d === s || d.endsWith(`.${s}`);
}

export type AuthVerificationResult =
  | { ok: true; authservId: string }
  | { ok: false; reason: string };

/**
 * Fail-closed SPF/DKIM/DMARC verification against the topmost
 * `Authentication-Results` header added by Cloudflare Email Routing.
 *
 * Requires:
 * - Explicit `spf=pass` (with matching `smtp.mailfrom` when reported)
 * - At least one `dkim=pass` with `header.d` aligned to the verified sender's domain
 * - No `spf` non-pass, no aligned `dkim` failure, and no `dmarc` failure
 */
export function verifyAuthenticationResults(
  headerValue: string | null | undefined,
  expectedSender: string,
): AuthVerificationResult {
  const normalizedSender = normalizeEmailAddress(expectedSender);
  if (!normalizedSender) {
    return { ok: false, reason: "Sender address is invalid." };
  }
  const { domain: senderDomain } = splitEmail(normalizedSender);

  if (!headerValue?.trim()) {
    return {
      ok: false,
      reason: "Missing Authentication-Results header.",
    };
  }

  const { authservId, entries } = parseAuthEntries(headerValue);
  if (!authservId || entries.length === 0) {
    return {
      ok: false,
      reason: "Invalid Authentication-Results header.",
    };
  }

  const dmarcEntries = entries.filter((entry) => entry.method === "dmarc");
  if (
    dmarcEntries.some((entry) =>
      ["fail", "permerror", "temperror"].includes(entry.result),
    )
  ) {
    return { ok: false, reason: "DMARC authentication failed." };
  }

  const spfEntries = entries.filter((entry) => entry.method === "spf");
  if (spfEntries.length === 0) {
    return { ok: false, reason: "SPF authentication result is missing." };
  }
  for (const spf of spfEntries) {
    if (spf.result !== "pass") {
      return {
        ok: false,
        reason: `SPF authentication did not pass (${spf.result}).`,
      };
    }
    const mailfrom = spf.props.get("smtp.mailfrom");
    if (mailfrom) {
      const normalizedMailfrom = normalizeEmailAddress(mailfrom);
      if (normalizedMailfrom) {
        if (normalizedMailfrom !== normalizedSender) {
          return {
            ok: false,
            reason: "SPF smtp.mailfrom does not match envelope sender.",
          };
        }
      } else if (mailfrom !== senderDomain) {
        return {
          ok: false,
          reason: "SPF smtp.mailfrom domain does not match envelope sender.",
        };
      }
    }
  }

  const dkimEntries = entries.filter((entry) => entry.method === "dkim");
  const hasAlignedDkimPass = dkimEntries.some((entry) => {
    if (entry.result !== "pass") return false;
    const headerD = entry.props.get("header.d");
    return Boolean(headerD && domainAligns(headerD, senderDomain));
  });
  const hasAlignedDkimFail = dkimEntries.some((entry) => {
    if (!["fail", "permerror", "temperror"].includes(entry.result))
      return false;
    const headerD = entry.props.get("header.d");
    return !headerD || domainAligns(headerD, senderDomain);
  });

  if (hasAlignedDkimFail || !hasAlignedDkimPass) {
    return {
      ok: false,
      reason: "DKIM authentication did not pass for sender domain.",
    };
  }

  return { ok: true, authservId };
}

export type InboundEnvelopeVerification =
  | {
      ok: true;
      inboxAddress: string;
      recipientAddress: string;
      tag: string | null;
      tagRoute: InboundTagRoute;
      verifiedSender: string;
      memberEmail: string;
      authservId: string;
    }
  | {
      ok: false;
      code:
        | "unconfigured"
        | "recipient_rejected"
        | "sender_unauthorized"
        | "return_path_mismatch"
        | "auth_failed"
        | "message_too_large";
      reason: string;
    };

export function verifyInboundEnvelope(input: {
  from: string;
  to: string;
  rawSize: number;
  headers: Pick<Headers, "get">;
  configuredInbox: string | null | undefined;
  allowedSendersRaw?: string | null;
}): InboundEnvelopeVerification {
  if (!input.configuredInbox?.trim()) {
    return {
      ok: false,
      code: "unconfigured",
      reason: "Inbound email is not configured.",
    };
  }

  const recipient = parseInboundRecipient(
    input.to,
    input.configuredInbox,
    input.headers.get("x-cubby-tag"),
  );
  if (!recipient.ok) {
    return {
      ok: false,
      code: "recipient_rejected",
      reason: recipient.reason,
    };
  }

  const verifiedSender = normalizeEmailAddress(input.from);
  if (!verifiedSender) {
    return {
      ok: false,
      code: "sender_unauthorized",
      reason: "Sender is not authorized to forward to this inbox.",
    };
  }
  const allowedSenders = parseAllowedInboundSenders(input.allowedSendersRaw);
  const memberEmail =
    allowedSenders.size > 0
      ? allowedSenders.get(verifiedSender)
      : verifiedSender;
  if (!memberEmail) {
    return {
      ok: false,
      code: "sender_unauthorized",
      reason: "Sender is not authorized to forward to this inbox.",
    };
  }

  const rawReturnPath = input.headers.get("return-path");
  if (rawReturnPath !== null && rawReturnPath.trim() !== "") {
    const returnPath = normalizeEmailAddress(rawReturnPath);
    if (!returnPath || returnPath !== verifiedSender) {
      return {
        ok: false,
        code: "return_path_mismatch",
        reason: "Return-Path header does not match envelope sender.",
      };
    }
  }

  const auth = verifyAuthenticationResults(
    input.headers.get("authentication-results"),
    verifiedSender,
  );
  if (!auth.ok) {
    return {
      ok: false,
      code: "auth_failed",
      reason: auth.reason,
    };
  }

  if (
    !Number.isFinite(input.rawSize) ||
    input.rawSize <= 0 ||
    input.rawSize > INBOUND_EMAIL_MAX_RAW_BYTES
  ) {
    return {
      ok: false,
      code: "message_too_large",
      reason: "Message exceeds maximum allowed size.",
    };
  }

  return {
    ok: true,
    inboxAddress: recipient.inboxAddress,
    recipientAddress: recipient.recipientAddress,
    tag: recipient.tag,
    tagRoute: classifyInboundTag(recipient.tag),
    verifiedSender,
    memberEmail,
    authservId: auth.authservId,
  };
}

/**
 * Derive a deterministic, colon-free messageId (safe for `provider:mailboxId:messageId`
 * keys and `mailMessageRef` 200-char limits) from RFC 5322 Message-ID or raw bytes.
 */
export async function deriveInboundMessageId(
  messageIdHeader: string | null | undefined,
  rawBytes: Uint8Array,
): Promise<string> {
  const cleaned = messageIdHeader
    ?.trim()
    .replace(/^<+/u, "")
    .replace(/>+$/u, "")
    .trim();
  if (cleaned) {
    const hash = await sha256Hex(cleaned.toLowerCase());
    return `mid-${hash.slice(0, 40)}`;
  }
  const hash = await sha256Hex(rawBytes);
  return `raw-${hash.slice(0, 40)}`;
}

/**
 * Read a `ReadableStream<Uint8Array>` up to `maxBytes`. Returns `null` and
 * cancels the stream as soon as cumulative bytes exceed `maxBytes`.
 */
export async function readBoundedStream(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}
