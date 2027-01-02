import Foundation
import Testing

@testable import CubbyKit
@testable import CubbyKitCore

/// `EntityCatalog.all` decodes the bundled `entity-manifest.json` on first use and traps when it
/// cannot, so a manifest the descriptor types in `Manifest/EntityManifest.swift` do not decode
/// fails here, in CI, instead of at app launch.
@Suite("EntityManifest")
struct EntityManifestTests {
    // The bundle used to strip option colors before decoding; web and native then disagreed.
    @Test func declaredOptionColorsSurviveTheCatalog() throws {
        let field = try #require(EntityCatalog[.vendor].fields.first { $0.key == "itemizationExpectation" })
        let encoded = try JSONEncoder().encode(field.controlOptions)
        let options = try #require(JSONSerialization.jsonObject(with: encoded) as? [[String: Any]])
        #expect(
            options.first { $0["value"] as? String == "unknown" }?["color"] as? String
                == "var(--neutral-status)")
        #expect(
            options.first { $0["value"] as? String == "required" }?["color"] as? String
                == "var(--info)")
    }

    // Apple used to read `groupBy` out of the filter dictionary; the wire now carries the saved
    // view's default and every declared Group by choice with its derived reason.
    @Test func groupingChoicesAndSavedViewDefaultArriveOnTheWire() throws {
        let inventory = EntityCatalog[.inventory]
        let wardrobe = try #require(inventory.presentation.savedViews.first { $0.id == "wardrobe" })
        #expect(wardrobe.groupBy.map(\.key) == ["category"])
        let category = try #require(inventory.groupChoice(wardrobe.groupBy.first?.key))
        #expect(category.noValueLabel == "Unassigned")
        #expect(
            category.filter
                == GroupChoiceFilter(
                    columnId: "category", noValue: true, subtree: "includeSubProductCategories"))
        let tags = try #require(EntityCatalog[.product].grouping.first { $0.id == "tags" })
        #expect(tags.reason == nil)
        #expect(EntityCatalog[.product].groupChoice("tags") != nil)
    }

    @Test func inventorySavedViewPresentationArrivesOnTheWire() throws {
        let views = EntityCatalog[.inventory].presentation.savedViews
        #expect(
            views.filter { $0.inventoryPresentation?.layout == "grid" }.map(\.id) == [
                "wardrobe", "books", "records", "my-stuff",
            ])
        #expect(
            views.filter { $0.inventoryPresentation?.layout == "rows" }.map(\.id) == [
                "unconfirmed-owner", "needs-a-home", "owner-unknown", "never-verified",
            ])
        let wardrobe = try #require(views.first { $0.id == "wardrobe" }?.inventoryPresentation)
        #expect(wardrobe.facets == ["maker", "color", "type", "size", "tag"])
        #expect(wardrobe.cardFields.contains("valuation"))
        #expect(wardrobe.features == ["outfits", "garment"])
        let records = try #require(views.first { $0.id == "records" }?.inventoryPresentation)
        #expect(records.cardFields.first == "artists")
        #expect(records.features.isEmpty)
        #expect(records.quickAction == nil)
        #expect(views.first { $0.id == "needs-a-home" }?.inventoryPresentation?.quickAction == "moveTo")
    }

    @Test func productGroupingMenuShowsCanonicalChoicesAndKeepsUnlistedActiveKeys() {
        let product = EntityCatalog[.product]
        let listed = product.visibleGroupChoices(activeKeys: [])
        #expect(listed.count == 29)
        #expect(listed == product.grouping.filter(\.listed))
        #expect(listed.filter { $0.label == "Color family" }.map(\.id) == ["colorFamily"])
        #expect(
            listed.filter { $0.label == "Secondary color family" }.map(\.id) == ["secondaryColorFamily"])
        #expect(listed.filter { $0.label == "Garment type" }.map(\.id) == ["garmentType"])
        #expect(listed.filter { $0.label == "Ingredient" }.map(\.id) == ["ingredient"])
        #expect(listed.filter { $0.label == "Grows plant" }.map(\.id) == ["growsPlant"])
        #expect(product.groupMenuKey("ingredientId") == "ingredient")
        #expect(product.groupMenuKey("growsPlantId") == "growsPlant")
        #expect(product.visibleGroupChoices(activeKeys: ["ingredientId", "growsPlantId"]) == listed)

        let active = product.visibleGroupChoices(activeKeys: ["ingredientId", "deletedAt"])
        #expect(active.filter { !$0.listed }.map(\.id) == ["deletedAt"])
    }

    @Test func sortPresentationCoversVirtualKeysAndOverrides() {
        let product = EntityCatalog[.product]
        #expect(product.sortFields.contains("location"))
        #expect(product.field("location") == nil)
        #expect(product.sortLabel("location") == "Locations")
        #expect(product.sortIcon("location") == .location)
        #expect(product.sortLabel("machineryStage") == "Stage")
        #expect(product.sortIcon("machineryStage") == .automation)
        #expect(product.sortLabel("name") == "Product name")
        #expect(product.sortLabel("createdAt") == "Created at")
        #expect(product.sortIcon("createdAt") == .created)
        #expect(product.sortLabel("synthetic") == "synthetic")
        #expect(product.sortIcon("synthetic") == .text)
    }

    @Test func attributeIconsDecodeFromTheManifest() {
        let product = EntityCatalog[.product]
        #expect(product.field("tags")?.icon == .tags)
        #expect(product.filter("tags")?.icon == .tags)
        #expect(product.groupChoice("ingredient")?.icon == .ingredient)
        #expect(product.groupChoice("ingredient")?.section == .related)
        #expect(product.relation("grows-plant")?.icon == .plant)
    }

    // Native dropped option roles and glyphs at the catalog, and relation sections lost their
    // declared grouping, so Project Tasks rendered flat, uncoloured chips.
    @Test func relationGroupingAndOptionRolesArriveOnTheWire() throws {
        let tasks = try #require(
            EntityCatalog[.project].presentation.page.sections.first { $0.id == "tasks" })
        guard case .relation(let spec) = tasks.body else {
            Issue.record("Project Tasks is not a relation section")
            return
        }
        #expect(spec.groupBy == "status")
        #expect(spec.plan.groupBy == "status")
        #expect(spec.plan.target == .task)
        #expect(spec.plan.subtree == "includeSubProjects")
        let seed = try #require(spec.plan.seed)
        #expect(seed.fields.contains(seed.field))
        let status = try #require(EntityCatalog[.task].fields.first { $0.key == "status" })
        let inProgress = try #require(status.controlOptions?.first { $0.value == "in_progress" })
        #expect(inProgress.role == "status")
        #expect(inProgress.glyph == .inProgress)
    }

    // Authored page sections and figures reach native in declared order under readable ids.
    @Test func authoredSectionsAndGlanceArriveInDeclaredOrder() throws {
        let product = EntityCatalog[.product].presentation
        let totals = try #require(product.page.sections.first { $0.id == "totals" })
        guard case .figures(let figures) = totals.body else {
            Issue.record("Product Totals is not a figures section")
            return
        }
        #expect(figures.map(\.title) == ["On hand", "Unit price", "Bought from"])
        #expect(
            product.page.sections.prefix(3).map(\.id) == [
                "totals", "product-group", "stocked-at",
            ])
        #expect(product.heroBreadcrumb == "primaryPlacement")
    }

    // Declared quick actions reach native in order; an entity that declares none omits the keys
    // and reads as empty.
    @Test func quickActionsArriveOnTheWireAndDefaultToNone() throws {
        #expect(EntityCatalog[.task].presentation.detailQuickActionIDs == [.complete])
        #expect(EntityCatalog[.task].presentation.listQuickActionIDs == [.complete])
        #expect(EntityCatalog[.inventory].presentation.detailQuickActionIDs == [.moveTo, .adjustAmount])
        #expect(EntityCatalog[.inventory].presentation.listQuickActionIDs == [.moveTo])
        #expect(EntityCatalog[.vendor].presentation.detailQuickActions == nil)
        #expect(EntityCatalog[.vendor].presentation.detailQuickActionIDs.isEmpty)
        #expect(EntityCatalog[.vendor].presentation.listQuickActionIDs.isEmpty)
    }

    // Native list empty states read the declared copy; a create label is optional. Browse drops
    // declared web-only roots, and long prose carries the `xl` width bucket.
    @Test func emptyStateBrowseAndWidthArriveOnTheWire() throws {
        let product = EntityCatalog[.product].emptyState
        #expect(product.title == "Nothing on the shelves yet")
        #expect(product.actionLabel == "Add Product")
        #expect(!EntityCatalog[.imageJob].emptyState.description.isEmpty)
        #expect(EntityCatalog[.imageJob].emptyState.actionLabel == nil)
        #expect(EntityCatalog[.product].nativeBrowse)
        #expect(!EntityCatalog[.imageJob].nativeBrowse)
        #expect(EntityCatalog.browsable.contains { $0.key == .inventory })
        #expect(!EntityCatalog.browsable.contains { $0.key == .imageJob })
        #expect(EntityCatalog[.purchase].field("notes")?.width == "xl")
    }

    @Test func schemaDerivedReadOnlyPaletteSurvivesTheCatalog() throws {
        let field = try #require(EntityCatalog[.image].fields.first { $0.key == "captureAttribution" })
        let options = try #require(field.valueOptions)
        let ambiguous = try #require(options.first { $0.value == "ambiguous" })
        #expect(ambiguous.label == "Ambiguous")
        #expect(ambiguous.color == "var(--warning)")
    }

    @Test func suggestionMetadataDecodesAlongsideOlderFields() throws {
        let field = try JSONDecoder().decode(
            FieldDescriptor.self,
            from: Data(
                #"{"key":"itemizationExpectation","label":"Receipt expectation","icon":"choice","kind":"enum","nullable":true,"suggestion":{"basis":["name","notes"],"mode":"fill"},"inCreate":true,"requiredOnCreate":false,"inUpdate":true,"showInList":false,"showInDetail":true,"listHidden":false,"mobileInteractive":false}"#
                    .utf8))
        #expect(field.suggestion?.basis == ["name", "notes"])
        #expect(field.suggestion?.mode == "fill")
        let old = try JSONDecoder().decode(
            FieldDescriptor.self,
            from: Data(
                #"{"key":"name","label":"Name","icon":"text","kind":"text","nullable":false,"inCreate":true,"requiredOnCreate":true,"inUpdate":true,"showInList":true,"showInDetail":true,"listHidden":false,"mobileInteractive":false}"#
                    .utf8))
        #expect(old.suggestion == nil)
    }

    // Associated-value labels, raw strings and absent optionals are wire contracts. A
    // generated descriptor must keep Swift's synthesized Codable envelopes unchanged.
    @Test func associatedValueEnvelopesAndInitializerDefaultsStayStable() throws {
        func check<T: Codable>(_ value: T, _ json: String) throws {
            let expected = try JSONSerialization.jsonObject(with: Data(json.utf8)) as? NSDictionary
            let encoded = try JSONSerialization.jsonObject(with: JSONEncoder().encode(value)) as? NSDictionary
            #expect(encoded == expected)
            let decoded = try JSONDecoder().decode(T.self, from: Data(json.utf8))
            let roundTrip =
                try JSONSerialization.jsonObject(with: JSONEncoder().encode(decoded)) as? NSDictionary
            #expect(roundTrip == expected)
        }
        try check(
            LabeledOption(value: "synthetic", label: "Synthetic"),
            #"{"value":"synthetic","label":"Synthetic"}"#)
        try check(FilterWire.param(name: "searchQuery"), #"{"param":{"name":"searchQuery"}}"#)
        try check(
            FilterWire.range(from: "start", to: "end", presence: nil),
            #"{"range":{"from":"start","to":"end"}}"#)
        try check(
            RecordPageSection.Body.facts(fields: ["name"]), #"{"facts":{"fields":["name"]}}"#)
        try check(
            RecordPageSection.Body.timeline(mode: .lifecycles),
            #"{"timeline":{"mode":"lifecycles"}}"#)
        try check(RecordPageSection.Body.photos, #"{"photos":{}}"#)
        try check(ListView.table, #"{"table":{}}"#)
        try check(
            ListView.slot(id: "synthetic.view", label: "Shelf", searchKeys: ["query"]),
            #"{"slot":{"id":"synthetic.view","label":"Shelf","searchKeys":["query"]}}"#)
        try check(ValueSchema(node: .boolean), #"{"nullable":false,"node":{"boolean":{}}}"#)
        try check(ValueSchema(node: .text(format: nil)), #"{"nullable":false,"node":{"text":{}}}"#)
        try check(
            ValueSchema.Field(
                key: "name", label: "Name", required: true, schema: .init(node: .number(integer: true))),
            #"{"key":"name","label":"Name","required":true,"schema":{"nullable":false,"node":{"number":{"integer":true}}}}"#
        )
        try check(
            ListTotalDescriptor(id: "total", label: "Total", keys: ["cost"], format: .currencyRange),
            #"{"id":"total","label":"Total","keys":["cost"],"format":"currencyRange"}"#)
    }

    // Callers name the declared filter column; the manifest supplies its wire name, so a renamed
    // filter fails here rather than as a runtime `unknownParameter`.
    @Test func callerFilterColumnsResolveToWireParameters() {
        #expect(EntityKey.product.filterParameter("primaryGtin") == "upcFilter")
        #expect(EntityKey.product.filterParameter("image") == "imagePresenceFilter")
        #expect(
            EntityKey.product.filterParameter("relatedInventoryPresenceFilter")
                == "relatedInventoryPresenceFilter")
        #expect(EntityKey.expense.filterParameter("purchaseIdFilter") == "purchaseId")
        #expect(EntityKey.run.filterParameter("status") == "status")
        #expect(EntityKey.run.filterParameter("purpose") == "purpose")
        #expect(EntityKey.deviceInstall.filterParameter("deviceId") == "deviceId")
    }

    @Test func additiveForRecordMatchesProvenanceAndExcludesRelationDerivedMoney() throws {
        // Direct expense cost is additive across a host record's expenses.
        let expenseCost = try #require(EntityCatalog[.expense].field("cost"))
        #expect(expenseCost.isMoney)
        #expect(expenseCost.isAdditiveForRecord)

        // Relation-derived totals (across another relation) must never be summed per host record.
        let productExpenseTotal = try #require(EntityCatalog[.product].field("expenseTotal"))
        #expect(productExpenseTotal.isMoney)
        #expect(!productExpenseTotal.isAdditiveForRecord)

        let purchaseExpenseTotal = try #require(EntityCatalog[.purchase].field("expenseTotal"))
        #expect(!purchaseExpenseTotal.isAdditiveForRecord)

        let vendorSpend = try #require(EntityCatalog[.vendor].field("spend"))
        #expect(!vendorSpend.isAdditiveForRecord)

        // Relation money helper sums additive expense cost, averages Price.price, and skips
        // non-additive relation rollups and non-summarized cues.
        #expect(
            RelationSectionModel.relationMoneySummary(
                target: EntityCatalog[.expense],
                columns: ["name", "cost"],
                backReferenceColumn: "purchaseId",
                sums: ["cost": 51]
            ) == .init(value: 51, kind: .sum))
        #expect(
            RelationSectionModel.relationMoneySummary(
                target: EntityCatalog[.product],
                columns: ["name", "expenseTotal"],
                backReferenceColumn: nil,
                sums: ["expenseTotal": 120]
            )?.value == nil)
        #expect(
            RelationSectionModel.relationMoneySummary(
                target: EntityCatalog[.price],
                columns: ["vendorId", "seenOn", "price"],
                backReferenceColumn: "productId",
                sums: ["price": 1174.5]
            ) == .init(value: 1174.5, kind: .avg))

        // Declared money summaries and default grouping match the schema definitions.
        #expect(try #require(EntityCatalog[.price].field("price")).resolvedMoneySummary == .avg)
        #expect(try #require(EntityCatalog[.product].field("cost")).resolvedMoneySummary == .avg)
        #expect(try #require(EntityCatalog[.purchase].field("statedTotal")).resolvedMoneySummary == .none)
        #expect(
            try #require(EntityCatalog[.sourceTransactionRecord].field("amount"))
                .resolvedMoneySummary == .none)
        #expect(try #require(EntityCatalog[.shopOrder].field("total")).resolvedMoneySummary == .none)
        #expect(EntityCatalog[.price].presentation.defaultGroupBy == [.init(key: "productId")])
    }

    @Test func runLoadOnOpenSectionsDecodeSummaryFieldsFromManifest() throws {
        let sections = EntityCatalog[.run].presentation.page.sections
        let operations = try #require(sections.first { $0.id == "operations" })
        #expect(operations.loadOnOpen == RecordPageLoadOnOpen(summary: ["wallTime"]))

        let telemetry = try #require(sections.first { $0.id == "telemetry" })
        #expect(telemetry.loadOnOpen == RecordPageLoadOnOpen(summary: []))

        let work = try #require(sections.first { $0.id == "work" })
        #expect(work.loadOnOpen == nil)
    }
}
