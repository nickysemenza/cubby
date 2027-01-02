import CubbyAPISupport
import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// "Receive into Inventory" for one Expense line that names a Product. The presenter owns the
/// model, so each presentation starts from fresh stock (see apps/apple/AGENTS.md on sheet state).
package struct ReceiveExpenseButton: View {
    let expenseID: String
    let productID: String
    @Environment(AppModel.self) private var appModel
    @State private var receiving: ReceivingModel?

    package init(expenseID: String, productID: String) {
        self.expenseID = expenseID
        self.productID = productID
    }

    package var body: some View {
        Button {
            receiving = ReceivingModel(
                expenseID: expenseID, productID: ProductCode(productID), service: appModel.client)
        } label: {
            Label("Receive into Inventory", icon: .inbox)
        }
        .accessibilityIdentifier("receive.open.\(expenseID)")
        .sheet(item: $receiving) { model in
            ReceiveExpenseSheet(model: model)
        }
    }
}

/// `purchase.receiving`: every Product line opens the same per-line sheet. Importing a purchase
/// never counts stock; a line is received only for units that actually arrived.
package struct PurchaseReceivingSlot: View {
    let purchaseID: String
    @Environment(AppModel.self) private var appModel
    @State private var lines: [EntityRow]?
    @State private var error: String?

    private var productLines: [EntityRow] {
        (lines ?? []).filter { $0.raw.recordValue("productId")?.stringValue != nil }
    }

    package init(purchaseID: String) {
        self.purchaseID = purchaseID
    }

    package var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            if let error {
                InlineLoadFailure(message: error) { await load() }
            } else if lines == nil {
                LoadingIndicator(label: "Loading lines")
            } else if productLines.isEmpty {
                Text("No line on this purchase names a Product to receive.").foregroundStyle(.secondary)
            } else {
                Text(
                    "Importing a purchase never counts stock. Receive a line only for units that actually arrived."
                )
                .font(.caption).foregroundStyle(.secondary)
                ForEach(productLines) { line in
                    HStack {
                        VStack(alignment: .leading) {
                            Text(line.title).font(.subheadline)
                            if let name = line.raw["productName"]?.stringValue {
                                Text(name).font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        Spacer()
                        if let productID = line.raw.recordValue("productId")?.stringValue {
                            ReceiveExpenseButton(expenseID: line.id, productID: productID)
                                .labelStyle(.titleOnly)
                                .buttonStyle(.borderless)
                        }
                    }
                }
            }
        }
        .task(id: purchaseID) { await load() }
    }

    private func load() async {
        do {
            let client = appModel.client
            let descriptor = EntityCatalog[.expense]
            let filters = EntityFilterState([
                EntityKey.expense.filterParameter("purchaseIdFilter"): [purchaseID]
            ])
            let rows = try await ListPage<EntityRow>.collectAll(pageSize: 100) { page, size in
                try Task.checkCancellation()
                return try await client.list(descriptor, page: page, pageSize: size, filters: filters)
            }
            try Task.checkCancellation()
            var seen = Set<String>()
            lines = rows.filter { seen.insert($0.id).inserted }
            error = nil
        } catch {
            guard !Task.isCancelled, !error.isCancellation else { return }
            self.error = error.userMessage
            Diagnostics.report(error, context: "receive.lines")
        }
    }
}

struct ReceiveExpenseSheet: View {
    @Bindable var model: ReceivingModel
    @Environment(AppModel.self) private var appModel
    @Environment(\.dismiss) private var dismiss
    @State private var draftDismissal = DraftDismissalState()
    @State private var isReceiving = false

    private var isDirty: Bool {
        model.decision == .additionalUnits
            && (model.locationID != nil
                || !model.quantityText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
    }

    var body: some View {
        NavigationStack {
            Group {
                switch model.phase {
                case .loading:
                    LoadingIndicator(label: "Checking existing stock")
                case .failed(let message):
                    LoadFailureView(title: "stock", message: message) { await model.load() }
                case .loaded:
                    form
                }
            }
            // A short title so the product name, which leads the form, never truncates it.
            .navigationTitle("Receive Stock")
            #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") {
                        draftDismissal.request(isDirty: isDirty, isSaving: isReceiving, dismiss: dismiss)
                    }
                    .keyboardShortcut(.cancelAction)
                    .disabled(isReceiving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    if isReceiving {
                        LoadingIndicator.spinner(label: "Receiving stock")
                    } else {
                        Button("Receive") { Task { await receive() } }
                            .disabled(!model.canReceive)
                            .accessibilityIdentifier("receive.confirm")
                    }
                }
            }
            .draftDismissal(
                $draftDismissal, isDirty: isDirty, isSaving: isReceiving, confirmInteractiveDismissal: true
            ) { dismiss() }
            .task { await model.load() }
        }
        .nativeSheet(.editor)
    }

    private func receive() async {
        guard model.canReceive, !isReceiving else { return }
        isReceiving = true
        defer { isReceiving = false }
        let session = appModel.sessionGeneration
        await model.receive()
        guard model.didReceive, session == appModel.sessionGeneration else { return }
        appModel.recordEntityMutation(keys: [.expense, .product, .inventory, .location])
        dismiss()
    }

    /// Reading order: the product and its current stock, the arrival decision, then the place and
    /// amount with the write it will make. Possible duplicate records follow, warnings visible.
    private var form: some View {
        Form {
            if let snapshot = model.snapshot {
                arrivalSection(snapshot)
            }
            if model.decision == .additionalUnits {
                destinationSection
            }
            if let refusal = model.refusal {
                Section {
                    ActionFailureNotice(title: "Couldn’t receive stock", message: refusal)
                        .accessibilityIdentifier("receive.refusal")
                }
            }
        }
        .formStyle(.grouped)
    }

    @ViewBuilder
    private func arrivalSection(_ snapshot: ReceivingSnapshot) -> some View {
        Section {
            LabeledContent(snapshot.productName) {
                Text(
                    snapshot.stock.isEmpty
                        ? "Not stocked"
                        : "\(ValueFormat.count(model.ownUnits, maxFractionDigits: 3)) on hand"
                )
            }
            ForEach(snapshot.stock) { stock in
                LabeledContent(
                    stock.locationName, value: ValueFormat.amount(unit: stock.unit, value: stock.value)
                )
                .foregroundStyle(.secondary)
            }
            if model.decision == .nothingNew {
                Button("No additional units") { dismiss() }
                    .accessibilityIdentifier("receive.nothing")
                Button("Additional units arrived") { model.chooseAdditionalUnits() }
                    .accessibilityIdentifier("receive.additional")
            }
        } header: {
            Text("What arrived?")
        } footer: {
            if model.alreadyCounted {
                Text(
                    "Importing this purchase did not change stock. Receive only units that actually arrived.")
            }
        }
    }

    private var destinationSection: some View {
        Section {
            Picker("Location", selection: $model.locationID) {
                Text("Choose a location").tag(Optional<LocationCode>.none)
                ForEach(model.locations) { location in
                    Text(location.path.map { "\(location.name) · \($0)" } ?? location.name)
                        .tag(Optional(location.id))
                }
            }
            .accessibilityIdentifier("receive.location")
            switch model.plan {
            case .move:
                EmptyView()
            case .add(_, let unit):
                quantityRow(unit: unit, editableUnit: false)
            case .create:
                quantityRow(unit: model.unit, editableUnit: true)
            }
        } header: {
            Text("Additional units")
        } footer: {
            Text(consequence).accessibilityIdentifier("receive.consequence")
        }
    }

    /// The write Receive will make, worded from the model's plan; the server still validates it.
    private var consequence: String {
        let place = model.locations.first { $0.id == model.locationID }?.name
        switch model.plan {
        case .move(_, let from):
            guard let place else {
                return "This one-of-a-kind item is already stocked, so receiving moves it. Choose where."
            }
            return from == model.locationID
                ? "This item is already at \(place). Choose a different location to move it."
                : "Moves this one-of-a-kind item to \(place)."
        case .add(_, let unit):
            guard let place else { return "Choose a location." }
            guard let quantity = model.quantity else { return "Enter how many arrived to add to \(place)." }
            return "Adds \(ValueFormat.amount(unit: unit, value: quantity)) to the stock already at \(place)."
        case .create:
            guard let place else { return "Choose a location." }
            guard let quantity = model.quantity else { return "Enter how many arrived." }
            return "Stocks \(ValueFormat.amount(unit: model.unit, value: quantity)) at \(place)."
        }
    }

    @ViewBuilder
    private func quantityRow(unit: String, editableUnit: Bool) -> some View {
        LabeledContent("Quantity") {
            HStack(spacing: CubbyTokens.Space.sm) {
                TextField("Quantity", text: $model.quantityText, prompt: Text("Required"))
                    .multilineTextAlignment(.trailing)
                    .labelsHidden()
                    #if os(iOS)
                        .keyboardType(.decimalPad)
                    #endif
                    .accessibilityIdentifier("receive.quantity")
                if !editableUnit {
                    Text(unit).foregroundStyle(.secondary)
                }
            }
        }
        if editableUnit {
            LabeledContent("Unit") {
                TextField("Unit", text: $model.unit, prompt: Text("unit"))
                    .multilineTextAlignment(.trailing)
                    .labelsHidden()
                    .autocorrectionDisabled()
                    #if os(iOS)
                        .textInputAutocapitalization(.never)
                    #endif
                    .frame(minWidth: 72, idealWidth: 96)
                    .accessibilityIdentifier("receive.unit")
            }
        }
    }
}
