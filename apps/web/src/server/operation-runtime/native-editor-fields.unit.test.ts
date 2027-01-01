import { ENTITY_KEYS } from "@cubby/schemas/values/entity-identities";
import { expect, it } from "vite-plus/test";

import { entityMetadataLoaders } from "~/server/entity-kernel/metadata/loaders";

import { nativeEditorFields } from "./native-editor-fields.server";

it("keeps each native editor section together after adding Apple controls", async () => {
  for (const entity of ENTITY_KEYS) {
    const { summary } = await entityMetadataLoaders[entity]();
    for (const operation of ["create", "update"] as const) {
      const fields = await nativeEditorFields(entity, operation);
      if (!fields) continue;
      const sections = fields.map(
        (key) =>
          summary.edit.sections.find((section) => section.fields.includes(key))
            ?.id ?? "main",
      );
      const runs = sections.filter((id, index) => id !== sections[index - 1]);
      expect(runs, `${entity} ${operation}`).toEqual([...new Set(sections)]);
    }
  }
});
