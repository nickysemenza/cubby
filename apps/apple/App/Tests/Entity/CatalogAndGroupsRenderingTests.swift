import CoreGraphics
import CubbyAPI
import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordLists
import CubbyRecordUI
import CubbyRecords
import Foundation
import ImageIO
import SwiftUI
import Testing
import UniformTypeIdentifiers

@testable import Cubby

#if canImport(AppKit)
    import AppKit
#endif

/// Synthetic host rendering checks for Catalog tables (compact stacked & wide multi-column),
/// Catalog home, Products switch, folded list rows, folded Search hits, and Product Sizes slot
/// across Light and Warm Dark themes. When `CUBBY_CATALOG_BUILT_DIR` is set, writes 2x PNGs there
/// for visual comparison against mockups.
@Suite("Catalog and product groups rendering")
@MainActor
struct CatalogAndGroupsRenderingTests {
    private static let builtDir: URL? = {
        let env = ProcessInfo.processInfo.environment
        let path = env["CUBBY_CATALOG_BUILT_DIR"] ?? env["TEST_RUNNER_CUBBY_CATALOG_BUILT_DIR"]
        guard let path, !path.isEmpty else { return nil }
        let url = URL(fileURLWithPath: path, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }()

    private static func syntheticCatalogTable() throws -> ProductCatalogOutTablesItem {
        let json = """
            {
              "id": "t-0-fittings",
              "title": "Press Fittings",
              "showSizeColumn": false,
              "showColorColumn": false,
              "showFinishColumn": false,
              "colorFilter": [],
              "sizeFilter": [],
              "specColumns": [
                { "key": "size", "label": "Size", "kind": "length", "align": "end" },
                { "key": "fittingType", "label": "Fitting Type", "kind": "text", "align": "start" },
                { "key": "material", "label": "Material", "kind": "text", "align": "start" },
                { "key": "connection", "label": "Connection", "kind": "text", "align": "start" },
                { "key": "angle", "label": "Angle", "kind": "text", "align": "start" },
                { "key": "rating", "label": "Rating", "kind": "text", "align": "start" }
              ],
              "filterColumns": [
                { "key": "size", "label": "Size", "options": ["1/2\\"", "3/4\\""] },
                { "key": "material", "label": "Material", "options": ["Copper", "Brass"] },
                { "key": "fittingType", "label": "Fitting Type", "options": ["Coupling", "Elbow", "Cap"] },
                { "key": "angle", "label": "Angle", "options": ["Straight", "45-Degree", "90-Degree"] }
              ],
              "rows": [
                {
                  "id": "PRD-2C01",
                  "name": "1/2\\" Press Copper Coupling - No Stop",
                  "brand": "Alder",
                  "color": null,
                  "finish": null,
                  "size": "1/2\\"",
                  "sizeSortValue": 0.5,
                  "lastPrice": 8.40,
                  "lastPriceDate": "2026-04-10",
                  "onHandUnits": 6, "onHandUnitsLabel": "6",
                  "photoUrl": null,
                  "specs": {
                    "size": { "text": "1/2\\"", "sortValue": 0.5, "filterOption": "1/2\\"" },
                    "fittingType": { "text": "Coupling", "sortValue": null, "filterOption": "Coupling" },
                    "material": { "text": "Copper", "sortValue": null, "filterOption": "Copper" },
                    "connection": { "text": "Press x Press", "sortValue": null, "filterOption": null },
                    "angle": { "text": "Straight", "sortValue": null, "filterOption": "Straight" },
                    "rating": { "text": "200 psi", "sortValue": 200, "filterOption": null }
                  },
                  "group": { "id": "grp-coupling", "title": "Alder Press Copper Coupling - No Stop" }
                },
                {
                  "id": "PRD-2C02",
                  "name": "3/4\\" Press Copper Coupling - No Stop",
                  "brand": "Alder",
                  "color": null,
                  "finish": null,
                  "size": "3/4\\"",
                  "sizeSortValue": 0.75,
                  "lastPrice": 10.60,
                  "lastPriceDate": "2026-04-10",
                  "onHandUnits": 4, "onHandUnitsLabel": "4",
                  "photoUrl": null,
                  "specs": {
                    "size": { "text": "3/4\\"", "sortValue": 0.75, "filterOption": "3/4\\"" },
                    "fittingType": { "text": "Coupling", "sortValue": null, "filterOption": "Coupling" },
                    "material": { "text": "Copper", "sortValue": null, "filterOption": "Copper" },
                    "connection": { "text": "Press x Press", "sortValue": null, "filterOption": null },
                    "angle": { "text": "Straight", "sortValue": null, "filterOption": "Straight" },
                    "rating": { "text": "200 psi", "sortValue": 200, "filterOption": null }
                  },
                  "group": { "id": "grp-coupling", "title": "Alder Press Copper Coupling - No Stop" }
                },
                {
                  "id": "PRD-2C03",
                  "name": "1/2\\" Press Copper End Cap",
                  "brand": "Alder",
                  "color": null,
                  "finish": null,
                  "size": "1/2\\"",
                  "sizeSortValue": 0.5,
                  "lastPrice": 7.20,
                  "lastPriceDate": "2026-04-11",
                  "onHandUnits": 2, "onHandUnitsLabel": "2",
                  "photoUrl": null,
                  "specs": {
                    "size": { "text": "1/2\\"", "sortValue": 0.5, "filterOption": "1/2\\"" },
                    "fittingType": { "text": "Cap", "sortValue": null, "filterOption": "Cap" },
                    "material": { "text": "Copper", "sortValue": null, "filterOption": "Copper" },
                    "connection": { "text": "Press", "sortValue": null, "filterOption": null },
                    "angle": { "text": "Straight", "sortValue": null, "filterOption": "Straight" },
                    "rating": { "text": "200 psi", "sortValue": 200, "filterOption": null }
                  },
                  "group": { "id": "grp-cap", "title": "Alder Press Copper Cap" }
                },
                {
                  "id": "PRD-2C04",
                  "name": "3/4\\" Press Copper End Cap",
                  "brand": "Alder",
                  "color": null,
                  "finish": null,
                  "size": "3/4\\"",
                  "sizeSortValue": 0.75,
                  "lastPrice": 11.40,
                  "lastPriceDate": "2026-04-11",
                  "onHandUnits": 1, "onHandUnitsLabel": "1",
                  "photoUrl": null,
                  "specs": {
                    "size": { "text": "3/4\\"", "sortValue": 0.75, "filterOption": "3/4\\"" },
                    "fittingType": { "text": "Cap", "sortValue": null, "filterOption": "Cap" },
                    "material": { "text": "Copper", "sortValue": null, "filterOption": "Copper" },
                    "connection": { "text": "Press", "sortValue": null, "filterOption": null },
                    "angle": { "text": "Straight", "sortValue": null, "filterOption": "Straight" },
                    "rating": { "text": "200 psi", "sortValue": 200, "filterOption": null }
                  },
                  "group": { "id": "grp-cap", "title": "Alder Press Copper Cap" }
                },
                {
                  "id": "PRD-2C05",
                  "name": "1/2\\" FTG x Press Copper 45-Degree Street Elbow",
                  "brand": "Cedar",
                  "color": null,
                  "finish": null,
                  "size": "1/2\\"",
                  "sizeSortValue": 0.5,
                  "lastPrice": 2.45,
                  "lastPriceDate": "2026-05-02",
                  "onHandUnits": 3, "onHandUnitsLabel": "3",
                  "photoUrl": null,
                  "specs": {
                    "size": { "text": "1/2\\"", "sortValue": 0.5, "filterOption": "1/2\\"" },
                    "fittingType": { "text": "Elbow", "sortValue": null, "filterOption": "Elbow" },
                    "material": { "text": "Copper", "sortValue": null, "filterOption": "Copper" },
                    "connection": { "text": "FTG x Press", "sortValue": null, "filterOption": null },
                    "angle": { "text": "45-Degree", "sortValue": 45, "filterOption": "45-Degree" },
                    "rating": { "text": "200 psi", "sortValue": 200, "filterOption": null }
                  },
                  "group": null
                },
                {
                  "id": "PRD-2C06",
                  "name": "3/4\\" Press Brass 90-Degree Elbow",
                  "brand": "Cedar",
                  "color": null,
                  "finish": null,
                  "size": "3/4\\"",
                  "sizeSortValue": 0.75,
                  "lastPrice": 5.80,
                  "lastPriceDate": "2026-05-04",
                  "onHandUnits": 2, "onHandUnitsLabel": "2",
                  "photoUrl": null,
                  "specs": {
                    "size": { "text": "3/4\\"", "sortValue": 0.75, "filterOption": "3/4\\"" },
                    "fittingType": { "text": "Elbow", "sortValue": null, "filterOption": "Elbow" },
                    "material": { "text": "Brass", "sortValue": null, "filterOption": "Brass" },
                    "connection": { "text": "Press x Press", "sortValue": null, "filterOption": null },
                    "angle": { "text": "90-Degree", "sortValue": 90, "filterOption": "90-Degree" },
                    "rating": { "text": "250 psi", "sortValue": 250, "filterOption": null }
                  },
                  "group": null
                }
              ]
            }
            """
        return try JSONDecoder.cubby().decode(
            ProductCatalogOutTablesItem.self, from: Data(json.utf8))
    }

    /// Synthetic filament rolls covering every way a catalog row states its color and finish.
    private static func syntheticColorTable() throws -> ProductCatalogOutTablesItem {
        func row(
            _ id: Int, _ name: String, color: String, finish: String?, material: String
        ) -> String {
            """
            {
              "id": "PRD-2K0\(id)", "name": "\(name)", "brand": "Bramble",
              "color": \(color), "finish": \(finish.map { "\"\($0)\"" } ?? "null"),
              "size": null, "sizeSortValue": null, "lastPrice": \(14 + id), "lastPriceDate": "2026-04-10",
              "onHandUnits": \(id % 3), "onHandUnitsLabel": "\(id % 3)", "photoUrl": null,
              "specs": {
                "material": { "text": "\(material)", "sortValue": null, "filterOption": "\(material)" }
              },
              "group": null
            }
            """
        }
        func color(_ name: String, _ pattern: String, _ families: [String], _ hexes: [String]) -> String {
            let list = { (values: [String]) in values.map { "\"\($0)\"" }.joined(separator: ", ") }
            return """
                { "name": "\(name)", "families": [\(list(families))], "pattern": "\(pattern)",
                  "hexes": [\(list(hexes))], "from": \(hexes.isEmpty ? "null" : "\"brand\"") }
                """
        }
        let rows = [
            row(
                1, "PLA Matte, Ash Gray", color: color("Ash Gray", "solid", ["Gray"], ["#9B9EA0"]),
                finish: "Matte", material: "PLA"),
            row(
                2, "PLA Matte, Marine Blue", color: color("Marine Blue", "solid", ["Blue"], ["#0078BF"]),
                finish: "Matte", material: "PLA"),
            row(
                3, "PLA-CF, Black", color: color("Black", "solid", ["Black"], ["#242428"]),
                finish: nil, material: "PLA-CF"),
            row(
                4, "Two-color PLA, Black / Gold",
                color: color("Black / Gold", "split", ["Black", "Gold"], ["#242428", "#B69542"]),
                finish: "Metallic", material: "PLA"),
            row(
                5, "PETG, White", color: color("White", "solid", ["White"], ["#F5F5F3"]),
                finish: nil, material: "PETG"),
            row(
                6, "PLA, Red / White / Blue",
                color: color("Red / White / Blue", "many", ["Red", "White", "Blue"], []),
                finish: nil, material: "PLA"),
            row(
                7, "PLA, Moonrise", color: color("Moonrise", "unknown", [], []),
                finish: nil, material: "PLA"),
            row(8, "PETG Sampler", color: "null", finish: nil, material: "PETG"),
        ].joined(separator: ",")
        let json = """
            {
              "id": "t-1-filament", "title": "Filament", "showSizeColumn": false,
              "showColorColumn": true, "showFinishColumn": true,
              "colorFilter": [
                { "family": "Black", "hex": "#242428" }, { "family": "Gray", "hex": "#808087" },
                { "family": "White", "hex": "#F5F5F3" }, { "family": "Red", "hex": "#B9323B" },
                { "family": "Blue", "hex": "#4779AB" }, { "family": "Gold", "hex": "#B69542" }
              ],
              "sizeFilter": [],
              "specColumns": [
                { "key": "material", "label": "Material", "kind": "text", "align": "start" }
              ],
              "filterColumns": [
                { "key": "material", "label": "Material", "options": ["PLA", "PETG"] }
              ],
              "rows": [\(rows)]
            }
            """
        return try JSONDecoder.cubby().decode(
            ProductCatalogOutTablesItem.self, from: Data(json.utf8))
    }

    private static func syntheticHomeCategories() -> [CatalogHomeNode] {
        [
            CatalogHomeNode(
                id: "CAT-2H01", name: "Workshop", emoji: "🔧", groupOnly: true,
                directProductCount: 0, productCount: 184,
                children: [
                    CatalogHomeNode(
                        id: "CAT-2H02", name: "Pipe & fittings", emoji: "🔩", productCount: 92,
                        tableTitles: ["Pipes and Tubing", "PVC Fittings", "Press Fittings", "Nipples"]),
                    CatalogHomeNode(
                        id: "CAT-2H03", name: "Fasteners", emoji: "🪛", productCount: 64,
                        tableTitles: ["Wood Screws", "Machine Screws", "Connector Screws"]),
                    CatalogHomeNode(
                        id: "CAT-2H04", name: "Valves & controls", emoji: "⚙️", productCount: 28,
                        tableTitles: ["Ball Valves", "Stop Valves"]),
                ]),
            CatalogHomeNode(
                id: "CAT-2H05", name: "Pantry", emoji: "🥫", groupOnly: true,
                directProductCount: 0, productCount: 118,
                children: [
                    CatalogHomeNode(
                        id: "CAT-2H06", name: "Beverages", emoji: "🧃", productCount: 62,
                        tableTitles: ["Electrolyte Drinks", "Sparkling Waters"]),
                    CatalogHomeNode(
                        id: "CAT-2H07", name: "Coffee & tea", emoji: "☕", productCount: 56,
                        tableTitles: ["Whole Bean Coffees", "Loose Leaf Teas"]),
                ]),
        ]
    }

    private static func syntheticProductGroup() throws -> ProductGroupOut {
        let json = """
            {
              "productId": "PRD-2G01",
              "title": "Sizes",
              "differingFacts": [
                { "key": "amount", "label": "Amount" },
                { "key": "count", "label": "Count" },
                { "key": "color", "label": "Color" }
              ],
              "members": [
                {
                  "id": "PRD-2G01",
                  "name": "Bramble Citrus Hydration Drink, 12 fl oz, 12 Count",
                  "imageUrl": null,
                  "facts": {
                    "amount": { "value": "12 fl oz", "from": "name" },
                    "count": { "value": "12 Count", "from": "name" },
                    "color": { "value": "Tangerine", "from": "field" }
                  },
                  "color": {
                    "name": "Tangerine", "families": ["Orange"], "pattern": "solid",
                    "hexes": ["#E07B39"], "from": "brand"
                  },
                  "onHandUnits": 2, "onHandUnitsLabel": "2",
                  "lastPaid": { "date": "2026-04-15", "price": 8.64, "quantity": 1 },
                  "unitPrice": { "price": 0.06, "unit": "fl oz", "label": "$0.06 / fl oz" }
                },
                {
                  "id": "PRD-2G02",
                  "name": "Bramble Citrus Hydration Drink, 20 fl oz, 8-Pack",
                  "imageUrl": null,
                  "facts": {
                    "amount": { "value": "20 fl oz", "from": "name" },
                    "count": { "value": "8-Pack", "from": "name" }
                  },
                  "color": null,
                  "onHandUnits": 0, "onHandUnitsLabel": "0",
                  "lastPaid": { "date": "2026-03-05", "price": 6.40, "quantity": 1 },
                  "unitPrice": { "price": 0.04, "unit": "fl oz", "label": "$0.04 / fl oz" }
                }
              ]
            }
            """
        return try JSONDecoder.cubby().decode(ProductGroupOut.self, from: Data(json.utf8))
    }

    private static func canvasBackground(for scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(hex: 0x131210) : Color(hex: 0xF6F4EE)
    }

    @discardableResult
    private static func render<V: View>(
        name: String,
        width: CGFloat,
        scheme: ColorScheme,
        dynamicTypeSize: DynamicTypeSize = .large,
        @ViewBuilder content: () -> V
    ) throws -> CGImage {
        let wrapped = content()
            .padding(CubbyTokens.Space.md)
            .frame(width: width, alignment: .topLeading)
            .background(CubbyTokens.canvas)
            .background(canvasBackground(for: scheme))
            .environment(AppModel.preview(signedIn: true))
            .environment(\.dynamicTypeSize, dynamicTypeSize)
            .previewAppearance(scheme)

        let scale: CGFloat = 2
        let image: CGImage
        #if canImport(AppKit)
            let host = NSHostingView(rootView: wrapped)
            host.appearance = NSAppearance(named: scheme == .dark ? .darkAqua : .aqua)
            host.frame = CGRect(x: 0, y: 0, width: width, height: 10)
            host.layoutSubtreeIfNeeded()
            let height = max(ceil(host.fittingSize.height), 80)
            let size = CGSize(width: width, height: height)
            host.frame = CGRect(origin: .zero, size: size)
            let window = NSWindow(
                contentRect: CGRect(origin: .zero, size: size),
                styleMask: [.borderless],
                backing: .buffered,
                defer: false
            )
            window.appearance = host.appearance
            window.contentView = host
            window.layoutIfNeeded()
            host.layoutSubtreeIfNeeded()
            let pixelWidth = Int(width * scale)
            let pixelHeight = Int(height * scale)
            let rep = try #require(
                NSBitmapImageRep(
                    bitmapDataPlanes: nil,
                    pixelsWide: pixelWidth,
                    pixelsHigh: pixelHeight,
                    bitsPerSample: 8,
                    samplesPerPixel: 4,
                    hasAlpha: true,
                    isPlanar: false,
                    colorSpaceName: .deviceRGB,
                    bytesPerRow: 0,
                    bitsPerPixel: 0
                ))
            rep.size = size
            host.cacheDisplay(in: host.bounds, to: rep)
            image = try #require(rep.cgImage)
        #else
            let renderer = ImageRenderer(content: wrapped)
            renderer.scale = scale
            renderer.isOpaque = true
            image = try #require(renderer.cgImage)
        #endif
        #expect(image.width == Int(width * scale))
        #expect(image.height > 80)

        if let dir = builtDir {
            let fileURL = dir.appendingPathComponent("\(name).png")
            if let dest = CGImageDestinationCreateWithURL(
                fileURL as CFURL, UTType.png.identifier as CFString, 1, nil)
            {
                CGImageDestinationAddImage(dest, image, nil)
                CGImageDestinationFinalize(dest)
            }
        }
        return image
    }

    @Test func rendersCatalogTableStatesOnPhoneAndMac() throws {
        let table = try Self.syntheticCatalogTable()

        for scheme in [ColorScheme.light, .dark] {
            let suffix = scheme == .dark ? "dark" : "light"

            // 1. iPhone catalog table closed
            let closed = try Self.render(
                name: "catalog-table-iphone-closed-\(suffix)", width: 390, scheme: scheme
            ) {
                CatalogTablesView(tables: [table], forceLayout: .stacked) { _ in }
            }

            // 2. iPhone catalog table with one row expanded
            let expanded = try Self.render(
                name: "catalog-table-iphone-expanded-\(suffix)", width: 390, scheme: scheme
            ) {
                CatalogTablesView(
                    tables: [table],
                    initialExpandedRowIDs: ["PRD-2C05"],
                    forceLayout: .stacked
                ) { _ in }
            }
            #expect(expanded.height > closed.height)

            // 3. iPhone catalog table with active filter chip (visible green Brass chip + promoted pill)
            let filtered = try Self.render(
                name: "catalog-table-iphone-filtered-\(suffix)", width: 390, scheme: scheme
            ) {
                CatalogTablesView(
                    tables: [table],
                    initialFilters: ["t-0-fittings": CatalogFilterState(["material": ["Brass"]])],
                    forceLayout: .stacked
                ) { _ in }
            }
            #expect(filtered.height < closed.height)

            // 4. Mac / regular iPad full multi-column table
            _ = try Self.render(
                name: "catalog-table-mac-\(suffix)", width: 1040, scheme: scheme
            ) {
                CatalogTablesView(tables: [table], forceLayout: .table) { _ in }
            }
        }

        // 4b. Accessibility text size (AX3) expanded iPhone catalog table
        let ax3 = try Self.render(
            name: "catalog-table-iphone-expanded-ax3-light",
            width: 390,
            scheme: .light,
            dynamicTypeSize: .accessibility3
        ) {
            CatalogTablesView(
                tables: [table],
                initialExpandedRowIDs: ["PRD-2C05"],
                forceLayout: .stacked
            ) { _ in }
        }
        #expect(ax3.height > 600)

        // 4c. Large synthetic table (150 rows) processes and filters without lag
        let largeRows = (0..<150).map { index in
            let size = index % 2 == 0 ? "1/2\\\"" : "3/4\\\""
            let material = index % 3 == 0 ? "Brass" : "Copper"
            return """
                {
                  "id": "PRD-2L\(String(format: "%02d", index))",
                  "name": "\(size) Press \(material) Fitting #\(index + 1)",
                  "brand": "Alder",
                  "color": null,
                  "finish": null,
                  "size": "\(size)",
                  "sizeSortValue": \(index % 2 == 0 ? 0.5 : 0.75),
                  "lastPrice": \(Double(index % 20) + 1.5),
                  "lastPriceDate": "2026-05-01",
                  "onHandUnits": \(index % 5), "onHandUnitsLabel": "\(index % 5)",
                  "photoUrl": null,
                  "specs": {
                    "size": { "text": "\(size)", "sortValue": \(index % 2 == 0 ? 0.5 : 0.75), "filterOption": "\(size)" },
                    "material": { "text": "\(material)", "sortValue": null, "filterOption": "\(material)" }
                  },
                  "group": null
                }
                """
        }.joined(separator: ",")
        let largeJSON = """
            {
              "id": "t-large",
              "title": "Large Synthetic Table",
              "showSizeColumn": false,
              "showColorColumn": false,
              "showFinishColumn": false,
              "colorFilter": [],
              "sizeFilter": [],
              "specColumns": [
                { "key": "size", "label": "Size", "kind": "length", "align": "end" },
                { "key": "material", "label": "Material", "kind": "text", "align": "start" }
              ],
              "filterColumns": [
                { "key": "size", "label": "Size", "options": ["1/2\\\"", "3/4\\\""] },
                { "key": "material", "label": "Material", "options": ["Brass", "Copper"] }
              ],
              "rows": [\(largeRows)]
            }
            """
        let largeTable = try JSONDecoder.cubby().decode(
            ProductCatalogOutTablesItem.self, from: Data(largeJSON.utf8))
        let largeProcessed = CatalogTableModel.filterAndSort(
            table: largeTable,
            filters: CatalogFilterState(["material": ["Brass"]]),
            sort: CatalogSortState(key: .lastPrice, direction: .asc)
        )
        #expect(largeProcessed.totalRowCount == 150)
        #expect(largeProcessed.matchingRowCount == 50)
    }

    @Test func rendersCatalogColorsOnPhoneAndMac() throws {
        let table = try Self.syntheticColorTable()

        for scheme in [ColorScheme.light, .dark] {
            let suffix = scheme == .dark ? "dark" : "light"
            for (layout, width, name) in [
                (CatalogTablesView.LayoutMode.stacked, CGFloat(390), "iphone"), (.table, 1040, "mac"),
            ] {
                try Self.render(name: "catalog-colors-\(name)-\(suffix)", width: width, scheme: scheme) {
                    CatalogTablesView(tables: [table], forceLayout: layout) { _ in }
                }
                try Self.render(
                    name: "catalog-colors-grouped-\(name)-\(suffix)", width: width, scheme: scheme
                ) {
                    CatalogTablesView(
                        tables: [table],
                        initialFilters: [table.id: .init(colorFamilies: [.black, .blue])],
                        initiallyGroupedByColor: true, forceLayout: layout
                    ) { _ in }
                }
            }
        }
    }

    @Test func rendersCatalogHomeAndProductsSwitch() throws {
        let categories = Self.syntheticHomeCategories()

        for scheme in [ColorScheme.light, .dark] {
            let suffix = scheme == .dark ? "dark" : "light"

            // 5. Catalog home
            _ = try Self.render(name: "catalog-home-\(suffix)", width: 390, scheme: scheme) {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Catalog")
                            .font(.cubbyHeadline)
                            .foregroundStyle(CubbyTokens.foreground)
                        Text("5 categories · 13 tables")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                    CatalogHomeView(preloadedCategories: categories, standalone: false)
                }
            }

            // 6. Products List | Catalog switch + filter override banner
            _ = try Self.render(name: "products-switch-\(suffix)", width: 390, scheme: scheme) {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Products")
                            .font(.cubbyHeadline)
                            .foregroundStyle(CubbyTokens.foreground)
                        Text("302 items")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                    HStack(spacing: 4) {
                        HStack(spacing: 6) {
                            Image(.list).font(.subheadline)
                            Text("List").font(.subheadline.weight(.medium))
                        }
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .frame(maxWidth: .infinity, minHeight: 38)
                        HStack(spacing: 6) {
                            Image(.grid).font(.subheadline)
                            Text("Catalog").font(.subheadline.weight(.semibold))
                        }
                        .foregroundStyle(CubbyTokens.foreground)
                        .frame(maxWidth: .infinity, minHeight: 38)
                        .background(
                            RoundedRectangle(cornerRadius: CubbyTokens.Radius.well, style: .continuous)
                                .fill(CubbyTokens.surface)
                        )
                    }
                    .padding(3)
                    .background(
                        RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet, style: .continuous)
                            .fill(CubbyTokens.well)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet, style: .continuous)
                            .strokeBorder(CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth)
                    )

                    SheetCard(padding: CubbyTokens.Space.md) {
                        HStack(spacing: CubbyTokens.Space.md) {
                            Text("Catalog shows whole categories, not active search or other filters.")
                                .font(.footnote)
                                .foregroundStyle(CubbyTokens.foregroundSecondary)
                                .fixedSize(horizontal: false, vertical: true)
                            Spacer(minLength: CubbyTokens.Space.xs)
                            Text("Clear")
                                .font(.caption.weight(.medium))
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(
                                    RoundedRectangle(cornerRadius: CubbyTokens.Radius.control)
                                        .strokeBorder(CubbyTokens.hairline, lineWidth: 1)
                                )
                        }
                    }

                    CatalogHomeView(preloadedCategories: categories, standalone: false)
                }
            }
        }
    }

    @Test func rendersFoldedListOpenSearchFoldedAndProductSizes() throws {
        let productGroup = try Self.syntheticProductGroup()

        let closedLeader = EntityRow(
            id: "PRD-2C01", title: "Alder Press Copper Coupling",
            subtitle: "Alder · Pipe & fittings", imageURL: nil,
            raw: .object([
                "id": "PRD-2C01", "name": "Alder Press Copper Coupling",
                "groupFold": .object(["count": 2, "kind": "sizes"]),
            ]))
        let openLeader = EntityRow(
            id: "PRD-2N01", title: "Cedar 3/4\" Pipe Nipple",
            subtitle: "Cedar · Pipe & fittings", imageURL: nil,
            raw: .object([
                "id": "PRD-2N01", "name": "Cedar 3/4\" Pipe Nipple",
                "groupFold": .object(["count": 3, "kind": "sizes"]),
            ]))
        let openMembers = [
            EntityRow(
                id: "PRD-2N01", title: "Cedar 3/4\" x 1-1/2\" Pipe Nipple", subtitle: "1-1/2\"",
                imageURL: nil, raw: .object(["id": "PRD-2N01", "groupDiff": "1-1/2\""])),
            EntityRow(
                id: "PRD-2N02", title: "Cedar 3/4\" x 2\" Pipe Nipple", subtitle: "2\"",
                imageURL: nil, raw: .object(["id": "PRD-2N02", "groupDiff": "2\""])),
            EntityRow(
                id: "PRD-2N03", title: "Cedar 3/4\" x 2-1/2\" Pipe Nipple", subtitle: "2-1/2\"",
                imageURL: nil, raw: .object(["id": "PRD-2N03", "groupDiff": "2-1/2\""])),
        ]

        let closedSearchHit = SearchHit(
            id: "PRD-2C03", entityKind: "product", title: "1/2\" Press Copper End Cap",
            subtitle: "Alder · Pipe & fittings", typeHint: "Pipe & fittings", imageUrl: nil,
            facts: ["Alder · Pipe & fittings"], matchKind: .text, matchField: .title,
            matchReason: "Title", matchTerms: ["press"])
        let openSearchHit = SearchHit(
            id: "PRD-2N01", entityKind: "product", title: "3/4\" x 1-1/2\" Pipe Nipple",
            subtitle: "Cedar · Pipe & fittings", typeHint: "Pipe & fittings", imageUrl: nil,
            facts: ["Cedar · Pipe & fittings"], matchKind: .text, matchField: .title,
            matchReason: "Title", matchTerms: ["nipple"])
        let searchSiblings = [
            SearchModel.FoldedSibling(
                id: "PRD-2N02", title: "3/4\" x 2\" Pipe Nipple", subtitle: "$1.45",
                factSummary: "2\"",
                hit: SearchHit(
                    id: "PRD-2N02", entityKind: "product", title: "3/4\" x 2\" Pipe Nipple",
                    subtitle: "$1.45", typeHint: nil, imageUrl: nil, facts: ["$1.45"],
                    matchKind: .text, matchField: .title, matchReason: "Title", matchTerms: [])),
            SearchModel.FoldedSibling(
                id: "PRD-2N03", title: "3/4\" x 2-1/2\" Pipe Nipple", subtitle: "$1.60",
                factSummary: "2-1/2\"",
                hit: SearchHit(
                    id: "PRD-2N03", entityKind: "product", title: "3/4\" x 2-1/2\" Pipe Nipple",
                    subtitle: "$1.60", typeHint: nil, imageUrl: nil, facts: ["$1.60"],
                    matchKind: .text, matchField: .title, matchReason: "Title", matchTerms: [])),
        ]

        for scheme in [ColorScheme.light, .dark] {
            let suffix = scheme == .dark ? "dark" : "light"

            // 7. Folded Products list row open
            _ = try Self.render(name: "folded-list-open-\(suffix)", width: 390, scheme: scheme) {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                    Text("Products · 3 rows · folded")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(CubbyTokens.graphiteSecondary)

                    SheetCard(padding: 0, spacing: 0) {
                        FoldedProductGroupRow(
                            row: closedLeader,
                            fold: ProductGroupFold(count: 2, kind: .sizes),
                            expanded: false
                        ) {}
                        .padding(.horizontal, CubbyTokens.Space.md)

                        Separator(inset: CubbyTokens.Space.md)

                        FoldedProductGroupRow(
                            row: openLeader,
                            fold: ProductGroupFold(count: 3, kind: .sizes),
                            expanded: true
                        ) {}
                        .padding(.horizontal, CubbyTokens.Space.md)

                        ForEach(openMembers) { member in
                            Separator(inset: CubbyTokens.Space.md)
                            FoldedGroupMemberChrome(diff: member.groupDiff) {
                                CompactEntityRow(
                                    title: member.title,
                                    imageURL: nil,
                                    symbol: .product
                                ) {
                                    EmptyView()
                                }
                                .padding(.horizontal, CubbyTokens.Space.md)
                                .padding(.top, CubbyTokens.Space.xs)
                            }
                            .background(CubbyTokens.well.opacity(0.45))
                        }
                    }
                    .clipShape(
                        RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet, style: .continuous))
                }
            }

            // 8. Search folded (closed & expanded)
            _ = try Self.render(name: "search-folded-\(suffix)", width: 390, scheme: scheme) {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                    Text("PRODUCTS")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(CubbyTokens.graphiteSecondary)

                    SheetCard(padding: 0, spacing: 0) {
                        HStack(spacing: 0) {
                            SearchHitRow(hit: closedSearchHit)
                            HStack(spacing: 4) {
                                Text("2 sizes")
                                    .font(.caption2.weight(.semibold).monospacedDigit())
                                    .foregroundStyle(CubbyTokens.interaction)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 3)
                                    .background(Capsule().fill(CubbyTokens.positiveSurface))
                                Image(.chevronRight)
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                            }
                        }
                        .padding(.horizontal, CubbyTokens.Space.md)
                        .padding(.vertical, CubbyTokens.Space.sm)

                        Separator(inset: CubbyTokens.Space.md)

                        HStack(spacing: 0) {
                            SearchHitRow(hit: openSearchHit)
                            HStack(spacing: 4) {
                                Text("3 sizes")
                                    .font(.caption2.weight(.semibold).monospacedDigit())
                                    .foregroundStyle(CubbyTokens.interaction)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 3)
                                    .background(Capsule().fill(CubbyTokens.positiveSurface))
                                Image(.chevronDown)
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(CubbyTokens.interaction)
                            }
                        }
                        .padding(.horizontal, CubbyTokens.Space.md)
                        .padding(.vertical, CubbyTokens.Space.sm)

                        ForEach(searchSiblings) { sibling in
                            Separator(inset: CubbyTokens.Space.md)
                            SearchFoldedSiblingRow(key: .product, sibling: sibling)
                                .padding(.trailing, CubbyTokens.Space.md)
                                .background(CubbyTokens.well.opacity(0.45))
                        }
                    }
                    .clipShape(
                        RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet, style: .continuous))
                }
            }

            // 9. Sizes on a Product page
            _ = try Self.render(name: "product-sizes-\(suffix)", width: 390, scheme: scheme) {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Bramble Citrus Hydration Drink, 12 fl oz, 12 Count")
                            .font(.headline)
                            .foregroundStyle(CubbyTokens.foreground)
                        Text("Bramble · Beverages · PRD-2G01")
                            .font(.caption)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                    ProductGroupDetailSlot(
                        productID: ProductCode("PRD-2G01"),
                        productName: "Bramble Citrus Hydration Drink, 12 fl oz, 12 Count",
                        brandID: "VEN-2B01",
                        preloadedGroup: productGroup,
                        inListSection: false
                    )
                }
            }
        }
    }

    @Test func rendersWideCatalogTableWithUnitPriceColumn() throws {
        let json = """
            {
              "id": "t-grains-unit-price",
              "title": "Synthetic Pantry Grains",
              "showSizeColumn": true,
              "showColorColumn": false,
              "showFinishColumn": false,
              "colorFilter": [],
              "sizeFilter": [],
              "specColumns": [
                { "key": "origin", "label": "Origin", "kind": "text", "align": "start" }
              ],
              "filterColumns": [],
              "rows": [
                {
                  "id": "PRD-2U01",
                  "name": "Synthetic Harvest Oats 16 oz",
                  "brand": "Quillmoor",
                  "color": null,
                  "finish": null,
                  "size": "16 oz",
                  "sizeSortValue": 16,
                  "lastPrice": 6.0,
                  "lastPriceDate": "2026-11-01",
                  "unitPrice": { "price": 0.4375, "unit": "oz", "label": "$0.44/oz" },
                  "onHandUnits": 1, "onHandUnitsLabel": "1 each",
                  "photoUrl": null,
                  "specs": {
                    "origin": { "text": "Oregon", "sortValue": null, "filterOption": "Oregon" }
                  },
                  "group": { "id": "grp-oats", "title": "Synthetic Harvest Oats" }
                },
                {
                  "id": "PRD-2U02",
                  "name": "Synthetic Harvest Oats 32 oz",
                  "brand": "Quillmoor",
                  "color": null,
                  "finish": null,
                  "size": "32 oz",
                  "sizeSortValue": 32,
                  "lastPrice": 10.0,
                  "lastPriceDate": "2026-11-02",
                  "unitPrice": { "price": 0.3125, "unit": "oz", "label": "$0.31/oz" },
                  "onHandUnits": 2, "onHandUnitsLabel": "2 each",
                  "photoUrl": null,
                  "specs": {
                    "origin": { "text": "Oregon", "sortValue": null, "filterOption": "Oregon" }
                  },
                  "group": { "id": "grp-oats", "title": "Synthetic Harvest Oats" }
                },
                {
                  "id": "PRD-2U03",
                  "name": "Synthetic Harvest Oats Reserve 8 oz",
                  "brand": "Quillmoor",
                  "color": null,
                  "finish": null,
                  "size": "8 oz",
                  "sizeSortValue": 8,
                  "lastPrice": null,
                  "lastPriceDate": null,
                  "unitPrice": { "price": 0.75, "unit": "oz", "label": "$0.75/oz" },
                  "onHandUnits": 0, "onHandUnitsLabel": null,
                  "photoUrl": null,
                  "specs": {
                    "origin": { "text": "Vermont", "sortValue": null, "filterOption": "Vermont" }
                  },
                  "group": { "id": "grp-oats", "title": "Synthetic Harvest Oats" }
                },
                {
                  "id": "PRD-2U04",
                  "name": "Synthetic Millstone Barley 2 lb",
                  "brand": "Bramble",
                  "color": null,
                  "finish": null,
                  "size": "2 lb",
                  "sizeSortValue": 32,
                  "lastPrice": 8.5,
                  "lastPriceDate": "2026-10-15",
                  "onHandUnits": 1, "onHandUnitsLabel": "1 each",
                  "photoUrl": null,
                  "specs": {
                    "origin": { "text": "Montana", "sortValue": null, "filterOption": "Montana" }
                  },
                  "group": null
                }
              ]
            }
            """
        let table = try JSONDecoder().decode(ProductCatalogOutTablesItem.self, from: Data(json.utf8))

        for scheme in [ColorScheme.light, .dark] {
            let suffix = scheme == .dark ? "dark" : "light"
            _ = try Self.render(
                name: "apple-catalog-wide-\(suffix)", width: 1040, scheme: scheme
            ) {
                CatalogTablesView(tables: [table], forceLayout: .table) { _ in }
            }
        }
    }
}
