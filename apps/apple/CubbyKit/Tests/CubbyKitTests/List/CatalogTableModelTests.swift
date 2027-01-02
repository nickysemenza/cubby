import CubbyAPI
import Foundation
import Testing

@testable import CubbyKit
@testable import CubbyKitCore

@Suite("CatalogTableModel")
struct CatalogTableModelTests {
    private static func decodeTable(_ json: String) throws -> ProductCatalogOutTablesItem {
        try JSONDecoder.cubby().decode(ProductCatalogOutTablesItem.self, from: Data(json.utf8))
    }

    private static func sampleTable() throws -> ProductCatalogOutTablesItem {
        try decodeTable(
            """
            {
              "id": "t-0-fittings",
              "title": "Press fittings",
              "showSizeColumn": false,
              "showColorColumn": false,
              "showFinishColumn": false,
              "colorFilter": [],
              "sizeFilter": [],
              "specColumns": [
                { "key": "diameter", "label": "Diameter", "kind": "length", "align": "end" },
                { "key": "shape", "label": "Shape", "kind": "text", "align": "start" },
                { "key": "material", "label": "Material", "kind": "text", "align": "start" },
                { "key": "angle", "label": "Angle", "kind": "text", "align": "start" }
              ],
              "filterColumns": [
                { "key": "diameter", "label": "Diameter", "options": ["1/2 in", "3/4 in"] },
                { "key": "shape", "label": "Shape", "options": ["Coupling", "Elbow"] }
              ],
              "rows": [
                {
                  "id": "PRD-2C01",
                  "name": "Alder 1/2 in Press Coupling",
                  "brand": "Alder",
                  "color": null,
                  "finish": null,
                  "size": "1/2 in",
                  "sizeSortValue": 0.5,
                  "lastPrice": 8.5,
                  "lastPriceDate": "2026-04-01",
                  "onHandUnits": 4, "onHandUnitsLabel": "4",
                  "photoUrl": null,
                  "specs": {
                    "diameter": { "text": "1/2 in", "sortValue": 0.5, "filterOption": "1/2 in" },
                    "shape": { "text": "Coupling", "sortValue": null, "filterOption": "Coupling" },
                    "material": { "text": "Copper", "sortValue": null, "filterOption": null },
                    "angle": { "text": "Straight", "sortValue": null, "filterOption": null }
                  },
                  "group": { "id": "grp-coupling", "title": "Alder Press Coupling" }
                },
                {
                  "id": "PRD-2C02",
                  "name": "Alder 3/4 in Press Coupling",
                  "brand": "Alder",
                  "color": null,
                  "finish": null,
                  "size": "3/4 in",
                  "sizeSortValue": 0.75,
                  "lastPrice": 10.25,
                  "lastPriceDate": "2026-04-02",
                  "onHandUnits": 2, "onHandUnitsLabel": "2",
                  "photoUrl": null,
                  "specs": {
                    "diameter": { "text": "3/4 IN.", "sortValue": 0.75, "filterOption": "3/4 in" },
                    "shape": { "text": "Coupling", "sortValue": null, "filterOption": "Coupling" },
                    "material": { "text": "Copper", "sortValue": null, "filterOption": null },
                    "angle": { "text": "Straight", "sortValue": null, "filterOption": null }
                  },
                  "group": { "id": "grp-coupling", "title": "Alder Press Coupling" }
                },
                {
                  "id": "PRD-2C03",
                  "name": "Cedar 1/2 in 90-Degree Elbow",
                  "brand": "Cedar",
                  "color": null,
                  "finish": null,
                  "size": "1/2 in",
                  "sizeSortValue": 0.5,
                  "lastPrice": null,
                  "lastPriceDate": null,
                  "onHandUnits": null,
                  "photoUrl": null,
                  "specs": {
                    "diameter": { "text": "1/2 in", "sortValue": 0.5, "filterOption": "1/2 in" },
                    "shape": { "text": "Elbow", "sortValue": null, "filterOption": "Elbow" },
                    "material": { "text": "Brass", "sortValue": null, "filterOption": null },
                    "angle": { "text": "90-Degree", "sortValue": null, "filterOption": null }
                  },
                  "group": null
                }
              ]
            }
            """)
    }

    @Test func filtersUsingServerFilterOptionWithOrWithinColumnAndAcrossColumns() throws {
        let table = try Self.sampleTable()

        var filters = CatalogFilterState()
        filters.toggle(columnKey: "diameter", value: "3/4 in")
        #expect(filters.activeCount == 1)

        // Matches row with raw text "3/4 IN." via server-resolved filterOption "3/4 in".
        let oneDiameter = CatalogTableModel.filterAndSort(table: table, filters: filters, sort: nil)
        #expect(oneDiameter.totalRowCount == 3)
        #expect(oneDiameter.matchingRowCount == 1)
        // Single matching member of a group does NOT render a group band.
        try #require(oneDiameter.entries.count == 1)
        if case .row(let row, let inGroup, _, _) = oneDiameter.entries[0] {
            #expect(row.id.rawValue == "PRD-2C02")
            #expect(inGroup == false)
        } else {
            Issue.record("Expected ungrouped row when only one group member matches filter")
        }

        // OR within diameter restores both group members + elbow.
        filters.toggle(columnKey: "diameter", value: "1/2 in")
        let bothDiameters = CatalogTableModel.filterAndSort(table: table, filters: filters, sort: nil)
        #expect(bothDiameters.matchingRowCount == 3)
        #expect(bothDiameters.entries.count == 4)  // 1 group header + 3 rows

        // AND across columns narrows to 1/2 in + Elbow.
        filters.toggle(columnKey: "shape", value: "Elbow")
        let narrowed = CatalogTableModel.filterAndSort(table: table, filters: filters, sort: nil)
        #expect(narrowed.matchingRowCount == 1)
        if case .row(let row, _, _, _) = narrowed.entries.first {
            #expect(row.id.rawValue == "PRD-2C03")
        } else {
            Issue.record("Expected PRD-2C03 to match AND filter")
        }
    }

    @Test func sortsNumericallyAndKeepsEmptiesLastWhileFlatteningGroups() throws {
        let table = try Self.sampleTable()

        let priceAsc = CatalogSortState.toggled(nil, column: .lastPrice)
        #expect(priceAsc == CatalogSortState(key: .lastPrice, direction: .asc))
        let ascResult = CatalogTableModel.filterAndSort(table: table, filters: .init(), sort: priceAsc)
        let ascIDs = ascResult.entries.compactMap { entry -> String? in
            if case .row(let row, let inGroup, _, _) = entry {
                #expect(inGroup == false)
                return row.id.rawValue
            }
            return nil
        }
        #expect(ascIDs == ["PRD-2C01", "PRD-2C02", "PRD-2C03"])

        let priceDesc = CatalogSortState.toggled(priceAsc, column: .lastPrice)
        #expect(priceDesc == CatalogSortState(key: .lastPrice, direction: .desc))
        let descResult = CatalogTableModel.filterAndSort(table: table, filters: .init(), sort: priceDesc)
        let descIDs = descResult.entries.compactMap { entry -> String? in
            if case .row(let row, _, _, _) = entry { return row.id.rawValue }
            return nil
        }
        // Empty lastPrice (PRD-2C03) stays last in descending order too.
        #expect(descIDs == ["PRD-2C02", "PRD-2C01", "PRD-2C03"])

        #expect(CatalogSortState.toggled(priceDesc, column: .lastPrice) == nil)
    }

    @Test func filtersByAnyColorFamilyAndGroupsByTheFirst() throws {
        func row(_ id: Int, _ price: Int, _ families: [String]) -> String {
            let list = families.map { "\"\($0)\"" }.joined(separator: ", ")
            let color =
                families.isEmpty
                ? "null"
                : """
                { "name": null, "families": [\(list)], "pattern": "unknown", "hexes": [], "from": null }
                """
            return """
                { "id": "PRD-2D0\(id)", "name": "Roll \(id)", "brand": null, "color": \(color),
                  "finish": null, "size": null, "sizeSortValue": null, "lastPrice": \(price),
                  "lastPriceDate": null, "onHandUnits": null, "photoUrl": null, "specs": {},
                  "group": null }
                """
        }
        let rows = [
            row(1, 9, ["Gold"]), row(2, 4, []), row(3, 8, ["Black", "Gold"]), row(4, 2, ["Black"]),
        ].joined(separator: ",")
        let table = try Self.decodeTable(
            """
            { "id": "rolls", "title": "Rolls", "showSizeColumn": false, "showColorColumn": true,
              "showFinishColumn": false,
              "colorFilter": [
                { "family": "Black", "hex": "#242428" }, { "family": "Gold", "hex": "#B69542" }
              ],
              "sizeFilter": [],
              "specColumns": [], "filterColumns": [], "rows": [\(rows)] }
            """)
        func shape(_ result: CatalogProcessedTable) -> [String] {
            result.entries.map { entry in
                switch entry {
                case .group(_, let title, let count): "\(title) \(count)"
                case .row(let row, _, _, _): row.name
                }
            }
        }

        var filters = CatalogFilterState()
        filters.toggle(colorFamily: .gold)
        #expect(filters.activeCount == 1)
        let gold = CatalogTableModel.filterAndSort(table: table, filters: filters, sort: nil)
        #expect(shape(gold) == ["Roll 1", "Roll 3"])

        #expect(CatalogTableModel.canGroupByColor(table))
        let grouped = CatalogTableModel.filterAndSort(
            table: table, filters: .init(), sort: CatalogSortState(key: .lastPrice, direction: .asc),
            groupByColor: true)
        #expect(
            shape(grouped) == ["Black 2", "Roll 4", "Roll 3", "Gold 1", "Roll 1", "Other 1", "Roll 2"])
    }

    @Test func filtersByExactSizeLabelWithoutMergingScales() throws {
        func row(_ id: Int, _ size: String) -> String {
            """
            { "id": "PRD-2S0\(id)", "name": "Shoe \(id)", "brand": null, "color": null,
              "finish": null, "size": "\(size)", "sizeSortValue": null, "lastPrice": null,
              "lastPriceDate": null, "onHandUnits": null, "photoUrl": null, "specs": {},
              "group": null }
            """
        }
        let rows = [row(1, "US 8"), row(2, "UK 8"), row(3, "US W 8")].joined(separator: ",")
        let table = try Self.decodeTable(
            """
            { "id": "shoes", "title": "Shoes", "showSizeColumn": true, "showColorColumn": false,
              "showFinishColumn": false, "colorFilter": [],
              "sizeFilter": ["US 8", "US W 8", "UK 8"],
              "specColumns": [], "filterColumns": [], "rows": [\(rows)] }
            """)
        var filters = CatalogFilterState()
        filters.toggle(size: "US 8")
        #expect(filters.activeCount == 1)
        let result = CatalogTableModel.filterAndSort(table: table, filters: filters, sort: nil)
        #expect(result.matchingRowCount == 1)
        if case .row(let matched, _, _, _) = result.entries.first {
            #expect(matched.size == "US 8")
        } else {
            Issue.record("Expected exact match on US 8")
        }
    }

    @Test func promotesActiveSortedAndFilteredSpecColumnsFirst() throws {
        let table = try Self.sampleTable()
        let row = try #require(table.rows.first)

        // Default order takes first 3 filled spec columns.
        let defaultPills = CatalogTableModel.promotedSpecColumns(
            for: table, row: row, filters: .init(), sort: nil, limit: 3)
        #expect(defaultPills.map(\.key) == ["diameter", "shape", "material"])

        // Active filter on 4th column ("angle") promotes it into the top 3.
        let filtered = CatalogFilterState(["angle": ["Straight"]])
        let filteredPills = CatalogTableModel.promotedSpecColumns(
            for: table, row: row, filters: filtered, sort: nil, limit: 3)
        #expect(filteredPills.map(\.key) == ["angle", "diameter", "shape"])

        // Active sort on "material" promotes it ahead of filtered "angle".
        let sortedAndFiltered = CatalogTableModel.promotedSpecColumns(
            for: table, row: row, filters: filtered,
            sort: CatalogSortState(key: .spec("material"), direction: .asc), limit: 3)
        #expect(sortedAndFiltered.map(\.key) == ["material", "angle", "diameter"])
    }

    @Test func hidesOtherHeadingOnlyWhenOtherIsSoleTable() throws {
        let fittings = try Self.sampleTable()
        let other = try Self.decodeTable(
            """
            {
              "id": "other",
              "title": "Other",
              "showSizeColumn": false,
              "showColorColumn": false,
              "showFinishColumn": false,
              "colorFilter": [],
              "sizeFilter": [],
              "specColumns": [],
              "filterColumns": [],
              "rows": []
            }
            """)
        #expect(CatalogTableModel.shouldHideHeading(tables: [other], table: other) == true)
        #expect(CatalogTableModel.shouldHideHeading(tables: [fittings, other], table: other) == false)
        #expect(CatalogTableModel.shouldHideHeading(tables: [fittings], table: fittings) == false)
    }

    @Test func buildsCatalogHomeSectionsSkippingEmptyCategoriesAndFilteringByQuery() {
        let categories = [
            CatalogHomeNode(
                id: "CAT-2H01", name: "Hardware", emoji: "🔧", groupOnly: true,
                directProductCount: 0, productCount: 15,
                children: [
                    CatalogHomeNode(
                        id: "CAT-2H02", name: "Pipe fittings", productCount: 15,
                        tableTitles: ["Press fittings", "Threaded tees"]),
                    CatalogHomeNode(
                        id: "CAT-2H03", name: "Empty drawer", productCount: 0),
                ]),
            CatalogHomeNode(
                id: "CAT-2H04", name: "Unused root", productCount: 0),
            CatalogHomeNode(
                id: "CAT-2H05", name: "Lighting", productCount: 6,
                tableTitles: ["LED bulbs"]),
        ]

        let layout = CatalogTableModel.buildHomeSections(from: categories)
        #expect(layout.sections.count == 1)
        #expect(layout.sections[0].category.name == "Hardware")
        #expect(layout.sections[0].tiles.map(\.name) == ["Pipe fittings"])
        #expect(layout.standalone.map(\.name) == ["Lighting"])

        let searchedByTable = CatalogTableModel.buildHomeSections(from: categories, query: "threaded")
        #expect(searchedByTable.sections.count == 1)
        #expect(searchedByTable.sections[0].tiles.map(\.name) == ["Pipe fittings"])
        #expect(searchedByTable.standalone.isEmpty)
    }

    @Test func buildsRecursiveCatalogHomeSubgroupsAndDirectProductTiles() {
        let categories = [
            CatalogHomeNode(
                id: "CAT-3R01", name: "Apparel", directProductCount: 2, productCount: 12,
                children: [
                    CatalogHomeNode(
                        id: "CAT-3R02", name: "Outerwear", directProductCount: 1, productCount: 10,
                        children: [
                            CatalogHomeNode(
                                id: "CAT-3R03", name: "Shell jackets", productCount: 9,
                                tableTitles: ["Rain shells"]),
                            CatalogHomeNode(id: "CAT-3R04", name: "Empty vests", productCount: 0),
                        ])
                ])
        ]

        let layout = CatalogTableModel.buildHomeSections(from: categories)
        #expect(layout.sections.count == 1)
        let root = layout.sections[0]
        #expect(root.tiles.map(\.id) == ["CAT-3R01"])
        #expect(root.tiles.first?.productCount == 2)
        #expect(root.subgroups.count == 1)
        let subgroup = root.subgroups[0]
        #expect(subgroup.category.id == "CAT-3R02")
        #expect(subgroup.tiles.map(\.id) == ["CAT-3R02", "CAT-3R03"])
        #expect(subgroup.tiles.first?.productCount == 1)

        let matchedGrandchild = CatalogTableModel.buildHomeSections(from: categories, query: "Rain shells")
        #expect(matchedGrandchild.sections.count == 1)
        #expect(matchedGrandchild.sections[0].tiles.isEmpty)
        #expect(matchedGrandchild.sections[0].subgroups.first?.tiles.map(\.id) == ["CAT-3R03"])
    }
}
