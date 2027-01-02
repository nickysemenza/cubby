import {
  LEGACY_SHORTCODE_PREFIX,
  SHORTCODE_PREFIX,
} from "@cubby/schemas/values/shortcode";
import type { ParseableSchema } from "./parseable-schema";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";
import { type Entity } from "./entity";
import placeEntity from "./entity-definitions/37-place.entity";
import { parseEntityDeclarationMetadata } from "./entity-definitions/definition";
import { entityFieldModels } from "./entity-fields";
import {
  allEntities,
  entityDescriptor,
  type EntityDescriptor,
  entityManifest,
  shortcodeEntities,
} from "./entity-manifest";
import { dataQualityLabel } from "./field-envelope-presentation";
import { entitySummary } from "./generated/entity-summary.gen";

const sorted = (xs: readonly string[]) => [...xs].sort();

const descriptor = (entity: Entity): EntityDescriptor =>
  entityDescriptor.parse(entityManifest[entity]);

describe("entity manifest", () => {
  it("hard-deletes exactly `image`", () => {
    // `softDelete` (does the table carry a `deletedAt` column?) and
    // `lifecycle.delete.mode` (what does the delete OPERATION do?) are
    // independent, and `image` is where they disagree: the Image table has a
    // `deletedAt`, but `deleteImages` removes the row and the R2 object
    // outright, because a tombstoned image whose bytes are gone is worse than
    // no row at all. Asserting the hard set by value keeps that deliberate
    // mismatch from being "corrected" into agreement later.
    const hard = allEntities.filter(
      (e) => entityManifest[e].lifecycle.delete?.mode === "hard",
    );
    expect(hard).toEqual(["image"]);
    for (const entity of allEntities) {
      if (entityManifest[entity].lifecycle.delete?.mode === "soft") {
        // oxlint-disable-next-line vitest/no-conditional-expect -- The data-dependent branch determines whether this optional case is applicable.
        expect(entityManifest[entity].softDelete).toBe(true);
      }
    }
  });

  it("gives every entity with a table a shortcode, with no exceptions", () => {
    const withTable = allEntities.filter(
      (entity) => entityManifest[entity].dbTable !== null,
    );
    // No carve-out for `image`: being the one entity addressed by raw uuid
    // makes it a permanent special case in every shape that can name an
    // entity, so it is given `IMG-` like everything else.
    expect(sorted(withTable)).toEqual(sorted(shortcodeEntities));
  });

  it("keeps legacy aliases out of the manifest and pointed at real prefixes", () => {
    // The parser's alias table is inbound-only: every target entity mints a
    // canonical prefix, and no descriptor advertises the legacy form.
    for (const entity of Object.values(LEGACY_SHORTCODE_PREFIX)) {
      expect(descriptor(entity).shortcodePrefix).toBe(SHORTCODE_PREFIX[entity]);
    }
    for (const entity of allEntities) {
      expect(entityManifest[entity]).not.toHaveProperty(
        "legacyShortcodePrefix",
      );
    }
  });

  // `inventory` is the one documented exception: `displayName` is on the
  // entity for the titleField compiler check, but deliberately absent from
  // the bare entity's generated `output` roster — the join it needs
  // (product/location names) isn't loaded there. Its real, non-null schema
  // lives on the list/detail projections in `./inventory` instead (see
  // `inventoryDisplayName` and the comment on the `displayName` field in
  // `05-inventory.entity.ts`). Asserting in its own function (rather than
  // inline in an `if` branch) keeps every `expect` call unconditional from
  // the linter's point of view.
  async function expectInventoryTitleSchemaRejectsNull(titleField: string) {
    const { inventoryFieldEnvelopeSchemas } =
      await import("./generated/entity-field-envelopes.inventory.gen");
    const inventoryWithLocationAndProductOut =
      inventoryFieldEnvelopeSchemas.detail;
    // SAFETY: `titleField` is dynamic per entity (looped from
    // `entitySummary` across every entity), so it can't be a literal key of
    // this one entity's own shape type; index a `Record`-typed view instead.
    const inventoryReadSchemas: Record<string, ParseableSchema> =
      inventoryWithLocationAndProductOut.shape;
    const titleSchema = inventoryReadSchemas[titleField];
    expect(titleSchema).toBeDefined();
    expect(titleSchema!.safeParse(null).success).toBe(false);
  }

  async function expectUsdaFoodTitleSchemaRejectsNull(titleField: string) {
    const { default: usdaFoodEntity } =
      await import("./entity-definitions/17-usda-food.entity");
    const usdaReadSchemas: Record<string, ParseableSchema> =
      usdaFoodEntity.readSchemas.output.shape;
    const titleSchema = usdaReadSchemas[titleField];
    expect(titleSchema).toBeDefined();
    expect(titleSchema!.safeParse(null).success).toBe(false);
  }

  it("no entity has a nullable title: every titleField resolves to a non-null text field", async () => {
    for (const entity of allEntities) {
      const titleField = entitySummary[entity].titleField;
      const field = entityFieldModels[entity].fields.find(
        (f) => f.readKey === titleField,
      );
      expect(
        field,
        `${entity}'s titleField "${titleField}" has no matching field in entityFieldModels`,
      ).toBeDefined();
      expect(
        field!.kind,
        `${entity}'s titleField "${titleField}" is kind "${field!.kind}", not "text"`,
      ).toBe("text");

      if (entity === "inventory") {
        await expectInventoryTitleSchemaRejectsNull(titleField);
        continue;
      }

      if (entity === "usda-food") {
        await expectUsdaFoodTitleSchemaRejectsNull(titleField);
        continue;
      }

      // Every table-backed entity has a `generated/entity-contracts.<entity>.gen.ts`
      // exporting `<name>RawOut`, whose `.shape` is keyed by readKey.
      const contractModuleNamespace: unknown = await import(
        /* @vite-ignore */ `./generated/entity-contracts.${entity}.gen`
      );
      const contractModule = contractModuleNamespace as Record<string, unknown>;
      const [rawOutExportName] = Object.keys(contractModule).filter((key) =>
        key.endsWith("RawOut"),
      );
      expect(
        rawOutExportName,
        `entity "${entity}" -> no *RawOut export found in entity-contracts.${entity}.gen.ts`,
      ).toBeDefined();
      const rawOut = contractModule[rawOutExportName!] as z.ZodObject<
        Record<string, z.ZodTypeAny>
      >;
      const titleSchema = rawOut.shape[titleField];
      expect(
        titleSchema,
        `entity "${entity}" -> no read schema for titleField "${titleField}"`,
      ).toBeDefined();
      expect(titleSchema!.safeParse(null).success).toBe(false);
    }
  });

  it("rejects inline field filters that override columnId or pass non-plain objects", () => {
    const valid = parseEntityDeclarationMetadata(placeEntity, "place-valid");
    expect(valid.filters.descriptors.length).toBeGreaterThan(0);

    const mutateFirstFilter = (filter: unknown) => ({
      ...placeEntity,
      model: {
        ...placeEntity.model,
        fields: placeEntity.model.fields.map((field) =>
          field.key === "name" ? { ...field, filter } : field,
        ),
      },
    });
    expect(() =>
      parseEntityDeclarationMetadata(
        mutateFirstFilter({ columnId: "other" }),
        "override-column-id",
      ),
    ).toThrow(/columnId/u);
    expect(() =>
      parseEntityDeclarationMetadata(
        mutateFirstFilter(new Date()),
        "non-plain-filter",
      ),
    ).toThrow(/filter/u);
  });

  it("uses own-property lookup in dataQualityLabel", () => {
    expect(dataQualityLabel("complete")).toBe("Done");
    expect(dataQualityLabel("toString")).toBe("Unsupported quality: toString");
  });
});
