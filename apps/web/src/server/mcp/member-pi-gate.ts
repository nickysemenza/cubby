import type {
  MemberPiCall,
  MemberPiChange,
  MemberPiClassification,
  MemberPiTextUndo,
} from "@cubby/schemas/member-pi";

import { createAppError } from "~/server/errors/app-error";
import { reportServerError } from "~/server/errors/report-error";
import type { Principal } from "~/server/http/authenticate";
import { canonicalJson, jsonSnapshot } from "~/server/lib/canonical-json";
import {
  classifyMemberPiCall,
  type MemberPiCallFacts,
  recognizeSafeMemberOperation,
  type ReversibleEdit,
} from "~/server/mcp/member-pi-risk";

/**
 * What the MCP adapter needs from a member Pi session. The member-pi domain
 * builds one per turn; the adapter never sees the database rows behind it.
 */
export interface MemberPiBinding {
  readonly leased: ReadonlySet<string>;
  stillLeased(id: string): Promise<boolean>;
  /** Re-read on every call: an extraction earlier in the turn taints it. */
  tainted(): Promise<boolean>;
  /** Stage the exact call on an approval card; nothing runs. */
  stage(input: {
    name: string;
    args: Readonly<Record<string, unknown>>;
    classification: MemberPiClassification;
  }): Promise<MemberPiChange>;
  /** Read the current values an `auto` edit will overwrite. */
  snapshot(edit: ReversibleEdit): Promise<MemberPiTextUndo["before"] | null>;
  /** Record an `auto` edit with its Undo before the writer runs. */
  recordAuto(input: {
    name: string;
    args: Readonly<Record<string, unknown>>;
    classification: MemberPiClassification;
    undo: MemberPiTextUndo;
  }): Promise<string>;
  /** The writer refused or failed after `recordAuto`. */
  failAuto(change: string, error: unknown): Promise<void>;
  /** Present only in the session transaction that owns the writer and card. */
  recordMaintenance?(input: {
    name: string;
    args: Readonly<Record<string, unknown>>;
    classification: MemberPiClassification;
    value: unknown;
  }): Promise<void>;
}

/**
 * Principals minted for a member Pi session. A WeakMap, not a field: only
 * `bindMemberPiPrincipal` can mark a principal, so nothing an MCP client
 * sends, and no actor attribution, can claim or shed Pi status.
 */
const bindings = new WeakMap<Principal, MemberPiBinding>();
const approvals = new WeakMap<Principal, MemberPiCall>();

export function bindMemberPiPrincipal(
  principal: Principal,
  binding: MemberPiBinding,
): Principal {
  if (principal.delegation)
    throw new Error("A member Pi session never carries a Run delegation");
  bindings.set(principal, binding);
  return principal;
}

export const memberPiBindingOf = (principal: Principal) =>
  bindings.get(principal);

/** A real member's approval is limited to the single reviewed tool call. */
export function bindMemberPiApproval(
  principal: Principal,
  call: MemberPiCall,
): Principal {
  if (principal.delegation || bindings.has(principal))
    throw new Error("Only the member may approve a Pi call");
  approvals.set(principal, call);
  return principal;
}

/** Recheck the actual registered action's ceiling when replaying approval. */
function assertMemberPiApproval(
  approved: MemberPiCall,
  facts: MemberPiCallFacts,
): void {
  if (
    facts.kind !== "mutation" ||
    facts.name !== `${approved.tool}.${approved.action}` ||
    canonicalJson(jsonSnapshot.parse(facts.args)) !==
      canonicalJson(jsonSnapshot.parse(approved.input))
  )
    throw refused("This call differs from the member's approval.");
  const operation = recognizeSafeMemberOperation(facts.name, facts.args);
  const leased = new Set(
    operation?.kind === "maintenance" ? [operation.projectId] : [],
  );
  const decision = classifyMemberPiCall(facts, { leased, tainted: true });
  if (decision.risk === "never") throw refused(decision.detail);
}

/** What the adapter does with a Pi call. */
type MemberPiGateOutcome =
  | { kind: "run" }
  | { kind: "staged"; change: MemberPiChange }
  | {
      kind: "auto";
      /** Run the writer, keeping the Undo row honest about its outcome. */
      around<T>(write: () => Promise<T>): Promise<T>;
    };

const refused = (detail: string) =>
  createAppError("RUN_CONTROL_REFUSED", `Member Pi: ${detail}`);

/** Ordinary MCP calls need no Pi facts. Keep approval and binding checks here. */
export async function gateMemberPiCall(
  principal: Principal,
  readFacts: () => MemberPiCallFacts,
): Promise<MemberPiGateOutcome> {
  const binding = memberPiBindingOf(principal);
  const approval = approvals.get(principal);
  if (!binding && !approval) return { kind: "run" };

  const facts = readFacts();
  if (approval) assertMemberPiApproval(approval, facts);
  return binding ? gateBoundCall(binding, facts) : { kind: "run" };
}

/**
 * Hold one Pi call to its classification before any writer runs: `never`
 * throws, `approve` stages the call and returns the card, and `auto` runs
 * only after its Undo is recorded. Reads that pass run as usual.
 */
async function gateBoundCall(
  binding: MemberPiBinding,
  call: MemberPiCallFacts,
): Promise<MemberPiGateOutcome> {
  const operation = recognizeSafeMemberOperation(call.name, call.args);
  const id =
    operation?.kind === "maintenance" ? operation.projectId : call.args.id;
  if (
    typeof id === "string" &&
    binding.leased.has(id) &&
    !(await binding.stillLeased(id))
  )
    throw refused("This record is no longer open in the session.");
  const decision = classifyMemberPiCall(call, {
    leased: binding.leased,
    tainted: call.kind === "mutation" ? await binding.tainted() : false,
  });
  const { edit, maintenance, ...classification } = decision;
  if (classification.risk === "never") throw refused(classification.detail);
  if (classification.risk === "approve")
    return {
      kind: "staged",
      change: await binding.stage({
        name: call.name,
        args: call.args,
        classification,
      }),
    };
  if (call.kind === "query") return { kind: "run" };
  if (call.composite) throw refused("A composite cannot run automatically.");
  if (maintenance) {
    const { recordMaintenance } = binding;
    if (!recordMaintenance)
      throw refused("The Project must be open in the locked session.");
    return {
      kind: "auto",
      around: async (write) => {
        const value = await write();
        await recordMaintenance({
          name: call.name,
          args: call.args,
          classification,
          value,
        });
        return value;
      },
    };
  }
  if (!edit) throw refused("an automatic write must name its Undo.");
  const before = await binding.snapshot(edit);
  if (!before)
    return {
      kind: "staged",
      change: await binding.stage({
        name: call.name,
        args: call.args,
        classification: {
          risk: "approve",
          reason: "unreviewed_field",
          detail: `The current value of ${edit.id} could not be read for Undo.`,
        },
      }),
    };
  const change = await binding.recordAuto({
    name: call.name,
    args: call.args,
    classification,
    undo: { entity: edit.entity, id: edit.id, before, after: edit.after },
  });
  return {
    kind: "auto",
    around: async (write) => {
      try {
        return await write();
      } catch (error) {
        try {
          await binding.failAuto(change, error);
        } catch (transitionError) {
          reportServerError(transitionError, {
            operation: call.name,
            stage: "member-pi.failAuto",
          });
        }
        throw error;
      }
    },
  };
}

/** The structured answer a staged call returns to the Pi in place of the write. */
export const stagedAnswer = (change: MemberPiChange) => ({
  staged: true,
  change: change.id,
  risk: change.classification.risk,
  reason: change.classification.reason,
  next: "The member approves or rejects this change on its card. Do not retry it; continue with other work or end the turn.",
});
