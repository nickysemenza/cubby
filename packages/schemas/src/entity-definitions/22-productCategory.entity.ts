import { booleanOptions } from "./filter-helpers";
import { fkEdge } from "./edges";
import { attachedImageInputs } from "./image-description-inputs";
import {
  aliasesField,
  defaultVal,
  hiddenField,
  optionalVal,
  readField,
  recordBaseFields,
  trimmedNameVal,
} from "./field-policy";
import { categoryMappingSchema } from "../spending-classification";
import { recordEmojiField } from "../emoji";
import { z } from "zod";
import { spendingCategoryMappingMode } from "../spending-classification.js";
import { spendingCategoryShortcode } from "../identifier-fields.js";
import { productCategoryShortcode } from "../identifier-fields.js";
import {
  inventoryTagPresetList,
  PRODUCT_CATEGORY_MAX_DEPTH,
  productCategoryFeature,
  rawProductCategorySummary,
} from "../product-category-fields.js";
import {
  PRODUCT_RATING_PROFILES,
  productRatingProfileKey,
  productRatingProfileKeys,
} from "../product-rating-profiles.js";
import { defineEntity } from "./definition.js";
import { labelField } from "./label-field.js";

const SPENDING_CLASSIFICATION_DESCRIPTION =
  'Preview with spendingClassification.preview (action "productCategory"), then apply with spendingClassification.apply and the preview fingerprint. On the web, use Spending classification.';

const entity = defineEntity(
  {
    key: "productCategory",
    edges: [
      fkEdge({
        column: "Product.categoryId",
        from: "product",
        toEnd: {
          role: "reference",
          label: "products",
          description:
            "A product retains its chosen most-specific category until it is explicitly reassigned.",
        },
        order: 0,
        onDelete: {
          code: "block-products",
          effect: "block",
          description:
            "Products retain their selected category until reassigned.",
        },
      }),
      fkEdge({
        column: "ProductCategory.parentId",
        from: "productCategory",
        toEnd: {
          role: "hierarchy",
          label: "child categories",
          description:
            "A child category is classified beneath this parent in the bounded product taxonomy.",
        },
        order: 1,
        onDelete: {
          code: "block-child-categories",
          effect: "block",
          description:
            "Move or delete child categories before deleting their parent.",
          before: {
            module: "~/domains/product-category/server/repo/product-category",
            export: "refuseBoundCategories",
          },
        },
      }),
      fkEdge({
        column: "PhotoGroupProposal.productCreateCategoryId",
        from: "row:PhotoGroupProposal",
        ownership: { kind: "column", column: "PhotoGroupProposal.runId" },
        toEnd: {
          role: "metadata",
          label: "photo group proposals",
          description:
            "The category a proposed photo group's new Product will be filed under.",
        },
        order: 2,
        onDelete: {
          code: "clear-proposal-category",
          effect: "detach",
          description:
            "Deleting a category clears it from a proposed photo group's new Product, which is then created unclassified.",
        },
      }),
      fkEdge({
        column: "CatalogTable.categoryId",
        from: "row:CatalogTable",
        ownership: { kind: "column", column: "CatalogTable.categoryId" },
        toEnd: {
          role: "metadata",
          label: "catalog tables",
          description:
            "Rebuildable catalog table layouts owned by this product category.",
        },
        order: 3,
        onDelete: {
          code: "hard-delete-catalog-tables",
          effect: "hard-delete",
          description:
            "Rebuildable catalog table layouts are deleted with the category.",
        },
      }),
    ],

    names: "Item category",
    route: {
      listColumns: {
        module: "~/domains/product-category/ui/list-columns",
        export: "productCategoryListOverride",
      },
      listReadProjection: {
        module: "~/domains/product-category/ui/list-read",
        export: "productCategoryListReadProjection",
      },
    },
    presentation: {
      edit: {
        sections: [
          {
            id: "spending-category",
            title: "Spending category",
            fields: ["spendingCategoryMode", "spendingCategoryId"],
          },
          {
            id: "defaults",
            title: "Defaults",
            fields: ["feature", "stockTracked", "commodity", "ratingProfile"],
          },
          {
            id: "inventory-tags",
            title: "Stock tag suggestions",
            fields: ["inventoryTagPresets", "hiddenInventoryTagPresets"],
          },
          {
            id: "organization",
            title: "Organization",
            fields: ["parentId", "emoji", "sortOrder", "groupOnly"],
          },
        ],
      },
      recordEmojiField: "emoji",
      recordGlyph: { field: "effectiveFeature", options: "feature" },
      titleField: "name",
      sections: [
        {
          kind: "figures",
          id: "totals",
          title: "Totals",
          figures: [
            {
              title: "Products",
              show: "field:productCount",
              including: "children",
              jump: "catalog",
            },
            { title: "Spend over 12 months", show: "chart:expenses" },
          ],
        },
        {
          kind: "relation",
          id: "subcategories",
          title: "Subcategories",
          relation: "children",
          weight: "answer",
          filter: { descriptor: "parentId" },
        },
        {
          // The category's own products, as its catalog tables.
          kind: "custom",
          id: "catalog",
          title: "Products",
          weight: "answer",
          rows: 12,
          draws: ["relation:products"],
          reads: ["view:catalog", "field:productCount"],
          whenEmpty: "create:product",
        },
        {
          // Changed only through a reviewed preview, never as single fields.
          kind: "custom",
          id: "spending-classification",
          title: "Spending",
          weight: "reference",
          draws: [
            "field:effectiveSpendingCategory",
            "field:spendingCategoryMode",
            "field:spendingCategoryId",
          ],
          explains: "effectiveSpendingCategory",
        },
        {
          kind: "facts",
          id: "stock",
          title: "Stock",
          fields: [
            "stockTracked",
            "commodity",
            "inventoryTagPresets",
            "hiddenInventoryTagPresets",
          ],
        },
        {
          kind: "facts",
          id: "description",
          title: "Description",
          weight: "content",
          fields: ["description"],
        },
        {
          kind: "facts",
          id: "about",
          title: "About",
          fields: [
            "aliases",
            "feature",
            "ratingProfile",
            "groupOnly",
            "sortOrder",
          ],
        },
      ],
      // The breadcrumb draws every category above this one.
      sameOutput: [["field:path", "field:parentId"]],
      detail: { hero: { breadcrumb: "parentId" } },
      domain: null,
      description: "An editable product classification path.",
      emptyState: {
        title: "No product categories yet",
        description:
          "Create a root category, then add optional groups and types.",
        actionLabel: "Add product category",
      },
      list: {
        embeddedColumns: [
          "effectiveSpendingCategory",
          "productCount",
          "stockTracked",
        ],
        primarySearch: {
          key: "name",
          placeholder: "Search product categories...",
        },
        rail: [{ field: "productCount" }],
        savedViews: [
          {
            id: "needs-classification",
            label: "Needs classification",
            description: "Records missing an effective spending category",
            filters: [{ id: "needsClassification", value: "true" }],
          },
        ],
        views: ["table"],
        viewAliases: { hierarchy: "table" },
        tree: { toggle: true, defaultNested: true },
      },
    },
    model: {
      hierarchy: {
        parentField: "parentId",
        // A three-level tree: at most two levels below any category.
        maxDepth: PRODUCT_CATEGORY_MAX_DEPTH - 1,
      },
      fields: [
        hiddenField(
          "spendingCategoryMapping",
          categoryMappingSchema.optional(),
        ),
        readField(
          "effectiveSpendingCategory",
          categoryMappingSchema.shape.category.optional(),
          {
            reference: { entity: "spendingCategory" },
            display: {
              preview: true,
              columnGroup: "Spending policy",
              columnLabel: "Spending",
            },
            explanation: {
              ruleId: "productCategory.effective-spending-category",
              evidence: { kind: "scalar", inheritField: "spendingCategoryId" },
              description:
                "A category's own mapping (or block) wins; otherwise the nearest mapped ancestor within three levels supplies it.",
              projections: {
                list: "effectiveSpendingCategory",
                detail: "effectiveSpendingCategory",
                summary: "effectiveSpendingCategory",
              },
              sourceDependencies: [
                {
                  path: "fields.effectiveSpendingCategory.result.decision.provenance.source",
                  label: "Source",
                },
                {
                  path: "fields.effectiveSpendingCategory.current.controls.reset.preview.result.decision.outcome.value",
                  label: "Inherited value",
                },
              ],
            },
          },
        ),
        readField("spendingCategoryName", z.string().nullable().optional()),
        hiddenField("spendingCategoryEmoji", z.string().nullable().optional()),

        {
          column: true,
          audit: false,
          ...recordEmojiField,
          control: {
            ...recordEmojiField.control,
            suggest: {
              ...recordEmojiField.control.suggest,
              basis: ["name", "description", "parentId"],
            },
          },
        },

        {
          key: "spendingCategoryMode",
          column: {
            specialized: "enum:spendingCategoryMode",
            defaultValue: "inherit",
          },
          description: SPENDING_CLASSIFICATION_DESCRIPTION,
          control: {
            options: [
              {
                value: "inherit",
                label: "Inherit",
                glyph: "inherited",
              },
              {
                value: "mapped",
                label: "Mapped",
                color: "domain-finance",
                glyph: "productCategory",
              },
              {
                value: "blocked",
                label: "Keep unresolved",
                color: "warning",
                glyph: "excluded",
              },
            ],
          },
          display: {
            columnGroup: "Spending policy",
            columnLabel: "Spending mode",
            list: false,
            optionRole: "category",
            optionColor: "neutral-status",
          },
          validation: {
            read: spendingCategoryMappingMode.default("inherit"),
            create: spendingCategoryMappingMode.default("inherit"),
          },
        },
        {
          key: "spendingCategoryId",
          column: true,
          description: SPENDING_CLASSIFICATION_DESCRIPTION,
          reference: { entity: "spendingCategory" },
          control: true,
          display: {
            columnGroup: "Spending policy",
            labelPath: "spendingCategoryName",
            list: false,
          },
          // `blocked` keeps the category unresolved: an explicit None.
          resolution: {
            inherit: {
              mode: {
                field: "spendingCategoryMode",
                inherit: "inherit",
                none: ["blocked"],
              },
              from: ["hierarchy"],
            },
          },
          validation: {
            read: spendingCategoryShortcode.nullable().default(null),
            create: spendingCategoryShortcode.nullable().default(null),
          },
        },
        {
          key: "name",
          column: true,
          control: { placeholder: "Category name" },
          display: {},
          validation: trimmedNameVal(),
        },
        aliasesField({ list: false }),
        {
          key: "inventoryTagPresets",
          label: "Pinned stock tags",
          description:
            "Suggest these tags when editing stock in this category and its descendants.",
          column: { defaultValue: "'{}'::text[]" },
          collection: { key: "value" },
          control: true,
          display: { list: false },
          validation: defaultVal(inventoryTagPresetList, []),
        },
        {
          key: "hiddenInventoryTagPresets",
          label: "Hidden stock tags",
          description:
            "Hide matching suggestions for this category and its descendants. Existing stock tags stay applied.",
          column: { defaultValue: "'{}'::text[]" },
          collection: { key: "value" },
          control: true,
          display: { list: false },
          validation: defaultVal(inventoryTagPresetList, []),
        },
        {
          key: "description",
          column: true,
          control: { kind: "textarea" },
          display: { list: false },
          validation: {
            read: z.string().nullable(),
            create: z.string().trim().nullable().default(null),
            update: z.string().trim().nullable().optional(),
          },
        },
        {
          key: "parentId",
          column: true,
          description: SPENDING_CLASSIFICATION_DESCRIPTION,
          reference: { entity: "productCategory" },
          control: true,
          display: {
            columnGroup: "Classification",
            listHidden: true,
            labelPath: "parentName",
          },
          validation: {
            read: productCategoryShortcode.nullable(),
            create: productCategoryShortcode.nullable().default(null),
          },
        },
        {
          key: "sortOrder",
          column: { defaultValue: 0 },
          control: true,
          display: { list: false },
          validation: {
            ...defaultVal(z.number().int().nonnegative(), 0),
            read: z.number().int(),
          },
        },
        {
          key: "feature",
          column: { specialized: "enum:feature" },
          // No mode field: a category without its own feature inherits.
          resolution: { inherit: { from: ["hierarchy"] } },
          control: {
            options: [
              {
                value: "services",
                glyph: "services",
                label: "Services",
                description:
                  "Repairs, utilities, insurance, and obligations: track charges without physical stock, unit valuation, or product photo",
              },
              {
                value: "subscriptions",
                glyph: "subscriptions",
                label: "Subscriptions",
                description:
                  "Memberships, media, cloud, and protection plans: tracked without physical stock, with product or service artwork",
              },
              {
                value: "food",
                glyph: "food",
                label: "Food",
                description:
                  "Edible/consumable products tracked against nutrition (USDA-linkable)",
              },
              {
                value: "books",
                glyph: "books",
                label: "Books",
                description: "Books, manuals, and other bound reading matter",
              },
              {
                value: "music",
                glyph: "music",
                label: "Music",
                description: "Vinyl records, CDs and other recorded music",
              },
              {
                value: "tools",
                glyph: "tools",
                label: "Tools",
                description: "Durable hand or power tools",
              },
              {
                value: "tool-consumables",
                glyph: "toolConsumables",
                label: "Tool consumables",
                description:
                  "Consumed alongside tool use: blades, bits, abrasives",
              },
              {
                value: "tool-accessories",
                glyph: "toolAccessories",
                label: "Tool accessories",
                description: "Non-consumed attachments and add-ons for tools",
              },
              {
                value: "storage",
                glyph: "storage",
                label: "Storage",
                description:
                  "Bins, totes, shelving, and other organizational containers",
              },
              {
                value: "hardware",
                glyph: "hardware",
                label: "Hardware",
                description:
                  "Fasteners, fittings, and small hardware components",
              },
              {
                value: "electronics",
                glyph: "electronics",
                label: "Electronics",
                description: "Electronic devices and components",
              },
              {
                value: "software",
                glyph: "software",
                label: "Software",
                description: "Software, licenses, and digital subscriptions",
              },
              {
                value: "household",
                glyph: "household",
                label: "Household",
                description:
                  "General household goods with no more specific feature",
              },
              {
                value: "supplies",
                glyph: "supplies",
                label: "Supplies",
                description:
                  "Consumable general-purpose supplies (tape, paper, cleaning, …)",
              },
              {
                value: "apparel",
                glyph: "apparel",
                label: "Apparel",
                description: "Clothing, footwear, and wearable accessories",
              },
              {
                value: "planting",
                glyph: "planting",
                label: "Planting stock",
                description:
                  "Seeds, starts, bulbs and other stock that grows a Plant",
              },
            ],
            // A feature decides which fields a whole subtree of Products may carry.
            suggest: {
              basis: ["name", "parentId"],
              apply: "review",
              rules: [
                `You are a product-category classification assistant. Given a category's name and its parent category, determine which behavior namespace it belongs to.

Rules:
1. Match the category's own subject, not an ancestor's — a feature binds to the nearest category that carries one and descendants inherit it, so only assign a feature this category itself should own.
2. Prefer the most specific feature that fits over "household", the catch-all — reserve "household" for a genuinely general-purpose category with no more specific behavior.
3. A consumable used alongside a tool (blades, bits, abrasives) is "tool-consumables"; a durable attachment for one is "tool-accessories"; the tool itself is "tools".
4. Recurring memberships and subscription bundles are "subscriptions"; apps, operating systems, and digital licenses are "software"; one-off repairs, utilities, insurance, and obligations are "services".`,
              ],
            },
          },
          display: {
            preview: true,
            listHidden: true,
            columnGroup: "Classification",
            width: "md",
            mobile: { slot: "meta", priority: 10 },
            optionRole: "category",
            optionColor: "neutral-status",
          },
          explanation: {
            ruleId: "productCategory.effective-feature",
            description:
              "A permanent feature binding wins; otherwise the nearest live ancestor supplies the feature. Moving a category changes its ancestor fallback without replacing its own binding.",
            resolver: "field",
            projections: {
              list: "feature",
              detail: "feature",
              summary: "feature",
            },
            sourceDependencies: [
              {
                path: "fields.feature.current.assignment.value",
                label: "Permanent feature binding",
              },
              {
                path: "fields.feature.current.controls.reset.preview.result.decision.outcome.value",
                label: "Ancestor feature",
              },
              {
                path: "fields.feature.result.decision.provenance.source",
                label: "Source category",
              },
            ],
          },
          validation: defaultVal(productCategoryFeature.nullable(), null),
        },
        {
          // ADR 0013: a default for the whole subtree; a Product's own decision
          // still wins over it.
          key: "stockTracked",
          column: true,
          label: "Stock tracking",
          control: true,
          display: { columnGroup: "Classification", listHidden: true },
          resolution: {
            reset: { stockTracked: null },
            redundancy: "eligible",
            inherit: { from: ["hierarchy"] },
          },
          explanation: {
            ruleId: "productCategory.effective-stock-tracking",
            description:
              "A category's own stock-tracking decision wins; otherwise the nearest live ancestor with a decision supplies it. With neither, the category is undecided.",
            resolver: "field",
            projections: {
              list: "stockTracked",
              detail: "stockTracked",
              summary: "stockTracked",
            },
            sourceDependencies: [
              {
                path: "fields.stockTracked.current.assignment.value",
                label: "Category decision",
              },
              {
                path: "fields.stockTracked.current.controls.reset.preview.result.decision.outcome.value",
                label: "Ancestor decision",
              },
              {
                path: "fields.stockTracked.result.decision.provenance.source",
                label: "Source category",
              },
            ],
          },
          validation: optionalVal(z.boolean().nullable()),
        },
        {
          // A subtree default OR'd with each Product's own `commodity` flag:
          // a commodity category waives brand, identifier and listing research
          // for every Product filed under it (`checks/product.ts`).
          key: "commodity",
          column: true,
          description:
            "Products in this category are interchangeable goods bought from any seller with no single listing (loose produce, bulk meat or fish, herb bunches), so they are not expected to carry a brand, identifier or Amazon ASIN. Unset inherits the nearest ancestor's decision; false keeps a child out of a commodity parent.",
          control: true,
          display: { columnGroup: "Classification", listHidden: true },
          resolution: {
            reset: { commodity: null },
            redundancy: "eligible",
            inherit: { from: ["hierarchy"] },
          },
          explanation: {
            ruleId: "productCategory.effective-commodity",
            description:
              "A category's own commodity decision wins; otherwise the nearest live ancestor with a decision supplies it. With neither, the category is not a commodity category.",
            resolver: "field",
            projections: {
              list: "commodity",
              detail: "commodity",
              summary: "commodity",
            },
            sourceDependencies: [
              {
                path: "fields.commodity.current.assignment.value",
                label: "Category decision",
              },
              {
                path: "fields.commodity.current.controls.reset.preview.result.decision.outcome.value",
                label: "Ancestor decision",
              },
              {
                path: "fields.commodity.result.decision.provenance.source",
                label: "Source category",
              },
            ],
          },
          validation: optionalVal(z.boolean().nullable()),
        },
        {
          // Plain text in Postgres: profiles are declared in code, so adding one
          // needs no migration.
          key: "ratingProfile",
          column: {
            type: {
              module: "@cubby/schemas/product-rating-profiles",
              export: "ProductRatingProfileKey",
            },
          },
          description:
            "Which attributes, wording and shared ranks this category uses when members rate its products. Unset inherits the nearest ancestor's profile; with none, each product has its own rank.",
          control: {
            options: productRatingProfileKeys.map((value) => ({
              value,
              label: PRODUCT_RATING_PROFILES[value].labels.product,
            })),
          },
          display: {
            columnGroup: "Classification",
            listHidden: true,
            optionRole: "category",
            optionColor: "neutral-status",
            optionGlyph: "productCategory",
          },
          resolution: {
            reset: { ratingProfile: null },
            redundancy: "eligible",
            inherit: { from: ["hierarchy"] },
          },
          explanation: {
            ruleId: "productCategory.effective-rating-profile",
            description:
              "A category's own rating profile wins; otherwise the nearest live ancestor with one supplies it.",
            resolver: "field",
            projections: {
              list: "ratingProfile",
              detail: "ratingProfile",
              summary: "ratingProfile",
            },
            sourceDependencies: [
              {
                path: "fields.ratingProfile.current.assignment.value",
                label: "Category profile",
              },
              {
                path: "fields.ratingProfile.current.controls.reset.preview.result.decision.outcome.value",
                label: "Ancestor profile",
              },
              {
                path: "fields.ratingProfile.result.decision.provenance.source",
                label: "Source category",
              },
            ],
          },
          validation: optionalVal(productRatingProfileKey.nullable()),
        },
        {
          key: "groupOnly",
          column: { defaultValue: false },
          description:
            "Organizes child categories without accepting direct product assignments.",
          control: true,
          display: { columnGroup: "Classification", listHidden: true },
          validation: defaultVal(z.boolean(), false),
        },
        readField("parentName", z.string().nullable(), {
          provenance: "Parent category",
          explanation: {
            ruleId: "productCategory.parentName",
            description:
              "The current name of this category's immediate parent.",
          },
        }),
        hiddenField("effectiveFeature", productCategoryFeature.nullable(), {
          kind: "text",
          provenance: "Category ancestry",
          explanation: {
            ruleId: "productCategory.effective-feature",
            description:
              "The category's permanent feature binding or nearest live ancestor fallback.",
          },
        }),
        readField("path", rawProductCategorySummary.shape.path, {
          display: { list: false, detailLabelPath: "pathLabel" },
          provenance: "Category ancestry",
          explanation: {
            ruleId: "productCategory.path",
            description:
              "The root-to-category classification path, including this category.",
          },
        }),
        readField("productCount", z.number().int().min(0), {
          display: {
            preview: true,
            columnGroup: "Catalog",
            columnBar: true,
            width: "sm",
            mobile: { slot: "meta", priority: 20 },
          },
          provenance: {
            kind: "derived",
            sources: [
              { entity: "product" },
              { label: "Descendant Product Categories" },
            ],
          },
          explanation: {
            ruleId: "productCategory.product-count",
            description:
              "Live products in this category or any category below it.",
            readPath: "productCount",
          },
        }),
        ...recordBaseFields(productCategoryShortcode),
        // Server-composed text for the structured detail field above (`display.detailLabelPath`).
        labelField("pathLabel", "Category ancestry"),
      ],

      derived: {
        // No effective spending category, direct or inherited.
        needsClassification: { type: "boolean" },
        // The mapping in effect, inherited through category ancestors.
        effectiveSpendingCategoryId: { via: "spendingCategory" },
      },
      sort: {
        fields: ["sortOrder", "name", "updatedAt"],
        directionOverride: "asc",
      },
      intents: {
        fields: {
          capture: ["emoji", "name", "parentId"],
          // The spending-classification workspace owns parentId,
          // spendingCategoryMode and spendingCategoryId after creation: a change
          // is previewed and applied there. Create takes parentId from capture.
          full: "all-updates",
          identity: ["emoji", "name"],
        },
        create: ["capture", "full"],
        update: ["full", "identity"],
      },
    },

    storage: {
      indexes: [
        {
          name: "ProductCategory_parent_name_key",
          on: ["parentId", "name"],
          unique: true,
          where: "{deletedAt} IS NULL",
        },
        {
          name: "ProductCategory_feature_live_unique",
          on: ["feature"],
          unique: true,
          where: "{deletedAt} IS NULL AND {feature} IS NOT NULL",
        },
        { on: ["feature"] },
      ],
      checks: [
        { column: "spendingCategoryMode" },
        {
          name: "ProductCategory_spending_mapping_check",
          sql: "({spendingCategoryMode} = 'mapped') = ({spendingCategoryId} IS NOT NULL)",
        },
        { name: "ProductCategory_sortOrder_check", sql: "{sortOrder} >= 0" },
        { column: "feature", nullClause: true },
      ],
    },
    filters: {
      descriptors: [
        {
          columnId: "spendingCategoryMode",
        },

        {
          columnId: "feature",
        },

        {
          columnId: "stockTracked",
          options: booleanOptions("Tracked", "Not tracked"),
        },
        {
          columnId: "commodity",
          options: booleanOptions("Commodity", "Not a commodity"),
        },
        {
          columnId: "groupOnly",
          placeholder: "Filter by group-only...",
          options: booleanOptions("Group only", "Assignable"),
        },
        {
          columnId: "effectiveSpendingCategory",
          field: "effectiveSpendingCategoryId",
          urlKey: "spendingCategory",
          placeholder: "Effective spending category",
          optionsKey: "spendingCategory",
          derived: "effectiveSpendingCategoryId",
        },
        {
          columnId: "needsClassification",
          field: "needsClassification",
          urlKey: "needsClassification",
          kind: "boolean",
          placeholder: "Needs classification",
        },
        {
          columnId: "name",
          field: "search",
          urlKey: "q",
          kind: "text",
          placeholder: "Search product categories...",
          anyOf: ["name"],
        },
      ],
    },
    capabilities: {
      images: {
        displaySources: [
          {
            relationPath: ["products"],
            sourceClass: "catalog-reference",
          },
        ],
      },
      countable: false,
      // A Product's effective feature (`productCategory.effective-feature`)
      // decides which identity fields it may carry. A write whose evidence a
      // feature refuses files the Product under the one feature that admits it;
      // ISBN evidence is derived from Product's identifier collection; the
      // barcode entry field itself is valid for every category.
      classificationPolicies: [
        {
          classifier: "feature",
          target: { entity: "product", reference: "categoryId" },
          fields: [
            {
              field: "ingredientId",
              byValue: { food: "unknown" },
              otherwise: "not_allowed",
            },
            {
              field: "fdc_id",
              byValue: { food: "unknown" },
              otherwise: "not_allowed",
            },
            {
              field: "projectTool",
              relation: true,
              byValue: {
                tools: "unknown",
                "tool-accessories": "unknown",
                software: "unknown",
              },
              otherwise: "not_allowed",
            },
            {
              // Groceries come from plants too; only planting stock grows one.
              field: "growsPlantId",
              byValue: { planting: "unknown" },
              otherwise: "not_allowed",
            },
            {
              field: "plantingSource",
              relation: true,
              byValue: { food: "not_allowed" },
              otherwise: "unknown",
              refusal:
                "A planting source Product must be a garden product, not a food Product. Choose a garden Product or change the Product category before using it as a planting source.",
            },
          ],
        },
      ],
      dataQuality: {
        inputs: [
          {
            table: "Product",
            match: { categoryId: "id" },
            columns: ["deletedAt", "id", "brandId"],
            path: [{ table: "ProductCategory", from: "id", to: "id" }],
          },
          ...attachedImageInputs([
            { table: "Product", from: "id", to: "categoryId" },
            { table: "ProductCategory", from: "id", to: "id" },
          ]),
          {
            table: "Vendor",
            match: { id: "id" },
            columns: ["deletedAt", "id"],
            path: [
              { table: "Product", from: "brandId", to: "categoryId" },
              { table: "ProductCategory", from: "id", to: "id" },
            ],
          },
          ...attachedImageInputs([
            { table: "Vendor", from: "id", to: "id" },
            { table: "Product", from: "brandId", to: "categoryId" },
            { table: "ProductCategory", from: "id", to: "id" },
          ]),
          {
            table: "SpendingCategory",
            match: { id: "id" },
            columns: ["deletedAt"],
            path: [
              {
                table: "ProductCategory",
                from: "spendingCategoryId",
                to: "id",
              },
            ],
          },
        ],

        checks: [
          {
            id: "category_description",
            satisfiedLabel: "Description recorded",
            placement: { field: "description" },
            facet: "content",
            label: "Description",
            message: "No description is recorded.",
          },
          {
            id: "category_feature",
            satisfiedLabel: "Feature classified",
            placement: { field: "feature" },
            facet: "identity",
            label: "Feature",
            message:
              "No feature classification is recorded for this root category.",
          },
          {
            id: "category_spending_category",
            satisfiedLabel: "Spending category resolved",
            placement: { field: "effectiveSpendingCategory" },
            facet: "linkage",
            label: "Spending category",
            message:
              "No spending category is mapped here or inherited, and none is deliberately kept unresolved.",
          },
        ],
        displayImage: true,
      },
    },
    extensions: {
      ports: {
        repository: "~/domains/product-category/server/repo/product-category",
      },
    },
  },
  (r) => [
    r
      .field("spendingCategoryId")
      .named("spendingCategory", "Mapped spending category"),
    r.field("parentId").named("parent", "Parent category"),
    r
      .path("product", "many", [
        { edge: "Product.categoryId", direction: "incoming" },
      ])
      .named("products", "Products", { view: { defaultVisible: true } }),
    r
      .path("productCategory", "many", [
        { edge: "ProductCategory.parentId", direction: "incoming" },
      ])
      .named("children", "Subcategories"),
  ],
);

export default entity;
export const readSchemas = entity.readSchemas;
