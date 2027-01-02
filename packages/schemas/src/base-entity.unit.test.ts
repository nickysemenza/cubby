import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { dateBound, plainDate } from "./base-entity";
import { allEntities, entityManifest } from "./entity-manifest";

type FieldSchemaMap = {
  readonly update: Readonly<Record<string, z.ZodType>>;
};

// Destructive-default regression: an update field carrying a create-time
// `.default([])` (e.g. product `unitMappings`/`externalIds`/`aliases`/`tags`)
// turns an omitted key into `[]` and wipes the existing rows. Every canonical
// `xUpdateData` is `z.object(generated<Entity>FieldSchemas.update)`, so the
// declared update map itself must leave an omitted key undefined.
describe("generated update field maps", () => {
  it("never supply a value for an omitted key", async () => {
    const entities = allEntities.filter(
      (entity) => entityManifest[entity].dbTable !== null,
    );
    const visited = new Set<string>();
    const defaulted: string[] = [];
    for (const entity of entities) {
      const mod = (await import(
        /* @vite-ignore */ `./generated/entity-field-schemas.${entity}.gen`
      )) as Record<string, unknown>;
      const maps = Object.values(mod).find(
        (value): value is FieldSchemaMap =>
          typeof value === "object" && value !== null && "update" in value,
      );
      if (!maps) continue;
      for (const [key, schema] of Object.entries(maps.update)) {
        visited.add(`${entity}.${key}`);
        const parsed = z.safeParse(schema, undefined);
        if (parsed.success && parsed.data !== undefined) {
          defaulted.push(`${entity}.${key}`);
        }
      }
    }
    for (const key of ["product.tags", "recipe.name", "task.name"]) {
      expect(visited).toContain(key);
    }
    expect(defaulted).toEqual([]);
  });
});

describe("calendar-day schemas", () => {
  it("rejects impossible dates and keeps relative bounds", () => {
    expect(plainDate.safeParse("2026-02-30").success).toBe(false);
    expect(dateBound.safeParse("2026-13-40").success).toBe(false);
    expect(plainDate.parse("2028-02-29")).toBe("2028-02-29");
    expect(dateBound.parse("@today-30d")).toBe("@today-30d");
  });
});
