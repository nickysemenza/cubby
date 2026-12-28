import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import CubbyRecordWorkflows
import SwiftUI

extension EntityDescriptor {
    /// What the record declares as waiting on a member (`detail.side.needs`), in the server's words.
    func declaredNeeds(in raw: JSONValue) -> [DetailDisplayRow] {
        presentation.detailNeeds.flatMap(field)?.detailItems(in: raw) ?? []
    }
}

/// Needs you for one record: its declared needs and its failing checks,
/// the same membership web's Needs you bar reads. One collapsed row names what waits; opening it
/// lists each item with its own action. Nothing waiting draws nothing.
struct DetailNeedsRow: View {
    let descriptor: EntityDescriptor
    let row: EntityRow
    var quality: DetailQualityModel?
    @Environment(InspectorDock.self) private var dock: InspectorDock?
    @State private var expanded = false
    @State private var opened: InspectionTrail?

    private var needs: [DetailDisplayRow] { descriptor.declaredNeeds(in: row.raw) }
    private var failing: [DetailQualityModel.Check] { quality?.failing ?? [] }
    private var count: Int { needs.count + failing.count }
    private var errors: [String] { [quality?.error].compactMap { $0 } }

    /// The first things waiting, by name, so the closed row already says what it holds.
    private var summary: String {
        let names = needs.map(\.title) + failing.map(\.label)
        let shown = names.prefix(2).joined(separator: ", ")
        return names.count > 2 ? "\(shown), +\(names.count - 2)" : shown
    }

    /// Whether the row draws anything, so the caller adds no empty section for a clear record.
    static func waits(
        descriptor: EntityDescriptor, row: EntityRow, quality: DetailQualityModel?
    ) -> Bool {
        let row = DetailNeedsRow(descriptor: descriptor, row: row, quality: quality)
        return row.count > 0 || !row.errors.isEmpty
    }

    var body: some View {
        if count > 0 || !errors.isEmpty {
            DisclosureGroup(isExpanded: $expanded) {
                items
            } label: {
                // A list flattens a disclosure group into separate rows. Anchor
                // the presentation to the persistent label, not the group.
                label
                    #if os(iOS)
                        .sheet(item: $opened) { FieldInspectorPanel(trail: $0) { opened = nil } }
                    #else
                        .popover(item: $opened) { FieldInspectorPanel(trail: $0) { opened = nil } }
                    #endif
            }
            .accessibilityIdentifier("detail.needs")
        }
    }

    /// The quality breakdown opened on this check, where it can be explained or exempted.
    private func open(_ check: DetailQualityModel.Check) {
        guard let field = descriptor.field(DetailQualityModel.fieldKey) else { return }
        let inspection = FieldInspection(
            field: field, subject: EntityRef(entity: descriptor.key, id: row.id),
            displayed: FieldEnvelope.of(row.raw, field: field))
        inspection.pick(check: check.id)
        opened = InspectionTrail.open(inspection, dock: dock)
    }

    /// "Needs you" with its citron live count.
    private var label: some View {
        HStack(alignment: .center, spacing: CubbyTokens.Space.sm) {
            Image(.task)
                .font(.footnote.weight(.semibold))
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .cubbyIconSlot(relativeTo: .footnote)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text("Needs you")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(CubbyTokens.foreground)
                if !summary.isEmpty {
                    Text(summary)
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                }
            }
            Spacer(minLength: CubbyTokens.Space.sm)
            if count > 0 { LiveCountBadge(count: count, attention: true) }
        }
        .padding(.vertical, CubbyTokens.Space.xs)
        .frame(minHeight: CubbyTokens.touchTarget)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Needs you, \(count): \(summary)")
    }

    @ViewBuilder private var items: some View {
        ForEach(needs.stableKeyed { "\($0.entity?.rawValue ?? ""):\($0.id ?? ""):\($0.title)" }) { entry in
            let item = entry.value
            if let entity = item.entity, let id = item.id {
                let ref = RecordReference(entity: entity, id: id, title: item.title)
                NavigationLink(value: ref.route) { needLabel(item, linked: true) }
                    .buttonStyle(.plain)
                    .modifier(RecordReferenceMenu(ref: ref))
            } else {
                needLabel(item)
            }
        }
        ForEach(failing) { check in
            Button {
                open(check)
            } label: {
                HStack(alignment: .firstTextBaseline) {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        Label(check.label, icon: .warning)
                            .font(.subheadline)
                        Text(check.detail)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    Spacer(minLength: CubbyTokens.Space.sm)
                    Image(.info).foregroundStyle(.secondary).accessibilityHidden(true)
                }
                .frame(minHeight: CubbyTokens.hitTarget)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint("Shows this check in the quality breakdown")
        }
        ForEach(errors, id: \.self) { error in
            Text(error)
                .font(.caption)
                .foregroundStyle(CubbyTokens.destructive)
                .textSelection(.enabled)
        }
    }

    private func needLabel(_ item: DetailDisplayRow, linked: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text(item.title).font(.subheadline)
                .foregroundStyle(linked ? CubbyTokens.interaction : CubbyTokens.foreground)
            if let subtitle = item.subtitle, !subtitle.isEmpty {
                Text(subtitle).font(.caption).foregroundStyle(.secondary)
            }
        }
        .accessibilityElement(children: .combine)
    }
}

/// The foot under Properties: the record's quality score, its checks as one proportional strip
/// and, once its breakdown is read, how many checks it is scored on. Opens the check list (Why
/// this value for `dataQuality`).
struct DetailQualityFoot: View {
    let descriptor: EntityDescriptor
    let row: EntityRow
    var quality: DetailQualityModel?
    @Environment(InspectorDock.self) private var dock: InspectorDock?
    @State private var opened: InspectionTrail?

    private var field: FieldDescriptor? { descriptor.field(DetailQualityModel.fieldKey) }
    private var subject: EntityRef { EntityRef(entity: descriptor.key, id: row.id) }

    /// Use published counts even before the explanation loads.
    static func label(row: EntityRow, checkCount: Int?) -> String? {
        guard let value = row.raw.recordValue(DetailQualityModel.fieldKey) else { return nil }
        var words: [String]
        if let score = value["score"]?.doubleValue {
            words = ["Quality \(ValueFormat.count(score))/100"]
            if let passed = value["passed"]?.doubleValue, let missing = value["missing"]?.doubleValue {
                words.append("\(ValueFormat.count(passed)) of \(ValueFormat.count(passed + missing))")
            }
            if value["status"]?.stringValue == "defect" { words.append("Problem") }
        } else if let exempt = value["exempt"]?.doubleValue, exempt > 0 {
            words = ["All exempt"]
        } else if let status = value["status"]?.stringValue {
            words = ["Quality", FieldEnvelopePresentation.dataQualityLabel(status)]
        } else {
            return nil
        }
        if let exempt = value["exempt"]?.doubleValue, exempt > 0 {
            words.append("\(ValueFormat.count(exempt)) exempt")
        } else if value["passed"]?.doubleValue == nil, let checkCount {
            words.append("\(ValueFormat.count(checkCount)) \(checkCount == 1 ? "check" : "checks")")
        }
        return words.joined(separator: " · ")
    }

    var body: some View {
        if let field, let label = Self.label(row: row, checkCount: quality?.checkCount) {
            Button {
                opened = InspectionTrail.open(FieldInspection(field: field, subject: subject), dock: dock)
            } label: {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    HStack {
                        Text(label).monospacedDigit()
                        Spacer(minLength: CubbyTokens.Space.sm)
                        Image(.info).accessibilityHidden(true)
                    }
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    if let segments = (quality?.score ?? QualityScore(row: row.raw))?.segments,
                        !segments.isEmpty
                    {
                        SegmentedScoreBar(segments: segments, label: "Quality checks")
                    }
                }
                .frame(minHeight: CubbyTokens.touchTarget)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint("Shows the quality checks")
            .accessibilityIdentifier("detail.quality")
            .popover(item: $opened) { FieldInspectorPanel(trail: $0) { opened = nil } }
        }
    }
}

/// The record's bookkeeping facts, closed until asked for.
struct DetailSystemGroup: View {
    let descriptor: EntityDescriptor
    let row: EntityRow
    @State private var expanded = false

    private var created: String? { row.raw["createdAt"]?.stringValue }
    private var updated: String? { row.raw["updatedAt"]?.stringValue }

    var body: some View {
        DisclosureGroup("System", isExpanded: $expanded) {
            LabeledContent {
                Text(row.id).monospaced().textSelection(.enabled)
            } label: {
                AttributeLabel("ID", icon: .identifier)
            }
            if let created {
                LabeledContent {
                    DateDisplay(created)
                } label: {
                    AttributeLabel("Created", icon: descriptor.field("createdAt")?.icon ?? .created)
                }
            }
            if let updated {
                LabeledContent {
                    DateDisplay(updated)
                } label: {
                    AttributeLabel("Updated", icon: descriptor.field("updatedAt")?.icon ?? .history)
                }
            }
        }
        .accessibilityIdentifier("detail.system")
    }
}
