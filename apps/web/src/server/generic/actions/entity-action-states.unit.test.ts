import { actionAvailabilityRules } from "@cubby/schemas/action-availability";
import { entitySummary } from "@cubby/schemas/entity-summary";
import { describe, expect, it } from "vite-plus/test";

import { listEntities } from "~/entity/model/list-contracts";
import { ENTITY_REPOSITORY_READ_SCHEMAS } from "~/server/generated/entity-bindings.gen";

import {
  entityActionReadFields,
  entityActionStates,
  recordPageActionStates,
} from "./entity-action-states";

const stateOf = (
  entity: "vendor" | "task" | "expense" | "run",
  record: unknown,
  id: string,
) => entityActionStates(entity, record).find((action) => action.id === id);

describe("entityActionStates", () => {
  it("covers declared and kernel verbs, refusing an unmet requirement with its reason", () => {
    const ids = entityActionStates("vendor", {}).map((action) => action.id);
    expect(ids).toEqual(expect.arrayContaining(["edit", "fetchLogo", "merge"]));
    expect(stateOf("vendor", { website: null }, "fetchLogo")).toEqual({
      id: "fetchLogo",
      enabled: false,
      reason: actionAvailabilityRules.fetchLogo.requires.reason,
    });
    expect(
      stateOf("vendor", { website: "https://shop.example" }, "fetchLogo"),
    ).toEqual({ id: "fetchLogo", enabled: true, reason: null });
    expect(stateOf("vendor", { website: null }, "edit")?.enabled).toBe(true);
  });

  it("answers for every Add a record page declares, refusing one the write would refuse", () => {
    const add = (groupOnly: boolean) =>
      recordPageActionStates("productCategory", { groupOnly }).find(
        ({ id }) => id === "create:product",
      );
    expect(add(false)).toEqual({
      id: "create:product",
      enabled: true,
      reason: null,
    });
    expect(add(true)).toMatchObject({ enabled: false });
    expect(add(true)?.reason).toBeTruthy();
    for (const entity of listEntities) {
      const ids = recordPageActionStates(entity, {}).map(({ id }) => id);
      const answered = new Set(ids);
      expect(ids, `${entity} duplicate action states`).toHaveLength(
        answered.size,
      );
      const declared = entitySummary[entity].page.sections
        .flatMap(({ empty }) => [empty.keep, ...empty.offer])
        .filter((action) => action?.startsWith("create:"));
      for (const action of declared) expect(answered).toContain(action);
    }
  });

  it("refuses a preset write the record already carries", () => {
    expect(stateOf("task", { status: "done" }, "complete")).toEqual({
      id: "complete",
      enabled: false,
      reason: "Already done.",
    });
    expect(stateOf("task", { status: "todo" }, "complete")?.enabled).toBe(true);
  });

  it("refuses Receive unless the Product envelope resolves, ignoring a stale raw id", () => {
    const expense = (result: unknown) => ({
      id: "EXP-4K7M",
      productId: "PRD-OLD2",
      fields: {
        productId: {
          current: {
            assignment: null,
            controls: { kind: "readonly", reason: "computed" },
          },
          result,
        },
      },
    });
    const refused = {
      id: "receive",
      enabled: false,
      reason: actionAvailabilityRules.receive.requires.reason,
    };
    expect(stateOf("expense", { productId: null }, "receive")).toEqual(refused);
    expect(stateOf("expense", expense({ kind: "missing" }), "receive")).toEqual(
      refused,
    );
    expect(
      stateOf(
        "expense",
        expense({
          kind: "live",
          decision: {
            outcome: { kind: "empty", reason: "unset" },
            provenance: null,
          },
        }),
        "receive",
      ),
    ).toEqual(refused);
    expect(
      stateOf(
        "expense",
        expense({
          kind: "live",
          decision: {
            outcome: { kind: "value", value: "PRD-4K7M" },
            provenance: { kind: "computed" },
          },
        }),
        "receive",
      )?.enabled,
    ).toBe(true);
  });

  it("takes a Run's verbs from its offered commands and refuses the rest", () => {
    const pause = {
      id: "pause",
      label: "Pause",
      description: "Synthetic pause.",
      tone: "outline",
      confirm: false,
      revision: "synthetic",
    };
    const record = {
      availableCommands: [pause],
      commandRefusals: { retry: "Synthetic refusal" },
    };
    expect(stateOf("run", record, "pause")).toEqual({
      id: "pause",
      enabled: true,
      reason: null,
    });
    expect(stateOf("run", record, "retry")).toEqual({
      id: "retry",
      enabled: false,
      reason: "Synthetic refusal",
    });
    // A read without the command list refuses instead of guessing.
    for (const verb of ["pause", "resume", "retry", "restart"])
      expect(stateOf("run", { status: "running" }, verb)?.enabled).toBe(false);
    expect(entityActionReadFields("run")).toEqual(
      expect.arrayContaining(["availableCommands", "commandRefusals"]),
    );
  });

  it("reads each rule's field on every list that offers the verb", () => {
    expect(entityActionReadFields("expense")).toContain("productId");
    expect(entityActionReadFields("task")).toContain("status");
    for (const entity of listEntities) {
      const fields = entityActionReadFields(entity);
      const readable = ENTITY_REPOSITORY_READ_SCHEMAS[entity].schema.shape;
      for (const field of fields)
        expect(readable, `${entity}.${field}`).toHaveProperty(field);
    }
  });
});
