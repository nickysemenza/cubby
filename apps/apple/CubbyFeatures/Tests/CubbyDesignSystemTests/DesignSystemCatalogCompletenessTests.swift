import Foundation
import SwiftUI
import Testing

@testable import CubbyDesignSystem
@testable import CubbyDesignSystemKitchenSink

#if os(macOS)
    import AppKit
#endif

@Suite("Design system catalog completeness")
struct DesignSystemCatalogCompletenessTests {
    private static func designSystemSourceRoot(filePath: StaticString = #filePath) -> URL {
        // #filePath: .../CubbyFeatures/Tests/CubbyDesignSystemTests/DesignSystemCatalogCompletenessTests.swift
        URL(fileURLWithPath: "\(filePath)")
            .deletingLastPathComponent()  // CubbyDesignSystemTests
            .deletingLastPathComponent()  // Tests
            .deletingLastPathComponent()  // CubbyFeatures
            .appending(path: "Sources/CubbyDesignSystem")
    }

    private static func discoverNonKitchenSinkSwiftFiles(in root: URL) throws -> [String] {
        let fileManager = FileManager.default
        let resolvedRoot = root.standardizedFileURL.path
        guard
            let enumerator = fileManager.enumerator(
                at: root,
                includingPropertiesForKeys: [.isRegularFileKey],
                options: [.skipsHiddenFiles]
            )
        else {
            return []
        }

        var files: [String] = []
        for case let fileURL as URL in enumerator {
            guard fileURL.pathExtension == "swift" else { continue }
            let resolvedPath = fileURL.standardizedFileURL.path
            let prefix = resolvedRoot.hasSuffix("/") ? resolvedRoot : resolvedRoot + "/"
            guard resolvedPath.hasPrefix(prefix) else { continue }
            let relativePath = String(resolvedPath.dropFirst(prefix.count))
            files.append(relativePath)
        }
        return files.sorted()
    }

    @Test func everyDesignSystemSourceFileIsRegisteredExactlyOnce() throws {
        let root = Self.designSystemSourceRoot()
        let onDisk = try Self.discoverNonKitchenSinkSwiftFiles(in: root)
        #expect(!onDisk.isEmpty, "Expected to find Swift files under \(root.path)")

        let registered = DesignSystemCatalog.allRegisteredFiles
        let onDiskSet = Set(onDisk)
        let registeredSet = Set(registered)

        let missing = onDiskSet.subtracting(registeredSet).sorted()
        let stale = registeredSet.subtracting(onDiskSet).sorted()

        var seen = Set<String>()
        var duplicates: [String] = []
        for path in registered {
            if !seen.insert(path).inserted {
                duplicates.append(path)
            }
        }

        #expect(missing.isEmpty, "Unregistered CubbyDesignSystem files: \(missing.joined(separator: ", "))")
        #expect(stale.isEmpty, "Stale paths in DesignSystemCatalog: \(stale.joined(separator: ", "))")
        #expect(
            duplicates.isEmpty,
            "Duplicate paths in DesignSystemCatalog: \(duplicates.joined(separator: ", "))")
        #expect(registered.count == onDisk.count)
    }

    @Test func everyEntryIsEitherRenderedOrExplainedNonVisualAndHasUniqueID() {
        var seenIDs = Set<String>()
        for entry in DesignSystemCatalog.entries {
            #expect(seenIDs.insert(entry.id).inserted, "Duplicate entry id: \(entry.id)")
            #expect(!entry.files.isEmpty, "Entry \(entry.id) must declare at least one file")
            if entry.isRendered {
                #expect(
                    entry.nonVisualReason == nil,
                    "Rendered entry \(entry.id) should not also set nonVisualReason"
                )
            } else {
                let reason = entry.nonVisualReason?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                #expect(!reason.isEmpty, "Non-visual entry \(entry.id) must explain nonVisualReason")
            }
        }
    }

    @Test(arguments: [
        (nil as String?, KitchenSinkFilter.all),
        ("", .all),
        ("tokens", .tokens),
        ("DataInk", .dataInk),
        ("data-ink", .dataInk),
        ("machinery", .machinery),
        ("entity-chrome", .entityChrome),
        ("widgets", .widgets),
        ("audit", .audit),
        ("unknown", .all),
    ])
    func queryValueResolvesKitchenSinkFilter(input: String?, expected: KitchenSinkFilter) {
        #expect(KitchenSinkFilter.from(queryValue: input) == expected)
    }

    #if os(macOS)
        @MainActor
        @Test func macKitchenSinkFitsWithinWindowWidth() {
            for layer in ["tokens", "machinery"] {
                for width in [CGFloat(1000), CGFloat(520)] {
                    let view = DesignSystemKitchenSinkView(initialLayer: layer)
                        .frame(width: width, height: 850)
                    let host = NSHostingView(rootView: view)
                    host.frame = NSRect(x: 0, y: 0, width: width, height: 850)
                    host.layoutSubtreeIfNeeded()
                    #expect(host.fittingSize.width <= width + 1)
                }
            }
        }
    #endif
}
