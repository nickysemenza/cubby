import { describe, expect, it } from "vite-plus/test";

import { mock } from "~/lib/test/mock-schema";
import { loadEntityReadBinding } from "~/server/entity-kernel/read-binding";
import {
  DECLARED_EDGE_DELETE_POLICIES,
  DECLARED_EDGE_MERGE_POLICIES,
} from "~/server/generated/declared-edges.gen";
import {
  ENTITY_SCHEMA_BINDINGS,
  ENTITY_REPOSITORY_READ_SCHEMAS,
} from "~/server/generated/entity-bindings.gen";
import { generatedEntityKernelContractCases } from "~/server/generated/entity-kernel-entities.gen";
import { ENTITY_KERNEL_BINDINGS } from "~/server/generated/entity-kernel-runtime.gen";

import {
  entityDeleteResultSchema,
  entityBrowserMutationResultSchema,
} from "./contracts";

describe("entity kernel bindings", () => {
  it("loads every read-schema key through each repository's declared read", async () => {
    for (const binding of Object.values(ENTITY_KERNEL_BINDINGS)) {
      const loaded = await loadEntityReadBinding(binding.entity);
      expect(loaded.schemas).toBe(ENTITY_SCHEMA_BINDINGS[binding.entity]);
      expect(loaded.repository.scaffold).toBe(binding.repository.scaffold);
      expect(loaded.repository.scaffold.readSchema).toBe(
        ENTITY_REPOSITORY_READ_SCHEMAS[binding.entity],
      );
    }
    const failures = Object.values(ENTITY_KERNEL_BINDINGS).flatMap(
      (binding) => {
        try {
          expect(binding.repository.scaffold.fields).toBeDefined();
          return [];
        } catch (error) {
          return [String(error instanceof Error ? error.message : error)];
        }
      },
    );
    expect(failures).toEqual([]);
  });

  it("preserves workflow deletes without enabling operations on immutable records", () => {
    expect(ENTITY_KERNEL_BINDINGS.cookbook.lifecycle.delete).toBe(
      DECLARED_EDGE_DELETE_POLICIES.cookbook,
    );
    expect(ENTITY_KERNEL_BINDINGS.cookbook.repository.delete).toBeUndefined();
    expect(ENTITY_KERNEL_BINDINGS.email.lifecycle).toEqual({ delete: {} });
    expect(
      ENTITY_KERNEL_BINDINGS.deviceInstall.lifecycle.merge,
    ).toBeUndefined();
    expect(ENTITY_KERNEL_BINDINGS.plant.lifecycle.merge).toBe(
      DECLARED_EDGE_MERGE_POLICIES.plant,
    );
  });

  it("exposes repository writes only for declared kernel actions", () => {
    for (const { entity, repository } of Object.values(
      ENTITY_KERNEL_BINDINGS,
    )) {
      const actions: readonly string[] =
        generatedEntityKernelContractCases[entity].actions;
      for (const action of ["create", "update", "delete"] as const) {
        expect(
          typeof repository[action] === "function",
          `${entity}.${action}`,
        ).toBe(actions.includes(action));
      }
    }
  });

  it("keeps merge capability and incoming-edge policy inseparable", () => {
    const mergeable = Object.values(ENTITY_KERNEL_BINDINGS).filter(
      (binding) => binding.mergeOperation,
    );
    for (const binding of mergeable) {
      expect(binding.lifecycle.merge).toBeDefined();
      expect(
        entityBrowserMutationResultSchema.safeParse({
          action: "merge",
          entity: binding.entity,
          item: mock(binding.schemas.output, {
            seed: 1,
            overrides:
              binding.entity === "product" ? { externalIds: [] } : undefined,
          }),
          mergeSummary: { merged: 1 },
          sideEffects: {},
        }).success,
      ).toBe(true);
    }
  });

  it("requires concrete affected-edge counts on every delete result", () => {
    const result = {
      action: "delete" as const,
      entity: "project" as const,
      deletedReferences: [{ entity: "project" as const, id: "PRJ-4K7M" }],
      affectedEdges: [
        {
          edge: "EntityAttachment.entityId",
          effect: "soft-delete" as const,
          changed: 2,
        },
      ],
      sideEffects: {},
    };
    expect(entityDeleteResultSchema.safeParse(result).success).toBe(true);
    expect(
      entityDeleteResultSchema.safeParse({
        ...result,
        affectedEdges: [{ ...result.affectedEdges[0], changed: null }],
      }).success,
    ).toBe(false);
  });
});
