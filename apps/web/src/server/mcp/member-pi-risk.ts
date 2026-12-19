import {
  MEMBER_PI_MONEY_ENTITIES,
  type MemberPiClassification,
  type MemberPiRiskReason,
  isMoneyField,
  reversibleEditFields,
} from "@cubby/schemas/member-pi";

import type { PiRiskDeclaration } from "~/contracts/define";

/**
 * Member Pi policy for MCP actions that no contract member's `piRisk`
 * declares (ADR 0031; enforced by `server/mcp/member-pi-gate.ts`). Keys are
 * `tool` (every action) or `tool.action`.
 *
 * - `kernel` ceilings for the entity verbs. `reversible` lets the gate grant
 *   `auto` to an `entity.update` whose fields are all reversible non-money
 *   fields (`MEMBER_PI_REVERSIBLE_FIELDS`); otherwise it is `approve`.
 * - `never`: raw database access, credentials and provider gates, upload
 *   plumbing, and mail-history switches stay with the member.
 * - Direct reads are limited to member-authored fields. Search, imported
 *   records and newly introduced queries must pass through extraction.
 */
const MCP_PI_POLICY = {
  kernel: {
    "entity.create": { risk: "approve", reason: "create" },
    "entity.update": { risk: "reversible", reason: "reversible_edit" },
    "entity.delete": { risk: "approve", reason: "delete" },
    "entity.merge": { risk: "approve", reason: "merge" },
    "entity.bulkUpdate": { risk: "approve", reason: "bulk" },
    "entity.commands": { risk: "approve", reason: "bulk" },
    "entity.link": { risk: "approve", reason: "relation" },
    "entity.unlink": { risk: "approve", reason: "relation" },
    "entity.resolve": { risk: "approve", reason: "create" },
  },
  never: [
    "maintenance",
    "maintenance_read",
    "ai_funding",
    "activity.delete_unused",
    "image.create_file_upload",
    "image.attach_file",
    "machinery.run_scheduled_job_now",
    "purchase_import.set_mail_history",
    "purchase_import.set_mail_import",
    "purchase_import.crawl_mail_history",
    "purchase_import.advance_mail_backfill",
  ],
  directRead: "entity_read.get",
} as const satisfies {
  kernel: Readonly<
    Record<
      string,
      {
        risk: "approve" | "reversible";
        reason:
          | "create"
          | "reversible_edit"
          | "delete"
          | "merge"
          | "bulk"
          | "relation";
      }
    >
  >;
  never: readonly string[];
  directRead: string;
};

/** One tool call as the gate sees it, after the action's own input parse. */
export type MemberPiCallFacts = {
  /** `tool.action`, as the MCP adapter names it. */
  name: string;
  kind: "query" | "mutation";
  /** The contract member's `piRisk`, when an operation backs the action. */
  declared: PiRiskDeclaration | undefined;
  openWorld: boolean;
  destructive: boolean;
  args: Readonly<Record<string, unknown>>;
};

/** What the session knows when the call arrives. */
export type MemberPiSessionFacts = {
  /** Record shortcodes the member leased to this session. */
  leased: ReadonlySet<string>;
  /** The session has seen untrusted content. */
  tainted: boolean;
};

/** An `auto` edit's Undo target: the fields it writes on one record. */
export type ReversibleEdit = {
  entity: string;
  id: string;
  after: Record<string, string | null>;
};

export type MemberPiDecision = MemberPiClassification & {
  edit?: ReversibleEdit;
};

const decide = (
  risk: MemberPiDecision["risk"],
  reason: MemberPiRiskReason,
  detail: string,
  edit?: ReversibleEdit,
): MemberPiDecision => ({ risk, reason, detail, ...(edit && { edit }) });

const MONEY_TOOLS = new Set([
  "finance",
  "spending_classification_write",
  "data_exception",
]);

const listed = (list: readonly string[], name: string) => {
  const [tool] = name.split(".");
  return list.includes(name) || (tool !== undefined && list.includes(tool));
};

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const text = (value: unknown) =>
  typeof value === "string" ? value : undefined;

const TRACE_READ = "entity_graph_read.trace";
const RECORD_CHECKS_READ = "activity_read.record_checks";

/** Whether a read returns text from outside the household. */
function untrustedRead(facts: MemberPiCallFacts): boolean {
  if (facts.name === TRACE_READ)
    return facts.openWorld || facts.args.referencesOnly !== true;
  if (facts.name === RECORD_CHECKS_READ)
    return facts.openWorld || typeof facts.args.id !== "string";
  if (facts.openWorld || facts.name !== MCP_PI_POLICY.directRead) return true;
  const { entity, fields } = facts.args;
  return (
    typeof entity !== "string" ||
    !Array.isArray(fields) ||
    !fields.every((field): field is string => typeof field === "string") ||
    !reversibleEditFields(entity, fields)
  );
}

function reversibleEdit(
  facts: MemberPiCallFacts,
  session: MemberPiSessionFacts,
): MemberPiDecision {
  const entity = text(facts.args.entity);
  const id = text(facts.args.id);
  const data = record(facts.args.data);
  if (!entity || !id || !data)
    return decide("approve", "unreviewed_field", "The edit names no record.");
  const fields = Object.keys(data);
  if (
    MEMBER_PI_MONEY_ENTITIES.has(entity) ||
    fields.some((field) => isMoneyField(field))
  )
    return decide(
      "approve",
      "money",
      `Editing ${entity} money fields needs your approval.`,
    );
  const after: Record<string, string | null> = {};
  for (const [field, value] of Object.entries(data)) {
    if (value !== null && typeof value !== "string")
      return decide(
        "approve",
        "unreviewed_field",
        `${entity}.${field} is not a plain text value Undo can restore.`,
      );
    after[field] = value;
  }
  if (!reversibleEditFields(entity, fields))
    return decide(
      "approve",
      "unreviewed_field",
      `${fields.map((field) => `${entity}.${field}`).join(", ")} ${fields.length === 1 ? "is" : "are"} not on the reversible-edit list.`,
    );
  if (!session.leased.has(id))
    return decide(
      "approve",
      "outside_session",
      `${id} is not one of this session's records.`,
    );
  if (session.tainted)
    return decide(
      "approve",
      "tainted_session",
      "This session read untrusted content, so every change needs your approval.",
    );
  return decide(
    "auto",
    "reversible_edit",
    `Reversible edit of ${fields.join(", ")} on ${id}; Undo restores the prior value.`,
    { entity, id, after },
  );
}

/**
 * Classify one Pi tool call. Fail-closed: a call this does not recognize as
 * a read or a reversible edit needs a card, and a `never` listing wins over
 * everything. Untrusted text can only raise the level, because taint is a
 * session fact the call cannot clear.
 */
export function classifyMemberPiCall(
  facts: MemberPiCallFacts,
  session: MemberPiSessionFacts,
): MemberPiDecision {
  const [tool = "", action = ""] = facts.name.split(".");
  if (!tool || !action)
    return decide(
      "never",
      "unknown_action",
      `${facts.name} is not a tool action.`,
    );
  if (tool.startsWith("member_pi"))
    return decide(
      "never",
      "self_approval",
      "A Pi session cannot decide or undo its own changes.",
    );
  if (listed(MCP_PI_POLICY.never, facts.name) || facts.declared === "never")
    return decide(
      "never",
      "declared",
      `${facts.name} stays with the member; do it in Cubby directly.`,
    );
  if (facts.kind === "query") {
    if (
      (facts.name === MCP_PI_POLICY.directRead ||
        facts.name === TRACE_READ ||
        facts.name === RECORD_CHECKS_READ) &&
      (typeof facts.args.id !== "string" || !session.leased.has(facts.args.id))
    )
      return decide(
        "never",
        "outside_session",
        "Select this record in the session before reading it.",
      );
    return untrustedRead(facts)
      ? decide(
          "never",
          "untrusted_read",
          `${facts.name} returns untrusted text. Ask the extractor for the fields you need instead.`,
        )
      : decide("auto", "read", "Reads run at once.");
  }
  const kernel: { risk: string; reason: MemberPiRiskReason } | undefined =
    MCP_PI_POLICY.kernel[facts.name as keyof typeof MCP_PI_POLICY.kernel];
  if (kernel) {
    if (kernel.risk === "reversible") return reversibleEdit(facts, session);
    const entity = text(facts.args.entity);
    if (entity && MEMBER_PI_MONEY_ENTITIES.has(entity))
      return decide(
        "approve",
        "money",
        `${facts.name} on ${entity} moves money.`,
      );
    return decide(
      "approve",
      kernel.reason,
      `${facts.name} needs your approval.`,
    );
  }
  if (MONEY_TOOLS.has(tool))
    return decide(
      "approve",
      "money",
      `${facts.name} moves money or its evidence.`,
    );
  if (facts.name === "run.lifecycle")
    return decide(
      "approve",
      "run_control",
      "Pausing, resuming or stopping a Run needs your instruction.",
    );
  if (facts.destructive)
    return decide("approve", "delete", `${facts.name} removes household data.`);
  return decide("approve", "declared", `${facts.name} needs your approval.`);
}
