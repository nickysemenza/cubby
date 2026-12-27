import {
  extractedOrderInput,
  extractionProposalIdentity,
} from "@cubby/schemas/extracted-order";
import {
  completeMailClaim,
  mailMessageRef,
} from "@cubby/schemas/mailbox-research";
import {
  mailAttemptInput,
  mailCommitDecisions,
} from "@cubby/schemas/purchase-agent-services";
import {
  commitPurchaseImportOut,
  importExtractionOutcome,
  withStoredQuotes,
} from "@cubby/schemas/purchase-import";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ToolCall } from "@earendil-works/pi-ai";
import type {
  AgentState,
  ToolExecutionResult,
} from "@earendil-works/pi-durable";
import { z } from "zod";

import { orderCitationError } from "~/lib/evidence-text";
import { parseJsonAs } from "~/lib/parse-json-as";

import {
  cubbyToolResult,
  mailAttemptOutcome,
  mailWriterOutcome,
  type MailCommit,
  type McpCallResult,
} from "./cubby-mcp";
import type { RunServices } from "./environment";
import type { EscalationStore } from "./escalation";
import { CUBBY_MCP_TOOL_PREFIX } from "./tool-protocol";

type MailCall = Pick<ToolCall, "name" | "arguments">;
const isMailWrite = (call: MailCall, ...actions: string[]) =>
  call.name === `${CUBBY_MCP_TOOL_PREFIX}purchase_import` &&
  actions.some((action) => action === call.arguments.action);
export const isMailExtractionCall = (call: MailCall) =>
  isMailWrite(call, "prepare");
/** A model call that names the claimed Email. */
const isClaimedMailCall = (call: MailCall) =>
  isMailWrite(call, "prepare", "mail_resolve");

const record = z.record(z.string(), z.unknown());
const orderRecords = z.object({ orders: z.array(record).min(1) });
const namedMail = mailMessageRef
  .partial()
  .extend({ externalKey: z.string().optional() });
const OTHER_MAIL =
  "This call names a different Email than the claimed one. Omit the source. Nothing was written and no attempt was charged.";
/**
 * The call with the claimed Email as its source, or undefined when it names
 * another mailbox or message. A model that copies a checksum drops or swaps
 * digits, so a wrong checksum alone is replaced.
 */
function withClaimedMail(
  call: MailCall,
  { provider = "gmail", mailboxId, messageId, checksum }: MailAttemptEvidence,
): ToolCall["arguments"] | undefined {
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
  const args = call.arguments;
  const input = record.safeParse(args.input).data;
  const orders = z.array(record).safeParse(input?.orders).data;
  const named = [args.source, input, ...(orders ?? []).map((o) => o.source)];
  if (!named.every((source) => isClaimed(source))) return undefined;
  if (args.action === "mail_resolve")
    return input
      ? { ...args, input: { ...input, mailboxId, messageId, checksum } }
      : args;
  if (!orders) return args;
  const stamped = orders.map((order) => ({
    ...order,
    source: { kind: "mail_message", externalKey, checksum },
    evidenceChecksum: checksum,
  }));
  return { ...args, input: { ...input, orders: stamped } };
}

/** The facts of a prepare call's orders, with quotes in their stored form. */
function mailOrders(call: MailCall) {
  const orders = orderRecords.safeParse(call.arguments.input).data?.orders;
  return (orders ?? []).map((order) => {
    const { vendorId, vendor, targetPurchaseId, distinctFromPurchases } = order;
    const raw = record.safeParse(order.extraction).data;
    const candidate = withStoredQuotes(raw?.candidate);
    return {
      vendorId,
      vendor,
      targetPurchaseId,
      distinctFromPurchases,
      extraction: importExtractionOutcome.safeParse(
        candidate ? { ...raw, candidate } : raw,
      ).data,
    };
  });
}

/**
 * What one prepare call submits. Its orders stay with the attempt in order, so
 * a later claim can replay all of them. A free-text `detail` never changes the
 * identity: hashing it made every reworded replay a changed extraction, which a
 * pending attempt blocks forever (2026-11-11).
 */
export async function mailExtraction(
  call: Pick<ToolCall, "id" | "name" | "arguments">,
  { mailboxId, messageId, checksum }: MailAttemptEvidence,
): Promise<
  Pick<
    z.input<typeof mailAttemptInput>,
    "identity" | "publicationPossible" | "proposal"
  >
> {
  const source = { kind: "mail", mailboxId, messageId, checksum };
  const orders = mailOrders(call);
  // Repeated malformed submissions consume distinct slots.
  if (!orders.length || orders.some((order) => !order.extraction))
    return { identity: call.id, publicationPossible: false };
  const [order, ...others] = orders;
  // The commit decides each Product, so the proposal leaves them open.
  const single = others.length
    ? undefined
    : extractedOrderInput.safeParse({
        source,
        ...order,
        products: order?.extraction?.candidate?.lines.map(() => null) ?? [],
      }).data;
  const proposal = parseJsonAs(
    z.record(z.string(), z.json()),
    JSON.stringify(single ?? { source, orders }),
  );
  if (!proposal) throw new Error("Invalid mail proposal");
  const facts = orders.map(({ extraction, ...fields }) => ({
    ...fields,
    extraction: { ...extraction, detail: undefined },
  }));
  return {
    identity: single
      ? await extractionProposalIdentity(single)
      : await sha256Hex(JSON.stringify([source, facts])),
    publicationPossible: true,
    proposal,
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
/** Resolve seller and purchase-link holds before extraction. */
export function claimImportTool(claimed: unknown) {
  return heldClaim.safeParse(claimed).success || heldOrderImport(claimed)
    ? "purchase_import.mail_resolve"
    : "purchase_import.prepare";
}

/** Forget discoveries from the last Email. The coordinator uses Pi's default
 * tool set. Respect explicit allowlists. */
export function mailClaimTools(
  previous: NonNullable<AgentState["modelTools"]>,
  discovered: ReadonlySet<string>,
): NonNullable<AgentState["modelTools"]> {
  const keep = (name: string) => !discovered.has(name);
  if (Array.isArray(previous)) return previous.filter(keep);
  return { ...previous, add: (previous.add ?? []).filter(keep) };
}

type MailAttempt = z.infer<typeof mailAttemptInput>;
type RecordAttempt = RunServices["mailAttempt"];
const uncertainKey = ({
  mailboxId,
  messageId,
  checksum,
}: MailAttemptEvidence) =>
  `mail-commit-uncertain:${mailboxId}:${messageId}:${checksum}`;
const preparedKey = (operationId: string) => `mail-prepared:${operationId}`;
const preparedOrders = z
  .array(
    z.object({
      stableOrderId: z.string(),
      lines: z.array(z.object({ stableLineId: z.string() })),
    }),
  )
  .default([]);
type PreparedOrders = z.infer<typeof preparedOrders>;
const preparation = z.object({
  operationId: z.string(),
  orders: preparedOrders,
});
/** An attempt with the order and line IDs its preparation returned. */
const preparedAttempt = mailAttemptInput.extend({ orders: preparedOrders });

const commitChoices = z.looseObject({
  resolutions: z.array(
    z.object({
      stableOrderId: z.string().optional(),
      stableLineId: z.string(),
      resolution: z.json(),
    }),
  ),
});
/** A commit's decisions by position, or undefined when the writer refuses its form. */
function commitDecisions(
  { prepareOperationId: _operation, ...input }: MailCommit["input"],
  orders: PreparedOrders,
) {
  const choices = commitChoices.safeParse(input).data;
  if (!choices) return undefined;
  const { resolutions, ...defaults } = choices;
  const rows = resolutions.map(
    ({ stableOrderId, stableLineId, resolution }) => {
      // Only a single prepared order may be left unnamed.
      const at =
        stableOrderId === undefined
          ? 0
          : orders.findIndex((row) => row.stableOrderId === stableOrderId);
      const line = orders[at]?.lines.findIndex(
        (row) => row.stableLineId === stableLineId,
      );
      return {
        order: at < 0 ? (stableOrderId ?? "") : at + 1,
        line: line === undefined || line < 0 ? stableLineId : line + 1,
        resolution,
      };
    },
  );
  const place = (row: (typeof rows)[number]) =>
    JSON.stringify([row.order, row.line]);
  return parseJsonAs(
    mailCommitDecisions,
    JSON.stringify({
      defaults,
      resolutions: rows.toSorted((a, b) => place(a).localeCompare(place(b))),
    }),
  );
}
/** The commit that repeats those decisions for this Run's own preparation. */
function commitWith(
  { defaults, resolutions }: z.infer<typeof mailCommitDecisions>,
  prepareOperationId: string,
  orders: PreparedOrders,
) {
  return {
    action: "commit",
    input: {
      prepareOperationId,
      ...defaults,
      resolutions: resolutions.map(({ order, line, resolution }) => {
        const prepared =
          typeof order === "number" ? orders[order - 1] : undefined;
        const row =
          typeof line === "number" ? prepared?.lines[line - 1] : undefined;
        return {
          ...(orders.length > 1 && {
            stableOrderId: prepared?.stableOrderId ?? order,
          }),
          stableLineId: row?.stableLineId ?? line,
          resolution,
        };
      }),
    },
  };
}

/** An unreadable success is as unknown as a lost response. */
function commitOutcome(response: McpCallResult) {
  return !response.isError &&
    !commitPurchaseImportOut.safeParse(response.structuredContent).success
    ? "pending"
    : mailWriterOutcome({ result: cubbyToolResult(response), stage: "commit" });
}
const isRecordedUncertain = (response: McpCallResult) =>
  cubbyToolResult(response).diagnostics?.some(
    (item) => item.code === "cubby:RUN_OPERATION_OUTCOME_UNCERTAIN",
  ) ?? false;

/** Semantic attempts belong to source evidence, not a claim, model turn or tool name. */
export function mailAttempts(store: EscalationStore) {
  function current() {
    const raw = store.read(CURRENT);
    return raw ? currentEvidence.parse(JSON.parse(raw)) : undefined;
  }

  const callKey = (call: Pick<ToolCall, "id">) => `mail-call-source:${call.id}`;
  const attemptKey = (call: Pick<ToolCall, "id">) => `mail-attempt:${call.id}`;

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
        ? { arguments: z.record(z.string(), z.json()).parse(claimed) }
        : { block: OTHER_MAIL };
    },
    /**
     * Why this extraction may not reach the writer. It spends no attempt: a
     * complete Email's quotes are checked here before any admission.
     */
    extractionBlock: (call: MailCall) => {
      const value = current();
      if (value?.orderImportHold) return value.orderImportHold;
      if (value?.purchaseLinkPending)
        return "An existing Purchase-link question blocks extraction. Use mail_resolve to preserve the question or link a proven target.";
      if (!value?.complete || !value.text) return undefined;
      const orders = mailOrders(call);
      for (const { extraction } of orders) {
        // The writer names the field of a malformed extraction.
        if (!extraction) continue;
        if (
          orders.length === 1 &&
          (extraction.status === "unreadable" ||
            (extraction.status === "needs_review" &&
              extraction.reason !== "unpriced_itemization" &&
              extraction.reason !== "open_total"))
        )
          return "Resolve the Email with its precise evidence gap; incomplete extraction does not establish priced itemization, a printed total with unpriced items, or a final total above its priced items (open_total).";
        if (!extraction.candidate) continue;
        const issue = orderCitationError(
          extraction.candidate,
          value.text,
          "inline",
        );
        if (issue)
          return `${issue} Nothing was written and no attempt was charged.`;
      }
      return undefined;
    },
    /** Remember what this call submits until its result is classified. */
    reserve(call: Pick<ToolCall, "id">, attempt: MailAttempt) {
      store.write(attemptKey(call), JSON.stringify(attempt));
    },
    async settlePreparation(
      call: Pick<ToolCall, "id">,
      result: Pick<
        ToolExecutionResult,
        "isError" | "diagnostics" | "structuredOutput"
      >,
      generation: string,
      recordAttempt: RecordAttempt,
    ) {
      const saved = store.read(attemptKey(call));
      if (!saved) return;
      const attempt = mailAttemptInput.parse(JSON.parse(saved));
      const output = result.structuredOutput;
      const made =
        typeof output === "string"
          ? parseJsonAs(preparation, output)
          : preparation.safeParse(output).data;
      if (!result.isError && made)
        store.write(
          preparedKey(made.operationId),
          JSON.stringify({ ...attempt, orders: made.orders }),
        );
      // Preparing the same facts again does not settle their unknown commit.
      // The ledger holds that for a commit an earlier Run left unknown.
      if (store.read(uncertainKey(attempt.source))) return;
      await recordAttempt({
        ...attempt,
        generation,
        action: mailAttemptOutcome(result),
      });
    },
    /**
     * Publish one commit. Its attempt is pending with its decisions before the
     * writer starts, so a lost outcome fences changed facts and changed
     * decisions, in this Run and its successor, until the same commit reports
     * what happened.
     */
    async publish(
      commit: MailCommit,
      write: () => Promise<McpCallResult>,
      recordAttempt: RecordAttempt,
    ): Promise<McpCallResult> {
      const saved = store.read(preparedKey(commit.input.prepareOperationId));
      if (!saved)
        throw new Error(
          "No recorded preparation. Call prepare again for this Email before committing.",
        );
      const { orders, ...attempt } = preparedAttempt.parse(JSON.parse(saved));
      const decisions = commitDecisions(commit.input, orders);
      if (!decisions) return write();
      const { generation, operationId } = commit._runExecution;
      const settle = (action: MailAttempt["action"]) =>
        recordAttempt({
          ...attempt,
          generation,
          action,
          commit: { operationId, decisions },
        });
      const key = uncertainKey(attempt.source);
      const made = JSON.stringify({
        action: "commit",
        input: commit.input,
        _runExecution: { operationId },
      });
      const unknown = store.read(key);
      if (unknown && unknown !== made)
        throw new Error(
          `An earlier commit's outcome is unknown. This call wrote nothing. Replay the earlier commit exactly before changing a decision: ${unknown}`,
        );
      const admitted = await settle("pending");
      if (admitted.kind !== "admitted") {
        const earlier =
          admitted.decisions &&
          commitWith(
            admitted.decisions,
            commit.input.prepareOperationId,
            orders,
          );
        throw new Error(
          `An earlier commit of this Email has an unknown outcome. This call wrote nothing. Repeat its decisions before changing one: ${JSON.stringify(earlier)}`,
        );
      }
      store.write(key, made);
      // SILENT: a lost response is replayed once, and a second loss is thrown.
      let response = await write().catch(() => undefined);
      if (
        !response ||
        (commitOutcome(response) === "pending" &&
          !isRecordedUncertain(response))
      )
        response = await write();
      const outcome = commitOutcome(response);
      if (outcome === "pending") return response;
      store.write(key, "");
      // A refused decision keeps its preparation, so it spends no extraction.
      await settle(outcome === "exempt" ? "exempt" : "complete");
      return response;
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
