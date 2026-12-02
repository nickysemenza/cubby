import {
  isMailForwardingHeader,
  type RetainedMailContent,
} from "@cubby/schemas/mailbox-research";
import { sha256Hex } from "@cubby/shared/sha256";

const address = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@([a-z0-9.-]+\.[a-z]{2,})$/iu;

function authenticatedSender(
  headers: NonNullable<RetainedMailContent["headers"]>,
) {
  const from = headers.from?.trim();
  if (!from) return null;
  // Use the addr-spec, preserving the local part including plus tags.
  const sender = (from.match(/^[^<>,]*<([^<>]+)>$/u)?.[1] ?? from)
    .trim()
    .toLowerCase();
  const domain = sender.match(address)?.[1];
  if (!domain || Object.keys(headers).some(isMailForwardingHeader)) return null;

  // Gmail supplies the ingress result on received originals. Ignore ARC,
  // alternate authserv ids, ambiguous From headers and any duplicate result.
  const result = headers["authentication-results"];
  const ingress = headers.received;
  if (
    !result?.startsWith("mx.google.com;") ||
    result.indexOf("mx.google.com;") !== result.lastIndexOf("mx.google.com;") ||
    !ingress?.match(/\bfrom\s+[^;]+\bby mx\.google\.com\s+(?:with|id)\b/iu)
  )
    return null;
  if (!/;\s*(?:dkim|spf)=pass\b/iu.test(result)) return null;
  const aligned = [
    ...result.matchAll(/;\s*dmarc=pass\b[^;]*\bheader\.from=([a-z0-9.-]+)/giu),
  ];
  return aligned.length === 1 && aligned[0]?.[1]?.toLowerCase() === domain
    ? sender
    : null;
}

function bodyStructure(bodyText: string | null, bodyHtml: string | null) {
  if (bodyHtml) {
    if (bodyHtml.length > 256_000) return null;
    const tags = [...bodyHtml.matchAll(/<\/?([a-z][a-z0-9:-]*)\b[^<>]*>/giu)];
    if (tags.length < 4 || tags.length > 2_048) return null;
    return tags.map(([tag, name]) => [
      tag.startsWith("</"),
      name?.toLowerCase(),
    ]);
  }
  if (!bodyText || bodyText.length > 32_000) return null;
  const lines = bodyText.trim().split(/\r?\n/u);
  if (lines.length < 3 || lines.length > 200) return null;
  return lines.map((line) => {
    if (!line.trim()) return "";
    return line
      .trim()
      .replace(/https?:\/\/\S+/giu, "U")
      .replace(/[\p{L}\p{N}]+(?:[ \t]+[\p{L}\p{N}]+)*/gu, "X")
      .replace(/\s+/gu, " ");
  });
}

/** Transport proof and hashed structure are routing evidence only. */
export async function senderTemplate(
  mail: Pick<RetainedMailContent, "headers" | "bodyText" | "bodyHtml">,
) {
  const { headers = {}, bodyText, bodyHtml } = mail;
  const sender = authenticatedSender(headers);
  const subject = headers.subject?.trim().toLowerCase();
  if (
    !sender ||
    !subject ||
    /^\s*(?:(?:re|aw):\s*)*(?:fwd?|fw)\s*:/iu.test(subject) ||
    /forwarded message|begin forwarded|gmail_quote/iu.test(
      [bodyText, bodyHtml].join("\n"),
    )
  )
    return null;
  const structure = bodyStructure(bodyText, bodyHtml);
  if (!structure) return null;
  const normalizedSubject = subject
    .replace(/https?:\/\/\S+/gu, " URL ")
    .replace(/[\p{L}]*\d[\p{L}\p{N}_-]*/gu, "#")
    .replace(/\s+/gu, " ");
  return {
    sender,
    family: await sha256Hex(
      JSON.stringify([
        "sender-template-v1",
        sender,
        normalizedSubject,
        structure,
      ]),
    ),
  };
}
