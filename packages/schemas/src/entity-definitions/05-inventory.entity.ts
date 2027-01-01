import { fkEdge } from "./edges";
import { presenceOptions, relatedFilterTriplet } from "./filter-helpers";
import { borrowedImagesField } from "./image-fields";
import { historicalDateRangePresets } from "../date-range";
import {
  defaultVal,
  entitySelect,
  idField,
  optionalVal,
  readField,
  readOnly,
  requiredVal,
  timestampField,
} from "./field-policy";
import { INVENTORY_OWNERSHIP_INPUTS } from "./ownership-inputs";
import { storedInventoryOwnership } from "@cubby/schemas/inventory-ownership";
import { productPricingInputsFor } from "./product-pricing-inputs";
import {
  attachedImageInputs,
  borrowedProductCoverInputs,
  imageDescriptionInputs,
} from "./image-description-inputs";
import { garmentType } from "@cubby/schemas/garment";
import { inventoryReadSchemas } from "../inventory-fields";
import { defineEntity, defineEntityModel } from "./definition.js";
import { amount, positivePointAmount } from "@cubby/schemas/codec";
import {
  expenseShortcode,
  inventoryShortcode,
  locationShortcode,
  productShortcode,
  purchaseShortcode,
} from "../identifier-fields.js";
import {
  inventoryPlacement,
  inventoryValuation,
  inventoryValuationStatus,
} from "@cubby/schemas/inventory-fields";
import {
  effectiveInventoryOwnership,
  inventoryOwnershipMode,
  inventoryOwnershipModeValues,
} from "@cubby/schemas/inventory-ownership";
import { ledgerPartyShortcode } from "../identifier-fields.js";
import {
  CURRENT_MEMBER_FILTER,
  OWNER_FILTER_HOUSEHOLD,
  OWNER_FILTER_UNKNOWN,
} from "@cubby/schemas/values/filter";
import { z } from "zod";
const { definition, readSchemas } = defineEntityModel(
  {
    key: "inventory",
    edges: [
      fkEdge({
        column: "InventoryStockCare.inventoryEntryId",
        from: "row:InventoryStockCare",
        to: "inventory",
        ownership: {
          kind: "excluded",
          reason: "Inventory transactions own stock care transfers and undo.",
        },
        toEnd: {
          role: "metadata",
          label: "stock care",
          description: "Tags and notes for this inventory entry.",
          liveness: {
            kind: "allow-target-deleted",
            reason:
              "Soft-deleted inventory retains care for undo. Hard deletion cascades.",
          },
        },
      }),
      fkEdge({
        column: "InventoryTagTask.inventoryEntryId",
        from: "row:InventoryTagTask",
        to: "inventory",
        ownership: {
          kind: "excluded",
          reason: "Inventory transactions own tag task transfers and undo.",
        },
        toEnd: {
          role: "metadata",
          label: "tag task links",
          description: "Tasks linked to tags applied to this inventory entry.",
          liveness: {
            kind: "allow-target-deleted",
            reason:
              "Soft-deleted inventory retains task links for undo. Hard deletion removes the links.",
          },
        },
      }),
    ],
    names: { singular: "Inventory Item", plural: "Inventory" },
    route: {
      listColumns: {
        module: "~/domains/inventory/ui/list-columns",
        export: "inventoryListOverride",
      },
      listReadProjection: {
        module: "~/domains/inventory/ui/list-read",
        export: "inventoryListReadProjection",
      },
      basePath: "inventory",
    },
    table: "InventoryEntry",
    identifiers: {
      storageBrandOverride: "InventoryItemId",
      brand: "InventoryId",
      shortcode: "INV-",
    },
    presentation: {
      edit: {
        sections: [
          {
            id: "ownership-and-source",
            title: "Ownership and source",
            fields: ["ownerLedgerPartyId", "sourcePurchaseId"],
          },
        ],
      },
      searchFacts: ["verifiedAt", "amount"],
      titleField: "displayName",
      domain: "pantry",
      description: "Approximate quantities at physical locations.",
      emptyState: {
        title: "Your cubbies are empty",
        description:
          "Start tracking what you have and where it lives. Scan a barcode or add it by hand.",
        actionLabel: "Add to Inventory",
      },
      sections: [
        {
          kind: "figures",
          id: "totals",
          title: "Totals",
          figures: [
            { title: "Amount", show: "field:amount" },
            { title: "Estimated value", show: "field:valuation" },
            { title: "Last verified", show: "field:verifiedAt" },
          ],
        },
        {
          kind: "facts",
          id: "about",
          title: "About",
          weight: "answer",
          fields: ["productId", "placement", "ownerLedgerPartyId"],
        },
        {
          kind: "facts",
          id: "source",
          title: "Source",
          weight: "content",
          fields: ["sourcePurchaseId", "sourceExpenseId"],
        },
      ],
      detail: {
        hero: {
          breadcrumb: "locationId",
          extraActions: ["moveTo", "adjustAmount"],
        },
        // A deliberate member edit of the count, not a recount: verifiedAt is untouched.
        quickActions: ["moveTo", "adjustAmount"],
      },
      list: {
        embeddedColumns: [
          "amount",
          "placement",
          "ownerLedgerPartyId",
          "valuation",
          "verifiedAt",
        ],
        rail: [{ field: "amount", sub: "verifiedAt" }, { field: "valuation" }],
        titleSubtitle: true,
        // Installed fixtures (a wired-in dimmer) are not movable stock, so a
        // fresh inventory list opens on stock; clearing it shows both.
        initialFilter: [{ id: "placement", value: ["stock"] }],
        savedViews: [
          // `@me` is the viewing member (ADR 0018); the owner filter matches the
          // effective owner, so inherited stock counts as someone's stuff.
          {
            id: "wardrobe",
            label: "Wardrobe",
            description: "Your clothes and accessories, grouped by category",
            filters: [
              { id: "placement", value: ["stock"] },
              { id: "ownerLedgerPartyId", value: [CURRENT_MEMBER_FILTER] },
              { id: "categoryFeature", value: ["apparel"] },
            ],
            sort: [
              { id: "category", desc: false },
              { id: "product", desc: false },
            ],
            view: "shelf",
            layout: {
              columnVisibility: {
                size: true,
                color: true,
                garmentType: true,
                brandName: true,
                ownerLedgerPartyId: false,
                verifiedAt: false,
              },
            },
            inventoryPresentation: {
              layout: "grid",
              facets: ["maker", "color", "type", "size", "tag"],
              cardFields: [
                "valuation",
                "size",
                "color",
                "location",
                "maker",
                "quantity",
              ],
              features: ["outfits", "garment"],
            },
            // Apparel is a taxonomy root, so its clothing types (Tops,
            // Outerwear) are the second level.
            groupBy: [{ key: "category", level: 2 }],
            pin: {
              surface: "home",
              order: 0,
              links: [
                {
                  entity: "product",
                  view: "wardrobe-photos",
                  label: "Without photos",
                },
              ],
            },
          },
          // `@me` includes the viewing member's stock; `@household` includes
          // explicitly shared stock, so both members see shared collections.
          {
            id: "books",
            label: "Books",
            description: "Your books, grouped by genre",
            filters: [
              { id: "placement", value: ["stock"] },
              {
                id: "ownerLedgerPartyId",
                value: [CURRENT_MEMBER_FILTER, OWNER_FILTER_HOUSEHOLD],
              },
              { id: "categoryFeature", value: ["books"] },
            ],
            sort: [
              { id: "category", desc: false },
              { id: "product", desc: false },
            ],
            view: "shelf",
            layout: {
              columnVisibility: {
                category: true,
                brandName: true,
                verifiedAt: false,
              },
            },
            inventoryPresentation: {
              layout: "grid",
              facets: ["category", "tag"],
              cardFields: [
                "valuation",
                "category",
                "location",
                "quantity",
                "owner",
              ],
              features: [],
            },
            groupBy: [{ key: "category", level: 2 }],
            pin: { surface: "home", order: 4 },
          },
          {
            id: "records",
            label: "Records",
            description: "Your records",
            filters: [
              { id: "placement", value: ["stock"] },
              {
                id: "ownerLedgerPartyId",
                value: [CURRENT_MEMBER_FILTER, OWNER_FILTER_HOUSEHOLD],
              },
              { id: "categoryFeature", value: ["music"] },
            ],
            sort: [{ id: "product", desc: false }],
            view: "shelf",
            layout: {
              columnVisibility: {
                category: true,
                brandName: true,
                verifiedAt: false,
              },
            },
            inventoryPresentation: {
              layout: "grid",
              facets: ["category", "tag"],
              cardFields: [
                "artists",
                "valuation",
                "category",
                "location",
                "quantity",
                "owner",
              ],
              features: [],
            },
            pin: { surface: "home", order: 5 },
          },
          {
            id: "my-stuff",
            label: "My stuff",
            description: "Everything you own, wherever it lives",
            filters: [
              { id: "placement", value: ["stock"] },
              { id: "ownerLedgerPartyId", value: [CURRENT_MEMBER_FILTER] },
            ],
            sort: [
              { id: "category", desc: false },
              { id: "product", desc: false },
            ],
            view: "shelf",
            layout: {
              columnVisibility: {
                category: true,
                brandName: true,
                ownerLedgerPartyId: false,
                verifiedAt: false,
              },
            },
            inventoryPresentation: {
              layout: "grid",
              facets: ["category", "maker", "tag"],
              cardFields: [
                "valuation",
                "category",
                "maker",
                "location",
                "quantity",
              ],
              features: [],
            },
            pin: { surface: "home", order: 1 },
          },
          {
            id: "unconfirmed-owner",
            label: "Confirm my stuff",
            description:
              "Stock inherited as yours from purchases; confirm or reassign it",
            filters: [
              { id: "placement", value: ["stock"] },
              { id: "ownerLedgerPartyId", value: [CURRENT_MEMBER_FILTER] },
              { id: "ownershipMode", value: ["inherit"] },
            ],
            view: "shelf",
            inventoryPresentation: {
              layout: "rows",
              facets: ["category", "tag"],
              cardFields: [
                "valuation",
                "category",
                "location",
                "quantity",
                "owner",
              ],
              features: [],
            },
          },
          {
            id: "needs-a-home",
            label: "Needs a home",
            description: "Stock waiting in Unknown for a real location",
            filters: [
              { id: "placement", value: ["stock"] },
              { id: "locationRole", value: "true" },
            ],
            sort: [{ id: "createdAt", desc: true }],
            view: "shelf",
            inventoryPresentation: {
              layout: "rows",
              facets: ["category", "tag"],
              cardFields: ["valuation", "category", "quantity", "owner"],
              quickAction: "moveTo",
              features: [],
            },
            pin: { surface: "home", order: 3 },
          },
          {
            id: "owner-unknown",
            label: "Owner unknown",
            description:
              "Stock whose purchase evidence names no single owner; pick one",
            filters: [
              { id: "placement", value: ["stock"] },
              { id: "ownerLedgerPartyId", value: [OWNER_FILTER_UNKNOWN] },
            ],
            inventoryPresentation: {
              layout: "rows",
              facets: ["category", "tag"],
              cardFields: ["valuation", "category", "location", "quantity"],
              features: [],
            },
          },
          {
            id: "never-verified",
            label: "Never verified",
            description:
              "Entries whose count has never been checked against a shelf",
            // `inventory_verified`'s own `expected` is `placement = 'stock'`
            // (checks/inventory.ts) — the same guard the inventory list's default
            // `placementFilter` applied. Installed fixtures never get a
            // `verifiedAt` (nobody recounts a wired-in dimmer), so including them
            // would make this list permanently undrainable.
            filters: [
              { id: "placement", value: ["stock"] },
              { id: "dataGaps", value: ["inventory_verified"] },
            ],
            // Oldest first — the longest-unverified entries lead.
            sort: [{ id: "createdAt", desc: false }],
            inventoryPresentation: {
              layout: "rows",
              facets: ["category", "tag"],
              cardFields: [
                "valuation",
                "location",
                "quantity",
                "category",
                "owner",
              ],
              features: [],
            },
          },
        ],
        totals: [
          {
            id: "valuation",
            label: "Valuation",
            keys: ["valuation"],
            format: "currency",
            group: true,
            requiresResults: ["valuation"],
          },
        ],
        extraActions: ["moveTo"],
        quickActions: ["moveTo"],
        links: [
          { label: "Suggestions", path: "/meals/suggestions" },
          { label: "Print labels", path: "/labels" },
        ],
      },
    },
    model: {
      fields: [
        {
          output: false,
          key: "productId",
          column: true,
          kind: "identifier",
          reference: { entity: "product" },
          control: entitySelect(),
          display: { list: false },
          validation: {
            read: null,
            create: productShortcode,
            update: productShortcode.optional(),
          },
        },
        {
          key: "locationId",
          column: true,
          kind: "identifier",
          reference: { entity: "location" },
          control: {
            kind: "specialized",
            renderer: "entity-select",
            // A placement move: never automatic (README tenet 1).
            suggest: { basis: ["productId"], apply: "review" },
          },
          display: { list: false },
          validation: requiredVal(locationShortcode),
        },
        {
          key: "amount",

          // Stored as amountValue + amountUnit. The wire shape stays { value, unit }.
          column: { specialized: "amount-columns" },
          kind: "json",
          control: { kind: "specialized", renderer: "amount" },
          display: {
            columnGroup: "Stock",
            format: "amount",
            icon: "number",
            mobile: { slot: "trailing", priority: 0 },
          },
          validation: {
            read: amount.describe("Quantity on hand"),
            create: positivePointAmount,
            update: positivePointAmount.optional(),
          },
        },
        {
          key: "placement",
          column: {
            defaultValue: "'stock'",
            specialized: "enum:InventoryPlacement",
          },
          kind: "enum",
          control: {
            kind: "select",
            options: [
              {
                value: "stock",
                label: "Stock",
                glyph: "inventory",
              },
              {
                value: "installed",
                label: "Installed",
                color: "domain-house",
                glyph: "house",
              },
            ],
          },
          display: {
            columnGroup: "Stock",
            optionRole: "category",
            optionColor: "domain-pantry",
          },
          validation: {
            read: inventoryPlacement.describe(
              "'stock' = movable stock; 'installed' = a fixed installation, kept as a record but excluded from browsing, counting and audits",
            ),
            create: inventoryPlacement
              .optional()
              .describe(
                "Defaults to 'stock'; pass 'installed' for a fixed fixture.",
              ),
            update: inventoryPlacement
              .optional()
              .describe(
                "Flip between movable stock and a fixed installation. Installing something does not move it — the row keeps its location, it just stops being counted.",
              ),
          },
        },
        {
          output: false,
          key: "ownershipMode",
          column: {
            defaultValue: "inherit",
            specialized: "enum:ownershipMode",
          },
          kind: "enum",
          validation: {
            read: null,
            create: inventoryOwnershipMode.optional(),
            update: inventoryOwnershipMode.optional(),
          },
          display: {
            optionRole: "category",
            optionColor: "domain-pantry",
            optionGlyph: "inherited",
            valueOptions: [
              { value: "inherit", label: "Inherit" },
              { value: "explicit", label: "Explicit" },
            ],
          },
        },
        {
          key: "ownerLedgerPartyId",
          column: true,
          storedKey: "ownership",
          storedPath: ["effectiveOwnerId"],
          storedProjection: true,
          kind: "identifier",
          nullable: true,
          label: "Owner",
          description:
            "Current explicit owner, otherwise the owner resolved from acquisition evidence. No resolved individual owner combines Household, Unknown and pending resolution; its presence filter's none selects and excludes exactly that section.",
          reference: {
            entity: "ledgerParty",
            filters: [{ field: "kind", values: ["member", "guest"] }],
          },
          control: entitySelect(),
          display: {
            columnGroup: "Ownership",
            // Owner leads; the Stock band (valuation, verified) follows it.
            listOrder: 2,
            columnLabel: "Owner",
            emptyLabel: "No resolved individual owner",
            width: "md",
            labelPath: "effectiveOwnership.effectiveOwner.name",
            renderer: { detail: "ownerLedgerPartyId" },
          },
          resolution: {
            reset: { ownershipMode: "inherit", ownerLedgerPartyId: null },
            resetSource: "inventoryOwnership",
            none: { ownershipMode: "explicit", ownerLedgerPartyId: null },
            confirm: { ownershipMode: "explicit" },
            // Confirming the inherited owner is the point, not a redundancy.
            redundancy: "intentional",
            labels: { none: "Household", unresolved: "Unknown" },
          },
          explanation: {
            evidence: { kind: "ownership" },
            ruleId: "inventory.effective-owner",
            version: 3,
            description:
              "An owner set on the entry (or Household) wins; otherwise one recorded acquisition supplies its beneficiary, then an enabled vendor account default, then a sole-use individual payment account.",
            projections: {
              list: "ownerLedgerPartyId",
              detail: "ownerLedgerPartyId",
              summary: "ownerLedgerPartyId",
            },
            sourceDependencies: [
              {
                path: "storedResult",
                label: "Published ownership and evidence",
              },
              {
                path: "fields.ownerLedgerPartyId.result.decision.provenance",
                label: "Current source",
              },
              {
                path: "fields.ownerLedgerPartyId.current.assignment.value",
                label: "Current override",
              },
            ],
          },
          validation: defaultVal(ledgerPartyShortcode.nullable(), null),
        },
        {
          key: "sourceExpenseId",
          column: true,
          kind: "identifier",
          nullable: true,
          label: "Acquisition expense",
          description:
            "Durable link to the acquisition Expense line that accounts for this physical copy without double-counting stock.",
          reference: { entity: "expense" },
          display: {
            columnGroup: "Acquisition",
            listHidden: true,
            width: "md",
          },
          validation: optionalVal(expenseShortcode.nullable()),
        },
        {
          key: "sourcePurchaseId",
          column: true,
          storedKey: "ownership",
          storedPath: ["ownership", "evidence", "purchaseId"],
          storedProjection: true,
          kind: "identifier",
          nullable: true,
          label: "Acquisition purchase",
          description:
            "Linked acquisition Purchase, otherwise inferred from the product's single recorded acquisition.",
          reference: { entity: "purchase" },
          control: entitySelect(),
          display: {
            columnGroup: "Acquisition",
            listHidden: true,
            width: "md",
          },
          resolution: {
            reset: { sourcePurchaseId: null },
            resetSource: "inventoryAcquisitionPurchase",
            confirm: {},
            // Confirming an inferred purchase persists it as a durable per-copy link.
            redundancy: "intentional",
          },
          explanation: {
            evidence: { kind: "acquisitionPurchase" },
            ruleId: "inventory.acquisition-purchase",
            version: 1,
            description:
              "A Purchase explicitly linked on this inventory entry wins; otherwise, when the product has exactly one applicable acquisition with a Purchase, that Purchase is inferred.",
            projections: {
              list: "sourcePurchaseId",
              detail: "sourcePurchaseId",
              summary: "sourcePurchaseId",
            },
            sourceDependencies: [
              {
                path: "storedResult.ownership.evidence.purchaseId",
                label: "Single recorded acquisition purchase",
              },
              {
                path: "storedResult.ownership.evidence.expenseIds",
                label: "Applicable acquisition expenses",
              },
            ],
          },
          validation: optionalVal(purchaseShortcode.nullable()),
        },
        {
          display: { detail: false, list: false },
          // Full ownership trace for the expense-beneficiary confirmation flow;
          // the Owner field above is what every client displays.
          key: "effectiveOwnership",
          storedKey: "ownership",
          storedPath: ["ownership"],
          kind: "json",
          validation: readOnly(effectiveInventoryOwnership.nullable()),
        },
        idField(inventoryShortcode),
        {
          key: "valuation",
          kind: "json",
          nullable: true,
          // The list row carries the valuation as a plain amount of money.
          display: {
            columnGroup: "Stock",
            detail: false,
            width: "md",
            readPath: "valuation",
            format: "currency",
            mobile: { slot: "trailing", priority: 30 },
          },
          provenance: {
            kind: "derived",
            sources: [
              { label: "Inventory amount" },
              { entity: "expense", relation: null },
              { label: "Unit mappings" },
            ],
          },
          explanation: {
            ruleId: "inventory.valuation",
            description:
              "Cubby values the remaining quantity using its receipt, then the average paid for this product, then its share of a purchased kit. Replacement cost is estimated separately, from the latest price seen or paid.",
            resolver: "productValuation",
            readPath: "valuation",
            sourceDependencies: [
              { path: "storedEvidence.amount", label: "Inventory amount" },
              {
                path: "storedEvidence.unitMappings",
                label: "Published conversion and price mappings",
              },
            ],
          },
          validation: readOnly(
            inventoryValuation.describe(
              "Published acquisition value from the linked receipt, average paid for this product or allocated kit cost. May be awaiting background recomputation",
            ),
          ),
        },
        {
          output: false,
          display: { detail: false, list: false },
          // List and detail reads derive the name from product and location
          // via `inventoryDisplayNameSql`. The bare read omits those joins.
          key: "displayName",
          kind: "text",
          validation: readOnly(z.string()),
        },
        readField(
          "verifiedAt",
          "timestamp",
          z
            .date()
            .nullable()
            .describe("When last verified in an audit session (null = never)"),
          {
            column: true,
            nullable: true,
            display: {
              columnGroup: "Stock",
              format: "timestamp",
              mobile: { slot: "meta", priority: 60 },
            },
          },
        ),
        timestampField("createdAt", { detail: false, list: false }),
        timestampField("updatedAt", { detail: false, list: false }),
        borrowedImagesField([{ entity: "product", relation: "product" }]),
        { output: false, key: "shortcode", kind: "text" },
        { output: false, key: "deletedAt", kind: "timestamp", nullable: true },
      ],

      stored: {
        ownership: {
          compute: "inventory.ownership",
          snapshotSource: {
            table: "InventoryReadSnapshot",
            value: "ownership",
            computedAt: "ownershipComputedAt",
            decidedBy: "ownershipDecision",
            storage: "json",
            sort: "ownershipSort",
          },
          clock: "householdDay",
          publishes: "derivedValue",
          resultSchema: storedInventoryOwnership,
          inputs: INVENTORY_OWNERSHIP_INPUTS,
        },
      },
      derived: {
        name: { via: "product" },
        product: { via: "product" },
        location: { via: "location" },
        category: { via: "product.category" },
        brandName: { via: "product.brand.name" },
        size: { via: "product.size" },
        color: { via: "product.color" },
        garmentType: { via: "product.garmentType" },
        // Stored (ADR 0021): the WASM unit-mapping graph cannot run in SQL,
        // so lists read the published figure instead of valuing every row.
        valuation: {
          type: "number",
          stored: {
            compute: "inventory.valuation",
            snapshotSource: {
              table: "InventoryReadSnapshot",
              value: "valuation",
              computedAt: "valuationComputedAt",
              decidedBy: "valuationDecision",
              storage: "number",
              sort: "valuationSort",
            },
            inputs: [
              ...productPricingInputsFor([
                { table: "InventoryEntry", from: "productId", to: "id" },
              ]),
              {
                table: "InventoryEntry",
                match: { productId: "productId" },
                columns: [
                  "productId",
                  "amountValue",
                  "amountUnit",
                  "sourceExpenseId",
                  "sourcePurchaseId",
                  "deletedAt",
                ],
              },
              {
                table: "Product",
                match: { id: "productId" },
                columns: ["fdc_id", "labelNutrition"],
              },
              {
                table: "EntityExternalId",
                match: { entityId: "productId" },
                where: { entityKind: "product" },
              },
              {
                table: "ProductUnitMapping",
                match: { productId: "productId" },
              },
            ],
          },
        },
        // The unit, then the size within it.
        amount: { type: "number" },
        valuationStatus: {
          type: "enum",
          options: [...inventoryValuationStatus.options],
        },
        // The product category's effective feature.
        categoryFeature: { via: "product.category.feature" },
        // Stock parked in the household-wide Unknown location.
        locationRole: { type: "boolean" },
        ownerLedgerPartyId: {
          type: "text",
        },
        sourcePurchaseId: {
          type: "text",
          requiresResult: "ownership",
        },
        effectiveOwner: {
          predicate: "idMulti",
          requiresResult: "ownership",
          reason:
            "The effective owner is resolved from acquisition evidence outside SQL",
        },
      },
      sort: {
        fields: [
          "createdAt",
          "updatedAt",
          "name",
          "product",
          "location",
          "amount",
          "valuation",
          "verifiedAt",
          "category",
          "size",
          "color",
          "garmentType",
          "valuationStatus",
        ],
      },
      grouping: ["category", "location", "placement", "valuationStatus"],
      intents: {
        fields: {
          capture: [
            "productId",
            "locationId",
            "amount",
            "placement",
            "ownershipMode",
            "ownerLedgerPartyId",
          ],
          full: [
            "amount",
            "productId",
            "locationId",
            "placement",
            "ownershipMode",
            "ownerLedgerPartyId",
          ],
          amount: ["amount"],
          product: ["productId"],
          location: ["locationId"],
          placement: ["placement"],
          ownership: ["ownershipMode", "ownerLedgerPartyId"],
        },
        create: ["capture", "full"],
        update: [
          "full",
          "amount",
          "product",
          "location",
          "placement",
          "ownership",
        ],
      },
    },
    fields: {
      embedded: [
        {
          path: ["product"],
          entity: "product",
          projections: ["list", "detail", "mcpList", "mcpDetail"],
        },
        {
          path: ["location"],
          entity: "location",
          projections: ["list", "detail", "mcpList", "mcpDetail"],
        },
      ],
      create: {
        module: "@cubby/schemas/inventory",
        export: "inventoryCreatePayloadData",
      },
      update: {
        module: "@cubby/schemas/inventory",
        export: "inventoryUpdatePayloadData",
      },

      mcpDetail: {
        module: "@cubby/schemas/inventory-raw-read",
        export: "rawInventoryMcpDetail",
      },
    },
    storage: {
      indexes: [
        // Placement is part of the key so a spare on the shelf and one wired
        // into the wall can coexist in the same room — the normal state, not a
        // duplicate.
        {
          name: "InventoryEntry_productId_locationId_key",
          on: [
            "productId",
            "locationId",
            "placement",
            "ownershipMode",
            {
              sql: "coalesce({ownerLedgerPartyId}, '00000000-0000-0000-0000-000000000000'::uuid)",
            },
          ],
          unique: true,
          where: "{deletedAt} IS NULL",
        },
        { name: "InventoryEntry_owner_idx", on: ["ownerLedgerPartyId"] },
        {
          name: "InventoryEntry_source_expense_idx",
          on: ["sourceExpenseId"],
        },
        {
          name: "InventoryEntry_source_purchase_idx",
          on: ["sourcePurchaseId"],
        },
        { on: ["createdAt"] },
      ],
      checks: [
        { column: "placement" },
        { column: "ownershipMode", values: [...inventoryOwnershipModeValues] },
        {
          name: "InventoryEntry_ownership_valid",
          sql: "{ownershipMode} = 'explicit' OR {ownerLedgerPartyId} IS NULL",
        },
      ],
      relations: {
        owner: "ownerLedgerPartyId",
      },
    },
    filters: {
      audit: true,
      descriptors: [
        {
          columnId: "productId",
          field: "productIdFilter",
          kind: "idMulti",
          placeholder: "Filter by product id...",
          brandRef: { entity: "product" },
          deriveSchema: true,
          schemaDescription: "Filter by exact product IDs",
        },
        // Includes stock in sub-locations unless `includeSubLocations` is false
        // (the Location detail page lists only what is stocked directly there).
        {
          columnId: "locationId",
          field: "locationIdFilter",
          kind: "idMulti",
          placeholder: "Filter by location...",
          brandRef: { entity: "location" },
          label: "Location",
          deriveSchema: true,
          schemaDescription:
            "Filter to stock in the selected Locations and, unless includeSubLocations is false, their descendants",
        },
        {
          columnId: "product",
          field: "productNameFilter",
          kind: "text",
          placeholder: "Filter by product...",
          derived: true,
          deriveSchema: true,
          schemaDescription: "Filter by product name (substring)",
        },
        {
          columnId: "location",
          field: "locationNameFilter",
          kind: "text",
          placeholder: "Filter by location...",
          derived: true,
          deriveSchema: true,
          schemaDescription: "Filter by location name (substring)",
        },
        {
          columnId: "brandName",
          field: "brandFilter",
          kind: "text",
          placeholder: "Filter by brand...",
          derived: true,
          deriveSchema: true,
          schemaDescription: "Filter by product brand name (substring)",
        },
        {
          columnId: "size",
          field: "sizeFilter",
          kind: "text",
          label: "Size",
          placeholder: "Filter by size...",
          derived: true,
          deriveSchema: true,
          schemaDescription: "Filter by product size label (substring)",
        },
        {
          columnId: "color",
          field: "colorFilter",
          kind: "text",
          label: "Color",
          placeholder: "Filter by color...",
          derived: true,
          deriveSchema: true,
          schemaDescription: "Filter by product color label (substring)",
        },
        {
          columnId: "garmentType",
          field: "garmentTypeFilter",
          kind: "multiselect",
          label: "Type",
          placeholder: "Filter by garment type...",
          derived: true,
          deriveSchema: true,
          options: garmentType.options.map((value) => ({
            value,
            label: value,
          })),
          schemaDescription: "Filter by product garment type",
        },
        {
          columnId: "category",
          field: "categoryFilter",
          kind: "idMulti",
          deriveSchema: true,
          schemaDescription: "Filter by product category",
          label: "Category",
          placeholder: "Filter classification...",
          brandRef: { entity: "productCategory" },
          optionsKey: "productCategories",
        },
        {
          columnId: "categoryFeature",
          field: "categoryFeatureFilter",
          kind: "multiselect",
          label: "Category family",
          placeholder: "Filter category family...",
          optionsKey: "productCategoryFamilies",
          deriveSchema: true,
          schemaRef: {
            module: "@cubby/schemas/product-category-fields",
            export: "productCategoryFeature",
          },
          schemaDescription:
            "Filter by product category family, inherited from the nearest classified ancestor",
        },
        // Matches the EFFECTIVE owner (explicit, else inherited from acquisition
        // evidence), not the stored column: inherited stock is someone's stuff.
        {
          columnId: "ownerLedgerPartyId",
          urlKey: "owner",
          kind: "idMulti",
          label: "Owner",
          placeholder: "Filter by owner...",
          brandRef: { entity: "ledgerParty" },
          currentMember: true,
          deriveSchema: true,
          derived: "effectiveOwner",
          // No owner is the grouping's no-value section: Household, Unknown
          // and an unpublished inherited owner.
          nullable: {
            field: "ownerLedgerPartyIdPresenceFilter",
            label: "owner",
          },
          sentinels: [
            { value: OWNER_FILTER_HOUSEHOLD, label: "Household" },
            { value: OWNER_FILTER_UNKNOWN, label: "Unknown" },
          ],
          schemaDescription:
            "Effective owner: Ledger Party codes, @me, @household (no individual owner) or @unknown (inherits from evidence that names nobody). Values OR together. The presence filter's none matches @household, @unknown and owners not yet published.",
        },
        {
          columnId: "ownershipMode",
          kind: "multiselect",
          label: "Ownership",
          placeholder: "Filter ownership...",
          deriveSchema: true,
          options: [
            { value: "inherit", label: "Inherited" },
            { value: "explicit", label: "Direct" },
          ],
        },
        // Matches the effective acquisition purchase (explicitly linked, else
        // inferred from the product's single recorded acquisition).
        {
          columnId: "sourcePurchaseId",
          urlKey: "sourcePurchase",
          kind: "idMulti",
          label: "Acquisition purchase",
          placeholder: "Filter by acquisition purchase...",
          brandRef: { entity: "purchase" },
          deriveSchema: true,
          derived: "sourcePurchaseId",
          nullable: {
            field: "sourcePurchaseIdPresenceFilter",
            label: "acquisition purchase",
          },
          schemaDescription:
            "Effective acquisition purchase: Purchase codes (explicitly linked or inferred from the product's single recorded acquisition). Values OR together; the presence filter matches whether an acquisition purchase is resolved.",
        },
        {
          columnId: "verifiedAt",
          field: "verified",
          kind: "range",
          deriveSchema: true,
          stored: true,
          wire: {
            kind: "range",
            from: "verifiedFrom",
            to: "verifiedTo",
            presence: "verifiedPresenceFilter",
          },
          placeholder: "Filter verification date...",
          options: [
            ...presenceOptions("Has verification"),
            ...historicalDateRangePresets,
          ],
          expandRef: {
            module: "~/entity/filter-behavior",
            export: "resolveVerifiedDate",
          },
        },
        {
          columnId: "placement",
          field: "placementFilter",
          kind: "multiselect",
          placeholder: "Filter placement...",
          deriveSchema: true,
          schemaDescription:
            "Filter by placement: 'stock' (movable stock) and/or 'installed' (fixtures). Omitted returns both.",
          options: [
            { value: "stock", label: "Stock" },
            { value: "installed", label: "Installed" },
          ],
        },
        {
          columnId: "locationRole",
          field: "locationRole",
          kind: "boolean",
          placeholder: "Filter location role...",
          deriveSchema: true,
          schemaDescription:
            "true: stock parked in the household-wide Unknown location; false: stock with a real location.",
          options: [{ value: "true", label: "Global Unknown" }],
        },
        {
          columnId: "valuationStatus",
          field: "valuationStatus",
          kind: "multiselect",
          placeholder: "Filter valuation...",
          // Missing valuation is Priceable and Unpriceable picked together.
          options: [
            { value: "valued", label: "Valued" },
            { value: "priceable", label: "Missing despite product price" },
            { value: "unpriceable", label: "Missing, product unpriced" },
          ],
          deriveSchema: true,
        },
        ...relatedFilterTriplet({
          columnId: "related:inventory.ingredient",
          field: "ingredientSearch",
          urlKey: "related-ingredient",
          entity: "ingredient",
          label: "related ingredient",
          idColumnId: "ingredientId",
          presenceColumnId: "ingredientPresenceFilter",
        }),
      ],
    },

    // Related rows the search document reads (ADR 0021).
    search: {
      mode: "semantic",
      resultRole: "anchor",
      inputs: [
        ...imageDescriptionInputs("inventory"),
        ...borrowedProductCoverInputs({
          productIdColumn: "productId",
          cutoutEligible: true,
        }),

        {
          table: "Vendor",
          match: { id: "id" },
          columns: ["name", "deletedAt"],
          path: [
            { table: "Product", from: "brandId", to: "id" },
            { table: "InventoryEntry", from: "productId", to: "id" },
          ],
        },

        { table: "Product", match: { id: "productId" } },
        {
          table: "ProductCategory",
          match: { id: "id" },
          path: [
            { table: "Product", from: "categoryId", to: "id" },
            { table: "InventoryEntry", from: "productId", to: "id" },
          ],
        },
        { table: "Location", match: { id: "locationId" } },
        {
          table: "EntityExternalId",
          match: { entityId: "productId" },
          where: { entityKind: "product" },
        },
      ],
    },
    capabilities: {
      images: {
        storage: false,
        displaySources: [
          {
            relationPath: ["product"],
            sourceClass: "catalog-reference",
            galleryEligible: true,
          },
          {
            relationPath: ["product", "brand"],
            sourceClass: "brand-mark",
          },
        ],
        ingress: [
          {
            kind: "existingRelated",
            routeId: "inventory-product",
            relationPath: ["product"],
            choice: "prompt",
          },
          {
            kind: "existingRelated",
            routeId: "inventory-location",
            relationPath: ["location"],
            choice: "prompt",
          },
          {
            kind: "createSelf",
            routeId: "inventory-new",
            enabled: false,
            disabledReason:
              "Inventory has no image storage of its own; attach photos via the product or location instead",
          },
        ],
        routing: {
          category: "home",
          candidateFields: [],
          temporalFields: ["verifiedAt"],
          lifecycleFilters: [],
          signals: { ocrFields: [], classifierLabels: ["crate"] },
          abstention: { minimumScore: 0.8, minimumMargin: 0.16 },
        },
      },
      delete: { mode: "soft", bulk: true },
      merge: false,
      dataQuality: {
        // Rows the stored evaluator reads beyond its own row (ADR 0021).
        inputs: [
          {
            table: "Product",
            match: { id: "id" },
            columns: ["deletedAt", "id"],
            path: [{ table: "InventoryEntry", from: "productId", to: "id" }],
          },
          ...attachedImageInputs([
            { table: "Product", from: "id", to: "id" },
            { table: "InventoryEntry", from: "productId", to: "id" },
          ]),
          {
            table: "Product",
            match: { id: "id" },
            columns: ["deletedAt", "brandId"],
            path: [{ table: "InventoryEntry", from: "productId", to: "id" }],
          },
          {
            table: "Vendor",
            match: { id: "id" },
            columns: ["deletedAt", "id"],
            path: [
              { table: "Product", from: "brandId", to: "id" },
              { table: "InventoryEntry", from: "productId", to: "id" },
            ],
          },
          ...attachedImageInputs([
            { table: "Vendor", from: "id", to: "id" },
            { table: "Product", from: "brandId", to: "id" },
            { table: "InventoryEntry", from: "productId", to: "id" },
          ]),
          { table: "Location", match: { id: "locationId" } },
          {
            table: "Product",
            match: { id: "productId" },
            columns: [
              "stockTracked",
              "acquisitionOrigin",
              "categoryId",
              "deletedAt",
            ],
          },
          {
            table: "ProductCategory",
            match: { id: "id" },
            columns: ["parentId", "stockTracked", "deletedAt"],
            path: [
              { table: "Product", from: "categoryId", to: "id" },
              { table: "InventoryEntry", from: "productId", to: "id" },
            ],
          },
          {
            table: "Expense",
            match: { productId: "productId" },
            columns: [
              "productId",
              "costMinor",
              "productQuantity",
              "future",
              "deletedAt",
            ],
          },
          {
            table: "EntityLink",
            match: { toEntityId: "productId" },
            where: { kind: "purchaseProduct" },
          },
          {
            table: "Purchase",
            match: { id: "id" },
            columns: ["deletedAt"],
            path: [
              {
                table: "EntityLink",
                from: "fromEntityId",
                to: "toEntityId",
                where: { kind: "purchaseProduct" },
              },
              { table: "InventoryEntry", from: "productId", to: "id" },
            ],
          },
        ],
        checks: [
          {
            id: "inventory_unknown_location",
            satisfiedLabel: "Location recorded",
            placement: { field: "locationId" },
            facet: "integrity",
            kind: "defect",
            exceptions: "forbidden",
            label: "Unknown location",
            message:
              "This entry is still parked in the global Unknown location.",
          },
          {
            id: "inventory_verified",
            satisfiedLabel: "Inventory verified",
            placement: { field: "verifiedAt" },
            facet: "provenance",
            tier: "polish",
            label: "Verified",
            message: "This stock-tracked entry has never been verified.",
          },
          {
            id: "inventory_source",
            satisfiedLabel: "Acquisition source linked",
            placement: { field: "sourcePurchaseId" },
            facet: "provenance",
            tier: "polish",
            label: "Acquisition source",
            message:
              "No acquisition purchase or expense is recorded for this inventory entry.",
          },
        ],
      },
    },
    extensions: {
      ports: {
        reports: true,
        fieldEnvelope: {
          module: "~/domains/inventory/server/repo/field-envelope",
          export: "projectInventoryFieldEnvelopes",
        },
        repository: "~/domains/inventory/server/repo/repository",
      },
    },
    analytics: {
      measures: [
        {
          id: "received",
          label: "Inventory additions",
          shortLabel: "Inventory in",
          domain: "household",
          description: "New inventory items received over time.",
          dateField: "createdAt",
          value: "count",
          defaultChart: "bar",
          countNoun: ["item", "items"],
          supportsCompare: true,
        },
      ],
    },
  },
  inventoryReadSchemas,
);

export default defineEntity(
  definition,
  (r) => [
    r.field("ownerLedgerPartyId").named("owner", "Owner"),
    r.field("sourceExpenseId").named("sourceExpense", "Source expense"),
    r.field("sourcePurchaseId").named("sourcePurchase", "Source purchase", {
      inverseOmit:
        "Purchase.inventory lists the effective acquisition, which every linked copy already decides.",
    }),
    r
      .path("ingredient", "one", [
        { edge: "InventoryEntry.productId", direction: "outgoing" },
        { edge: "Product.ingredientId", direction: "outgoing" },
      ])
      .named("ingredient", "Ingredient", {
        view: { columnGroup: "Catalog" },
      }),
  ],
  readSchemas,
);

export { readSchemas };
