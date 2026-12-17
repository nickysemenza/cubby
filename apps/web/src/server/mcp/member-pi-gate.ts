import type {
  MemberPiChange,
  MemberPiClassification,
  MemberPiUndo,
} from "@cubby/schemas/member-pi";

import type { PiRiskDeclaration } from "~/contracts/define";
import { createAppError } from "~/server/errors/app-error";
import type { Principal } from "~/server/http/authenticate";
import {
  classifyMemberPiCall,
  type MemberPiCallFacts,
  type ReversibleEdit,
} from "~/server/mcp/member-pi-risk";

/**
 * What the MCP adapter needs from a member Pi session. The member-pi domain
 * builds one per turn; the adapter never sees the database rows behind it.
 */
export interface MemberPiBinding {
  readonly run: string;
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
  snapshot(edit: ReversibleEdit): Promise<MemberPiUndo["before"] | null>;
  /** Record an `auto` edit with its Undo before the writer runs. */
  recordAuto(input: {
    name: string;
    args: Readonly<Record<string, unknown>>;
    classification: MemberPiClassification;
    undo: MemberPiUndo;
  }): Promise<string>;
  /** The writer refused or failed after `recordAuto`. */
  failAuto(change: string, error: unknown): Promise<void>;
}

/**
 * Principals minted for a member Pi session. A WeakMap, not a field: only
 * `bindMemberPiPrincipal` can mark a principal, so nothing an MCP client
 * sends, and no actor attribution, can claim or shed Pi status.
 */
const bindings = new WeakMap<Principal, MemberPiBinding>();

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

/** What the adapter does with a Pi call. */
export type MemberPiGateOutcome =
  | { kind: "run" }
  | { kind: "staged"; change: MemberPiChange }
  | {
      kind: "auto";
      /** Run the writer, keeping the Undo row honest about its outcome. */
      around<T>(write: () => Promise<T>): Promise<T>;
    };

const refused = (detail: string) =>
  createAppError("RUN_CONTROL_REFUSED", `Member Pi: ${detail}`);

/**
 * Hold one Pi call to its classification before any writer runs: `never`
 * throws, `approve` stages the call and returns the card, and `auto` runs
 * only after its Undo is recorded. Reads that pass run as usual.
 */
export async function gateMemberPiCall(
  binding: MemberPiBinding,
  call: {
    name: string;
    kind: "query" | "mutation";
    declared: PiRiskDeclaration | undefined;
    openWorld: boolean;
    destructive: boolean;
    args: Readonly<Record<string, unknown>>;
  },
): Promise<MemberPiGateOutcome> {
  const id = call.args.id;
  if (
    typeof id === "string" &&
    binding.leased.has(id) &&
    !(await binding.stillLeased(id))
  )
    throw refused("This record is no longer open in the session.");
  const facts: MemberPiCallFacts = call;
  const decision = classifyMemberPiCall(facts, {
    leased: binding.leased,
    tainted: call.kind === "mutation" ? await binding.tainted() : false,
  });
  const { edit, ...classification } = decision;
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
        await binding.failAuto(change, error);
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
