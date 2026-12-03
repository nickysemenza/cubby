import CubbyKit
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
                    LabeledContent(group.firstGap, value: group.count.formatted())
                }
                .accessibilityIdentifier("today.needsYou.\(group.key)")
            }
            if digest.count == 0 {
                Text("Nothing needs you.").foregroundStyle(.secondary)
            }
            Button(digest.count == 0 ? "Open Work" : "Open Work · \(digest.count.formatted())") {
                destination = ReviewDestination(cluster: nil)
            }
        } else if model.error == nil {
            ProgressView("Loading Needs you")
        }
        if let error = model.error {
            Text(error).foregroundStyle(.secondary)
            Button("Retry") { Task { await model.refresh() } }
        }
        // Attach the presentation to a stable node across loading and refresh.
        Color.clear.frame(height: 0)
            .sheet(item: $destination, onDismiss: { Task { await model.refresh() } }) { target in
                NavigationStack {
                    HostedWorkspaceView(surface: .work(cluster: target.cluster), title: "Work")
                }
            }
            .accessibilityHidden(true)
    }

    private struct ReviewDestination: Identifiable {
        let cluster: String?
        var id: String { cluster ?? "work" }
    }
}

extension PreviewFixtures {
    static let sampleTodayNeedsYou = NeedsYouPage(
        items: [], count: 2, clusterCount: 1,
        groups: [
            .init(
                reconciler: "synthetic", gapKind: .decision, workClass: .memberHold,
                holdKind: .identityAmbiguity, since: .now,
                key: "00000000000000000000000000000001", entity: "purchase",
                firstGap: "Choose the matching purchase", count: 2)
        ])
}

#Preview("Needs you", traits: .modifier(SignedInPreview())) {
    List {
        TodayNeedsYouRows(model: TodayNeedsYouModel(preview: PreviewFixtures.sampleTodayNeedsYou))
    }
}
