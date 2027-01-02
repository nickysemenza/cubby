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
    }

    /// `packages/schemas/golden-vectors/component-map.json` pairs each file with its web
    /// counterpart, or says why it stands alone. Web holds its half in
    /// `catalog-completeness.unit.test.ts`.
    @Test func everyDesignSystemFileIsMappedToWebOrSaysWhyNot() throws {
        struct Entry: Decodable {
            let web: [String]?
            let apple: [String]?
            let only: String?
        }
        let root = Self.designSystemSourceRoot()
        let sources = root.deletingLastPathComponent()  // CubbyFeatures/Sources
        let appleRoot = sources.deletingLastPathComponent().deletingLastPathComponent()  // apps/apple
        let map = appleRoot.deletingLastPathComponent().deletingLastPathComponent()
            .appending(path: "packages/schemas/golden-vectors/component-map.json")
        let entries = try JSONDecoder().decode([Entry].self, from: Data(contentsOf: map))
        let mapped = Set(entries.flatMap { $0.apple ?? [] })

        let onDisk = try Self.discoverNonKitchenSinkSwiftFiles(in: root)
            .map { "CubbyDesignSystem/" + $0.replacingOccurrences(of: ".swift", with: "") }
        let missing = Set(onDisk).subtracting(mapped).sorted()
        let stale = mapped.filter { path in
            let base = path.hasPrefix("App/") ? appleRoot : sources
            return !FileManager.default.fileExists(atPath: base.appending(path: path + ".swift").path)
        }.sorted()

        #expect(missing.isEmpty, "Add to component-map.json: \(missing.joined(separator: ", "))")
        #expect(stale.isEmpty, "Stale paths in component-map.json: \(stale.joined(separator: ", "))")
    }

    @Test func everyExportedDesignSystemViewHasAProductionCaller() throws {
        let appleRoot = Self.designSystemSourceRoot()
            .deletingLastPathComponent()  // Sources
            .deletingLastPathComponent()  // CubbyFeatures
            .deletingLastPathComponent()  // apps/apple
        let dsRoot = Self.designSystemSourceRoot()
        let dsFiles = try Self.discoverNonKitchenSinkSwiftFiles(in: dsRoot)

        let declPattern = try Regex(
            #"\b(?:package|public)\s+(?:struct|class)\s+([A-Za-z0-9_]+)(?:\s*<[^>]+>)?\s*:\s*([^{]+)"#
        )
        let viewConformance = try Regex(#"\b(?:View|ViewModifier|ButtonStyle|Layout|Shape)\b"#)

        struct ExportedView {
            let name: String
            let file: String
        }

        var exportedViews: [ExportedView] = []
        var dsSources: [String: String] = [:]

        for rel in dsFiles {
            let url = dsRoot.appending(path: rel)
            let stripped = Self.stripComments(try String(contentsOf: url, encoding: .utf8))
            dsSources[rel] = stripped
            for match in stripped.matches(of: declPattern) {
                let name = String(match.output[1].substring ?? "")
                let conformances = String(match.output[2].substring ?? "")
                if conformances.firstMatch(of: viewConformance) != nil {
                    exportedViews.append(ExportedView(name: name, file: rel))
                }
            }
        }

        // Collect all production Swift consumers outside CubbyDesignSystem, KitchenSink, and Tests.
        let consumerRoots = [
            appleRoot.appending(path: "App"),
            appleRoot.appending(path: "CubbyFeatures/Sources"),
        ]
        var consumerTexts: [String] = []
        let fm = FileManager.default
        for root in consumerRoots {
            guard
                let enumerator = fm.enumerator(
                    at: root,
                    includingPropertiesForKeys: [.isRegularFileKey],
                    options: [.skipsHiddenFiles]
                )
            else { continue }
            for case let fileURL as URL in enumerator {
                guard fileURL.pathExtension == "swift" else { continue }
                let path = fileURL.standardizedFileURL.path
                if path.contains("/Tests/") || path.contains("/CubbyDesignSystem/")
                    || path.contains("/CubbyDesignSystemKitchenSink/")
                {
                    continue
                }
                consumerTexts.append(Self.stripComments(try String(contentsOf: fileURL, encoding: .utf8)))
            }
        }
        let allConsumers = consumerTexts.joined(separator: "\n")

        // Seed reachability with views directly referenced by production code outside the design system.
        var reachableFiles = Set<String>()
        var reachableViews = Set<String>()
        for view in exportedViews {
            let word = try Regex("\\b\(view.name)\\b")
            if allConsumers.firstMatch(of: word) != nil {
                reachableViews.insert(view.name)
                reachableFiles.insert(view.file)
            }
        }

        // Propagate reachability transitively through live CubbyDesignSystem files so internal
        // building blocks used by live design-system views (e.g. TrayContainer inside
        // DataQualityInspectorRail) count as live.
        var changed = true
        while changed {
            changed = false
            for view in exportedViews where !reachableViews.contains(view.name) {
                // Only check files OTHER than the view's own declaration file (or another live view
                // in the same file when the file is already live).
                let otherLiveSources =
                    reachableFiles
                    .filter { $0 != view.file }
                    .compactMap { dsSources[$0] }
                    .joined(separator: "\n")
                let word = try Regex("\\b\(view.name)\\b")
                let referencedInOtherFile = otherLiveSources.firstMatch(of: word) != nil
                let referencedInSameLiveFile: Bool = {
                    guard reachableFiles.contains(view.file), let source = dsSources[view.file] else {
                        return false
                    }
                    // More than 1 occurrence in a live file means another type in that live file calls it
                    // (1 occurrence is only its own declaration).
                    return source.matches(of: word).count > 1
                }()
                if referencedInOtherFile || referencedInSameLiveFile {
                    reachableViews.insert(view.name)
                    reachableFiles.insert(view.file)
                    changed = true
                }
            }
        }

        let unreferenced =
            exportedViews
            .filter { !reachableViews.contains($0.name) }
            .map { "\($0.name) (\($0.file))" }
            .sorted()

        #expect(
            unreferenced.isEmpty,
            "Exported CubbyDesignSystem views with no production caller (Kitchen Sink does not count): \(unreferenced.joined(separator: ", "))"
        )
    }

    private static func stripComments(_ source: String) -> String {
        let chars = Array(source)
        let count = chars.count
        var output = ""
        output.reserveCapacity(count)
        var i = 0

        func matchesHashes(at index: Int, expected: Int) -> Bool {
            guard index + expected <= count else { return false }
            for offset in 0..<expected where chars[index + offset] != "#" { return false }
            return true
        }

        while i < count {
            let ch = chars[i]
            // Line comment: drop until newline, preserving the newline.
            if ch == "/", i + 1 < count, chars[i + 1] == "/" {
                i += 2
                while i < count, chars[i] != "\n" { i += 1 }
                continue
            }
            // Nested block comment: drop contents, preserving newlines and a space separator.
            if ch == "/", i + 1 < count, chars[i + 1] == "*" {
                var depth = 1
                i += 2
                output.append(" ")
                while i < count, depth > 0 {
                    if chars[i] == "/", i + 1 < count, chars[i + 1] == "*" {
                        depth += 1
                        i += 2
                    } else if chars[i] == "*", i + 1 < count, chars[i + 1] == "/" {
                        depth -= 1
                        i += 2
                    } else {
                        if chars[i] == "\n" { output.append("\n") }
                        i += 1
                    }
                }
                continue
            }
            // String literal (standard, multiline, or extended raw #"..."#): copy verbatim so
            // URLs like "https://..." and "/*" inside strings are never treated as comments.
            if ch == "#" || ch == "\"" {
                var hashCount = 0
                while i + hashCount < count, chars[i + hashCount] == "#" { hashCount += 1 }
                let quoteStart = i + hashCount
                if quoteStart < count, chars[quoteStart] == "\"" {
                    let isMultiline =
                        quoteStart + 2 < count && chars[quoteStart + 1] == "\""
                        && chars[quoteStart + 2] == "\""
                    let delimEnd = quoteStart + (isMultiline ? 3 : 1)
                    for idx in i..<delimEnd { output.append(chars[idx]) }
                    i = delimEnd
                    while i < count {
                        if chars[i] == "\\", matchesHashes(at: i + 1, expected: hashCount) {
                            let escapeEnd = min(i + 1 + hashCount + 1, count)
                            for idx in i..<escapeEnd { output.append(chars[idx]) }
                            i = escapeEnd
                            continue
                        }
                        if isMultiline {
                            if i + 2 < count, chars[i] == "\"", chars[i + 1] == "\"",
                                chars[i + 2] == "\"", matchesHashes(at: i + 3, expected: hashCount)
                            {
                                let closeEnd = i + 3 + hashCount
                                for idx in i..<closeEnd { output.append(chars[idx]) }
                                i = closeEnd
                                break
                            }
                        } else if chars[i] == "\"", matchesHashes(at: i + 1, expected: hashCount) {
                            let closeEnd = i + 1 + hashCount
                            for idx in i..<closeEnd { output.append(chars[idx]) }
                            i = closeEnd
                            break
                        }
                        output.append(chars[i])
                        i += 1
                    }
                    continue
                }
            }
            output.append(ch)
            i += 1
        }
        return output
    }

    @Test func stripCommentsPreservesStringsAndRemovesNestedBlockComments() {
        let input = """
            let url = "https://example.invalid/path" // trailing comment
            let view = MediaCover(url: URL(string: "https://example.invalid")!)
            /* RemovedView() /* nested RemovedInner() */ */ KeptView()
            let raw = #"https://example.invalid /* kept */"# // drop
            """
        let stripped = Self.stripComments(input)
        #expect(stripped.contains("MediaCover(url: URL(string: \"https://example.invalid\")!)"))
        #expect(stripped.contains("KeptView()"))
        #expect(stripped.contains("#\"https://example.invalid /* kept */\"#"))
        #expect(!stripped.contains("trailing comment"))
        #expect(!stripped.contains("RemovedView"))
        #expect(!stripped.contains("RemovedInner"))
        #expect(!stripped.contains("drop"))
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
