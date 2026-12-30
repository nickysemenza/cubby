import { entityManifest } from "@cubby/schemas/entity-manifest";
import { describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { mock } from "~/lib/test/mock-schema";
import { effectiveIncomingEdgePolicy } from "~/server/db/entity-incoming-edges";
import { lazySchema } from "~/server/entity-kernel/lazy-schema";
import {
  loadAllEntityBindings,
  loadEntityBinding,
  loadEntityOperations,
  loadEntityTimeline,
} from "~/server/entity-kernel/plugins";
import { loadEntityReadBinding } from "~/server/entity-kernel/read-binding";
import {
  getEntityLifecyclePolicy,
  getEntityLifecycleRegistry,
} from "~/server/entity-kernel/repo/entity-lifecycle-registry";
import {
  DECLARED_EDGE_DELETE_POLICIES,
  DECLARED_EDGE_MERGE_POLICIES,
} from "~/server/generated/declared-edges.gen";
import {
  ENTITY_SCHEMA_BINDINGS,
  ENTITY_REPOSITORY_READ_SCHEMAS,
} from "~/server/generated/entity-bindings.gen";
import {
  generatedEntityKernelContractCases,
  generatedEntityKernelEntities,
} from "~/server/generated/entity-kernel-entities.gen";

import {
  entityDeleteResultSchema,
  entityBrowserMutationResultSchema,
} from "./contracts";

describe("entity kernel bindings", () => {
  it("loads every read-schema key through each repository's declared read", async () => {
    const bindings = await loadAllEntityBindings();
    for (const binding of Object.values(bindings)) {
      const loaded = await loadEntityReadBinding(binding.entity);
      expect(loaded.schemas).toBe(ENTITY_SCHEMA_BINDINGS[binding.entity]);
      expect(loaded.repository.scaffold).toBe(binding.repository.scaffold);
      expect(loaded.repository.scaffold.readSchema).toBe(
        ENTITY_REPOSITORY_READ_SCHEMAS[binding.entity],
      );
    }
    const failures = Object.values(bindings).flatMap((binding) => {
      try {
        expect(binding.repository.scaffold.fields).toBeDefined();
        return [];
      } catch (error) {
        return [String(error instanceof Error ? error.message : error)];
      }
    });
    expect(failures).toEqual([]);
  });

  it("preserves workflow deletes without enabling operations on immutable records", async () => {
    const bindings = await loadAllEntityBindings();
    expect(bindings.cookbook.lifecycle.delete).toBe(
      DECLARED_EDGE_DELETE_POLICIES.cookbook,
    );
    expect(bindings.cookbook.repository.delete).toBeUndefined();
    expect(bindings.email.lifecycle).toEqual({ delete: {} });
    expect(bindings.deviceInstall.lifecycle.merge).toBeUndefined();
    expect(bindings.plant.lifecycle.merge).toBe(
      DECLARED_EDGE_MERGE_POLICIES.plant,
    );
  });

  it("exposes repository writes only for declared kernel actions", async () => {
    const bindings = await loadAllEntityBindings();
    for (const { entity, repository } of Object.values(bindings)) {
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

  it("keeps merge capability and incoming-edge policy inseparable", async () => {
    const bindings = await loadAllEntityBindings();
    const mergeable = Object.values(bindings).filter(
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

  it("memoizes lazy per-entity bindings, operations, and custom timelines", async () => {
    const [firstBinding, secondBinding] = await Promise.all([
      loadEntityBinding("product"),
      loadEntityBinding("product"),
    ]);
    expect(firstBinding).toBe(secondBinding);

    const [firstOps, secondOps] = await Promise.all([
      loadEntityOperations("product"),
      loadEntityOperations("product"),
    ]);
    expect(firstOps).toBe(secondOps);

    const [firstTimeline, secondTimeline] = await Promise.all([
      loadEntityTimeline("product"),
      loadEntityTimeline("product"),
    ]);
    expect(firstTimeline).toBeTypeOf("function");
    expect(firstTimeline).toBe(secondTimeline);
    expect(await loadEntityTimeline("task")).toBeUndefined();
  });

  it("derives entity lifecycle policies matching every real binding without loading repositories", async () => {
    const bindings = await loadAllEntityBindings();
    const registry = getEntityLifecycleRegistry();
    expect(registry.length).toBeGreaterThan(0);
    expect(getEntityLifecyclePolicy("cookbook", "delete")).toBeDefined();
    expect(getEntityLifecyclePolicy("email", "delete")).toBeUndefined();
    expect(getEntityLifecyclePolicy("plant", "merge")).toBeDefined();
    expect(getEntityLifecyclePolicy("deviceInstall", "merge")).toBeUndefined();

    const expectedRegistry = generatedEntityKernelEntities.flatMap((entity) => {
      const binding = bindings[entity];
      const expectedDelete =
        entityManifest[entity].lifecycle.delete !== null
          ? effectiveIncomingEdgePolicy(entity, binding.lifecycle.delete)
          : undefined;
      const expectedMerge = binding.lifecycle.merge
        ? effectiveIncomingEdgePolicy(entity, binding.lifecycle.merge)
        : undefined;

      expect(
        getEntityLifecyclePolicy(entity, "delete"),
        `${entity}.delete`,
      ).toEqual(expectedDelete);
      expect(
        getEntityLifecyclePolicy(entity, "merge"),
        `${entity}.merge`,
      ).toEqual(expectedMerge);

      return [
        ...(expectedDelete
          ? [{ entity, operation: "delete" as const, policy: expectedDelete }]
          : []),
        ...(expectedMerge
          ? [{ entity, operation: "merge" as const, policy: expectedMerge }]
          : []),
      ];
    });

    expect(registry).toEqual(expectedRegistry);
  });

  it("preserves parsing, instanceof, constructor, JSON Schema, and cloning on lazySchema", () => {
    const buildInner = () =>
      z
        .union([
          z.object({
            kind: z.literal("a"),
            count: z.number().int().describe("Item count"),
          }),
          z.object({
            kind: z.literal("b"),
            label: z.string().min(1).describe("Display label"),
          }),
        ])
        .describe("Tagged union payload");
    const eager = buildInner();
    const builder = vi.fn(buildInner);
    const lazy = lazySchema(builder);

    expect(builder).not.toHaveBeenCalled();

    expect(lazy instanceof z.ZodType).toBe(true);
    expect(lazy instanceof z.ZodUnion).toBe(true);
    expect(lazy.constructor).toBe(z.ZodUnion);
    expect(builder).toHaveBeenCalledTimes(1);

    expect(lazy.parse({ kind: "a", count: 3 })).toEqual({
      kind: "a",
      count: 3,
    });
    expect(lazy.safeParse({ kind: "b", label: "" }).success).toBe(false);

    const jsonSchema = z.toJSONSchema(lazy);
    expect(jsonSchema).toEqual(z.toJSONSchema(eager));
    expect(jsonSchema.description).toBe("Tagged union payload");

    const cloned = z.clone(lazy);
    expect(cloned instanceof z.ZodUnion).toBe(true);
    expect(cloned.parse({ kind: "b", label: "ok" })).toEqual({
      kind: "b",
      label: "ok",
    });
    expect(builder).toHaveBeenCalledTimes(1);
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
