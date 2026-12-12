import CubbyAppCore
import CubbyKit
import SwiftUI

struct SharedOrderReview: ViewModifier {
    @Environment(\.scenePhase) private var phase
    @Environment(AppModel.self) private var model
    @State private var draft: SharedOrder?
    @State private var notice: String?

    func body(content: Content) -> some View {
        content
            .task(id: phase) {
                guard phase == .active else { return }
                do { draft = try SharedOrder.pending() } catch {
                    notice = "Couldn’t open shared orders. Unlock this device and try again."
                }
            }
            .sheet(item: $draft) { item in
                OrderReviewForm(draft: item, client: model.client) { result in
                    draft = nil
                    notice = result
                }
            }
            .alert(
                "Shared order", isPresented: Binding(get: { notice != nil }, set: { if !$0 { notice = nil } })
            ) {
                Button("OK") { notice = nil }
            } message: {
                Text(notice ?? "")
            }
    }
}

private struct OrderReviewForm: View {
    struct Submission: Encodable {
        let version = 1
        let client = "ios_share"
        let vendorAccountId: String
        let order: SharedOrder.Order
    }

    let draft: SharedOrder
    let client: CubbyClient
    let finish: (String?) -> Void
    @State private var accounts: [CubbyClient.CaptureAccount] = []
    @State private var selected = ""
    @State private var errorText: String?
    @State private var sending = false
    @State private var revision = 0

    var body: some View {
        NavigationStack {
            Form {
                Section("Amazon · " + draft.order.orderId) {
                    ForEach(draft.order.lines.indices, id: \.self) { index in
                        let line = draft.order.lines[index]
                        LabeledContent(
                            "\(line.quantity) × \(line.title)",
                            value: line.amount.map {
                                ValueFormat.currency(NSDecimalNumber(decimal: $0).doubleValue)
                            } ?? "Unknown")
                    }
                    ForEach(draft.order.charges.indices, id: \.self) { index in
                        let charge = draft.order.charges[index]
                        LabeledContent(
                            charge.label,
                            value: ValueFormat.currency(NSDecimalNumber(decimal: charge.amount).doubleValue))
                    }
                    if let total = draft.order.grandTotal {
                        LabeledContent(
                            "Total", value: ValueFormat.currency(NSDecimalNumber(decimal: total).doubleValue))
                    }
                }
                Section {
                    Picker("Account", selection: $selected) {
                        Text("Choose").tag("")
                        ForEach(accounts) { account in Text(account.accountLabel).tag(account.id) }
                    }
                    if let errorText {
                        Text(errorText)
                        Button("Reload accounts") { revision += 1 }
                    }
                    Button("Submit order evidence") { Task { await submit() } }
                        .disabled(sending || selected.isEmpty)
                    Button("Discard", role: .destructive) { clear(nil) }
                } footer: {
                    Text(
                        "Confirm the account, items and charges before submitting. Reconciliation runs separately."
                    )
                }
            }
            .disabled(sending)
            .interactiveDismissDisabled(sending)
            .navigationTitle("Review order")
            .task(id: revision) {
                selected = ""
                do {
                    accounts = try await client.orderCaptureAccounts().filter {
                        $0.retailer == draft.order.retailer
                    }
                    errorText = accounts.isEmpty ? "No eligible Amazon account for this member." : nil
                } catch { errorText = "Couldn’t load accounts." }
            }
        }
    }

    private func clear(_ result: String?) {
        do { try draft.remove(); finish(result) } catch {
            errorText = "Couldn’t remove this draft from the device."
        }
    }

    private func submit() async {
        guard !sending, accounts.contains(where: { $0.id == selected }) else { return }
        sending = true
        defer { sending = false }
        do {
            guard try SharedOrder.pending()?.id == draft.id else { finish("This draft expired."); return }
            let body = try JSONEncoder().encode(Submission(vendorAccountId: selected, order: draft.order))
            let status = try await client.submitSharedOrder(body)
            guard status == "ingested" || status == "replayed" else { throw SharedOrder.Failure.invalid }
            clear(status == "replayed" ? "Already captured." : "Captured. Reconciliation is pending.")
        } catch {
            errorText =
                "Submission unconfirmed. Check the account and order before retrying. The draft is still on this device."
        }
    }
}
