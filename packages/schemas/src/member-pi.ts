import { QUALITY_MODEL, STANDARD_MODEL } from "@cubby/schemas/values/ai/models";
import { z } from "zod";

import { correctMaintenanceOccurrenceInput } from "./household-maintenance";
import { runShortcode } from "./identifier-fields";

/**
 * Member Pi: a member-started in-app agent session (ADR 0031) whose every
 * tool call the server classifies before anything runs.
 *
 * - `auto` runs at once. A reversible text edit of a leased record records
 *   a snapshot. Verified maintenance uses the owning writer's correction.
 * - `approve` stages the exact call as a change the member approves or
 *   rejects on an approval card. Money, deletion, merges, creation and any
 *   ambiguous write land here.
 * - `never` refuses. The Pi cannot reach it through any card.
 *
 * Untrusted content (mail bodies, web pages, document text) reaches a session
 * only through the extractor, which has no tools and answers a fixed schema.
 * Once a session has seen untrusted content it is tainted: nothing in it runs
 * automatically again, so injected text can at most propose a card.
 */
const memberPiRisk = z.enum(["auto", "approve", "never"]);

/** Why a call was classified as it was; stable codes for cards and telemetry. */
const memberPiRiskReason = z.enum([
  "read",
  "untrusted_read",
  "reversible_edit",
  "maintenance",
  "distinct_maintenance",
  "money",
  "delete",
  "merge",
  "create",
  "bulk",
  "relation",
  "run_control",
  "declared",
  "outside_session",
  "tainted_session",
  "unreviewed_field",
  "unknown_action",
  "not_exposed",
  "self_approval",
]);
export type MemberPiRiskReason = z.infer<typeof memberPiRiskReason>;

const memberPiClassification = z.object({
  risk: memberPiRisk,
  reason: memberPiRiskReason,
  detail: z.string(),
});
export type MemberPiClassification = z.infer<typeof memberPiClassification>;

/**
 * The only fields an `auto` edit may change: free text on household records
 * that drives no money, identity proof, matching, inventory or scheduling.
 * Each value is restored exactly by writing the prior value back, which is
 * what Undo does. Anything else needs a card.
 */
export const MEMBER_PI_REVERSIBLE_FIELDS = {
  task: ["name"],
  project: ["name", "notes"],
  location: ["name", "notes"],
  recipe: ["notes"],
  plant: ["notes"],
} as const satisfies Readonly<Record<string, readonly string[]>>;

/** Field names that always mean money, whatever the entity declares. */
const MONEY_FIELD =
  /(?:amount|cost|price|total|tax|tip|fee|balance|currency|allocation|settle|split|payment|refund|minor)/iu;

/** Entities whose every write moves money or its evidence. */
export const MEMBER_PI_MONEY_ENTITIES = new Set([
  "expense",
  "purchase",
  "financialTransaction",
  "financialAccount",
  "ledgerTransfer",
  "ledgerParty",
  "sourceTransactionRecord",
  "transactionImport",
  "shopOrder",
  "vendorAccount",
]);

export const isMoneyField = (field: string) => MONEY_FIELD.test(field);

/** Whether `entity.update` of exactly these fields is a reversible non-money edit. */
export function reversibleEditFields(
  entity: string,
  fields: readonly string[],
): boolean {
  if (!fields.length || MEMBER_PI_MONEY_ENTITIES.has(entity)) return false;
  const allowed: readonly string[] | undefined =
    MEMBER_PI_REVERSIBLE_FIELDS[
      entity as keyof typeof MEMBER_PI_REVERSIBLE_FIELDS
    ];
  return (
    allowed !== undefined &&
    fields.every((field) => allowed.includes(field) && !isMoneyField(field))
  );
}

/** A scalar a reversible edit may write or restore. */
const reversibleValue = z.union([z.string().max(20_000), z.null()]);

/** What Undo writes back, and what it expects to find before it does. */
const memberPiTextUndo = z.object({
  entity: z.string(),
  id: z.string(),
  before: z.record(z.string(), reversibleValue),
  after: z.record(z.string(), reversibleValue),
});
export type MemberPiTextUndo = z.infer<typeof memberPiTextUndo>;

const memberPiUndo = z.union([
  correctMaintenanceOccurrenceInput.extend({ kind: z.literal("maintenance") }),
  memberPiTextUndo,
]);
export type MemberPiUndo = z.infer<typeof memberPiUndo>;

const memberPiChangeStatus = z.enum([
  "pending",
  /** Approved; its writer is running. A crash leaves the outcome to read back. */
  "applying",
  "applied",
  "already_recorded",
  "already_withdrawn",
  "held",
  /** Undo is running. */
  "undoing",
  "rejected",
  "undone",
  "failed",
  "expired",
]);
export type MemberPiChangeStatus = z.infer<typeof memberPiChangeStatus>;

/** Who supplied the content behind a change, for the card's warning. */
const memberPiProvenance = z.enum(["member", "untrusted"]);

/** One staged or applied call, exactly as the Pi made it. */
const memberPiCall = z.object({
  tool: z.string().min(1).max(80),
  action: z.string().min(1).max(80),
  input: z.record(z.string(), z.unknown()),
});
export type MemberPiCall = z.infer<typeof memberPiCall>;

/** Room for all revision tokens from a held maintenance request. */
export const MEMBER_PI_RECEIPT_MAX = 6000;

/** A change the member sees: an approval card while pending, an Undo row once applied. */
export const memberPiChange = z.object({
  id: z.string(),
  status: memberPiChangeStatus,
  call: memberPiCall,
  classification: memberPiClassification,
  /** One plain sentence the Pi wrote; shown, never trusted as authority. */
  summary: z.string().max(500),
  /** Shortcodes the call names, for record pills. */
  records: z.array(z.string()).max(50),
  provenance: memberPiProvenance,
  undo: memberPiUndo.nullable(),
  /** The writer's answer after dispatch. */
  receipt: z.string().max(MEMBER_PI_RECEIPT_MAX).nullable(),
  error: z.string().nullable(),
  createdAt: z.string(),
  decidedAt: z.string().nullable(),
});
export type MemberPiChange = z.infer<typeof memberPiChange>;

export const memberPiMessage = z.object({
  id: z.string(),
  role: z.enum(["member", "pi", "tool", "extract"]),
  text: z.string(),
  at: z.string(),
});
export type MemberPiMessage = z.infer<typeof memberPiMessage>;

export const memberPiSession = z.object({
  run: runShortcode,
  status: z.enum(["active", "ended"]),
  records: z.array(z.string()),
  /** The session saw untrusted content; no call auto-applies again. */
  tainted: z.boolean(),
  messages: z.array(memberPiMessage),
  changes: z.array(memberPiChange),
});
export type MemberPiSession = z.infer<typeof memberPiSession>;

/**
 * The extractor's only output: typed fields copied from untrusted content,
 * each bounded, with no free-form instruction channel. The Pi receives it
 * fenced as data.
 */
export const memberPiExtraction = z.object({
  kind: z.enum(["order", "product", "shipment", "other"]),
  fields: z
    .array(
      z.object({
        name: z
          .string()
          .regex(/^[a-zA-Z][a-zA-Z0-9_.]{0,63}$/u)
          .describe("A field name such as orderId, title or gtin."),
        value: z.string().max(500),
      }),
    )
    .max(40),
  shortcodes: z.array(z.string().max(40)).max(20),
});
export type MemberPiExtraction = z.infer<typeof memberPiExtraction>;

/** One Pi model step: a reply, the tool calls it wants, or both. */
export const memberPiModelStep = z.object({
  reply: z.string().max(4000),
  calls: z
    .array(
      z.object({
        tool: memberPiCall.shape.tool,
        action: memberPiCall.shape.action,
        // Strict structured output cannot express an open object, so the
        // action's input travels as JSON text the server parses.
        inputJson: z
          .string()
          .max(20_000)
          .describe("The action's input as one JSON object."),
        summary: z
          .string()
          .max(300)
          .describe("One sentence the member reads on the approval card."),
      }),
    )
    .max(8),
  extract: z
    .object({
      record: z.string().max(40),
      question: z.string().max(300),
    })
    .nullable()
    .describe(
      "Ask the isolated extractor to read one record's untrusted content.",
    ),
  done: z.boolean(),
});
export type MemberPiModelStep = z.infer<typeof memberPiModelStep>;

/**
 * The Pi's model step and the extractor, as AI feature records. The
 * extractor is a separate feature with no tools: its only output is
 * `memberPiExtraction`.
 */
export const MEMBER_PI_TURN_FEATURE = {
  feature: "member-pi.turn",
  promptVersion: "1",
  cache: false,
  collectPayload: true,
  tier: "quality",
  effort: "medium",
  maxTokens: 6000,
  model: QUALITY_MODEL,
  schema: memberPiModelStep,
} as const;

export const MEMBER_PI_EXTRACT_FEATURE = {
  feature: "member-pi.extract",
  promptVersion: "1",
  cache: true,
  collectPayload: false,
  tier: "standard",
  effort: "low",
  maxTokens: 3000,
  model: STANDARD_MODEL,
  schema: memberPiExtraction,
} as const;
