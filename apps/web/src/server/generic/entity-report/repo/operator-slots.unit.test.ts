import {
  isOperatorSlot,
  operatorSlotOf,
  reportSlot,
  worseOperatorHealth,
} from "@cubby/schemas/entity-report";
import { ENTITY_KEYS } from "@cubby/shared/entity-keys";
import { describe, expect, it } from "vite-plus/test";

import { ENTITY_REPORT_BINDINGS } from "~/server/generated/entity-kernel-bindings.gen";
import { reportFor } from "~/server/generic/entity-report/repo";

/** The entities whose automated pipelines carry a deep inspector (docs/guide/operator-inspector.md). */
const DEEP_INSPECTORS = [
  "email",
  "shipment",
  "shopOrder",
  "purchase",
  "financialTransaction",
  "sourceTransactionRecord",
  "product",
  "image",
  "recipe",
  "vendor",
  "meal",
] as const;

describe("operator slots", () => {
  it("declares and resolves an operator slot for every entity", async () => {
    await Promise.all(
      ENTITY_KEYS.map(async (entity) => {
        const slot = operatorSlotOf(entity);
        expect({ slot, declared: reportSlot.safeParse(slot).success }).toEqual({
          slot,
          declared: true,
        });
        expect(isOperatorSlot(slot)).toBe(true);
        const dependency = await reportFor(slot);
        expect({ slot, resolved: "load" in dependency }).toEqual({
          slot,
          resolved: true,
        });
      }),
    );
  }, 20_000);

  it("binds a deep inspector in each automated entity's domain", async () => {
    await Promise.all(
      DEEP_INSPECTORS.map(async (entity) => {
        const load = Object.entries(ENTITY_REPORT_BINDINGS).find(
          ([key]) => key === entity,
        )?.[1];
        expect({ entity, bound: load !== undefined }).toEqual({
          entity,
          bound: true,
        });
        const bindings = await load!();
        expect(Object.keys(bindings)).toContain(operatorSlotOf(entity));
      }),
    );
  }, 20_000);

  it("ranks health worst-first", () => {
    expect(worseOperatorHealth("ok", "warning")).toBe("warning");
    expect(worseOperatorHealth("stalled", "warning")).toBe("stalled");
    expect(worseOperatorHealth("error", "stalled")).toBe("error");
    expect(worseOperatorHealth("ok", "ok")).toBe("ok");
  });
});
