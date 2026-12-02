import type { AgentToolArguments } from "@cubby/schemas/import-run-agent";
import { expect, it } from "vitest";

import { assertPiControl } from "~/server/domains/run/repo/agent-capabilities";

it.each([
  ["run.discover_mail", { paidAllowed: true }],
  ["ai_funding.set_budget", {}],
  ["ai_funding.reset_funding_refusal", {}],
  ["ai.resume_automatic_work", {}],
  ["run.lifecycle", { controlAction: "run_now_paid" }],
  ["machinery.decide_cluster", { remember: true }],
  ["machinery.drain_now", {}],
  ["machinery.decide", {}],
  ["purchase_import.mail_resolve", { disposition: { kind: "unrelated" } }],
  ["entity.merge", { entity: "ingredient" }],
  ["maintenance.prune_orphaned_clients", {}],
  ["activity.delete_unused", {}],
  ["image.cull_pending_images", {}],
  ["nutrition.delete_cookbook", {}],
  ["entity.delete", {}],
  ["entity.bulk_discard", {}],
  [
    "machinery.decide",
    {
      entity: "financialTransaction",
      decisions: [{ channel: "identity", kind: "same" }],
    },
  ],
] satisfies Array<[string, AgentToolArguments]>)(
  "requires the member for %s",
  (action, input) => {
    expect(() => assertPiControl(action, input)).toThrow("member");
  },
);
