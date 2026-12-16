import type {
  IngestMessageInput,
  IngestMessageOut,
} from "@cubby/schemas/message-intake";
import { sha256Hex } from "@cubby/schemas/values/sha256";

import {
  dispatchMessageIntake,
  settleReceipt,
  type MessageIntakeDeps,
} from "~/domains/message-intake/server/operations/process-message-job";
import {
  claimReceipt,
  type MessageIntakeReceiptRow,
} from "~/domains/message-intake/server/repo/receipt-queries";
import {
  classifyMessage,
  hasDeliveryCue,
} from "~/domains/message-intake/server/repo/safety-filter";
import {
  parseSmsShipment,
  type SmsShipmentParse,
} from "~/domains/message-intake/server/repo/sms-shipment-parser";
import { extractToastReceiptUrl } from "~/domains/message-intake/server/repo/toast-receipt-parser";
import {
  recordSmsShipment,
  smsShipmentEvidence,
} from "~/domains/message-intake/server/service/shipment-handler";
import { canonical } from "~/domains/shipment/server/repo/evidence-intake";
import { householdLocalDate } from "~/lib/household-date";
import type { Database } from "~/server/db";

export type MessageIntakeMember = { userId: string; ledgerPartyId: string };

const normalizeSender = (sender: string) =>
  sender.trim().replace(/\s+/gu, " ").toLowerCase();
const normalizeContent = (content: string) =>
  content.replace(/\s+/gu, " ").trim();

/**
 * The idempotency key of one forwarded text: the member, sender, household
 * day and body. Keyed by day, not minute, so a retry or an offline flush
 * hours later lands on the same receipt.
 */
async function messageIntakeKey(
  userId: string,
  input: Pick<IngestMessageInput, "sender" | "content">,
  receivedAt: Date,
): Promise<string> {
  return sha256Hex(
    canonical([
      userId,
      normalizeSender(input.sender),
      householdLocalDate(receivedAt),
      normalizeContent(input.content),
    ]),
  );
}

function previewShipment(parse: SmsShipmentParse): string {
  const evidence = smsShipmentEvidence(
    {
      userId: "preview",
      externalKey: "preview",
      sender: "preview",
      receivedAt: new Date(0).toISOString(),
      content: "preview",
    },
    parse,
    null,
    new Date(0).toISOString(),
  ).shipments[0]!;
  return [
    `Carrier: ${parse.carrierName ?? "unknown"}`,
    `Tracking: ${parse.trackingNumber ?? "none"}`,
    ...(parse.vendorName ? [`From: ${parse.vendorName}`] : []),
    ...(parse.orderId ? [`Order: ${parse.orderId}`] : []),
    ...evidence.observations.map(
      (observation) =>
        `${observation.kind} · ${observation.timeBasis} · ${observation.time.kind === "unknown" ? "unknown" : observation.time.value}`,
    ),
  ].join("\n");
}

const out = (
  value: Omit<IngestMessageOut, "candidates" | "entityRefs" | "preview"> &
    Partial<Pick<IngestMessageOut, "candidates" | "entityRefs" | "preview">>,
): IngestMessageOut => ({
  entityRefs: [],
  candidates: [],
  preview: null,
  ...value,
});

function fromReceipt(
  row: MessageIntakeReceiptRow,
  status = row.status,
): IngestMessageOut {
  return out({
    status,
    domain: row.domain ?? null,
    parserStage: row.parserStage ?? null,
    receiptId: row.id,
    summary: row.summary ?? "Queued for processing.",
    entityRefs: row.status === "recorded" ? row.entityRefsJson : [],
    candidates: row.status === "unmatched" ? row.entityRefsJson : [],
    dryRun: false,
  });
}

/**
 * `imports.ingestMessage`: verification codes are dropped first; a
 * deterministic carrier text is recorded inline; a Toast receipt or a text
 * that needs the model is queued as `{ receiptId }` with the body held on the
 * receipt. `dryRun` reads and classifies only, writing nothing.
 */
export async function ingestMessage(
  db: Database,
  member: MessageIntakeMember,
  input: IngestMessageInput,
  deps: MessageIntakeDeps = {},
): Promise<IngestMessageOut> {
  const now = deps.now?.() ?? new Date();
  // A phone clock ahead of the server must not stamp evidence in the future.
  const received = new Date(
    Math.min(new Date(input.receivedAt).getTime(), now.getTime()),
  );
  const receivedAt = received.toISOString();
  const kind = classifyMessage(input.content, input.hint).kind;
  const parse =
    kind === "shipment"
      ? parseSmsShipment({ content: input.content, receivedAt })
      : null;

  if (input.dryRun) {
    if (kind === "verification_code" || kind === "none")
      return out({
        status: "ignored",
        domain: null,
        parserStage: null,
        receiptId: null,
        summary:
          kind === "verification_code"
            ? "Verification code: dropped before storage."
            : "No delivery or receipt cue.",
        dryRun: true,
      });
    if (kind === "receipt") {
      const link = extractToastReceiptUrl(input.content);
      return out({
        status: link ? "queued" : "failed",
        domain: "receipt",
        parserStage: "receipt_fetch",
        receiptId: null,
        summary: link
          ? "Would fetch the Toast receipt and book a Purchase and Meal."
          : "The Toast link is not a receipt Cubby can fetch.",
        preview: link ? `Receipt token: ${link.token}` : null,
        dryRun: true,
      });
    }
    return out({
      status: parse
        ? "recorded"
        : hasDeliveryCue(input.content)
          ? "queued"
          : "ignored",
      domain: parse || hasDeliveryCue(input.content) ? "shipment" : null,
      parserStage: parse
        ? "deterministic"
        : hasDeliveryCue(input.content)
          ? "llm"
          : null,
      receiptId: null,
      summary: parse
        ? "Would record Shipment evidence inline."
        : hasDeliveryCue(input.content)
          ? "Would ask the fast model to read this text."
          : "No delivery wording to read.",
      preview: parse ? previewShipment(parse) : null,
      dryRun: true,
    });
  }

  const externalKey = await messageIntakeKey(member.userId, input, received);
  const base = {
    externalKey,
    userId: member.userId,
    ledgerPartyId: member.ledgerPartyId,
    channel: input.channel,
    sender: input.sender.slice(0, 300),
    receivedAt: received,
  };

  if (kind === "verification_code" || kind === "none") {
    const { row, created } = await claimReceipt(db, {
      ...base,
      status: "ignored",
      summary:
        kind === "verification_code"
          ? "Verification code dropped."
          : "No delivery or receipt cue.",
      completedAt: now,
    });
    return fromReceipt(row, created ? row.status : "duplicate");
  }

  const { row, created } = await claimReceipt(db, {
    ...base,
    status: "queued",
    domain: kind === "receipt" ? "receipt" : "shipment",
    pendingContent: input.content,
  });
  if (!created) return fromReceipt(row, "duplicate");

  if (kind === "shipment" && parse) {
    try {
      const outcome = await recordSmsShipment(
        db,
        {
          userId: member.userId,
          externalKey,
          sender: base.sender,
          receivedAt,
          content: input.content,
        },
        parse,
        deps,
        now,
      );
      const settled = await settleReceipt(
        db,
        row,
        input.content,
        outcome,
        { domain: "shipment", parserStage: "deterministic" },
        now,
      );
      return fromReceipt(settled ?? row);
    } catch (error) {
      const settled = await settleReceipt(
        db,
        row,
        input.content,
        {
          status: "failed",
          error:
            error instanceof Error ? error.message.slice(0, 1000) : "Failed.",
          summary: "Shipment evidence could not be recorded.",
        },
        { domain: "shipment", parserStage: "deterministic" },
        now,
      );
      return fromReceipt(settled ?? row);
    }
  }
  if (kind === "shipment" && !hasDeliveryCue(input.content)) {
    const settled = await settleReceipt(
      db,
      row,
      input.content,
      { status: "ignored", summary: "No delivery wording to read." },
      { domain: null, parserStage: null },
      now,
    );
    return fromReceipt(settled ?? row);
  }
  const processed = await dispatchMessageIntake(db, row.id, deps);
  return fromReceipt(processed ?? row);
}
