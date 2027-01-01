import { locationUpdateData } from "@cubby/schemas/entity-contracts/location";
import { plantUpdateData } from "@cubby/schemas/entity-contracts/plant";
import { projectUpdateData } from "@cubby/schemas/entity-contracts/project";
import { recipeUpdateData } from "@cubby/schemas/entity-contracts/recipe";
import { taskUpdateData } from "@cubby/schemas/entity-contracts/task";
import { MEMBER_PI_REVERSIBLE_FIELDS } from "@cubby/schemas/member-pi";
import { describe, expect, it } from "vite-plus/test";

import {
  classifyMemberPiCall,
  type MemberPiCallFacts,
  type MemberPiSessionFacts,
  recognizeSafeMemberOperation,
} from "./member-pi-risk";

const leased: MemberPiSessionFacts = {
  leased: new Set(["TSK-2ABC", "EXP-3DEF", "EML-4GHJ"]),
  tainted: false,
};
const tainted: MemberPiSessionFacts = { ...leased, tainted: true };

const call = (
  name: string,
  args: Record<string, unknown> = {},
  overrides: Partial<MemberPiCallFacts> = {},
): MemberPiCallFacts => ({
  name,
  kind: "mutation",
  declared: undefined,
  openWorld: false,
  destructive: false,
  args,
  ...overrides,
});

const rename = (
  id = "TSK-2ABC",
  data: Record<string, unknown> = { name: "Synthetic chore" },
) => call("entity.update", { entity: "task", id, data });

const maintenance = {
  projectId: "PRJ-2ABC",
  name: "Change filter",
  trade: "mechanical",
  completedOn: "2030-03-02",
  evidenceRef: "synthetic:filter-change:2030-03-02",
};

describe("member Pi risk", () => {
  it("recognizes only the maintenance contract and the plain-text edit shape", () => {
    expect(
      recognizeSafeMemberOperation(
        "entity.record_maintenance_occurrence",
        maintenance,
      ),
    ).toMatchObject({ kind: "maintenance", projectId: maintenance.projectId });
    expect(
      recognizeSafeMemberOperation(rename().name, rename().args),
    ).toMatchObject({ kind: "textEdit" });
    expect(
      recognizeSafeMemberOperation("entity.record_maintenance_occurrence", {
        ...maintenance,
        approved: true,
      }),
    ).toBeNull();
    expect(
      recognizeSafeMemberOperation("entity.update", {
        ...rename().args,
        commands: [],
      }),
    ).toBeNull();
    expect(
      recognizeSafeMemberOperation("entity.commands", {
        commands: [rename().args],
      }),
    ).toBeNull();
  });

  it("honors leases, taint, explicit decisions and tool ceilings for maintenance", () => {
    const session = { ...leased, leased: new Set([maintenance.projectId]) };
    const request = call("entity.record_maintenance_occurrence", maintenance);
    expect(classifyMemberPiCall(request, session)).toMatchObject({
      risk: "auto",
      reason: "maintenance",
    });
    expect(classifyMemberPiCall(request, leased)).toMatchObject({
      risk: "never",
      reason: "outside_session",
    });
    expect(
      classifyMemberPiCall(request, { ...session, tainted: true }),
    ).toMatchObject({ risk: "approve", reason: "tainted_session" });
    expect(
      classifyMemberPiCall(
        {
          ...request,
          args: {
            ...maintenance,
            distinctFrom: [{ taskId: "TSK-2ABC", revision: "a".repeat(64) }],
          },
        },
        session,
      ),
    ).toMatchObject({ risk: "approve", reason: "distinct_maintenance" });
    expect(
      classifyMemberPiCall(
        {
          ...request,
          args: {
            ...maintenance,
            distinctFrom: [{ taskId: "TSK-2ABC", revision: "stale-id-only" }],
          },
        },
        session,
      ),
    ).toMatchObject({ risk: "never", reason: "unreviewed_field" });
    expect(
      classifyMemberPiCall({ ...request, declared: "approve" }, session).risk,
    ).toBe("approve");
    expect(
      classifyMemberPiCall({ ...request, declared: "never" }, session).risk,
    ).toBe("never");
    expect(
      classifyMemberPiCall(
        call("entity.correct_maintenance_occurrence", maintenance),
        session,
      ).risk,
    ).toBe("never");
    expect(
      classifyMemberPiCall({ ...rename(), declared: "approve" }, leased).risk,
    ).toBe("approve");
  });

  it("grants auto only to a reversible text edit of a leased record in a clean session", () => {
    const decision = classifyMemberPiCall(rename(), leased);
    expect(decision).toMatchObject({ risk: "auto", reason: "reversible_edit" });
    expect(decision.edit).toEqual({
      entity: "task",
      id: "TSK-2ABC",
      after: { name: "Synthetic chore" },
    });
  });

  it("never lets untrusted content grant authority: a tainted session stages every write", () => {
    expect(classifyMemberPiCall(rename(), tainted)).toMatchObject({
      risk: "approve",
      reason: "tainted_session",
    });
    // Taint cannot lower a refusal either.
    expect(
      classifyMemberPiCall(call("maintenance.do_sql_write"), tainted).risk,
    ).toBe("never");
  });

  it("stages edits outside the session's lease", () => {
    expect(classifyMemberPiCall(rename("TSK-9ZZZ"), leased)).toMatchObject({
      risk: "approve",
      reason: "outside_session",
    });
  });

  it("stages money entities, money-named fields and unlisted fields", () => {
    expect(
      classifyMemberPiCall(
        call("entity.update", {
          entity: "expense",
          id: "EXP-3DEF",
          data: { notes: "synthetic" },
        }),
        leased,
      ),
    ).toMatchObject({ risk: "approve", reason: "money" });
    expect(
      classifyMemberPiCall(rename("TSK-2ABC", { estimatedCost: "12" }), leased),
    ).toMatchObject({ risk: "approve", reason: "money" });
    expect(
      classifyMemberPiCall(rename("TSK-2ABC", { status: "done" }), leased),
    ).toMatchObject({ risk: "approve", reason: "unreviewed_field" });
    expect(
      classifyMemberPiCall(rename("TSK-2ABC", { name: 3 }), leased),
    ).toMatchObject({ risk: "approve", reason: "unreviewed_field" });
  });

  it.each([
    ["entity.delete", "delete"],
    ["entity.merge", "merge"],
    ["entity.create", "create"],
    ["entity.bulkUpdate", "bulk"],
    ["entity.commands", "bulk"],
    ["entity.link", "relation"],
  ] as const)("stages %s for approval", (name, reason) => {
    expect(
      classifyMemberPiCall(
        call(name, { entity: "task", ids: ["TSK-2ABC"] }),
        leased,
      ),
    ).toMatchObject({ risk: "approve", reason });
  });

  it("stages money tools, run control and destructive operations", () => {
    expect(
      classifyMemberPiCall(call("finance.book_transaction"), leased),
    ).toMatchObject({
      risk: "approve",
      reason: "money",
    });
    expect(classifyMemberPiCall(call("run.command"), leased)).toMatchObject({
      risk: "approve",
      reason: "run_control",
    });
    expect(
      classifyMemberPiCall(
        call("nutrition.delete_cookbook", {}, { destructive: true }),
        leased,
      ),
    ).toMatchObject({ risk: "approve", reason: "delete" });
    expect(classifyMemberPiCall(call("shipments.record"), leased).risk).toBe(
      "approve",
    );
  });

  it("refuses never-listed tools, declared never, self-approval and malformed names", () => {
    for (const name of [
      "maintenance.do_sql_write",
      "maintenance_read.do_sql_read",
      "ai_funding.reset_funding_refusal",
      "purchase_import.set_mail_history",
    ])
      expect(classifyMemberPiCall(call(name), leased).risk).toBe("never");
    expect(
      classifyMemberPiCall(call("run.sweep", {}, { declared: "never" }), leased)
        .risk,
    ).toBe("never");
    expect(
      classifyMemberPiCall(call("member_pi.decide"), leased),
    ).toMatchObject({
      risk: "never",
      reason: "self_approval",
    });
    expect(classifyMemberPiCall(call("entity"), leased).reason).toBe(
      "unknown_action",
    );
  });

  it("runs household reads but routes untrusted reads to the extractor", () => {
    const read = (name: string, args = {}, openWorld = false) =>
      classifyMemberPiCall(
        call(name, args, { kind: "query", openWorld }),
        leased,
      );
    expect(
      read("entity_read.get", {
        entity: "task",
        id: "TSK-2ABC",
        fields: ["name"],
      }),
    ).toMatchObject({
      risk: "auto",
      reason: "read",
    });
    expect(
      read("entity_read.get", { entity: "email", id: "EML-4GHJ" }),
    ).toMatchObject({
      risk: "never",
      reason: "untrusted_read",
    });
    expect(read("purchase_import_read.mail_read").reason).toBe(
      "untrusted_read",
    );
    for (const name of [
      "search_read.global",
      "search_read.documents",
      "unknown_read.new_query",
    ])
      expect(read(name).reason).toBe("untrusted_read");
    for (const id of [undefined, "TSK-9ZZZ"]) {
      expect(
        read("entity_read.get", { entity: "task", id, fields: ["name"] }),
      ).toMatchObject({ risk: "never", reason: "outside_session" });
    }
    expect(read("shop_read.order_payload").reason).toBe("untrusted_read");
    expect(
      read("activity_read.record_checks", { id: "TSK-2ABC" }),
    ).toMatchObject({
      risk: "auto",
      reason: "read",
    });
    expect(
      read("activity_read.record_checks", { id: "TSK-2ABC" }, true),
    ).toMatchObject({
      risk: "never",
      reason: "untrusted_read",
    });
    for (const id of [undefined, "TSK-9ZZZ"]) {
      expect(read("activity_read.record_checks", { id })).toMatchObject({
        risk: "never",
        reason: "outside_session",
      });
    }
    for (const name of ["activity_read.causes", "activity_read.new_query"]) {
      expect(read(name, { id: "TSK-2ABC" })).toMatchObject({
        risk: "never",
        reason: "untrusted_read",
      });
    }
  });

  it("lists only fields each entity's update contract accepts as plain text", () => {
    const schemas = {
      task: taskUpdateData,
      project: projectUpdateData,
      location: locationUpdateData,
      recipe: recipeUpdateData,
      plant: plantUpdateData,
    } as const;
    // Unknown keys are stripped, so a declared field is one that survives.
    expect(taskUpdateData.parse({ notAField: "x" })).not.toHaveProperty(
      "notAField",
    );
    for (const [entity, fields] of Object.entries(MEMBER_PI_REVERSIBLE_FIELDS))
      for (const field of fields) {
        const schema = schemas[entity as keyof typeof schemas];
        expect(
          schema.parse({ [field]: "Synthetic text" }),
          `${entity}.${field}`,
        ).toHaveProperty(field, "Synthetic text");
      }
  });
});
