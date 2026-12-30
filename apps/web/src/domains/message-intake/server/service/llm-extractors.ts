import type { ActorContext } from "@cubby/schemas/context";
import type {
  SmsShipmentExtraction,
  ToastReceiptExtraction,
} from "@cubby/schemas/message-intake";

import {
  deniesDelivery,
  trackingNumbersInText,
  type SmsShipmentObservation,
  type SmsShipmentParse,
} from "~/domains/message-intake/server/repo/sms-shipment-parser";
import { normalizeTrackingNumber } from "~/domains/shipment/server/repo/carrier-recognition";
import { HOUSEHOLD_TIMEZONE, householdLocalDate } from "~/lib/household-date";
import { aiCallOwner } from "~/server/ai/policy/call-owner";
import {
  SMS_SHIPMENT_EXTRACTION_FEATURE,
  TOAST_RECEIPT_EXTRACTION_FEATURE,
} from "~/server/ai/policy/features";
import { runStructuredFeature } from "~/server/ai/run-feature";
import type { Database } from "~/server/db";

/** The text holds `value` literally, ignoring case and spacing. */
function appearsVerbatim(value: string, content: string): boolean {
  const squash = (text: string) => text.replace(/\s+/gu, "").toLowerCase();
  const needle = squash(value);
  return needle.length > 0 && squash(content).includes(needle);
}

export type LlmShipmentReading =
  | { outcome: "parsed"; parse: SmsShipmentParse }
  /** Nothing to record: not a shipment notice, no package named, or an ETA without a day. */
  | { outcome: "ignored"; detail: string }
  /** The model claimed a reference the text does not print. */
  | { outcome: "rejected"; detail: string };

/**
 * Turn a verified model reading into the same shape the deterministic parser
 * returns. Every reference the model claims must be printed in the text;
 * one invented number, order or link rejects the whole reading.
 */
function verifiedSmsShipment(
  extraction: SmsShipmentExtraction,
  input: { content: string; receivedOn: string },
): LlmShipmentReading {
  if (!extraction.isShipmentNotice)
    return { outcome: "ignored", detail: "Not a shipment notice." };
  if (
    extraction.status === "delivered" &&
    !extraction.isEstimate &&
    deniesDelivery(input.content)
  )
    return {
      outcome: "rejected",
      detail: "The message says the shipment was not delivered.",
    };
  for (const [field, value] of [
    ["trackingNumber", extraction.trackingNumber],
    ["orderId", extraction.orderId],
    ["trackingUrl", extraction.trackingUrl],
    ["vendorName", extraction.vendorName],
  ] as const) {
    if (value !== null && !appearsVerbatim(value, input.content))
      return {
        outcome: "rejected",
        detail: `The model's ${field} is not printed in the message.`,
      };
  }
  const fromLink = extraction.trackingUrl
    ? (trackingNumbersInText(extraction.trackingUrl)[0] ?? null)
    : null;
  const trackingNumber = extraction.trackingNumber ?? fromLink?.number ?? null;
  if (!trackingNumber && !extraction.vendorName && !extraction.orderId)
    return {
      outcome: "ignored",
      detail: "The message names no tracking number, seller or order.",
    };

  const notificationDay = input.receivedOn;
  const rawStatus = (extraction.statusText || input.content).slice(0, 4000);
  // An estimate printing only a time window is for the day the text arrived.
  const eventDate =
    extraction.eventDate ??
    (extraction.isEstimate && extraction.eventTime ? notificationDay : null);
  const time =
    eventDate && extraction.eventTime
      ? {
          kind: "local" as const,
          value: `${eventDate}T${extraction.eventTime}`,
          timezone: HOUSEHOLD_TIMEZONE,
        }
      : eventDate
        ? { kind: "date" as const, value: eventDate }
        : null;
  const observations: SmsShipmentObservation[] = [];
  if (extraction.isEstimate) {
    if (!time)
      return {
        outcome: "ignored",
        detail: "The estimate names no delivery day.",
      };
    observations.push({
      sourceEventKey: `sms:estimate:${time.value}`,
      kind: "delivered",
      time,
      timeBasis: "estimate",
      rawStatus,
    });
  } else if (
    time &&
    eventDate! <= notificationDay &&
    extraction.status !== "unknown"
  ) {
    observations.push({
      sourceEventKey: `sms:${extraction.status}:${time.value}`,
      kind: extraction.status,
      time,
      timeBasis: "stated_event",
      rawStatus,
    });
  } else {
    observations.push({
      sourceEventKey: `sms:${extraction.status}:${notificationDay}`,
      kind: extraction.status,
      time: { kind: "date", value: notificationDay },
      timeBasis: "notification_received",
      rawStatus,
    });
  }
  return {
    outcome: "parsed",
    parse: {
      carrierName: extraction.carrierName ?? fromLink?.carrier ?? null,
      trackingNumber: trackingNumber
        ? normalizeTrackingNumber(trackingNumber)
        : null,
      vendorName: extraction.vendorName,
      orderId: extraction.orderId,
      observations,
    },
  };
}

export type MessageIntakeExtractors = {
  sms?: (content: string, receivedOn: string) => Promise<SmsShipmentExtraction>;
  toast?: (markdown: string) => Promise<ToastReceiptExtraction>;
};

/** The fast-tier model reading of a carrier text, verified against the text. */
export async function extractSmsShipmentWithLlm(
  db: Database,
  actor: ActorContext,
  input: { content: string; receivedAt: string },
  extractors: MessageIntakeExtractors = {},
): Promise<LlmShipmentReading> {
  const receivedOn = householdLocalDate(new Date(input.receivedAt));
  const extraction = extractors.sms
    ? await extractors.sms(input.content, receivedOn)
    : await runStructuredFeature(
        SMS_SHIPMENT_EXTRACTION_FEATURE,
        SMS_SHIPMENT_EXTRACTION_FEATURE.request({
          content: input.content,
          receivedOn,
        }),
        {
          db,
          ...aiCallOwner(actor),
          operation: "message-intake.sms-shipment",
        },
      );
  return verifiedSmsShipment(extraction, {
    content: input.content,
    receivedOn,
  });
}

const MODEL_MARKDOWN_CHARS = 24_000;

/** The fast-tier model reading of a Toast receipt page; the restaurant must be printed. */
export async function extractToastReceiptWithLlm(
  db: Database,
  actor: ActorContext,
  markdown: string,
  extractors: MessageIntakeExtractors = {},
): Promise<ToastReceiptExtraction | null> {
  const excerpt = markdown.slice(0, MODEL_MARKDOWN_CHARS);
  const extraction = extractors.toast
    ? await extractors.toast(excerpt)
    : await runStructuredFeature(
        TOAST_RECEIPT_EXTRACTION_FEATURE,
        TOAST_RECEIPT_EXTRACTION_FEATURE.request(excerpt),
        {
          db,
          ...aiCallOwner(actor),
          operation: "message-intake.toast-receipt",
        },
      );
  return appearsVerbatim(extraction.restaurantName, markdown)
    ? extraction
    : null;
}
