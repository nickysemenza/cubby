import { EXTRACT_ORDER_TOOL } from "@cubby/schemas/import-run-agent";
import {
  completeMailClaim,
  mailMessageRef,
} from "@cubby/schemas/mailbox-research";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ToolCall } from "@earendil-works/pi-ai";
import type { AgentState } from "@earendil-works/pi-durable";
import { z } from "zod";

import type { EscalationStore } from "./escalation";

export const isMailExtractionCall = (
  call: Pick<ToolCall, "name" | "arguments">,
) =>
  call.name === EXTRACT_ORDER_TOOL ||
  (call.name === "mcp__cubby__purchase_import" &&
    call.arguments.action === "prepare");

/** A model call that writes the claimed Email. */
const isClaimedMailCall = (call: Pick<ToolCall, "name" | "arguments">) =>
  isMailExtractionCall(call) ||
  (call.name === "mcp__cubby__purchase_import" &&
    call.arguments.action === "mail_resolve");

const record = z.record(z.string(), z.unknown());
const namedMail = mailMessageRef
  .partial()
  .extend({ externalKey: z.string().optional() });
export const OTHER_MAIL =
  "This call names a different Email than the claimed one. Omit the source. Nothing was written and no attempt was charged.";
/**
 * The call with the claimed Email as its source, or undefined when it names
 * another mailbox or message. A model that copies a checksum drops or swaps
 * digits, so a wrong checksum alone is replaced.
 */
export function withClaimedMail<C extends Pick<ToolCall, "name" | "arguments">>(
  call: C,
  { provider = "gmail", mailboxId, messageId, checksum }: MailAttemptEvidence,
): C | undefined {
  const mail = { mailboxId, messageId, checksum };
  const externalKey = `${provider}:${mailboxId}:${messageId}`;
  const isClaimed = (named: unknown = {}) => {
    const { data } = namedMail.safeParse(named);
    return (
      data !== undefined &&
      [undefined, mailboxId].includes(data.mailboxId) &&
      [undefined, messageId].includes(data.messageId) &&
      [undefined, externalKey].includes(data.externalKey)
    );
  };
  if (!isClaimedMailCall(call)) return call;
  const args = call.arguments;
  const input = record.safeParse(args.input).data;
  const orders = z.array(record).safeParse(input?.orders).data;
  const named = [args.source, input, ...(orders ?? []).map((o) => o.source)];
  if (!named.every((source) => isClaimed(source))) return undefined;
  if (call.name === EXTRACT_ORDER_TOOL)
    return {
      ...call,
      arguments: { ...args, source: { kind: "mail", ...mail } },
    };
  if (args.action === "mail_resolve")
    return input
      ? { ...call, arguments: { ...args, input: { ...input, ...mail } } }
      : call;
  if (!orders) return call;
  const stamped = orders.map((order) => ({
    ...order,
    source: { kind: "mail_message", externalKey, checksum },
    evidenceChecksum: checksum,
  }));
  return {
    ...call,
    arguments: { ...args, input: { ...input, orders: stamped } },
  };
}

const evidence = mailMessageRef.extend({
  provider: z.string().optional(),
  checksum: z.string().regex(/^[a-f0-9]{64}$/),
  evidenceVersion: z.string().optional(),
});
export type MailAttemptEvidence = z.infer<typeof evidence>;
const claim = z
  .object({
    kind: z.literal("email"),
    evidenceVersion: z.string().optional(),
    email: mailMessageRef.extend({
      provider: z.string().optional(),
      checksum: evidence.shape.checksum.optional(),
    }),
    read: z.object({ checksum: evidence.shape.checksum }).nullable().optional(),
  })
  .refine((value) => Boolean(value.read?.checksum ?? value.email.checksum));
/** The latest claimed source; usage attribution reads it too. */
export const CURRENT_MAIL_SOURCE_KEY = "mail-attempts:current";
const CURRENT = CURRENT_MAIL_SOURCE_KEY;
const currentEvidence = z.object({
  source: evidence,
  complete: z.boolean(),
  purchaseLinkPending: z.boolean().optional(),
  orderImportHold: z.string().optional(),
  text: z.string().optional(),
});
const sellerHold = z.object({ orderImportHold: z.string().min(1) });
function heldOrderImport(claimed: unknown) {
  return sellerHold.safeParse(claimed).data?.orderImportHold;
}
const heldClaim = z.object({
  known: z.object({ pendingQuestion: z.literal("purchase_link") }),
});
export function canPreloadMail(claimed: unknown) {
  return (
    !heldClaim.safeParse(claimed).success &&
    completeMailClaim.safeParse(claimed).success
  );
}
/**
 * Resolve seller and purchase-link holds before extraction. Otherwise the complete
 * compact read selects the ordinary writer and partial evidence needs prepare.
 */
export function claimImportTool(claimed: unknown) {
  if (heldClaim.safeParse(claimed).success || heldOrderImport(claimed))
    return "purchase_import.mail_resolve";
  return completeMailClaim.safeParse(claimed).success
    ? EXTRACT_ORDER_TOOL
    : "purchase_import.prepare";
}

/** Forget discoveries from the last Email and select the current writer.
 * The coordinator uses Pi's default tool set. Respect explicit allowlists. */
export function mailClaimTools(
  previous: AgentState["modelTools"],
  discovered: ReadonlySet<string>,
  ordinary: boolean,
): AgentState["modelTools"] {
  if (Array.isArray(previous))
    return previous.filter(
      (name) =>
        !discovered.has(name) && (ordinary || name !== EXTRACT_ORDER_TOOL),
    );
  const remove = new Set(previous?.remove);
  if (ordinary) remove.delete(EXTRACT_ORDER_TOOL);
  else remove.add(EXTRACT_ORDER_TOOL);
  return {
    remove: [...remove],
    add: (previous?.add ?? []).filter((name) => !discovered.has(name)),
  };
}

/** Semantic attempts belong to source evidence, not a claim, model turn or tool name. */
export function mailAttempts(store: EscalationStore) {
  function current() {
    const raw = store.read(CURRENT);
    return raw ? currentEvidence.parse(JSON.parse(raw)) : undefined;
  }

  const callKey = (call: Pick<ToolCall, "id">) => `mail-call-source:${call.id}`;

  return {
    source: () => current()?.source,
    /** Remember the claim the model saw when it wrote this call. */
    bindCall(call: ToolCall) {
      const source = current()?.source;
      if (source && isClaimedMailCall(call))
        store.write(callKey(call), JSON.stringify(source));
    },
    /**
     * The arguments this call runs with. Pi stores them, so a replay keeps its
     * source. Another call of the same response can settle the Email and claim
     * the next one, which this call was not written for.
     */
    claimedCall(
      call: Pick<ToolCall, "id" | "name" | "arguments">,
    ): { block?: string; arguments?: Record<string, JsonValue> } | undefined {
      if (!isClaimedMailCall(call)) return undefined;
      const source = current()?.source;
      if (store.read(callKey(call)) !== JSON.stringify(source))
        return {
          block:
            "The claimed Email changed after this call was written. Nothing was written and no attempt was charged. Continue with the current claim.",
        };
      if (!source) return undefined;
      const claimed = withClaimedMail(call, source);
      return claimed
        ? {
            arguments: z.record(z.string(), z.json()).parse(claimed.arguments),
          }
        : { block: OTHER_MAIL };
    },
    extractionBlock: (toolName: string) => {
      const value = current();
      if (value?.orderImportHold) return value.orderImportHold;
      if (value?.purchaseLinkPending)
        return "An existing Purchase-link question blocks extraction. Use mail_resolve to preserve the question or link a proven target.";
      if (toolName === EXTRACT_ORDER_TOOL && !value?.complete)
        return "This Email requires the exception flow because its admitted evidence is incomplete or contains attachments. Use purchase_import.prepare with the available evidence; this handoff consumes no extraction attempt.";
      return undefined;
    },
    ordinaryEvidence: () => {
      const value = current();
      return value?.complete && value.text
        ? { ...value.source, text: value.text }
        : undefined;
    },
    observeClaim(result: unknown) {
      const parsed = claim.safeParse(result);
      const purchaseLinkPending = heldClaim.safeParse(result).success;
      const orderImportHold = heldOrderImport(result);
      const complete = completeMailClaim.safeParse(result);
      const ordinary =
        complete.success && !purchaseLinkPending && !orderImportHold;
      // A none/stopped/unreadable claim must not reuse the previous original.
      store.write(
        CURRENT,
        parsed.success
          ? JSON.stringify({
              source: {
                ...parsed.data.email,
                evidenceVersion: parsed.data.evidenceVersion,
                checksum:
                  parsed.data.read?.checksum ?? parsed.data.email.checksum,
              },
              purchaseLinkPending,
              orderImportHold,
              complete: ordinary,
              text: ordinary
                ? [
                    complete.data.read.subject,
                    complete.data.read.content.preheader,
                    complete.data.read.content.bodyText,
                  ]
                    .filter(Boolean)
                    .join("\n")
                : undefined,
            })
          : "",
      );
    },
  };
}
