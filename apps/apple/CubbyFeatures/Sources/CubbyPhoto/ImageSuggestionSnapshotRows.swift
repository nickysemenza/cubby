import CubbyDesignSystem
import CubbyKit
import CubbyPhotoServices
import CubbyRecordUI
import SwiftUI

/// What this device's (or another's) suggestion engine ranked for the photo when it was assigned:
/// the five the Assign sheet had room for, then the rest behind a disclosure.
struct ImageSuggestionSnapshotRows: View {
    let snapshot: ImageSuggestionSnapshot?

    private static let shownAtAssign = PhotoSuggestionEngine.initialCount

    var body: some View {
        if let snapshot {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text(summary(snapshot))
                DateDisplay(date: snapshot.capturedAt)
            }
            .font(.caption).foregroundStyle(.secondary)
            if snapshot.state == .notRanked {
                Text("This photo was added before suggestions finished.").foregroundStyle(.secondary)
            } else if snapshot.candidates.isEmpty {
                Text("No record matched this photo.").foregroundStyle(.secondary)
            }
            let top = visibleSuggestions(snapshot)
            ForEach(top) { CandidateRow(candidate: $0) }
            let rest = snapshot.candidates.filter { candidate in !top.contains { $0.rank == candidate.rank } }
            if !rest.isEmpty {
                DisclosureGroup("\(rest.count) other matches") {
                    ForEach(rest) { CandidateRow(candidate: $0) }
                }
            }
        } else {
            Text("No suggestions were recorded for this photo.").foregroundStyle(.secondary)
                .preference(key: DetailSectionEmpty.self, value: true)
        }
    }

    private func visibleSuggestions(_ snapshot: ImageSuggestionSnapshot) -> [ImageSuggestionCandidate] {
        if snapshot.scope == .batch {
            return snapshot.candidates.filter { ($0.batch?.rank ?? .max) <= Self.shownAtAssign }
                .sorted { ($0.batch?.rank ?? .max) < ($1.batch?.rank ?? .max) }
        }
        return Array(snapshot.candidates.prefix(Self.shownAtAssign))
    }

    private func summary(_ snapshot: ImageSuggestionSnapshot) -> String {
        let scope =
            snapshot.scope == .batch ? "Assigned in a batch of \(snapshot.photoCount)" : "Assigned on its own"
        guard snapshot.state == .ranked else { return scope }
        return "\(scope) · \(snapshot.candidateCount) record\(snapshot.candidateCount == 1 ? "" : "s") scored"
    }

    private struct CandidateRow: View {
        @Environment(\.dynamicTypeSize) private var dynamicTypeSize
        let candidate: ImageSuggestionCandidate

        var body: some View {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                if dynamicTypeSize.isAccessibilitySize {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                            Text("\(candidate.rank)").foregroundStyle(.secondary).monospacedDigit()
                            titleView
                        }
                        HStack(spacing: CubbyTokens.Space.sm) {
                            if candidate.assigned {
                                Image(.verified).foregroundStyle(.tint).accessibilityLabel("Assigned")
                            }
                            Text(Self.score(candidate.combined)).monospacedDigit()
                        }
                    }
                } else {
                    HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                        Text("\(candidate.rank)").foregroundStyle(.secondary).monospacedDigit()
                        titleView
                        Spacer(minLength: CubbyTokens.Space.sm)
                        if candidate.assigned {
                            Image(.verified).foregroundStyle(.tint).accessibilityLabel("Assigned")
                        }
                        Text(Self.score(candidate.combined)).monospacedDigit()
                    }
                }
                Text(evidence).font(.caption).foregroundStyle(.secondary)
            }
        }

        @ViewBuilder private var titleView: some View {
            if let entity = EntityKey(rawValue: candidate.entity) {
                RecordReferenceLink(
                    ref: RecordReference(entity: entity, id: candidate.id, title: candidate.title),
                    showsMark: true)
            } else {
                Text(candidate.title)
            }
        }

        private var evidence: String {
            let components = candidate.components
            let families = [
                ("identity", components.identity), ("text", components.text), ("date", components.date),
                ("batch", components.batch), ("classifier", components.classifier),
            ]
            var parts: [String] = []
            if let reason = candidate.reason {
                parts.append(PhotoEvidenceScorer.Reason(rawValue: reason)?.label ?? reason)
            }
            parts += families.filter { $0.1 > 0 }.map { "\($0.0) \(Self.score($0.1))" }
            if let days = candidate.dayDistance, days > 0 {
                parts.append("\(days) day\(days == 1 ? "" : "s") apart")
            }
            if let batch = candidate.batch {
                parts.append("batch #\(batch.rank) at \(Self.score(batch.combined))")
            }
            return parts.joined(separator: " · ")
        }

        private static func score(_ value: Double) -> String {
            value.formatted(.number.precision(.fractionLength(2)))
        }
    }
}
