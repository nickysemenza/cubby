import type { WCompactEmail } from "@cubby/recipebridge/worker";
import type {
  MailboxClassification,
  MailboxClassificationDecision,
  MailTriageIncompleteReason,
} from "@cubby/schemas/mailbox-research";

import { senderAddress } from "~/lib/vendor/domains";
import { decisionChoiceFitsContext } from "~/server/ai/decision-model";
import { MAILBOX_TRIAGE_FEATURE } from "~/server/ai/policy/features";
import { droppedBodyParts } from "~/server/domains/purchase-import/repo/gmail/normalize";
import type {
  SenderHistory,
  SenderHistoryLookup,
} from "~/server/domains/purchase-import/repo/gmail/sender-history";
import type {
  GmailMessage,
  GmailMessagePart,
  GmailNormalizedMessage,
} from "~/server/domains/purchase-import/repo/gmail/types";
import { AskAbandonedError } from "~/server/kernel/api";
import { wasm } from "~/server/wasm";

import { mailRelevanceRule } from "./mail-relevance-rules";

export type MailTriage = (content: string) => Promise<MailboxClassification>;

const incompletePart = (part: GmailMessagePart): boolean => {
  if ((part.parts ?? []).some(incompletePart)) return true;
  if (part.filename) return false;
  if (!part.mimeType?.startsWith("text/")) return false;
  if (part.body?.attachmentId) return true;
  if ((part.body?.size ?? 0) > 0 && !part.body?.data) return true;
  return Boolean(
    part.body?.data &&
    (part.body.size ?? 0) > Buffer.from(part.body.data, "base64url").byteLength,
  );
};

export const gmailOriginalComplete = (
  raw: GmailMessage,
  normalized: GmailNormalizedMessage,
): boolean =>
  Boolean(
    normalized.mail.bodyText?.trim() ||
    normalized.mail.bodyHtml?.trim() ||
    normalized.attachments.length,
  ) && !(raw.payload && incompletePart(raw.payload));

const utf8Bytes = (value: string) => new TextEncoder().encode(value).byteLength;

// Avoid splitting a surrogate pair at either excerpt boundary.
function excerpt(value: string, start: number, end: number): string {
  if (start > 0 && /[\uDC00-\uDFFF]/u.test(value.charAt(start))) start++;
  if (end < value.length && /[\uDC00-\uDFFF]/u.test(value.charAt(end))) end--;
  return value.slice(start, end);
}

function boundedField(value: string, bytes: number): string {
  let low = 0;
  let high = value.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (utf8Bytes(JSON.stringify(excerpt(value, 0, middle))) <= bytes)
      low = middle;
    else high = middle - 1;
  }
  return excerpt(value, 0, low);
}

const LINKS_SHOWN = 12;
const IMAGES_SHOWN = 6;
const STRUCTURED_DATA_SHOWN = 3;
/** Fewer letters and digits than this beside content images is an image-only message. */
const READABLE_CHARS = 64;

/** Catalog labels can explain promotional pictures; a receipt or unlabeled
 * image still needs pixels when the readable body cannot explain it. */
export function unreadableMailImages(html: WCompactEmail, plain: string) {
  if (html.unresolved_images || html.images_omitted) return true;
  if (!html.images.length) return false;
  if (html.readable_chars + wasm.readable_chars(plain) >= READABLE_CHARS)
    return false;
  return !(
    html.cue_images_omitted === 0 &&
    html.images.every((image) => image.alt.trim() && !image.cue) &&
    wasm.readable_chars(html.images.map((image) => image.alt).join("\n")) >=
      READABLE_CHARS
  );
}

/** Shown evidence lost a cue-bearing item, by position or by its bound. */
const clippedCue = <T extends { cue: boolean }>(
  all: readonly T[],
  shown: readonly unknown[],
  same: (item: T, index: number) => boolean,
) =>
  all.some(
    (item, index) => item.cue && !(index < shown.length && same(item, index)),
  );

/**
 * Whether the serialized view lost purchase evidence. Cues are scanned on the
 * full text, and each must survive into the content the decision model reads.
 * A cue past the scan bound cannot be checked, so then a clipped body or
 * preheader counts as clipped evidence.
 */
function purchaseCueCheck(
  html: WCompactEmail | null,
  plainCues: ReturnType<typeof wasm.purchase_cues>,
  preheader: string | null,
) {
  const cuesOmitted = (html?.cues_omitted ?? 0) + plainCues.omitted > 0;
  const preheaderClipped =
    (html?.preheader ?? null) !== null && preheader !== html?.preheader;
  const cues = [
    ...new Map(
      [...(html?.cues ?? []), ...plainCues.cues].map((cue) => [
        cue.toLowerCase(),
        cue,
      ]),
    ).keys(),
  ];
  const missing = (serialized: string, bodyFull: boolean) =>
    (cuesOmitted && (!bodyFull || preheaderClipped)) ||
    cues.some((cue) => !serialized.includes(cue));
  return { cues, missing };
}

/** Some cue in `cues` is absent from `text`. */
const cuesAbsent = (cues: readonly string[], text: string) => {
  const lower = text.toLowerCase();
  return cues.some((cue) => !lower.includes(cue.toLowerCase()));
};

/**
 * One body rendering: the HTML text, unless the plain part carries purchase
 * cues the HTML text lacks or the HTML is image-only or a stub beside a more
 * readable plain part. Both are sent when each holds cues the other lacks, or
 * when either cue scan overflowed and so cannot prove the other redundant.
 */
function bodyRendering(
  html: WCompactEmail | null,
  plain: string,
  plainCues: { cues: readonly string[]; omitted: number },
): { text: string; droppedAlternative: boolean } {
  const htmlText = html?.text ?? "";
  if (!html || !htmlText.trim())
    return { text: plain, droppedAlternative: false };
  if (!plain.trim() || plain.trim() === htmlText.trim())
    return { text: htmlText, droppedAlternative: false };
  if (plainCues.omitted > 0 || html.cues_omitted > 0)
    return { text: `${plain}\n\n${htmlText}`, droppedAlternative: false };
  const htmlLacks = cuesAbsent(plainCues.cues, htmlText);
  const plainLacks = cuesAbsent(html.cues, `${html.preheader ?? ""}\n${plain}`);
  if (htmlLacks && plainLacks)
    return { text: `${plain}\n\n${htmlText}`, droppedAlternative: false };
  if (htmlLacks) return { text: plain, droppedAlternative: true };
  if (plainLacks) return { text: htmlText, droppedAlternative: true };
  const plainReadable = wasm.readable_chars(plain);
  const preferPlain = unreadableMailImages(html, plain)
    ? plainReadable >= html.readable_chars
    : plainReadable > 2 * html.readable_chars;
  return { text: preferPlain ? plain : htmlText, droppedAlternative: true };
}

/** Footer boilerplate: letters or digits outside URLs, none readable, no purchase cue. */
const footerLine = (line: string) =>
  wasm.readable_chars(line) === 0 &&
  /[\p{L}\p{N}]/u.test(line.replace(/https?:\/\/\S+/giu, "")) &&
  wasm.purchase_cues(line).cues.length === 0;

const urlHost = (href: string) => {
  try {
    return new URL(href).host || null;
  } catch {
    return null;
  }
};

/** A URL is shown only when it carries purchase tokens or is a cue item's only evidence. */
const showsUrl = (
  item: { cue: boolean; url_cues: readonly string[] },
  label: string,
) => item.url_cues.length > 0 || (item.cue && !label.trim());

/** Every purchase token of a URL survives into the shown, possibly clipped, URL. */
const urlCuesShown = (urlCues: readonly string[], shown: string) =>
  urlCues.every((cue) => shown.toLowerCase().includes(cue.toLowerCase()));

function triageView(
  raw: GmailMessage,
  normalized: GmailNormalizedMessage,
  prompt = MAILBOX_TRIAGE_FEATURE.prompt,
  senderHistory: SenderHistory | null = null,
) {
  const bodyHtml = normalized.mail.bodyHtml;
  const html = bodyHtml ? wasm.compact_email_html(bodyHtml) : null;
  const plain = normalized.mail.bodyText ?? "";
  const plainCues = wasm.purchase_cues(plain);
  const { text: body, droppedAlternative } = bodyRendering(
    html,
    plain,
    plainCues,
  );
  const from = normalized.mail.headers.from ?? "";
  const subject = normalized.mail.headers.subject ?? "";
  const headers = {
    from: boundedField(from, 512),
    subject: boundedField(subject, 1_024),
  };
  const senderDomain =
    headers.from.match(/@([a-z0-9.-]+\.[a-z]{2,})/iu)?.[1]?.toLowerCase() ??
    null;
  const attachments = normalized.attachments
    .slice(0, 8)
    .map(({ filename, mimeType, size }) => ({
      filename: boundedField(filename, 128),
      mimeType: boundedField(mimeType, 64),
      size,
    }));
  const preheader = html?.preheader ? boundedField(html.preheader, 512) : null;
  // These strings remain untrusted evidence, including clipped structured data.
  const links: { text: string; host?: string; href?: string }[] = (
    html?.links ?? []
  )
    .slice(0, LINKS_SHOWN)
    .map((link) => {
      const text = boundedField(link.text, 96);
      const host = urlHost(link.href);
      // A hostless URL (mailto:, tel:) is its whole address, never tracking.
      if (showsUrl(link, link.text) || !host)
        return { text, href: boundedField(link.href, 256) };
      return { text, host: boundedField(host, 128) };
    });
  const images: { alt: string; src?: string }[] = (html?.images ?? [])
    .slice(0, IMAGES_SHOWN)
    .map((image) => ({
      alt: boundedField(image.alt, 128),
      ...(showsUrl(image, image.alt)
        ? { src: boundedField(image.src, 256) }
        : {}),
    }));
  const trackingImageLabels = (html?.tracking_image_labels ?? [])
    .slice(0, IMAGES_SHOWN)
    .map((label) => boundedField(label, 128));
  const structuredData = (html?.structured_data ?? [])
    .slice(0, STRUCTURED_DATA_SHOWN)
    .map((block) => boundedField(block, 2_048));

  const reasons = new Set<MailTriageIncompleteReason>();
  if (headers.from !== from || headers.subject !== subject)
    reasons.add("headers_clipped");
  if (normalized.attachments.length) reasons.add("attachments");
  if ((raw.payload && droppedBodyParts(raw.payload)) || droppedAlternative)
    reasons.add("mime_parts_dropped");
  let htmlEvidenceComplete = true;
  if (html) {
    if (html.truncated) reasons.add("compactor_truncated");
    if (unreadableMailImages(html, plain)) reasons.add("image_only");
    if (
      html.cue_links_omitted ||
      html.links.length > links.length ||
      html.links.some(
        (link, index) =>
          index < links.length && links[index]?.text !== link.text,
      ) ||
      clippedCue(html.links, links, (link, index) => {
        const shown = links[index];
        const href = shown?.href;
        return (
          shown !== undefined &&
          shown.text === link.text &&
          (href === undefined ||
            href === link.href ||
            (Boolean(link.text.trim()) && urlCuesShown(link.url_cues, href)))
        );
      })
    )
      reasons.add("links_clipped");
    if (
      html.tracking_image_labels.length !== trackingImageLabels.length ||
      html.tracking_image_labels.some(
        (label, index) => label !== trackingImageLabels[index],
      ) ||
      html.cue_images_omitted ||
      clippedCue(html.images, images, (image, index) => {
        const shown = images[index];
        const src = shown?.src;
        return (
          shown !== undefined &&
          shown.alt === image.alt &&
          (src === undefined ||
            src === image.src ||
            (Boolean(image.alt.trim()) && urlCuesShown(image.url_cues, src)))
        );
      })
    )
      reasons.add("images_clipped");
    const structuredComplete =
      html.structured_data_omitted === 0 &&
      html.structured_data.every(
        (block, index) => structuredData[index] === block,
      );
    if (!structuredComplete) reasons.add("structured_data_clipped");
    htmlEvidenceComplete =
      structuredComplete &&
      !unreadableMailImages(html, plain) &&
      !reasons.has("links_clipped") &&
      !reasons.has("images_clipped");
  }
  const { cues, missing: cueMissing } = purchaseCueCheck(
    html,
    plainCues,
    preheader,
  );

  const encode = (source: string, length: number) => {
    const whole = length === source.length;
    const full = whole && source === body;
    const headLength = whole ? length : Math.ceil(length * 0.75);
    const view = {
      headers,
      senderDomain,
      senderHistory,
      preheader,
      body: excerpt(source, 0, headLength),
      bodyEnd: whole
        ? ""
        : excerpt(source, source.length - (length - headLength), source.length),
      bodyComplete: full && !html?.truncated,
      attachments,
      attachmentsComplete: attachments.length === normalized.attachments.length,
      htmlEvidence: html
        ? { links, images, trackingImageLabels, structuredData }
        : null,
      htmlEvidenceComplete,
    };
    // A cue never contains a character JSON escapes, so it matches the serialized view.
    const serialized = JSON.stringify(view).toLowerCase();
    const missing = cueMissing(serialized, full);
    return {
      content: JSON.stringify({
        ...view,
        omittedPurchaseCues: missing,
        incompleteReasons: [
          ...reasons,
          ...(missing
            ? ["purchase_cue_clipped"]
            : !full
              ? ["body_clipped"]
              : []),
        ],
      }),
      missing,
      full,
    };
  };
  // The real gate: the decision model's serialized request, rules and escaping included.
  const fits = (source: string, length: number) =>
    decisionChoiceFitsContext(prompt(encode(source, length).content));
  // A clipped body drops footer lines first, so its kept tail is content.
  const source = fits(body, body.length)
    ? body
    : body
        .split("\n")
        .filter((line) => !footerLine(line))
        .join("\n");
  let low = 0;
  let high = source.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(source, middle)) low = middle;
    else high = middle - 1;
  }
  const { content, missing, full } = encode(source, low);
  if (missing) reasons.add("purchase_cue_clipped");
  else if (!full) reasons.add("body_clipped");
  return {
    content,
    bytes: utf8Bytes(content),
    incompleteReasons: [...reasons],
    senderDomain,
    cues,
  };
}

const REASON_CUES = 3;

/** One auditable line naming the evidence behind a decision-model choice. */
function decisionReason(
  choice: MailboxClassification,
  view: MailTriageView,
  senderDomain: string | null,
  cues: readonly string[],
) {
  const shown = cues
    .slice(0, REASON_CUES)
    .map((cue) => (cue.length > 40 ? `${cue.slice(0, 40)}…` : cue));
  const evidence = shown.length
    ? `purchase cues ${shown.join(", ")}${cues.length > shown.length ? ` and ${cues.length - shown.length} more` : ""}`
    : "no purchase cues";
  const omitted = view.incompleteReasons.length
    ? `; omitted ${view.incompleteReasons.join(", ")}`
    : "";
  return `The decision model chose ${choice} for ${view.complete ? "the" : "a partial"} message from ${senderDomain ?? "an unknown sender"}: ${evidence}${omitted}`;
}

/** What the decision model read: its size and evidence omitted from the bounded view. */
type MailTriageView = {
  bytes: number;
  complete: boolean;
  incompleteReasons: MailTriageIncompleteReason[];
};

/** The bounded view is transient; the original remains the retained evidence. */
export async function routeGmailMessage(
  raw: GmailMessage,
  normalized: GmailNormalizedMessage,
  choose: MailTriage,
  prompt = MAILBOX_TRIAGE_FEATURE.prompt,
  readSenderHistory?: (lookup: SenderHistoryLookup) => Promise<SenderHistory>,
): Promise<{
  decision: MailboxClassificationDecision;
  view: MailTriageView | null;
}> {
  const complete = gmailOriginalComplete(raw, normalized);
  const hasDroppedMimeParts = Boolean(
    raw.payload && droppedBodyParts(raw.payload),
  );
  const rule = mailRelevanceRule(
    normalized.mail,
    complete && normalized.attachments.length === 0 && !hasDroppedMimeParts,
  );
  if (rule)
    return {
      decision: { classification: "unrelated", stage: "rule", reason: rule },
      view: null,
    };
  const body = normalized.mail.bodyText || normalized.mail.bodyHtml;
  if (!body?.trim() || !complete)
    return {
      decision: {
        classification: "uncertain",
        stage: "rule",
        reason: "The message body is empty or incomplete",
      },
      view: null,
    };
  const address = senderAddress(normalized.mail.headers.from ?? "");
  const { content, bytes, incompleteReasons, senderDomain, cues } = triageView(
    raw,
    normalized,
    prompt,
    address && readSenderHistory
      ? await readSenderHistory({
          address,
          mailboxId: normalized.mail.mailboxId,
          messageId: normalized.mail.messageId,
        })
      : null,
  );
  const view = {
    bytes,
    complete: incompleteReasons.length === 0,
    incompleteReasons,
  };
  let abandoned = false;
  const choice = await choose(content).catch((error: unknown) => {
    if (!(error instanceof AskAbandonedError)) throw error;
    abandoned = true;
    return "uncertain" as const;
  });
  return {
    decision: {
      classification: choice,
      stage: "decision",
      // No model answered: the reason must not attribute a choice to one.
      reason: abandoned
        ? "A member gave up on the triage answer, so the message stays uncertain."
        : decisionReason(choice, view, senderDomain, cues),
    },
    view,
  };
}
