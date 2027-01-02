import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// `shipment.tracking`'s Receive call to action: once the Household Pulse says this box was
/// delivered and still holds stock-tracked Products with no Inventory entry, each line gets the
/// same per-line receive sheet as `purchase.receiving`. Delivery never counts stock on its own.
package struct ShipmentReceiveSlot: View {
    let shipmentID: String
    @Environment(AppModel.self) private var appModel
    @State private var loaded: (shipmentID: String, lines: [HouseholdPulseDataArrivingItemReceivableItem])?

    private var lines: [HouseholdPulseDataArrivingItemReceivableItem] {
        guard let loaded, loaded.shipmentID == shipmentID else { return [] }
        return loaded.lines
    }

    package init(shipmentID: String) {
        self.shipmentID = shipmentID
    }

    package var body: some View {
        Group {
            if !lines.isEmpty {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                    Label(SharedCopy.Receiving.deliveredNotPutAway, icon: .warning)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(CubbyTokens.warningInk)
                        .fixedSize(horizontal: false, vertical: true)
                    ForEach(lines, id: \.expenseShortcode) { line in
                        HStack {
                            VStack(alignment: .leading) {
                                Text(line.productName).font(.subheadline)
                                Text(line.expenseName).font(.caption).foregroundStyle(.secondary)
                            }
                            Spacer()
                            ReceiveExpenseButton(
                                expenseID: line.expenseShortcode, productID: line.productShortcode
                            )
                            .labelStyle(.titleOnly)
                            .buttonStyle(.borderless)
                        }
                    }
                }
                .noticeSurface(ink: CubbyTokens.warningInk, fill: CubbyTokens.warningSurface)
                .accessibilityElement(children: .contain)
            }
        }
        .task(id: shipmentID) { await load() }
    }

    private func load() async {
        // The Pulse is best-effort here: without it the tracking report still renders. Its arrivals
        // are everyone's, so any member can receive a box someone else ordered.
        guard !Task.isCancelled else { return }
        do {
            let pulse = try await appModel.client.householdPulse(.init())
            guard !Task.isCancelled else { return }
            let arrival = pulse.data?.arriving.first { $0.shipmentShortcode == shipmentID }
            loaded = (shipmentID, arrival?.convergence.delivered == true ? arrival?.receivable ?? [] : [])
        } catch {
            if !Task.isCancelled, !error.isCancellation {
                Diagnostics.report(error, context: "shipment.receive.pulse")
            }
            guard !Task.isCancelled else { return }
            loaded = (shipmentID, [])
        }
    }
}
