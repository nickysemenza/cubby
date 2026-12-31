import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// The response behind an explanation as `path  value` lines, so one fact can be found and copied
/// without reading the whole document.
package enum RawEvidence {
    package struct Line: Hashable, Identifiable, Sendable {
        package let path: String
        package let value: String
        package var id: String { path }
        package nonisolated var text: String { "\(path): \(value)" }
    }

    /// Every leaf in key order. An empty container is a leaf too: its absence is evidence.
    package nonisolated static func lines(_ raw: JSONValue) -> [Line] {
        var lines: [Line] = []
        func walk(_ value: JSONValue, _ path: String) {
            let name = path.isEmpty ? "value" : path
            switch value {
            case .object(let fields) where !fields.isEmpty:
                for key in fields.keys.sorted() {
                    let component: String
                    if key.isEmpty || key.contains(where: { ".[\"".contains($0) || $0.isNewline }) {
                        component = "[\(String(reflecting: key))]"
                    } else {
                        component = path.isEmpty ? key : ".\(key)"
                    }
                    walk(fields[key] ?? .null, path + component)
                }
            case .array(let items) where !items.isEmpty:
                for (index, item) in items.enumerated() { walk(item, "\(path)[\(index)]") }
            case .object: lines.append(Line(path: name, value: "{}"))
            case .array: lines.append(Line(path: name, value: "[]"))
            case .null: lines.append(Line(path: name, value: "null"))
            case .bool(let flag): lines.append(Line(path: name, value: flag ? "true" : "false"))
            case .number(let number): lines.append(Line(path: name, value: plain(number)))
            case .string(let string): lines.append(Line(path: name, value: string))
            }
        }
        walk(raw, "")
        return lines
    }

    /// The number as sent: no grouping, no unit, no rounding to money.
    private nonisolated static func plain(_ number: Double) -> String {
        number.rounded() == number && abs(number) < 1e15 ? "\(Int(number))" : "\(number)"
    }

    package static func json(_ raw: JSONValue) -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        return (try? encoder.encode(raw)).flatMap { String(data: $0, encoding: .utf8) } ?? "{}"
    }

    /// Lines holding every word of `query`, in the path or the value.
    package nonisolated static func matching(_ query: String, in lines: [Line]) -> [Line] {
        let words = query.split(whereSeparator: \.isWhitespace)
        guard !words.isEmpty else { return lines }
        return lines.filter { line in words.allSatisfy { line.text.localizedCaseInsensitiveContains($0) } }
    }
}

/// Searchable, copyable raw evidence. The caller keeps `query`, so it survives docking.
package struct RawEvidenceView: View {
    private let raw: JSONValue
    private let lines: [RawEvidence.Line]
    @Binding private var query: String
    @State private var limit = Self.page
    private static let page = 60

    /// `lines` is `RawEvidence.lines(raw)`, flattened once by the owner of the response.
    package init(raw: JSONValue, lines: [RawEvidence.Line], query: Binding<String>) {
        self.raw = raw
        self.lines = lines
        _query = query
    }

    package var body: some View {
        let matches = RawEvidence.matching(query, in: lines)
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            TextField("Search raw evidence", text: $query)
                .textFieldStyle(.roundedBorder)
                .autocorrectionDisabled()
                .accessibilityIdentifier("field.explanation.raw.search")
            HStack(spacing: CubbyTokens.Space.md) {
                Button {
                    Clipboard.copy(matches.map(\.text).joined(separator: "\n"))
                } label: {
                    Label(
                        query.isEmpty
                            ? SharedCopy.RawEvidence.copyLines
                            : SharedCopy.RawEvidence.copyMatches,
                        icon: .copy
                    )
                    .frame(minHeight: CubbyTokens.hitTarget)
                }
                .disabled(matches.isEmpty)
                Button(SharedCopy.RawEvidence.copyJson) { Clipboard.copy(RawEvidence.json(raw)) }
                    .frame(minHeight: CubbyTokens.hitTarget)
            }
            .buttonStyle(.borderless)
            if matches.isEmpty {
                Text("No matching evidence.").foregroundStyle(CubbyTokens.graphiteSecondary)
            }
            ForEach(matches.prefix(limit)) { line in
                VStack(alignment: .leading, spacing: 0) {
                    Text(line.path).foregroundStyle(CubbyTokens.graphiteSecondary)
                    Text(line.value).foregroundStyle(CubbyTokens.foreground)
                }
                .font(.cubbyCode)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityElement(children: .combine)
            }
            if matches.count > limit {
                Button("Show \(min(Self.page, matches.count - limit)) more of \(matches.count) lines") {
                    limit += Self.page
                }
                .buttonStyle(.borderless)
            }
        }
        .font(.caption)
        .onChange(of: query) { _, _ in limit = Self.page }
    }
}
