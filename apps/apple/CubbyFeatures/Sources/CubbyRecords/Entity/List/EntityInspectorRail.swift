import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// The Mac table's `.inspector`: the selected record's `DataQualityInspectorRail`. It reads the
/// row it is given plus the record's failing quality checks and pending field Suggestions, the
/// same sources the Dossier's Needs you row reads, and never writes. `onOpenDossier` opens the full
/// record (Return or double-click on the table does the same).
struct EntityInspectorRail: View {
    let descriptor: EntityDescriptor
    let row: EntityRow
    let onOpenDossier: () -> Void

    @Environment(AppModel.self) private var appModel
    @State private var quality: DetailQualityModel?
    @State private var suggestions: DetailSuggestionsModel?
    @State private var loading = false

    private var qualityValue: JSONValue? { row.raw.recordValue(DetailQualityModel.fieldKey) }
    private var score: Double? { qualityValue?["score"]?.doubleValue }
    private var statusLabel: String? {
        qualityValue?["status"]?.stringValue.map(FieldEnvelopePresentation.dataQualityLabel)
    }

    var body: some View {
        DataQualityInspectorRail(
            score: score,
            statusLabel: statusLabel,
            gaps: (quality?.failing ?? []).map {
                InspectorGap(id: $0.id, label: $0.label, detail: $0.detail)
            },
            pendingProposals: suggestions?.items.count ?? 0,
            provenance: provenance,
            isLoading: loading,
            error: quality?.error ?? suggestions?.error,
            onOpenDossier: onOpenDossier,
            onReviewProposals: onOpenDossier
        ) {
            header
        }
        .task(id: row) { await load() }
    }

    private var header: some View {
        HStack(spacing: CubbyTokens.Space.sm) {
            if row.imageURL != nil {
                Thumb(url: row.imageURL, size: 40, symbol: descriptor.recordSymbol(in: row))
            } else {
                MonogramTile(title: row.title, domain: descriptor.key.domain, size: 40)
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(row.title).font(.cubbyTitle).lineLimit(2)
                HStack(spacing: CubbyTokens.Space.xs) {
                    if descriptor.shortcodePrefix != nil {
                        Text(row.id).font(.cubbyCode).foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                    Text(descriptor.singular).font(.caption).foregroundStyle(CubbyTokens.graphiteSecondary)
                }
            }
            Spacer(minLength: 0)
        }
        .accessibilityElement(children: .combine)
    }

    /// Where the record stands: its code, kind, and the server's own timestamps.
    private var provenance: [InspectorFact] {
        var facts: [InspectorFact] = [.init(label: "Kind", value: descriptor.singular)]
        for (key, label) in [("createdAt", "Created"), ("updatedAt", "Updated")] {
            if let text = row.raw.recordValue(key)?.stringValue {
                facts.append(.init(label: label, value: Self.day(text)))
            }
        }
        return facts
    }

    /// An ISO timestamp as its date, so the rail stays one short line per fact.
    private static func day(_ iso: String) -> String {
        (try? Date(iso, strategy: .iso8601))?.formatted(date: .abbreviated, time: .omitted)
            ?? String(iso.prefix(10))
    }

    private func load() async {
        loading = true
        defer { loading = false }
        let subject = EntityRef(entity: descriptor.key, id: row.id)
        if DetailQualityModel.applies(to: descriptor) {
            let model = DetailQualityModel(subject: subject, client: appModel.client)
            quality = model
            await model.load(row: row)
        } else {
            quality = nil
        }
        if DetailSuggestionsModel.applies(to: descriptor) {
            let model = DetailSuggestionsModel(
                entity: descriptor.key, recordID: row.id, client: appModel.client)
            suggestions = model
            await model.load()
        } else {
            suggestions = nil
        }
    }
}
