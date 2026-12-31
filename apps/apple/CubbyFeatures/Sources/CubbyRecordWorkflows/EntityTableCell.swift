import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// One declared field's value as every record table draws it: Browse tables and the related-record
/// tables on a record page. A state, progress, quality score, option and reference each keep their
/// own mark; anything else reads as the list worded it.
package struct EntityTableCell: View {
    let descriptor: EntityDescriptor
    let field: FieldDescriptor
    let row: EntityRow
    let fact: EntityRowPresentation.Fact?
    let wraps: Bool
    let onOpenReference: ((EntityFieldValue.Reference) -> Void)?

    /// - Parameters:
    ///   - fact: the column's resolved value; the row's own by default.
    ///   - wraps: whether a long value takes another line, for a table whose cells have no other
    ///     place to show the rest. Dense Browse tables keep one line.
    ///   - onOpenReference: opens a linked record where the host navigates by selection; a
    ///     navigation link otherwise.
    package init(
        descriptor: EntityDescriptor, field: FieldDescriptor, row: EntityRow,
        fact: EntityRowPresentation.Fact?, wraps: Bool = false,
        onOpenReference: ((EntityFieldValue.Reference) -> Void)? = nil
    ) {
        self.descriptor = descriptor
        self.field = field
        self.row = row
        self.fact = fact
        self.wraps = wraps
        self.onOpenReference = onOpenReference
    }

    package var body: some View {
        if field.key == descriptor.presentation.recordState?.field,
            let state = descriptor.recordState(in: row.raw)
        {
            StatusPill(state: state)
        } else if field.key == descriptor.presentation.recordProgress?.field,
            let progress = descriptor.recordProgress(in: row.raw)
        {
            ProgressMeter(
                value: progress, variant: .row,
                paused: descriptor.recordState(in: row.raw)?.role == .paused)
        } else if let reason = field.displayApplicabilityRefusal(in: row.raw) {
            Text("—").foregroundStyle(.tertiary)
                .help(reason)
                .accessibilityLabel("\(field.label): Not applicable. \(reason)")
        } else if let fact {
            if showsProvenance {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    value(fact)
                    FieldProvenanceCaption(raw: row.raw, field: field)
                }
            } else {
                value(fact)
            }
        } else {
            Text("—").foregroundStyle(.tertiary)
        }
    }

    /// Mac Browse cells are one line, so the provenance caption iPad stacks below a value is dropped
    /// there. A wrapping cell has room for it everywhere.
    private var showsProvenance: Bool {
        #if os(macOS)
            wraps
        #else
            true
        #endif
    }

    @ViewBuilder
    private func value(_ fact: EntityRowPresentation.Fact) -> some View {
        HStack(spacing: CubbyTokens.Space.xs) {
            FieldValueStatus(raw: row.raw, field: field)
            if field.listRenderer == .dataQuality {
                if let quality = QualityScore(row: row.raw) {
                    QualityTableCell(
                        quality: quality,
                        label: field.valueOptions?.first { $0.value == quality.status }?.label
                            ?? quality.statusLabel
                    )
                    .modifier(
                        FieldExplanationPresenter(
                            field: field, subject: EntityRef(entity: descriptor.key, id: row.id),
                            surface: "list", opensOnClick: true,
                            displayed: FieldEnvelope.of(row.raw, field: field))
                    )
                    .accessibilityIdentifier(
                        "field.explanation.\(descriptor.key.rawValue).\(row.id).\(field.key)")
                }
            } else if let reference = EntityFieldValue.reference(
                in: row.raw, field: field, surface: "list")
            {
                referenceLink(reference, value: fact.value)
                    .buttonStyle(.borderless)
                    .accessibilityIdentifier(
                        "browse.\(descriptor.key.rawValue).table.reference.\(row.id).\(field.key)")
                if fact.inherited { InheritedMarker() }
            } else if let option = EntityFieldValue.option(
                in: row.raw, field: field, surface: "list"),
                let chip = StatusPill(text: fact.value, option: option)
            {
                chip
            } else {
                Group {
                    if let date = fact.dateValue {
                        #if os(macOS)
                            DateDisplay(date, compact: true)
                        #else
                            DateDisplay(date, compact: true, stacked: true)
                        #endif
                    } else {
                        InheritedMarker.text(fact.segments)
                            .accessibilityLabel(fact.spokenValue)
                    }
                }
                .lineLimit(wraps ? nil : 1)
                .fixedSize(horizontal: false, vertical: true)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
        }
    }

    @ViewBuilder
    private func referenceLink(_ reference: EntityFieldValue.Reference, value: String) -> some View {
        let label = Text(value)
            .lineLimit(wraps ? nil : 1)
            .multilineTextAlignment(.leading)
            .frame(
                minWidth: CubbyTokens.touchTarget, minHeight: Self.minimumHeight, alignment: .leading
            )
            .contentShape(Rectangle())
        if let onOpenReference {
            Button {
                onOpenReference(reference)
            } label: {
                label
            }
        } else {
            NavigationLink(value: Route.entityDetail(reference.entity, id: reference.id)) {
                label
            }
        }
    }

    /// Touch rows keep the 44-point target; Mac rows size to their content.
    package static var minimumHeight: CGFloat? {
        #if os(macOS)
            nil
        #else
            CubbyTokens.touchTarget
        #endif
    }
}
