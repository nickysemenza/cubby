import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// The record header under the title, from the declarations: progress, the declared
/// `detail.lines`, the AI summary, what waits on a member (`detail.side.needs`), and the kind's
/// explanation folded behind one line. Each field shows here once; later sections omit it.
struct RecordHeaderFacts: View {
    let descriptor: EntityDescriptor
    let row: EntityRow
    /// A host with its own Needs you row (the generic record detail) leaves the needs to it.
    var showsNeeds = true

    private var presentation: EntityPresentation { descriptor.presentation }

    var hasContent: Bool {
        descriptor.recordProgress(in: row.raw) != nil || !lines.isEmpty || aiSummary != nil
            || !needs.isEmpty || kindExplanation != nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            if let progress = descriptor.recordProgress(in: row.raw) {
                ProgressMeter(
                    value: progress, note: progressNote,
                    paused: descriptor.recordState(in: row.raw)?.role == .paused)
            }
            ForEach(lines, id: \.field.key) { line in
                LabeledContent {
                    lineValue(line.field, text: line.text)
                } label: {
                    AttributeLabel(line.label, icon: line.field.icon)
                        .font(.cubbyLabel).foregroundStyle(.secondary)
                }
                .labeledContentStyle(HeaderLineStyle())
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
            if let field = presentation.detailNeeds.flatMap(descriptor.field), !needs.isEmpty {
                DetailDisplayRows(field: field, rows: needs)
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
            guard let field = descriptor.field(line.field), let text = text(line.field) else { return nil }
            return Line(label: line.label, field: field, text: text)
        }
    }

    private func text(_ key: String) -> String? {
        guard let field = descriptor.field(key),
            let value = EntityFieldValue.text(in: row.raw, field: field, surface: "detail"),
            EntityRowPresentation.isVisibleListFactValue(value)
        else { return nil }
        return value
    }

    /// The progress note, unless a header line already shows that field.
    private var progressNote: String? {
        presentation.recordProgress?.note.flatMap { key in
            presentation.detailLines.contains { $0.field == key } ? nil : text(key)
        }
    }

    private var aiSummary: String? { presentation.detailAISummary.flatMap(text) }

    private var needs: [DetailDisplayRow] {
        showsNeeds ? descriptor.declaredNeeds(in: row.raw) : []
    }

    private var kindExplanation: (LabeledOption, OptionExplanation)? {
        guard let option = descriptor.recordKind(in: row.raw), let explanation = option.explanation else {
            return nil
        }
        return (option, explanation)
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
    func makeBody(configuration: Configuration) -> some View {
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                configuration.label
                    .lineLimit(1)
                    .frame(width: 90, alignment: .leading)
                configuration.content.font(.subheadline).frame(maxWidth: .infinity, alignment: .leading)
            }
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                configuration.label
                configuration.content.font(.subheadline)
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityElement(children: .combine)
    }
}
