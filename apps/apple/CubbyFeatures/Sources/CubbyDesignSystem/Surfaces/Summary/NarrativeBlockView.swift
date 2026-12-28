import CubbyKitCore
import Foundation
import SwiftUI

/// A record's notes as editorial prose: serif paragraphs, quieter headings, blockquotes as pulled
/// quotes, and a blockquote that starts `Decision:` as a decision card with its optional cost
/// delta (`> Decision: Cedar over pine +$1,200`). Long notes fold behind Read more.
package struct NarrativeBlockView: View {
    /// One parsed piece of the notes, in reading order.
    package enum Part: Hashable {
        case heading(String)
        case paragraph(String)
        case quote(String)
        case decision(text: String, delta: String?)
    }

    private let title: String?
    private let parts: [Part]
    private let collapsedCount: Int
    @State private var expanded = false

    package init(markdown: String, title: String? = "Notes", collapsedCount: Int = 4) {
        self.title = title
        self.parts = Self.parse(markdown)
        self.collapsedCount = collapsedCount
    }

    private var shown: [Part] {
        expanded ? parts : Array(parts.prefix(collapsedCount))
    }

    package var body: some View {
        if !parts.isEmpty {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                if let title { CubbySectionHeader(title, style: .editorial) }
                ForEach(shown.stableKeyed { String(describing: $0) }) { entry in
                    NarrativePartView(part: entry.value)
                }
                if parts.count > collapsedCount {
                    Button(expanded ? "Show less" : "Read more") { expanded.toggle() }
                        .buttonStyle(.borderless)
                        .font(.subheadline)
                        .frame(minHeight: CubbyTokens.hitTarget, alignment: .leading)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    /// Splits markdown into blank-line separated blocks. A block whose every line starts with `>`
    /// is a quote; one that then starts `Decision:` becomes a decision with the trailing signed
    /// money amount, if any, as its delta. `#` lines are headings.
    package static func parse(_ markdown: String) -> [Part] {
        var parts: [Part] = []
        var block: [String] = []

        func flush() {
            defer { block.removeAll() }
            guard !block.isEmpty else { return }
            if block.allSatisfy({ $0.hasPrefix(">") }) {
                let text = block.map { line in
                    String(line.dropFirst()).trimmingCharacters(in: .whitespaces)
                }.joined(separator: " ")
                parts.append(quotePart(text))
            } else {
                parts.append(.paragraph(block.joined(separator: "\n")))
            }
        }

        for rawLine in markdown.components(separatedBy: .newlines) {
            let line = rawLine.trimmingCharacters(in: .whitespaces)
            if line.isEmpty {
                flush()
            } else if line.hasPrefix("#") {
                flush()
                let heading = line.drop { $0 == "#" }.trimmingCharacters(in: .whitespaces)
                if !heading.isEmpty { parts.append(.heading(heading)) }
            } else {
                // A quote line after prose (or prose after a quote) starts a new block.
                if let last = block.last, last.hasPrefix(">") != line.hasPrefix(">") { flush() }
                block.append(line)
            }
        }
        flush()
        return parts
    }

    private static func quotePart(_ text: String) -> Part {
        let prefix = "decision:"
        guard text.lowercased().hasPrefix(prefix) else { return .quote(text) }
        var body = String(text.dropFirst(prefix.count)).trimmingCharacters(in: .whitespaces)
        var delta: String?
        if let range = body.range(of: #"[+\-−]\s?\$[0-9][0-9,]*(\.[0-9]+)?$"#, options: .regularExpression) {
            delta = body[range].replacingOccurrences(of: " ", with: "")
            body = body[..<range.lowerBound].trimmingCharacters(in: .whitespaces)
        }
        return .decision(text: body, delta: delta)
    }
}

private struct NarrativePartView: View {
    let part: NarrativeBlockView.Part

    var body: some View {
        switch part {
        case .heading(let text):
            Text(text)
                .font(.cubbyTitle)
                .foregroundStyle(CubbyTokens.foreground)
                .accessibilityAddTraits(.isHeader)
        case .paragraph(let text):
            Text(Self.inline(text))
                .font(.cubbyEditorialBody)
                .foregroundStyle(CubbyTokens.foreground)
                .lineSpacing(3)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
        case .quote(let text):
            HStack(alignment: .top, spacing: CubbyTokens.Space.md) {
                Rectangle().fill(CubbyTokens.hairlineStrong).frame(width: 2)
                Text(Self.inline(text))
                    .font(.cubbyEditorialBody.italic())
                    .foregroundStyle(CubbyTokens.foregroundSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .fixedSize(horizontal: false, vertical: true)
        case .decision(let text, let delta):
            DecisionCallout(text: text, delta: delta)
        }
    }

    /// Inline markdown (emphasis, links, code) without block structure, keeping line breaks.
    static func inline(_ text: String) -> AttributedString {
        (try? AttributedString(
            markdown: text,
            options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)))
            ?? AttributedString(text)
    }
}

/// A recorded decision pulled out of the notes: the choice in serif, its cost delta in mono.
private struct DecisionCallout: View {
    let text: String
    let delta: String?

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            HStack(spacing: CubbyTokens.Space.xs) {
                Image(.nextStep)
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .accessibilityHidden(true)
                Text("Decision").cubbyEyebrow()
                Spacer(minLength: CubbyTokens.Space.sm)
                if let delta {
                    Text(delta)
                        .font(.cubbyData)
                        .foregroundStyle(CubbyTokens.foreground)
                }
            }
            Text(NarrativePartView.inline(text))
                .font(.cubbyEditorialBody)
                .foregroundStyle(CubbyTokens.foreground)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(CubbyTokens.Space.md)
        .frame(maxWidth: .infinity, alignment: .leading)
        .sunroomSurface(.well)
        .accessibilityElement(children: .combine)
    }
}
