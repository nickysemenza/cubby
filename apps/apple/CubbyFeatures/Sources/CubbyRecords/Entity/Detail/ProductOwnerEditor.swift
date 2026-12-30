import CubbyAPI
import CubbyAPISupport
import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordWorkflows
import SwiftUI

/// Review the destination before a choice can affect spending.
struct ProductOwnerEditor: View {
    let productID: ProductCode
    @Environment(AppModel.self) private var appModel
    @State private var plan: ProductOwnerPlanOut?
    @State private var person: EntityPick?
    @State private var picking = false
    @State private var reviewing = false
    @State private var selected: Set<InventoryEntryCode> = []
    @State private var busy = false
    @State private var receipt: ProductOwnerUndo?
    @State private var message: String?

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Button("Set owner") {
                Task { await loadPlan() }
            }
            .sheet(isPresented: $picking, onDismiss: { reviewing = person != nil }) {
                EntityPickerSheet(target: .ledgerParty, scope: .individualOwners) { person = $0.first }
            }
            .sheet(isPresented: $reviewing) {
                if let plan, let person {
                    NavigationStack {
                        Form {
                            Section {
                                Text(reviewMessage(plan))
                                if let line = plan.purchaseLine, line.beneficiary == nil {
                                    Button("Count purchase toward \(person.title)") {
                                        reviewing = false
                                        Task { await save(plan, person, to: .purchaseLine) }
                                    }
                                }
                            }
                            if !plan.entries.isEmpty {
                                Section("Stock only · \(selected.count) of \(plan.entries.count)") {
                                    ForEach(plan.entries, id: \.id) { entry in
                                        Toggle(
                                            isOn: Binding(
                                                get: { selected.contains(entry.id) },
                                                set: { include in
                                                    if include {
                                                        selected.insert(entry.id)
                                                    } else {
                                                        selected.remove(entry.id)
                                                    }
                                                }
                                            )
                                        ) {
                                            Text(
                                                "\(entry.amount.value.formatted()) \(entry.amount.unit) in \(entry.locationName)"
                                            )
                                            Text(entry.owner?.name ?? "Household")
                                        }
                                    }
                                    Button("Set selected stock to \(person.title)") {
                                        reviewing = false
                                        Task { await save(plan, person, to: .stock) }
                                    }.disabled(selected.isEmpty)
                                }
                            }
                        }
                        .formStyle(.grouped)
                        .navigationTitle("Set owner")
                        .toolbar {
                            ToolbarItem(placement: .cancellationAction) {
                                Button("Cancel") { reviewing = false }
                            }
                        }
                    }
                }
            }
            if let message {
                Text(message).font(.caption).fixedSize(horizontal: false, vertical: true)
            }
            if let receipt {
                Button("Undo") { Task { await undo(receipt) } }
            }
        }
        .buttonStyle(.borderless)
        .disabled(busy)
    }

    private func reviewMessage(_ plan: ProductOwnerPlanOut) -> String {
        if let line = plan.purchaseLine {
            if let beneficiary = line.beneficiary {
                return "The purchase still counts toward \(beneficiary.name)."
            }
            let amount = line.cost.map { " (\(ValueFormat.currency($0)))" } ?? ""
            return
                "\(line.name)\(amount) determines spending and inherited ownership. Stock alone leaves spending unchanged."
        }
        return plan.purchaseLineReason ?? "Past spending stays the same."
    }

    private func loadPlan() async {
        busy = true
        defer { busy = false }
        do {
            let current = try await appModel.client.productOwnerPlan(.init(productId: productID))
            guard
                !current.entries.isEmpty
                    || (current.purchaseLine != nil && current.purchaseLine?.beneficiary == nil)
            else {
                message = current.purchaseLineReason ?? "Review the owner on the purchase line."
                return
            }
            selected = Set(current.entries.map(\.id))
            plan = current
            person = nil
            picking = true
        } catch {
            message = error.userMessage
        }
    }

    private func save(
        _ plan: ProductOwnerPlanOut, _ person: EntityPick, to target: SetProductOwnerInputWriteTo
    ) async {
        busy = true
        defer { busy = false }
        do {
            let result = try await appModel.client.setProductOwner(
                .init(
                    productId: productID, ownerId: person.id, writeTo: target,
                    entryIds: target == .stock
                        ? plan.entries.map(\.id).filter { selected.contains($0) } : nil,
                    fingerprint: plan.fingerprint))
            receipt = result.undo
            message = result.message
            appModel.recordEntityMutation(keys: [.product, .inventory, .purchase, .expense])
        } catch {
            message = error.userMessage
        }
    }

    private func undo(_ prior: ProductOwnerUndo) async {
        busy = true
        defer { busy = false }
        do {
            let result = try await appModel.client.undoProductOwner(prior)
            message = result.message
            receipt = nil
            appModel.recordEntityMutation(keys: [.product, .inventory, .purchase, .expense])
        } catch {
            message = error.userMessage
        }
    }
}
