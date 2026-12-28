import type { DiagnosticKey } from "@cubby/schemas/entity-definitions/problems/problem-query";
import {
  problemQuery,
  problemQueryDeclarations,
} from "@cubby/schemas/entity-definitions/problems/problem-registry";
import { describe, expect, it } from "vite-plus/test";

import { diagnosticModules } from "~/server/generic/problems/service/problem-diagnostics.service";

import { compileProblemFilters } from "./problem-filter-semantics";
import { validateCompleteProblemRegistry } from "./problem-registry-validation";

describe("Problem Query server registry", () => {
  it("validates every declared Problem against its runtime capabilities", () => {
    const definitions = problemQueryDeclarations();
    expect(() => validateCompleteProblemRegistry(definitions)).not.toThrow();
    expect(problemQuery("duplicateVendors")?.source.kind).toBe("derived");
  });

  it("gives every definition explicit freshness and a legal continuation", () => {
    for (const definition of problemQueryDeclarations()) {
      expect(definition.freshness).toBeDefined();
      expect(definition.continuation.kind).toBe(
        definition.source.kind === "entity" ? "entity-list" : "none",
      );
    }
  });

  it("keeps every derived diagnostic explicit about its result contract", () => {
    const diagnostics = new Set<DiagnosticKey>();
    for (const definition of problemQueryDeclarations()) {
      if (definition.source.kind !== "derived") continue;

      expect(definition.executionLane).toBeTruthy();
      expect(definition.continuation.kind).toBe("none");
      expect(definition.source.diagnostic).toBeTruthy();
      expect(diagnostics.has(definition.source.diagnostic)).toBe(false);
      diagnostics.add(definition.source.diagnostic);
      expect(definition.source.grain).toBeTruthy();
      expect(definition.source.operations.length).toBeGreaterThan(0);
      const module = diagnosticModules.get(definition.source.diagnostic);
      expect(module?.definition).toMatchObject({
        key: definition.key,
        source: definition.source,
        freshness: definition.freshness,
        quality: { scoring: "unscored", exceptions: "forbidden" },
      });
    }
  });

  it("compiles every exact entity assembly for its ordinary list repository", () => {
    for (const definition of problemQueryDeclarations()) {
      if (definition.source.kind !== "entity") continue;
      const source = definition.source;
      expect(() =>
        compileProblemFilters(source.entity, source.filters),
      ).not.toThrow();
    }
  });

  it("resolves relative date bounds on the household's day", () => {
    expect(
      compileProblemFilters(
        "task",
        [{ id: "dueDate", value: "..@today-1d" }],
        "2026-03-01",
      ),
    ).toMatchObject({ dueTo: "2026-02-28" });
  });
});
