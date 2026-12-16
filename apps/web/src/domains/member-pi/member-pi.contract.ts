import { runShortcode } from "@cubby/schemas/identifiers";
import { memberPiChange, memberPiSession } from "@cubby/schemas/member-pi";
import { z } from "zod";

import { defineContract, mutation, query } from "~/contracts/define";

const session = z.strictObject({ run: runShortcode });
const change = z.strictObject({ run: runShortcode, change: z.uuid() });

/** Every write a decided or undone change can make; the session read refreshes with them. */
const changeRipple = [
  "runOnly",
  "task",
  "project",
  "location",
  "recipe",
  "plant",
  "product",
  "purchase",
  "expense",
  "vendor",
  "financialTransaction",
] as const;

/**
 * Member Pi sessions (ADR 0031): a member-started in-app agent over the
 * records they selected. Every Pi tool call passes the server's risk gate
 * (`server/mcp/member-pi-gate.ts`): reads and reversible non-money edits run,
 * other writes stage approval cards, and some actions are refused.
 *
 * These operations are the member's own controls, so none is exposed over
 * MCP and every one is `piRisk: "never"`: a Pi can never start a session,
 * approve, reject or undo its own changes.
 */
export const memberPiContract = defineContract(
  "memberPi",
  {
    start: mutation({
      note: "Starts the member's own Pi session; a Pi never starts one",
      native: true,
      piRisk: "never",
      input: z.strictObject({
        records: z.array(z.string().min(1)).min(1).max(20),
      }),
      output: z.object({ run: runShortcode }),
      invalidates: ["runOnly"],
    }),
    read: query({
      native: true,
      nativeModels: { output: "json" },
      piRisk: "never",
      input: session,
      output: memberPiSession,
      cache: { tags: [["run"]], profile: "live-status" },
    }),
    send: mutation({
      note: "The member's message to their Pi; model-backed and member-only",
      native: true,
      nativeModels: { output: "json" },
      modelBacked: true,
      piRisk: "never",
      input: session.extend({ message: z.string().trim().min(1).max(4000) }),
      output: memberPiSession,
      invalidates: [...changeRipple],
    }),
    decide: mutation({
      note: "Only the member approves or rejects a Pi's staged change",
      native: true,
      nativeModels: { output: "json" },
      piRisk: "never",
      input: change.extend({ decision: z.enum(["approve", "reject"]) }),
      output: memberPiChange,
      invalidates: [...changeRipple],
    }),
    undo: mutation({
      note: "Only the member undoes a Pi's applied edit",
      native: true,
      nativeModels: { output: "json" },
      piRisk: "never",
      input: change,
      output: memberPiChange,
      invalidates: [...changeRipple],
    }),
    end: mutation({
      note: "Ends the member's own Pi session and expires its pending cards",
      native: true,
      piRisk: "never",
      input: session,
      output: z.object({ ended: z.boolean() }),
      invalidates: ["runOnly"],
    }),
  },
  { exposure: "view" },
);
