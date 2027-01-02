import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// The record header under the title, from the declarations: progress, the declared
/// `detail.lines`, the AI summary, and the kind's explanation folded behind one line. Each field shows here once; later sections omit it.
struct RecordHeaderFacts: View {
    let descriptor: EntityDescriptor
    let row: EntityRow

    private var presentation: EntityPresentation { descriptor.presentation }

    var hasContent: Bool {
        descriptor.recordProgress(for: row) != nil || !lines.isEmpty || aiSummary != nil
            || kindExplanation != nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            if let progress = descriptor.recordProgress(for: row) {
                ProgressMeter(
                    value: progress, note: progressNote,
                    paused: descriptor.recordState(for: row)?.role == .paused)
            }
            ForEach(lines, id: \.field.key) { line in
                LabeledContent {
                    lineValue(line.field, text: line.text)
                } label: {
                    AttributeLabel(line.label, icon: line.field.icon)
                        .font(.cubbyLabel).foregroundStyle(.secondary)
                }
                .labeledContentStyle(HeaderLineStyle(combineAccessibility: !isInteractiveLine(line.field)))
            }
            if let aiSummary {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Label("AI-written summary", icon: .ai)
                        .font(.cubbyLabel).foregroundStyle(.secondary)
                    Text(aiSummary).font(.subheadline).textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .accessibilityElement(children: .combine)
            }
            if let (option, explanation) = kindExplanation {
                KindExplanation(option: option, explanation: explanation)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private struct Line {
        let label: String
        let field: FieldDescriptor
        let text: String
    }

    private var lines: [Line] {
        presentation.detailLines.compactMap { line in
            guard let field = descriptor.field(line.field), let text = text(field) else { return nil }
            return Line(label: line.label, field: field, text: text)
        }
    }

    private func text(_ field: FieldDescriptor) -> String? {
        guard let value = EntityFieldValue.text(in: row.raw, field: field, surface: "detail"),
            EntityRowPresentation.isVisibleListFactValue(value)
        else { return nil }
        return value
    }

    /// The progress note, unless a header line already shows that field.
    private var progressNote: String? {
        presentation.recordProgress?.note.flatMap { key in
            guard !presentation.detailLines.contains(where: { $0.field == key }) else { return nil }
            return descriptor.field(key).flatMap(text)
        }
    }

    private var aiSummary: String? {
        presentation.detailAISummary.flatMap { descriptor.field($0) }.flatMap(text)
    }

    private var kindExplanation: (LabeledOption, OptionExplanation)? {
        guard let option = descriptor.recordKind(in: row.raw), let explanation = option.explanation else {
            return nil
        }
        return (option, explanation)
    }

    private func isInteractiveLine(_ field: FieldDescriptor) -> Bool {
        if EntityFieldValue.reference(in: row.raw, field: field) != nil { return true }
        let value = field.surfaceValue(in: row.raw, surface: "detail")
        return value?["entity"]?.stringValue.flatMap(EntityKey.init(rawValue:)) != nil
            && value?["id"]?.stringValue != nil
    }

    /// A line naming a record stays a link to it.
    @ViewBuilder
    private func lineValue(_ field: FieldDescriptor, text: String) -> some View {
        let value = field.surfaceValue(in: row.raw, surface: "detail")
        if let reference = EntityFieldValue.reference(in: row.raw, field: field) {
            RecordReferenceLink(
                ref: RecordReference(
                    entity: reference.entity, id: reference.id, title: text, emoji: reference.emoji),
                style: .field)
        } else if let entity = value?["entity"]?.stringValue.flatMap(EntityKey.init(rawValue:)),
            let id = value?["id"]?.stringValue
        {
            RecordReferenceLink(ref: RecordReference(entity: entity, id: id, title: text), style: .field)
        } else {
            Text(text).textSelection(.enabled)
        }
    }
}

/// A header line: a short label over (phone) or beside (wide) its value.
private struct HeaderLineStyle: LabeledContentStyle {
    var combineAccessibility = true

    func makeBody(configuration: Configuration) -> some View {
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                configuration.label
                    .fixedSize(horizontal: true, vertical: false)
                    .frame(minWidth: 90, alignment: .leading)
                configuration.content.font(.subheadline).frame(maxWidth: .infinity, alignment: .leading)
            }
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                configuration.label
                configuration.content.font(.subheadline)
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityElement(children: combineAccessibility ? .combine : .contain)
    }
}
