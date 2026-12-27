import ArgumentParser
import CubbyKit
import Foundation

/// Generic entity list/get, driven entirely by `EntityCatalog` — no per-entity CLI code.
struct Entity: AsyncParsableCommand {
    static let configuration = CommandConfiguration(
        abstract: "List or get rows for any cataloged entity.",
        subcommands: [List.self, Get.self]
    )
}

extension Entity {
    struct List: AsyncParsableCommand {
        static let configuration = CommandConfiguration(
            commandName: "list", abstract: "List rows for an entity.")

        @OptionGroup var global: GlobalOptions
        @Argument(help: "Entity key, e.g. product, location, usda-food.")
        var key: String
        @Option var page: Int = 1
        @Option(name: .customLong("page-size")) var pageSize: Int = 50
        @Option var sort: String?
        @Flag(name: .customLong("with-meta"), help: "Include list metadata with --json.")
        var withMeta = false
        @Option(
            name: .customLong("fields"),
            help: "Comma-separated field keys to fetch (skips counts and action states).")
        var fields: String?
        @Option(
            name: .customLong("filter"), parsing: .singleValue,
            help: "Repeatable wire filter as key=value.")
        var filters: [String] = []

        func run() async throws {
            try await CLI.run {
                guard !withMeta || global.json else {
                    throw ValidationError("--with-meta requires --json")
                }
                let descriptor = try Entity.descriptor(for: key)
                // `httpActions` is the set the HTTP document routes; `nativeActions` is the subset
                // the generated client carries for create/update/delete/timeline.
                guard descriptor.key.httpActions.contains(.list) else {
                    throw CLIError.message("\(descriptor.plural) has no list route.")
                }

                let filterState = try Entity.filterState(filters)
                let fieldKeys = try fields.map(Entity.fieldKeys)
                let context = try CLIContext.make(from: global)
                let result = try await context.client.list(
                    descriptor, page: page, pageSize: pageSize, sort: sort, filters: filterState,
                    fields: fieldKeys, includeTotals: fieldKeys == nil && (!global.json || withMeta))

                if global.json {
                    let items = JSONValue.array(result.items.map(\.raw))
                    let output: JSONValue
                    if withMeta {
                        output = .object(["items": items, "meta": result.rawMeta ?? .null])
                    } else {
                        output = items
                    }
                    print(try CLI.formatJSON(output, compact: global.compact))
                } else {
                    for row in result.items {
                        print("\(row.id)\t\(row.title)")
                    }
                    if let totalCount = result.meta.totalCount {
                        print("Matching records: \(ValueFormat.count(totalCount))")
                    }
                    if let totals = ListTotalsSummary.line(
                        totals: descriptor.presentation.listTotals,
                        labels: result.meta.totalLabels)
                    {
                        print(totals)
                    }
                }
            }
        }
    }

    struct Get: AsyncParsableCommand {
        static let configuration = CommandConfiguration(commandName: "get", abstract: "Get one row by id.")

        @OptionGroup var global: GlobalOptions
        @Argument(help: "Entity key, e.g. product, location, usda-food.")
        var key: String
        @Argument(help: "Row id (shortcode).")
        var id: String

        func run() async throws {
            try await CLI.run {
                let descriptor = try Entity.descriptor(for: key)
                guard descriptor.key.httpActions.contains(.get) else {
                    throw CLIError.message("\(descriptor.singular) has no get route.")
                }

                let context = try CLIContext.make(from: global)
                guard let row = try await context.client.row(descriptor, id: id) else {
                    throw CLIError.message("No \(descriptor.singular.lowercased()) called \(id).")
                }

                if global.json {
                    print(try CLI.formatJSON(row.raw, compact: global.compact))
                } else {
                    print("\(row.id)\t\(row.title)")
                }
            }
        }
    }
}

extension Entity {
    /// Repeated `key=value` filters, split on the first `=`; a repeated key collects its values.
    static func filterState(_ filters: [String]) throws -> EntityFilterState {
        var values: [String: [String]] = [:]
        for filter in filters {
            guard let separator = filter.firstIndex(of: "="), separator != filter.startIndex else {
                throw ValidationError("--filter expects key=value, got: \(filter)")
            }
            values[String(filter[..<separator]), default: []].append(
                String(filter[filter.index(after: separator)...]))
        }
        return EntityFilterState(values)
    }

    static func fieldKeys(_ fields: String) throws -> [String] {
        let keys = fields.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
        guard !keys.isEmpty else { throw ValidationError("--fields needs at least one field key") }
        return keys
    }

    /// Parses `key` as an `EntityKey` and looks it up in the catalog, or throws a message that
    /// lists every valid key.
    fileprivate static func descriptor(for key: String) throws -> EntityDescriptor {
        guard let entityKey = EntityKey(rawValue: key) else {
            let known = EntityKey.allCases.map(\.rawValue).sorted().joined(separator: ", ")
            throw CLIError.message("Unknown entity key: \(key). Known keys: \(known)")
        }
        return EntityCatalog[entityKey]
    }
}
