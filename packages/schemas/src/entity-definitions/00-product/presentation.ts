import { CURRENT_MEMBER_FILTER } from "@cubby/schemas/values/filter";
import { FILTER_ANY, FILTER_NONE } from "../../filter-sentinel-fields.js";
import { defineEntityPresentation } from "../definition.js";

export const productPresentation = defineEntityPresentation({
  searchFacts: ["model", "price"],
  titleField: "name",
  // Pantry/Inventory wayfinding, not a Product status colour; USDA data
  // follows the product catalog onto the same line.
  domain: "pantry",
  description: "Specific household products and their identity.",
  emptyState: {
    title: "Nothing on the shelves yet",
    description:
      "Add the things you own to track what you have and what it's worth. Scan a barcode or add one by hand.",
    actionLabel: "Add Product",
  },
  sections: [
    {
      kind: "figures",
      id: "totals",
      title: "Totals",
      figures: [
        {
          title: "On hand",
          show: "report:product.stock-summary",
          jump: "stocked-at",
        },
        {
          title: "Unit price",
          show: "field:unitPrice",
        },
        {
          title: "Bought from",
          show: "report:product.sellers",
          jump: "vendors",
        },
      ],
    },
    {
      kind: "custom",
      id: "product-group",
      title: "Versions",
      weight: "answer",
      draws: ["view:product-group"],
    },
    {
      kind: "relation",
      id: "stocked-at",
      title: "Stocked at",
      relation: "inventory",
      weight: "answer",
      whenEmpty: "create:inventory",
      contextFields: ["stockStatus"],
      filter: { descriptor: "productId" },
    },
    {
      kind: "report",
      id: "kit-value",
      title: "Kit value",
      report: "product.kit-value",
    },
    {
      // Every price behind the Unit price: purchases, kit shares and saved Prices.
      kind: "report",
      id: "prices",
      title: "Prices",
      report: "product.prices",
      whenEmpty: "create:price",
      create: {
        entity: "price",
        intent: "capture",
        seed: { productId: { from: "id" } },
      },
    },
    {
      kind: "custom",
      id: "nutrition",
      title: "Nutrition",
      draws: ["view:nutrition"],
      when: {
        any: [
          { path: "categoryFeature", op: "eq", value: "food" },
          { path: "ingredient", op: "truthy" },
          { path: "labelNutrition", op: "truthy" },
          { path: "food", op: "truthy" },
        ],
      },
    },
    {
      kind: "custom",
      id: "unit-mappings",
      title: "Unit mappings",
      draws: ["view:unit-mappings"],
      when: {
        any: [
          { path: "unitMappings", op: "nonEmpty" },
          { path: "categoryFeature", op: "eq", value: "food" },
          { path: "ingredient", op: "truthy" },
          { path: "labelNutrition", op: "truthy" },
          { path: "food", op: "truthy" },
        ],
      },
    },
    {
      kind: "report",
      id: "cookbooks",
      title: "Cookbooks",
      report: "product.cookbooks",
    },
    {
      kind: "report",
      id: "recipe-appearances",
      title: "Appears in recipes",
      report: "product.recipe-appearances",
      when: { path: "ingredient", op: "neq", value: null },
    },
    {
      kind: "relation",
      id: "tasks",
      title: "Tasks",
      relation: "tasks",
      filter: { descriptor: "subjectProductId" },
      sort: { field: "dueDate", direction: "desc" },
    },
    {
      kind: "relation",
      id: "plantings",
      title: "Plantings",
      relation: "plantings",
      filter: { descriptor: "sourceProductId" },
    },
    {
      kind: "relation",
      id: "expenses",
      title: "Expenses",
      relation: "expenses",
      contextFields: ["totalBought"],
      filter: { descriptor: "productIdFilter" },
    },
    {
      kind: "report",
      id: "ownership",
      title: "Ownership & evidence",
      report: "product.ownership",
      weight: "evidence",
    },
    {
      kind: "timeline",
      id: "movements",
      title: "Movements",
      weight: "evidence",
      mode: "events",
    },
    {
      kind: "relation",
      id: "emails",
      title: "Emails",
      relation: "emails",
      weight: "evidence",
      selfReporting: true,
      filter: { descriptor: "productId" },
      sort: { field: "linkState", direction: "asc" },
    },
    {
      kind: "report",
      id: "labels",
      title: "Labels",
      report: "product.labels",
      weight: "evidence",
    },
    {
      kind: "report",
      id: "runs",
      title: "Enrichment history",
      report: "product.runs",
      weight: "evidence",
    },
    {
      kind: "chart",
      id: "monthly-spend",
      title: "Spend over 12 months",
      view: "relation:expenses",
      weight: "reference",
    },
    {
      kind: "facts",
      id: "identity",
      title: "Identity",
      fields: [
        "owners",
        "brandId",
        "model",
        "categoryId",
        "commodity",
        "linkedArtists",
      ],
    },
    {
      kind: "facts",
      id: "stock-and-price",
      title: "Stock & price",
      fields: [
        "price",
        "cost",
        "stockTracked",
        "kind",
        "packageForm",
        "acquisitionOrigin",
      ],
    },
    {
      kind: "facts",
      id: "apparel",
      title: "Apparel & specs",
      fields: [
        "attributes",
        "size",
        "color",
        "garmentType",
        "fit",
        "materialComposition",
        "careInstructions",
        "season",
      ],
    },
    {
      kind: "facts",
      id: "kitchen",
      title: "Kitchen & container",
      fields: ["tareGrams", "usableCapacityMl"],
    },
    {
      kind: "facts",
      id: "nutrition-links",
      title: "Nutrition sources",
      fields: ["ingredientId", "fdc_id"],
    },
    {
      kind: "facts",
      id: "garden-source",
      title: "Garden",
      fields: ["growsPlantId"],
    },
    {
      kind: "facts",
      id: "names-and-tags",
      title: "Tags",
      fields: ["tags"],
    },
    {
      kind: "facts",
      id: "identifiers",
      title: "Identifiers",
      fields: ["primaryGtin", "externalIds", "id"],
    },
    {
      kind: "facts",
      id: "notes",
      title: "Notes",
      weight: "content",
      fields: ["notes"],
    },
  ],
  sameOutput: [
    ["field:fdc_id", "relation:usda-food"],
    // The price list holds every saved Price the relation would list.
    ["report:product.prices", "relation:prices"],
  ],
  detail: {
    quickActions: ["addToInventory"],
    activityRelations: [
      { relation: "plantings", dateField: "sowedOn" },
      { relation: "purchases", dateField: "date" },
      { relation: "expenses", dateField: "date" },
      { relation: "tasks", dateField: "dueDate" },
      { relation: "meals", dateField: "date" },
      { relation: "images", dateField: "capturedAt" },
    ],
    relationFilterOverrides: {
      // Seller history is distinct from the new branded-product filter.
      vendors: { descriptor: "productId" },
      "project-uses": { descriptor: "usedToolId" },
      "purchased-projects": { descriptor: "purchasedProductId" },
      components: { descriptor: "kitId" },
      "containing-kits": { descriptor: "componentId" },
    },
    omitRelations: {
      eaters:
        "Who ate it is per-portion meal data; the Meals table on this page shows each meal and its eaters.",
      artists:
        "Linked artists are shown and edited directly in the Identity section.",
    },
    hero: {
      breadcrumb: "primaryPlacement",
      extraActions: [
        "addToInventory",
        "groupWithProduct",
        "linkArtists",
        "recordSale",
        "discard",
      ],
    },
  },
  list: {
    embeddedColumns: [
      "categoryId",
      "brandId",
      "owners",
      "cost",
      "expenseTotal",
    ],
    views: [
      "table",
      "shelf",
      { kind: "slot", id: "catalog", label: "Catalog" },
      {
        kind: "slot",
        id: "versions",
        label: "Versions",
        searchKeys: ["versions"],
      },
    ],
    viewSwitcher: true,
    rail: [
      { field: "onHandUnits" },
      { field: "expenseTotal", sub: "purchaseDate", total: "sum" },
    ],
    quickActions: ["addToInventory"],
    titleSubtitle: true,
    savedViews: [
      // `@me` is the viewing member (ADR 0018).
      {
        id: "bought-for-me",
        label: "Bought for me, not stocked",
        description:
          "Products your purchases hand to you that no inventory entry places yet",
        filters: [
          { id: "ownerLedgerPartyId", value: [CURRENT_MEMBER_FILTER] },
          { id: "location", value: [FILTER_NONE] },
        ],
        sort: [{ id: "createdAt", desc: true }],
        layout: { columnVisibility: { location: true } },
        view: "shelf",
      },
      {
        id: "wardrobe-photos",
        label: "Wardrobe without photos",
        description: "Your clothes and accessories that still need a photo",
        filters: [
          { id: "ownerLedgerPartyId", value: [CURRENT_MEMBER_FILTER] },
          { id: "categoryFeature", value: ["apparel"] },
          { id: "image", value: "none" },
          { id: "excludeFullyExited", value: "true" },
        ],
        layout: {
          columnVisibility: { categoryFeature: true, image: true },
        },
      },
      {
        id: "wardrobe-cutouts",
        label: "Wardrobe without cutouts",
        description: "Your clothes and accessories whose photos need a cutout",
        filters: [
          { id: "ownerLedgerPartyId", value: [CURRENT_MEMBER_FILTER] },
          { id: "categoryFeature", value: ["apparel"] },
          { id: "dataGaps", value: ["product_cutout"] },
        ],
        layout: {
          columnVisibility: {
            categoryFeature: true,
            image: true,
            dataGaps: true,
          },
        },
      },
      {
        id: "research-queue",
        label: "Research queue",
        description:
          "Active, stocked, recurring or durable products whose brand, identifier or category research could improve, most missing first",
        filters: [
          {
            id: "dataGaps",
            value: ["product_brand", "product_external_id", "product_category"],
          },
        ],
        sort: [{ id: "dataQuality", desc: false }],
        layout: { columnVisibility: { dataGaps: true } },
        pin: { surface: "home", order: 7 },
      },
      {
        id: "shelf-disagrees",
        label: "Shelf disagrees",
        description: "Stocked products whose count differs from the ledger",
        // Server-scoped to products that are BOTH stocked and in the ledger —
        // see `quantityVarianceState` in the product repo. Neither half is
        // optional: without "stocked" this is dominated by things correctly sold
        // off, and without "in the ledger" by stocked products that have no
        // product-linked Expense at all (a provenance gap, not a counting one).
        //
        // A broad shelf-reconciliation worklist: it never converges to zero,
        // which is why it lives here rather than as a Problems section. The
        // narrower acquisition-history gap — more recorded units gone than
        // arrived — is surfaced separately as `negativeExpectedQuantity`.
        filters: [{ id: "quantityVariance", value: ["mismatched"] }],
        // Both hidden by default on a table this wide, so the view has to reveal
        // them — otherwise it selects rows on a signal nothing on screen explains.
        // `servingAsLocations` joins them because a product can now be short
        // while sitting in no inventory row at all: eight 7-gal totes bought,
        // three in service as bins, five nowhere. Without the column the row
        // reads as a bare -5 with an empty Location cell.
        layout: {
          columnVisibility: {
            ledgerExpectedQuantity: true,
            quantityVariance: true,
            servingAsLocations: true,
          },
        },
      },
      {
        id: "unknown-quantities",
        label: "Missing quantities",
        description: "Products whose expense lines don't establish a count",
        // The data-entry backlog behind the `+N?` cue: a receipt that proves the
        // cost but not the count leaves the expected quantity understated, and
        // nothing infers one (a nullable quantity is never read as 1).
        filters: [{ id: "ledgerExpectedQuantity", value: "unknown" }],
        layout: {
          columnVisibility: { ledgerExpectedQuantity: true },
        },
      },
      {
        id: "unlocated",
        label: "Not on a shelf",
        description:
          "Bought, never sold, and held nowhere — not on a shelf, not a bin, not inside a kit",
        // The other half of `shelf-disagrees`, and the half that view cannot
        // reach: `quantityVarianceState` is scoped to products that are BOTH
        // stocked and in the ledger, and `onHandUnitsSql` returns NULL for a
        // zero-entry shelf — so a product the ledger says you own with nothing
        // on a shelf matches neither "mismatched" nor "matched". It needs no new
        // server predicate beyond `stockTracked`, only these filters combined.
        //
        // Converges by decision: `stockTracked: none` matches the
        // EFFECTIVE value, so a product leaves this view once it or its
        // category is decided either way (ADR 0013). A category default is a
        // member's explicit decision, not a durability guess. Without that
        // filter every consumable ever bought stayed "owned" here forever,
        // because inventory never auto-decrements (a tenet). Still sorted by
        // price so the money surfaces first; `unlocated-durables` below is
        // the shortcut, not the answer.
        //
        // `servingAsLocations: none` is what keeps this DISJOINT from
        // `shelf-disagrees`. Presence has THREE forms — stock on a shelf, the bin
        // itself, and stock held by a kit's parts — and this view means none of
        // them. Without the second the HDX totes appeared here under "stocked
        // nowhere" while three of them were bins in daily use, and the same rows
        // showed in both views telling different stories.
        //
        // `components: none` is the third, and the same argument one step out. A
        // kit that has been split into a composition record keeps the Expense and
        // holds no stock of its own — the shelf claim moved to its parts — so a
        // decomposed kit is not "stocked nowhere", it is stocked as its
        // components. The parts are also the ACTIONABLE rows: an unstocked
        // component carries its own projected `expectedQuantity` (the kit's units
        // reach it through `productComponent`) and matches this view by itself, so
        // admitting the parent too reports one gap twice and less precisely.
        // Verified on production: all 25 kit parents leave, and every genuinely
        // unaccounted component stays.
        filters: [
          { id: "ledgerExpectedQuantity", value: "positive" },
          { id: "location", value: [FILTER_NONE] },
          { id: "servingAsLocations", value: "none" },
          { id: "stockTracked", value: "none" },
          { id: "components", value: "none" },
        ],
        sort: [{ id: "price", desc: true }],
        // Every half of the signal: a filled Expected beside an empty Location,
        // not a bin, not a kit, still undecided on stock tracking.
        // `quantityVariance` is deliberately NOT revealed — on-hand units are
        // NULL for this entire cohort, so it renders `—` on every row, and a dash
        // reads as "unknown" when the actual fact is "none".
        layout: {
          columnVisibility: {
            ledgerExpectedQuantity: true,
            location: true,
            servingAsLocations: true,
            stockTracked: true,
            components: true,
          },
        },
      },
      {
        id: "unlocated-durables",
        label: "Durables not on a shelf",
        description:
          "Tools and storage the ledger says you own, stocked nowhere",
        // A fast path into `unlocated`, not an authority over it: same question,
        // narrowed to the categories whose members are objects you could go find.
        //
        // ⚠️ It has real false negatives, because `category` is a weak proxy for
        // durability. The disappearance that motivated both views — Milwaukee
        // PACKOUT wall plates, hooks and racks — is categorized `supplies` and
        // `hardware`, so none of it would appear here. Widening to those two
        // categories is not the fix: they also carry the screws and shop
        // consumables this view exists to exclude, and doing so lands you back at
        // ~1,600 rows. When a count here looks reassuring, check `unlocated`.
        filters: [
          { id: "ledgerExpectedQuantity", value: "positive" },
          { id: "location", value: [FILTER_NONE] },
          { id: "servingAsLocations", value: "none" },
          { id: "stockTracked", value: "none" },
          { id: "components", value: "none" },
          {
            id: "categoryFeature",
            value: ["tools", "tool-accessories", "storage"],
          },
        ],
        sort: [{ id: "price", desc: true }],
        layout: {
          columnVisibility: {
            ledgerExpectedQuantity: true,
            location: true,
            servingAsLocations: true,
            stockTracked: true,
            components: true,
            categoryId: true,
            categoryFeature: true,
          },
        },
      },
      {
        id: "consumed-on-projects",
        label: "Consumed on projects",
        description: "Bought for a project, stocked nowhere — likely built in",
        // A fast path into `unlocated`, not an authority over it — the same
        // relationship `unlocated-durables` has, aimed at the opposite half of
        // the backlog. Where that view narrows to things you could go find, this
        // one gathers the material that went INTO the house: the drainage
        // composite buried behind the foundation, the walnut plywood milled into
        // cabinets, the gas line in the ground.
        //
        // Project attachment is the signal, and it is EVIDENCE rather than proof.
        // The cohort is genuinely mixed — a whole Amazon order attributed to a
        // project drags its dog treats and socks along, and a Lutron dimmer sits
        // beside the wire nuts — so this view deliberately does not decide
        // anything. It sorts the backlog so the decision is cheap, and the row
        // still leaves only when `stockTracked` is answered or an InventoryEntry
        // appears. Blanket-sweeping what lands here is the mistake it exists to
        // make visible, not to automate.
        //
        // Costs no new server predicate: `FILTER_ANY` on the related-projects
        // column expands to `projectPresenceFilter: "has"`, which
        // `relatedWhereConditions` already implements generically.
        filters: [
          { id: "ledgerExpectedQuantity", value: "positive" },
          { id: "location", value: [FILTER_NONE] },
          { id: "servingAsLocations", value: "none" },
          { id: "stockTracked", value: "none" },
          { id: "components", value: "none" },
          { id: "related:product.projects", value: [FILTER_ANY] },
        ],
        sort: [{ id: "price", desc: true }],
        layout: {
          // `related:product.projects` is `defaultVisible: false` in the related
          // registry, and a filtered column that cannot be seen reads as an
          // unexplained row count.
          columnVisibility: {
            ledgerExpectedQuantity: true,
            location: true,
            servingAsLocations: true,
            stockTracked: true,
            components: true,
            "related:product.projects": true,
          },
        },
      },
      {
        id: "kits",
        label: "Kits",
        description: "Products made of other products",
        // A category, not a defect — so no `problem` key. Nothing here converges
        // to zero and nothing here is wrong; buying a combo kit is the normal
        // way these arrive.
        //
        // Earns a view because no other facet finds them: kit categories are
        // scattered across `hardware`, `tools`, `storage`, and `household`, since
        // a kit takes the category of what it contains.
        filters: [{ id: "components", value: "has" }],
        layout: {
          // `components` is the filtered column and must be revealed. `expected`
          // and `price` come along because a kit's own numbers are the ones that
          // project down to its parts — the kit keeps one Expense, and that row
          // is what gives every component its cost basis and its units.
          columnVisibility: {
            components: true,
            ledgerExpectedQuantity: true,
            price: true,
          },
        },
      },
      {
        id: "unpriced-stocked",
        label: "Stocked but unpriced",
        description: "On a shelf, with no price to value it by",
        // `product_price` gaps exactly this pairing (placement 'stock', not a
        // `misc:` bucket): an unstocked Product is checked for a price only when
        // it already has one — see checks/product.ts. Unpriced stock
        // is invisible to the location valuation rollup: a null price yields a
        // null entry valuation and the rollup omits it.
        //
        // NARROWER than the old `location: FILTER_ANY` leg: that admitted any
        // placement (including `installed`), while the check's `hasStock` is
        // `placement = 'stock'` only. An installed, unpriced fixture no longer
        // appears here.
        filters: [{ id: "dataGaps", value: ["product_price"] }],
        layout: {
          columnVisibility: { dataGaps: true, price: true, location: true },
        },
      },
      {
        id: "unpriced-buckets",
        label: "Unpriced buckets",
        description: "`misc:` piles on a shelf, which have no unit price",
        // Split from the view above rather than folded into it: a bucket is a
        // heterogeneous pile and is *expected* to be unpriced, so counting it as
        // a gap leaves that section permanently red. The per-location summary
        // makes the same split (`miscNoPrice`, not `missingPricing`).
        filters: [
          { id: "location", value: [FILTER_ANY] },
          { id: "price", value: "none-bucket" },
        ],
        layout: {
          columnVisibility: { price: true, location: true },
        },
      },
      {
        id: "unmapped",
        label: "No way to cost it",
        description: "No price, no USDA key, and no unit mapping",
        // Every path to a cost or a conversion is absent at once: no price to
        // scale, no USDA key to look a food up by, no manual edge to convert
        // through. Any ONE of them would make the product usable, which is why
        // the three are AND-ed rather than reported separately.
        filters: [
          { id: "price", value: "none-real" },
          { id: "food", value: "none" },
          { id: "unitMappingQuality", value: "none" },
          { id: "categoryFeature", value: ["food", FILTER_NONE] },
        ],
        layout: {
          columnVisibility: {
            price: true,
            food: true,
            unitMappingQuality: true,
            categoryId: true,
            categoryFeature: true,
          },
        },
      },
      {
        id: "over-exited",
        label: "Exit exceeds history",
        description: "Recorded exits exceed the available acquisition history",
        // Deliberately LOOSER than "sold but still stocked", which keys on
        // disposal Purchases. Not an inconsistency — a different question. "Was
        // this sold off entirely?" treats a refund as innocent noise, which on
        // live data it usually is; "do the units balance?" treats a return of 8
        // outlet boxes as 8 real units going back to the store, and most negative
        // lines in this ledger are exactly that, sitting inside a Purchase that
        // nets positive. Requiring a disposal Purchase here missed most of the
        // exited units.
        //
        // The card reads `quantityLedger` off the list row, which carries the
        // unknown-quantity counts field-for-field. They change what the row
        // MEANS: unquantified acquisition lines are data-entry debt (the missing
        // count almost certainly explains the gap), while a fully quantified
        // ledger is a genuine contradiction. Reporting the bare number would
        // flatten those into the same red row.
        filters: [{ id: "ledgerExpectedQuantity", value: "negative" }],
        layout: {
          columnVisibility: { ledgerExpectedQuantity: true },
        },
      },
    ],
    evidenceMetrics: [
      {
        key: "expenseTotal",
        label: "Product expense total",
        description:
          "All live direct Product Expense costs, including plans, reimbursements, acquisitions and exits. Each Expense contributes once in this scope. Unknown costs remain visible in coverage; the known subtotal is not a complete amount.",
        format: "currency",
        unit: "Expenses",
        summary: false,
        rows: "spendingEvidence",
        identity: "identity",
        value: "value",
      },
      {
        key: "sellerSpending",
        label: "Seller spending",
        description:
          "Signed actual vendor-role Expense costs backed by acquisition evidence for this Product and Purchase, including refunds. Direct line costs exclude separately allocated tax and shipping. Each Expense contributes once per total.",
        format: "currency",
        unit: "Expenses",
        rows: "spendingEvidence",
        identity: "identity",
        value: "value",
        where: "sellerSpending",
        bindings: {
          sellers: "seller",
          "related:product.vendors": "counterparty",
        },
      },
      {
        key: "unattributedSpending",
        label: "Unattributed spending",
        description:
          "Actual vendor-role Expense costs with no known acquisition seller: no Purchase, an unavailable counterparty, or insufficient acquisition evidence. This can include disposals. Amount sign alone does not establish a buyer or seller. Products with known sellers can also have unattributed amounts.",
        format: "currency",
        unit: "Expenses",
        rows: "spendingEvidence",
        identity: "identity",
        value: "value",
        where: "unattributed",
        bindings: {
          sellers: "seller",
          "related:product.vendors": "counterparty",
        },
      },
      {
        key: "plannedExpenses",
        summary: false,
        label: "Planned expenses",
        description:
          "Planned Expense costs, separate from actual spending. These contribute to Product expense total but never to Seller spending.",
        format: "currency",
        unit: "Expenses",
        rows: "spendingEvidence",
        identity: "identity",
        value: "value",
        where: "planned",
        bindings: {
          sellers: "seller",
          "related:product.vendors": "counterparty",
        },
      },
      {
        key: "reimbursementExpenses",
        summary: false,
        label: "Reimbursements",
        description:
          "Signed actual reimbursement-role Expense costs. These contribute to Product expense total and remain separate from vendor spending.",
        format: "currency",
        unit: "Expenses",
        rows: "spendingEvidence",
        identity: "identity",
        value: "value",
        where: "reimbursement",
        bindings: {
          sellers: "seller",
          "related:product.vendors": "counterparty",
        },
      },
    ],
    totals: [
      {
        id: "price",
        label: "Item prices",
        keys: ["price"],
        format: "currency",
        requiresResults: ["price"],
      },
      {
        id: "expenseTotal",
        label: "Product expense total",
        keys: ["expenseTotal"],
        format: "currency",
        group: true,
      },
    ],
    shelfSubtitleOverride: ["price", "categoryId"],
    extraActions: ["addToInventory", "discard", "printLabels"],
    timeline: { fields: ["purchaseDate"] },
  },
  // Restructures the generated Apple editor too (`GenericEntityEditModel`
  // reads these `EditSection`s the same way) — intended, not a web-only
  // change. Photos & manuals has no `fields` entry: the shell's image
  // block and product's `media` presentation hook render it outside this
  // grouping (`entity-edit-dialog-content.tsx`, `editor-presentations.tsx`).
  edit: {
    sections: [
      {
        id: "identity",
        title: "Identity",
        fields: ["name", "model", "brandId", "commodity", "categoryId"],
      },
      { id: "notes", title: "Notes", fields: ["notes"] },
      {
        id: "clothing",
        title: "Clothing",
        fields: [
          "size",
          "color",
          "garmentType",
          "fit",
          "materialComposition",
          "careInstructions",
          "season",
        ],
      },
      {
        id: "container",
        title: "Container",
        fields: ["tareGrams", "usableCapacityMl"],
      },
      {
        id: "names-and-tags",
        title: "Names & tags",
        fields: ["aliases", "tags"],
      },
      {
        id: "stock",
        title: "Stock",
        fields: [
          "expectedQuantity",
          "stockTracked",
          "kind",
          "packageForm",
          "acquisitionOrigin",
        ],
      },
      {
        id: "identifiers",
        title: "Identifiers",
        fields: ["barcode", "externalIds"],
      },
      {
        id: "nutrition",
        title: "Nutrition",
        fields: [
          "fdc_id",
          "labelNutrition",
          "ingredientId",
          "usdaUnavailable",
          "growsPlantId",
        ],
      },
      {
        id: "unit-conversions",
        title: "Unit conversions",
        fields: ["unitMappings"],
      },
    ],
  },
});
