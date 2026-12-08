import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// Review of the items detected in one Location photo: a matched Product, or a proposed new one,
/// each approved individually into the Location's inventory.
struct LocationDetectionView: View {
    let model: LocationDetectionModel

    var body: some View {
        List {
            switch model.phase {
            case .detecting:
                // The indicator's own label is the one visible and spoken loading text.
                LoadingIndicator(label: "Reading the photo…").controlSize(.small)
            case .failed(let message):
                LoadFailureView(title: "Couldn't read the photo", message: message) {
                    await model.detect()
                }
            case .ready:
                Section {
                    if model.rows.isEmpty {
                        Text("No items found in this photo.").font(.cubbyBody)
                    }
                    ForEach(model.rows) { row in
                        DetectedItemRow(row: row) { Task { await model.approve(row.id) } }
                    }
                } header: {
                    Text("Found in \(model.locationTitle)")
                } footer: {
                    if !model.summary.isEmpty { Text(model.summary) }
                }
            }
        }
        .cubbyScreen()
        .navigationTitle("Items in photo")
        #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
        #endif
        .task {
            if model.phase == .detecting, model.rows.isEmpty { await model.detect() }
        }
    }
}

private struct DetectedItemRow: View {
    let row: LocationDetectionModel.Row
    let approve: () -> Void

    private var item: DetectedItem { row.item }
    private var title: String { item.matchedProduct?.name ?? item.name }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            HStack(alignment: .firstTextBaseline) {
                Text(title)
                    .font(.cubbyBody)
                    .foregroundStyle(CubbyTokens.foreground)
                Spacer(minLength: CubbyTokens.Space.sm)
                action
            }
            Text(detail)
                .font(.cubbyLabel)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
            if !item.evidence.isEmpty {
                Text(item.evidence)
                    .font(.cubbyLabel)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
            if case .failed(let message) = row.state {
                Text(message)
                    .font(.cubbyLabel)
                    .foregroundStyle(CubbyTokens.destructive)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private var detail: String {
        let match = item.matchedProduct == nil ? "New product" : "Existing product"
        let quantity = ValueFormat.amount(unit: item.unit, value: item.estimatedQuantity)
        return [match, quantity, "\(item.confidence.rawValue) confidence"].joined(separator: " · ")
    }

    @ViewBuilder
    private var action: some View {
        switch row.state {
        case .pending, .failed:
            Button(row.state == .pending ? "Add" : "Retry", action: approve)
                .buttonStyle(.bordered)
                .accessibilityLabel("Add \(title) to inventory")
        case .approving:
            LoadingIndicator(label: "Adding").controlSize(.small)
        case .approved(let created):
            Label(created ? "Added, new product" : "Added", systemImage: "checkmark.circle")
                .font(.cubbyLabel)
                .foregroundStyle(CubbyTokens.interaction)
        }
    }
}
