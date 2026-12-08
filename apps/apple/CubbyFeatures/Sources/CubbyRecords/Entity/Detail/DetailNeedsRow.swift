import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

extension EntityDescriptor {
    /// What the record declares as waiting on a member (`detail.side.needs`), in the server's words.
    func declaredNeeds(in raw: JSONValue) -> [DetailDisplayRow] {
        presentation.detailNeeds.flatMap(field)?.detailItems(in: raw) ?? []
    }
}

/// The record's failing data-quality checks, read from the same field explanation Why this value
/// opens. A record whose row already says its data is complete is not asked.
@MainActor
@Observable
final class DetailQualityModel {
    struct Check: Identifiable, Hashable {
        let id: String
        let label: String
        let detail: String
    }

    static let fieldKey = "dataQuality"

    let subject: EntityRef
    private let client: CubbyClient
    private(set) var failing: [Check] = []
    /// How many checks the record is scored on; nil until its breakdown has been read.
    private(set) var checkCount: Int?
    private(set) var error: String?

    init(subject: EntityRef, client: CubbyClient, failing: [Check] = []) {
        self.subject = subject
        self.client = client
        self.failing = failing
    }

    /// Only an entity with quality checks can fail one.
    static func applies(to descriptor: EntityDescriptor) -> Bool {
        descriptor.field(fieldKey) != nil
    }

    func load(row: EntityRow) async {
        // Web's rule: only a record short of data or carrying a defect has a failing check.
        let status = row.raw.recordValue(Self.fieldKey)?["status"]?.stringValue
        guard status == "needs_data" || status == "defect" else {
            failing = []
            checkCount = nil
            error = nil
            return
        }
        do {
            let explanation = try await client.fieldExplanation(subject: subject, field: Self.fieldKey)
            checkCount = explanation.qualityBreakdown?.checks.count
            failing = (explanation.qualityBreakdown?.checks ?? []).filter {
                // An unscored missing check only caps the score; it asks the member for nothing.
                $0.state == .gap && ($0.weight > 0 || $0.kind == .defect)
            }.map {
                Check(id: $0.check, label: $0.label, detail: $0.description)
            }
            error = nil
        } catch is CancellationError {
        } catch {
            self.error = error.userMessage
            Diagnostics.report(error, context: "detail.quality")
        }
    }
}

/// Needs you for one record: its declared needs, its pending Suggestions and its failing checks,
/// the same membership web's Needs you bar reads. One collapsed row names what waits; opening it
/// lists each item with its own action. Nothing waiting draws nothing.
struct DetailNeedsRow: View {
    let descriptor: EntityDescriptor
    let row: EntityRow
    var suggestions: DetailSuggestionsModel?
    var quality: DetailQualityModel?
    @State private var expanded = false

    private var needs: [DetailDisplayRow] { descriptor.declaredNeeds(in: row.raw) }
    private var pending: [PendingFieldSuggestion] { suggestions?.items ?? [] }
    private var failing: [DetailQualityModel.Check] { quality?.failing ?? [] }
    private var count: Int { needs.count + pending.count + failing.count }
    private var errors: [String] { [suggestions?.error, quality?.error].compactMap { $0 } }

    /// The first things waiting, by name, so the closed row already says what it holds.
    private var summary: String {
        let names =
            needs.map(\.title) + pending.compactMap { field(for: $0)?.label }
            + failing.map(\.label)
        let shown = names.prefix(2).joined(separator: ", ")
        return names.count > 2 ? "\(shown), +\(names.count - 2)" : shown
    }

    /// Whether the row draws anything, so the caller adds no empty section for a clear record.
    static func waits(
        descriptor: EntityDescriptor, row: EntityRow, suggestions: DetailSuggestionsModel?,
        quality: DetailQualityModel?
    ) -> Bool {
        let row = DetailNeedsRow(descriptor: descriptor, row: row, suggestions: suggestions, quality: quality)
        return row.count > 0 || !row.errors.isEmpty
    }

    var body: some View {
        if count > 0 || !errors.isEmpty {
            DisclosureGroup(isExpanded: $expanded) {
                items
            } label: {
                label
            }
            .accessibilityIdentifier("detail.needs")
        }
    }

    /// "Needs you" with its citron live count; pending field Suggestions are unconfirmed
    /// proposals, so while any wait the row wears the iridescent hairline.
    private var label: some View {
        HStack(alignment: .center, spacing: CubbyTokens.Space.sm) {
            Image(systemName: pending.isEmpty ? "sparkles" : "sparkle")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .cubbyIconSlot(relativeTo: .footnote)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 1) {
                Text("Needs you")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(CubbyTokens.foreground)
                if !summary.isEmpty {
                    Text(summary)
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .lineLimit(2)
                }
            }
            Spacer(minLength: CubbyTokens.Space.sm)
            if count > 0 { LiveCountBadge(count: count, attention: true) }
        }
        .padding(.vertical, CubbyTokens.Space.xs)
        .padding(.horizontal, pending.isEmpty ? 0 : CubbyTokens.Space.sm)
        .frame(minHeight: CubbyTokens.touchTarget)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Needs you, \(count): \(summary)")
        .iridescentProposal(!pending.isEmpty, cornerRadius: CubbyTokens.Radius.well)
    }

    @ViewBuilder private var items: some View {
        ForEach(Array(needs.enumerated()), id: \.offset) { _, item in
            if let entity = item.entity, let id = item.id {
                let ref = RecordReference(entity: entity, id: id, title: item.title)
                NavigationLink(value: ref.route) { needLabel(item, linked: true) }
                    .buttonStyle(.plain)
                    .modifier(RecordReferenceMenu(ref: ref))
            } else {
                needLabel(item)
            }
        }
        if let suggestions {
            ForEach(pending) { suggestion in
                if let field = field(for: suggestion) {
                    VStack(alignment: .leading, spacing: 0) {
                        Text(field.label).font(.subheadline)
                        FieldSuggestionMarker(suggestion: suggestion, field: field, model: suggestions)
                    }
                }
            }
        }
        ForEach(failing) { check in
            VStack(alignment: .leading, spacing: 2) {
                Label(check.label, systemImage: "exclamationmark.triangle")
                    .font(.subheadline)
                Text(check.detail)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .accessibilityElement(children: .combine)
        }
        ForEach(errors, id: \.self) { error in
            Text(error)
                .font(.caption)
                .foregroundStyle(CubbyTokens.destructive)
                .textSelection(.enabled)
        }
    }

    private func needLabel(_ item: DetailDisplayRow, linked: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(item.title).font(.subheadline)
                .foregroundStyle(linked ? CubbyTokens.interaction : CubbyTokens.foreground)
            if let subtitle = item.subtitle, !subtitle.isEmpty {
                Text(subtitle).font(.caption).foregroundStyle(.secondary)
            }
        }
        .accessibilityElement(children: .combine)
    }

    private func field(for suggestion: PendingFieldSuggestion) -> FieldDescriptor? {
        descriptor.field(suggestion.field)
            ?? descriptor.fields.first(where: { $0.readKey == suggestion.field })
    }
}

/// The foot under Properties: the record's quality score and, once its breakdown is read, how
/// many checks it is scored on. Opens the check list (Why this value for `dataQuality`).
struct DetailQualityFoot: View {
    let descriptor: EntityDescriptor
    let row: EntityRow
    var quality: DetailQualityModel?
    @State private var showingChecks = false

    private var field: FieldDescriptor? { descriptor.field(DetailQualityModel.fieldKey) }
    private var subject: EntityRef { EntityRef(entity: descriptor.key, id: row.id) }

    /// "Quality 86 · 12 checks", or the status word while the record has no score.
    static func label(row: EntityRow, checkCount: Int?) -> String? {
        guard let value = row.raw.recordValue(DetailQualityModel.fieldKey) else { return nil }
        var words: [String]
        if let score = value["score"]?.doubleValue {
            words = ["Quality \(ValueFormat.count(score))"]
        } else if let status = value["status"]?.stringValue {
            words = ["Quality", FieldEnvelopePresentation.dataQualityLabel(status)]
        } else {
            return nil
        }
        if let checkCount {
            words.append("\(ValueFormat.count(checkCount)) \(checkCount == 1 ? "check" : "checks")")
        }
        return words.joined(separator: " · ")
    }

    var body: some View {
        if let field, let label = Self.label(row: row, checkCount: quality?.checkCount) {
            Button {
                showingChecks = true
            } label: {
                HStack {
                    Text(label).monospacedDigit()
                    Spacer(minLength: CubbyTokens.Space.sm)
                    Image(systemName: "info.circle").accessibilityHidden(true)
                }
                .font(.footnote)
                .foregroundStyle(.secondary)
                .frame(minHeight: CubbyTokens.touchTarget)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint("Shows the quality checks")
            .accessibilityIdentifier("detail.quality")
            .popover(isPresented: $showingChecks) {
                NavigationStack {
                    WhyThisValueView(field: field, subject: subject) { showingChecks = false }
                        .navigationDestination(for: Route.self) { RouteDestinationView(route: $0) }
                }
            }
        }
    }
}

/// The record's bookkeeping facts, closed until asked for.
struct DetailSystemGroup: View {
    let row: EntityRow
    @State private var expanded = false

    private var created: String? { row.raw["createdAt"]?.stringValue }
    private var updated: String? { row.raw["updatedAt"]?.stringValue }

    var body: some View {
        DisclosureGroup("System", isExpanded: $expanded) {
            LabeledContent("ID") {
                Text(row.id).monospaced().textSelection(.enabled)
            }
            if let created { LabeledContent("Created") { DateDisplay(created) } }
            if let updated { LabeledContent("Updated") { DateDisplay(updated) } }
        }
        .accessibilityIdentifier("detail.system")
    }
}
