import { EXTRACT_ORDER_TOOL } from "@cubby/schemas/import-run-agent";
import { mailMessageRef } from "@cubby/schemas/mailbox-research";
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
  text: z.string().optional(),
});
const heldClaim = z.object({
  known: z.object({ pendingQuestion: z.literal("purchase_link") }),
});
const completeClaim = z.object({
  read: z.object({
    subject: z.string().nullable().optional(),
    boundToRun: z.literal(true),
    attachments: z.array(z.unknown()).length(0),
    content: z.object({
      preheader: z.string().nullable().optional(),
      bodyText: z.string().min(1),
      truncated: z.literal(false),
      nextByteOffset: z.null(),
      bodyShortened: z.literal(false),
      headersOmitted: z.literal(false),
      linksOmitted: z.literal(0),
      imagesOmitted: z.literal(0),
      structuredDataOmitted: z.literal(0),
    }),
  }),
});

/**
 * Resolve pending link questions before extraction. Otherwise the complete
 * compact read selects the ordinary writer and partial evidence needs prepare.
 */
export function claimImportTool(claimed: unknown) {
  if (heldClaim.safeParse(claimed).success)
    return "purchase_import.mail_resolve";
  return completeClaim.safeParse(claimed).success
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

  return {
    source: () => current()?.source,
    extractionBlock: (toolName: string) => {
      const value = current();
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
      const complete = completeClaim.safeParse(result);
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
              complete: complete.success && !purchaseLinkPending,
              text:
                complete.success && !purchaseLinkPending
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
