import { fkEdge } from "./edges";
import { borrowedImagesField } from "./image-fields";
import { idField, readOnly, timestampField } from "./field-policy";
import {
  attachedImageInputs,
  borrowedProductCoverInputs,
  imageDescriptionInputs,
} from "./image-description-inputs";
import { cookbookReadSchemas } from "../cookbook-fields";
import { defineEntity, defineEntityModel } from "./definition.js";
import { cookbookProductSummary } from "@cubby/schemas/cookbook-fields";
import { cookbookShortcode } from "../identifier-fields.js";
import { z } from "zod";
const { definition, readSchemas } = defineEntityModel(
  {
    key: "cookbook",
    edges: [
      fkEdge({
        column: "Recipe.cookbookId",
        from: "recipe",
        to: "cookbook",
        toEnd: {
          role: "owned-child",
          label: "recipes",
          description:
            "A recipe filed under this cookbook; deleting the cookbook takes its recipes with it.",
        },
        order: 0,
        onDelete: {
          code: "cascade-delete-entity",
          effect: "soft-delete",
          description:
            "Deleting a cookbook soft-deletes every recipe it produced, along with their sections, images, and meal associations.",
          handler: {
            module: "~/domains/cookbook/server/repo/cookbook",
            export: "cookbookDeleteEdgeHandlers",
            member: "cascadeRecipes",
          },
        },
      }),
      fkEdge({
        column: "EntityAttachment.entityId",
        from: "row:EntityAttachment",
        to: "cookbook",
        partitioned: true,
        toEnd: {
          role: "media",
          label: "cookbook covers",
          description:
            "The cover photo for this cookbook, shown in cookbook lists and detail headers.",
        },
        order: 1,
        onDelete: {
          code: "cascade-delete-attachment",
          effect: "soft-delete",
          description:
            "The cover association is soft-deleted with the cookbook; the cover image is reaped when nothing else uses it.",
        },
      }),
    ],

    names: { singular: "Cookbook", plural: "Cookbooks" },
    route: {
      listColumns: {
        module: "~/domains/cookbook/ui/list-columns",
        export: "cookbookListOverride",
      },
      basePath: "cookbooks",
    },
    table: "Cookbook",
    identifiers: { brand: "CookbookId", shortcode: "CKB-" },
    presentation: {
      searchFacts: ["recipeCount"],
      titleField: "name",
      domain: "cook",
      description: "Imported and maintained recipe collections.",
      emptyState: {
        title: "No cookbooks yet",
        description:
          "Drag an EPUB cookbook into the Recipes import page and Cubby will extract its recipes.",
      },
      sections: [
        {
          kind: "figures",
          id: "totals",
          title: "Totals",
          figures: [
            { title: "Recipes", show: "relation:recipes", jump: "recipes" },
            {
              title: "Ingredients",
              show: "records:ingredients",
              jump: "toc",
            },
            { title: "Meals", show: "records:meals", jump: "connected" },
          ],
        },
        {
          kind: "relation",
          id: "recipes",
          title: "Recipes",
          relation: "recipes",
          weight: "answer",
          filter: { descriptor: "source" },
          columns: [
            "name",
            "servings",
            "tags",
            "costTotal",
            "caloriesTotal",
            "totalMinutes",
          ],
        },
        {
          kind: "report",
          id: "recent-recipes",
          title: "Cooked recently",
          report: "cookbook.recent-recipes",
        },
        {
          // Every ingredient the book's recipes use: hundreds for a large book.
          kind: "custom",
          id: "toc",
          title: "Ingredients used",
          draws: ["view:toc", "records:ingredients"],
        },
        {
          kind: "report",
          id: "extraction-report",
          title: "Extraction report",
          report: "cookbook.extraction-report",
          weight: "evidence",
        },
        {
          kind: "facts",
          id: "book",
          title: "Book",
          fields: ["author", "subjects", "product"],
        },
        {
          kind: "custom",
          id: "import-progress",
          title: "Import",
          weight: "reference",
          draws: [
            "field:sourceRecipeCount",
            "field:needsReextract",
            "report:cookbook.import-progress",
          ],
          reads: ["field:recipeCount"],
        },
      ],
      sameOutput: [
        ["relation:recipes", "field:recipeCount"],
        ["photos", "field:coverUrl"],
      ],
      detail: {},
      list: {
        rail: [{ field: "recipeCount" }],
        links: [{ label: "Import", path: "/recipes/import" }],
      },
    },
    model: {
      fields: [
        idField(cookbookShortcode),
        { output: false, key: "shortcode", kind: "text" },
        {
          key: "name",
          column: true,
          kind: "text",
          control: { kind: "text", placeholder: "Cookbook title" },
          display: {},
          validation: {
            read: z.string(),
            create: null,
            update: z.string().trim().min(1).optional(),
          },
        },
        {
          key: "author",
          column: {
            defaultValue: "'{}'::text[]",
            specialized: "text-array",
          },
          kind: "text-array",
          collection: { key: "value" },
          control: { kind: "specialized", renderer: "tag-list" },
          display: {
            columnGroup: "Publication",
            mobile: { slot: "subtitle", priority: 10 },
          },
          validation: {
            read: z.array(z.string()),
            create: null,
            update: z.array(z.string().trim().min(1)).optional(),
          },
        },
        {
          key: "subjects",
          column: {
            defaultValue: "'{}'::text[]",
            specialized: "text-array",
          },
          kind: "text-array",
          collection: { key: "value" },
          control: { kind: "specialized", renderer: "tag-list" },
          display: { columnGroup: "Publication" },
          validation: {
            read: z.array(z.string()),
            create: null,
            update: z.array(z.string().trim().min(1)).optional(),
          },
        },
        { output: false, key: "sourceLabel", column: true, kind: "text" },
        {
          output: false,
          key: "rawJson",
          column: {
            specialized: "json:rawJson",
            type: {
              module: "@cubby/schemas/cookbook",
              export: "CookbookExtraction",
            },
          },
          kind: "json",
        },
        {
          output: false,
          key: "report",
          column: {
            specialized: "json:report",
            type: {
              module: "@cubby/schemas/cookbook",
              export: "CookbookRunReport",
            },
          },
          kind: "json",
          nullable: true,
        },
        {
          output: false,
          display: { detail: false, list: false, readPath: "product.id" },
          key: "productId",
          column: true,
          kind: "identifier",
          nullable: true,
          reference: { entity: "product" },
          control: {
            kind: "specialized",
            renderer: "entity-select",
            // The Product link identifies the owned copy of this cookbook.
            suggest: { basis: ["name", "author"], apply: "review" },
          },
        },
        {
          output: false,
          key: "importedAt",
          column: { defaultOverride: "now" },
          kind: "timestamp",
        },
        timestampField("createdAt", { detail: false, list: false }),
        timestampField("updatedAt", { detail: false, list: false }),
        { output: false, key: "deletedAt", kind: "timestamp", nullable: true },
        {
          key: "recipeCount",
          kind: "number",
          display: {
            columnGroup: "Contents",
            readFields: ["sourceRecipeCount", "needsReextract"],
            columnBar: true,
            mobile: { slot: "trailing", priority: 10 },
          },
          provenance: {
            kind: "derived",
            sources: [{ entity: "recipe", relation: "recipes" }],
          },
          explanation: {
            ruleId: "cookbook.recipe-count",
            description:
              "Recipe count is the number of live recipes imported from this cookbook.",
            readPath: "recipeCount",
          },
          validation: readOnly(z.number().int().min(0)),
        },
        {
          key: "coverUrl",
          semanticRole: "attachment",
          kind: "text",
          nullable: true,
          // The list shows the cover as the standard image column (`images`).
          display: { list: false },
          provenance: {
            kind: "derived",
            sources: [{ entity: "image", relation: "cover" }],
          },
          explanation: {
            ruleId: "cookbook.cover",
            description:
              "The cover uses the cookbook's current cover image attachment when one is available.",
            readPath: "coverUrl",
            sourceDependencies: [
              { path: "displayImages", label: "Selected cookbook cover" },
            ],
          },
          validation: readOnly(z.string().nullable()),
        },
        borrowedImagesField([{ entity: "image", relation: "cover" }]),
        {
          key: "sourceRecipeCount",
          kind: "number",
          display: { list: false },
          provenance: {
            kind: "derived",
            sources: [{ label: "Imported cookbook source" }],
          },
          explanation: {
            ruleId: "cookbook.source-recipe-count",
            description:
              "Source recipes counts recipe entries present in the cookbook's imported source data.",
            readPath: "sourceRecipeCount",
          },
          validation: readOnly(z.number().int().min(0)),
        },
        {
          key: "needsReextract",
          kind: "boolean",
          display: { list: false },
          provenance: {
            kind: "derived",
            sources: [{ label: "Imported cookbook source format" }],
          },
          explanation: {
            ruleId: "cookbook.needs-reextract",
            description:
              "A cookbook needs re-extraction when its stored import payload uses the legacy shape.",
            readPath: "needsReextract",
            sourceDependencies: [
              { path: "sourceRecipeCount", label: "Source recipe count" },
            ],
          },
          validation: readOnly(z.boolean()),
        },
        {
          key: "product",
          kind: "json",
          nullable: true,
          reference: { entity: "product" },
          display: { columnGroup: "Publication" },
          validation: readOnly(cookbookProductSummary.nullable()),
        },
      ],

      derived: { recipeCount: { type: "number" } },
      grouping: ["importedAt"],
      sort: {
        fields: ["name", "recipeCount", "createdAt", "updatedAt"],
      },
    },
    fields: {
      create: null,
      update: {
        module: "@cubby/schemas/recipe",
        export: "cookbookUpdateInput",
      },
    },
    // The book a set of EPUB-extracted recipes came from. Holds the full
    // assembled `ImportRecipe[]` JSON so recipes can be re-derived without
    // re-running the LLM; a cookbook is always born from a full import, so
    // every content column is NOT NULL. `productId` links it to the physical
    // book on the shelf. Matching is always human-confirmed — never auto-link on
    // a title prefix: two books can share a leading title word and differ.
    storage: {
      indexes: [
        { on: ["name"], unique: true, where: "{deletedAt} IS NULL" },
        { on: ["createdAt"] },
        { trigram: "name" },
      ],
      relations: {
        recipes: { many: "recipe" },
        attachments: { many: "entityAttachment" },
      },
    },
    filters: {
      audit: true,
      descriptors: [
        {
          columnId: "productId",
          kind: "idMulti",
          deriveSchema: true,
          brandRef: { entity: "product" },
          placeholder: "Filter by product...",
        },
        {
          columnId: "importedAt",
          label: "Imported at",
          kind: "range",
          deriveSchema: true,
          stored: true,
          range: { kind: "date" },
          wire: { kind: "range", from: "importedAtFrom", to: "importedAtTo" },
          placeholder: "Filter by imported at...",
        },
        {
          columnId: "subjects",
          field: "subjectFilters",
          kind: "multiselect",
          placeholder: "Filter by subject...",
          optionsKey: "subjects",
          deriveSchema: true,
          stored: { array: true },
        },
      ],
    },

    search: {
      mode: "semantic",
      inputs: [
        ...imageDescriptionInputs("cookbook"),
        ...borrowedProductCoverInputs({
          productIdColumn: "productId",
          cutoutEligible: true,
        }),
      ],
    },
    capabilities: {
      images: {
        storage: "cover",
        displaySources: [
          {
            relationPath: ["product"],
            sourceClass: "catalog-reference",
          },
        ],
        ingress: [
          { kind: "self", routeId: "cookbook-cover" },
          {
            kind: "createSelf",
            routeId: "cookbook-new",
            enabled: false,
            disabledReason:
              "Cookbooks need a title and source first; create one in Cookbooks before attaching a cover",
          },
        ],
        routing: {
          category: "documents",
          candidateFields: [],
          temporalFields: [],
          lifecycleFilters: [],
          signals: { ocrFields: [], classifierLabels: ["book"] },
          abstention: { minimumScore: 0.82, minimumMargin: 0.18 },
        },
      },
      delete: { mode: "soft", bulk: false },
      merge: false,
      operationOwners: { delete: "workflow", merge: null },
      mcpExclude: {
        delete:
          "The EPUB import workflow deletes a cookbook together with its recipes.",
      },
      // Born only from an EPUB import and deleted with its recipes by that
      // import workflow; the kernel serves reads and title/author/subject edits.
      dataQuality: {
        inputs: [
          {
            table: "Product",
            match: { id: "id" },
            columns: ["deletedAt", "id"],
            path: [{ table: "Cookbook", from: "productId", to: "id" }],
          },
          ...attachedImageInputs([
            { table: "Product", from: "id", to: "id" },
            { table: "Cookbook", from: "productId", to: "id" },
          ]),
          {
            table: "Product",
            match: { id: "id" },
            columns: ["deletedAt", "brandId"],
            path: [{ table: "Cookbook", from: "productId", to: "id" }],
          },
          {
            table: "Vendor",
            match: { id: "id" },
            columns: ["deletedAt", "id"],
            path: [
              { table: "Product", from: "brandId", to: "id" },
              { table: "Cookbook", from: "productId", to: "id" },
            ],
          },
          ...attachedImageInputs([
            { table: "Vendor", from: "id", to: "id" },
            { table: "Product", from: "brandId", to: "id" },
            { table: "Cookbook", from: "productId", to: "id" },
          ]),
          {
            table: "Recipe",
            match: { cookbookId: "id" },
            columns: ["deletedAt"],
          },
        ],

        checks: [
          {
            id: "cookbook_import_incomplete",
            satisfiedLabel: "Import complete",
            placement: { section: "import-progress" },
            facet: "integrity",
            kind: "defect",
            label: "Import incomplete",
            message:
              "Fewer recipes are imported than the source cookbook contains.",
          },
          {
            id: "cookbook_cover",
            satisfiedLabel: "Cover recorded",
            placement: { field: "coverUrl" },
            facet: "provenance",
            label: "Cover image",
            message: "No cover image is recorded.",
          },
          {
            id: "cookbook_product",
            satisfiedLabel: "Product linked",
            placement: { field: "product" },
            facet: "linkage",
            tier: "polish",
            label: "Product",
            message: "No catalog product is linked to this cookbook.",
          },
        ],
      },
    },
    extensions: {
      ports: {
        reports: true,
        repository: "~/domains/cookbook/server/repo/cookbook.repository",
      },
    },
  },
  cookbookReadSchemas,
);

export default defineEntity(
  definition,
  (r) => [
    r
      .path("image", "one", [
        { edge: "EntityAttachment.entityId", direction: "incoming" },
        { edge: "EntityAttachment.imageId", direction: "outgoing" },
      ])
      .named("cover", "Cover image", {
        inverseOmit:
          "The image's associations slot lists what uses it, cookbook covers included.",
      }),
    r.field("productId").named("product", "Product", {
      inverseOmit:
        "The product page's cookbooks slot already lists the cookbooks this product is.",
    }),
  ],
  readSchemas,
);
