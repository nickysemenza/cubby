import CubbyDesignSystem
import CubbyKit
import CubbyRecords
import SwiftUI

struct TodayNeedsYouRows: View {
    let model: TodayNeedsYouModel
    @State private var destination: ReviewDestination?

    var body: some View {
        if let digest = model.digest {
            ForEach(digest.groups ?? [], id: \.key) { group in
                Button {
                    destination = ReviewDestination(cluster: group.key)
                } label: {
                    LabeledContent {
                        Text(group.count.formatted()).monospacedDigit()
                    } label: {
                        // Several clusters share a gap ("Needs a photo"); the entity tells them apart.
                        Text(Self.sentenceCase(group.firstGap))
                        if let entity = EntityKey(rawValue: group.entity) {
                            Text(EntityCatalog[entity].plural)
                        }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("today.needsYou.\(group.key)")
            }
            if digest.count == 0 {
                Text("Nothing needs you.").foregroundStyle(.secondary)
            }
            Button(digest.count == 0 ? "Open Work" : "Open Work · \(digest.count.formatted())") {
                destination = ReviewDestination(cluster: nil)
            }
            .buttonStyle(.plain)
            .foregroundStyle(FieldGuideTokens.interaction)
            // Every control that sets `destination` exists only while the digest does, and the
            // digest is never cleared once loaded, so this row is a stable presenter. A separate
            // zero-height presenter drew a phantom 44pt List cell.
            .sheet(item: $destination, onDismiss: { Task { await model.refresh() } }) { target in
                NavigationStack {
                    HostedWorkspaceView(surface: .work(cluster: target.cluster), title: "Work")
                }
            }
        } else if model.error == nil {
            LoadingIndicator(label: "Loading Needs you")
        }
        if let error = model.error {
            InlineLoadFailure(message: error) { await model.refresh() }
        }
    }

    /// Gap labels arrive as written by each reconciler; rows read in sentence case.
    static func sentenceCase(_ text: String) -> String {
        guard let first = text.first else { return text }
        return first.uppercased() + text.dropFirst()
    }

    private struct ReviewDestination: Identifiable {
        let cluster: String?
        var id: String { cluster ?? "work" }
    }
}
