import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import CubbyRecordWorkflows
import SwiftUI

/// The Mac table's `.inspector`: the selected record's `DataQualityInspectorRail`. It reads the
/// row it is given plus the record's failing quality checks, the same source the Dossier's Needs
/// you row reads, and never writes. `onOpenDossier` opens the full
/// record (Return or double-click on the table does the same).
struct EntityInspectorRail: View {
    let descriptor: EntityDescriptor
    let row: EntityRow
    let onOpenDossier: () -> Void

    @Environment(AppModel.self) private var appModel
    @State private var quality: DetailQualityModel?
    @State private var loading = false
    @State private var opened: InspectionTrail?

    /// The explained breakdown names every check; the row's own counts stand in until it loads.
    private var score: QualityScore? { quality?.score ?? QualityScore(row: row.raw) }

    private var explain: (() -> Void)? {
        guard let field = descriptor.field(DetailQualityModel.fieldKey), field.explanation != nil else {
            return nil
        }
        return {
            opened = InspectionTrail(
                FieldInspection(
                    field: field, subject: EntityRef(entity: descriptor.key, id: row.id), surface: "list",
                    displayed: FieldEnvelope.of(row.raw, field: field)))
        }
    }

    var body: some View {
        DataQualityInspectorRail(
            score: score?.score,
            statusLabel: score?.statusLabel,
            gaps: (quality?.failing ?? []).map {
                InspectorGap(id: $0.id, label: $0.label, detail: $0.detail)
            },
            segments: score?.segments ?? [],
            tally: [score?.fraction, score?.exemptText].compactMap { $0 }.joined(separator: " · "),
            provenance: provenance,
            isLoading: loading,
            error: quality?.error,
            isComplete: score?.status == "complete" || score?.status == "complete_with_exceptions",
            onExplain: explain,
            onOpenDossier: onOpenDossier
        ) {
            header
        }
        .popover(item: $opened) { FieldInspectorPanel(trail: $0) { opened = nil } }
        .task(id: row) { await load() }
    }

    private var header: some View {
        let people = EntityRowView.people(
            for: descriptor.key,
            row: row,
            photoURL: { appModel.memberPhotos.photoURL(for: $0) })
        return HStack(spacing: CubbyTokens.Space.sm) {
            if !people.isEmpty {
                PeopleMark(people: people, size: 40)
            } else if row.imageURL != nil {
                MediaCover(url: row.imageURL, size: 40, symbol: descriptor.recordSymbol(in: row))
            } else {
                MonogramTile(title: row.title, domain: descriptor.key.domain, size: 40)
            }
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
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
        var facts: [InspectorFact] = [.init(label: "Kind", value: descriptor.singular, icon: .kind)]
        for (key, label) in [("createdAt", "Created"), ("updatedAt", "Updated")] {
            if let text = row.raw.recordValue(key)?.stringValue {
                facts.append(
                    .init(
                        label: label, value: Self.day(text),
                        icon: descriptor.field(key)?.icon ?? (key == "createdAt" ? .created : .history)))
            }
        }
        return facts
    }

    /// An ISO timestamp as its date, so the rail stays one short line per fact.
    private static func day(_ iso: String) -> String {
        DatePresentation.parse(iso).map { DatePresentation.format($0, as: .dateShort) }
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
    }
}
