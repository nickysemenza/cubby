import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// An AI answer the server already saved, set beside what it replaced. Both sides, the model and
/// its age come from the server's answer. The write happened when the analysis ran, so the sheet
/// reports a saved result and offers only Done; it never stages an approval it cannot make.
struct AIReviewSheet: View {
    let review: HeroActionReview
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                    Label("Saved to this record", icon: .success)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(CubbyTokens.positive)
                        .accessibilityIdentifier("aiReview.saved")
                    section("Saved result", review.proposed)
                    if let previous = review.previous, !previous.isEmpty {
                        section("Previous", previous, secondary: true)
                    }
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        Label("\(review.confidence.capitalized) confidence", icon: .ai)
                            .font(.cubbyLabel)
                        Text(review.reasoning)
                        Text(provenance)
                        DateDisplay(date: review.analyzedAt)
                    }
                    .font(.caption).foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(CubbyTokens.Space.md)
            }
            .cubbyScreen()
            .navigationTitle(review.label)
            #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                        .keyboardShortcut(.cancelAction)
                        .accessibilityIdentifier("aiReview.done")
                }
            }
        }
    }

    private func section(_ title: String, _ text: String, secondary: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text(title).font(.cubbyLabel).foregroundStyle(.secondary)
            Text(text).foregroundStyle(secondary ? Color.secondary : Color.primary)
                .textSelection(.enabled)
        }
        .accessibilityElement(children: .combine)
    }

    private var provenance: String {
        let source = review.cacheStatus == "hit" ? "Replayed a stored analysis" : "Read the photos again"
        return "\(source) · \(review.model)"
    }
}
