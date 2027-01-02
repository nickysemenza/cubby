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
    }
}
