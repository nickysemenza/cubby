import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { entityManifest } from "./entity-manifest";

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
    const entities = Object.keys(entityManifest);
    expect(entities.length).toBeGreaterThan(20);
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
        const parsed = z.safeParse(schema, undefined);
        if (parsed.success && parsed.data !== undefined) {
          defaulted.push(`${entity}.${key}`);
        }
      }
    }
    expect(defaulted).toEqual([]);
  });
});
