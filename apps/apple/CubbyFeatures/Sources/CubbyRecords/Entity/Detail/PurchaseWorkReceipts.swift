import CubbyAPI
import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// The Work reads apply the member's access and share the same next steps and attempts as Work.
struct PurchaseWorkReceipts: View {
    let purchaseID: String
    let revision: Int

    @Environment(AppModel.self) private var appModel
    @State private var open = RecordPageRead<[WorkResearchOutputItemsItem]>()
    @State private var history = RecordPageRead<[WorkResearchOutputItemsItem]>()

    private var attempts: [WorkResearchOutputItemsItemAttemptsItem] {
        var seen: Set<String> = []
        return ((open.value ?? []) + (history.value ?? []))
            .flatMap(\.attempts)
            .filter { seen.insert($0.runId).inserted }
            .sorted { $0.at > $1.at }
    }

    var body: some View {
        SheetCard(padding: CubbyTokens.Space.md, spacing: CubbyTokens.Space.sm) {
            if let current = open.value?.first {
                CubbySectionHeader("Open work", style: .group)
                Text(current.reason.message).font(.subheadline.weight(.semibold))
                Text(current.nextStep).font(.footnote)
                    .foregroundStyle(CubbyTokens.foregroundSecondary)
            }
            CubbySectionHeader("Attempt receipts", style: .group)
            if open.value == nil && history.value == nil && open.error == nil && history.error == nil {
                LoadingIndicator(label: "Loading attempts")
            } else if attempts.isEmpty && open.error == nil && history.error == nil {
                Text("No research attempts recorded.").font(.footnote)
                    .foregroundStyle(CubbyTokens.foregroundSecondary)
            }
            ForEach(attempts, id: \.runId) { attempt in
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    RecordReferenceLink(ref: RecordReference(entity: .run, id: attempt.runId), style: .chip)
                    Text(
                        "\(statusLabel(attempt.status)) · \(DatePresentation.format(attempt.at, as: .monthDayTime))"
                    )
                    .font(.footnote)
                    .foregroundStyle(CubbyTokens.foregroundSecondary)
                    if let reason = attempt.reason?.message {
                        Text(reason).font(.footnote)
                    }
                }
            }
            if let error = open.error ?? history.error {
                InlineLoadFailure(message: error) { await load() }
            }
        }
        .task(id: "\(purchaseID):\(revision)") { await load() }
    }

    private func statusLabel(_ status: String) -> String {
        let descriptor = EntityCatalog[.run]
        return descriptor.field("displayStatus").map { EntityFieldValue.enumLabel(status, field: $0) }
            ?? status
    }

    private func load() async {
        async let current = read(.open)
        async let past = read(.history)
        let (currentResult, pastResult) = await (current, past)
        guard !Task.isCancelled else { return }
        open.settle(currentResult)
        history.settle(pastResult)
    }

    private func read(_ view: WorkResearchInputView) async -> Result<[WorkResearchOutputItemsItem], any Error>
    {
        do {
            let page = try await appModel.client.research(
                .init(view: view, entity: .purchase, query: purchaseID))
            return .success(page.items.filter { $0.entity == .purchase && $0.id == purchaseID })
        } catch {
            return .failure(error)
        }
    }
}
