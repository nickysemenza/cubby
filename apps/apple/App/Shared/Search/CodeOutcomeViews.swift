import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// Several existing products carry the same scanned code (two pack sizes of one barcode, say).
/// Each candidate draws the shared record row, so its placement, maker and rail facts tell the
/// look-alikes apart; the code stays visible as secondary technical context.
/// Shared by `SearchView`'s inline code panel and `ScanLookupSheet`.
struct ProductMatchesPanel: View {
    let rows: [EntityRow]
    /// The GTIN-14 the code is stored as.
    let code: String
    let onSelect: (EntityRow) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text("\(rows.count) products carry this code").cubbyEyebrow()
                Text(code).font(.cubbyCode).foregroundStyle(.secondary).textSelection(.enabled)
            }
            ProductMatchRows(rows: rows, onSelect: onSelect)
        }
    }
}

/// The candidate products as one card of tappable record rows.
struct ProductMatchRows: View {
    let rows: [EntityRow]
    let onSelect: (EntityRow) -> Void

    var body: some View {
        SheetCard(padding: 0, spacing: 0) {
            ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                if index > 0 {
                    SheetCardDivider(inset: CubbyTokens.Space.md + RecordRowMetrics.thumbnail)
                }
                Button {
                    onSelect(row)
                } label: {
                    EntityRowView(key: .product, row: row)
                        .padding(.horizontal, CubbyTokens.Space.md)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("code.match.\(row.id)")
            }
        }
    }
}

/// A well-formed barcode or ISBN no product carries yet. Two different outcomes, each said in
/// words: create a Product with this code now (seeded from the upstream catalog answer when there
/// is one), or open Capture with the code filled in so it is added at a chosen location. The
/// choices stack, so long labels and accessibility sizes never squeeze them side by side.
struct UnknownCodePanel: View {
    /// The GTIN-14 the code is stored as.
    let code: String
    let catalog: UpcLookupOutputValue?
    var creating = false
    let onCreate: () -> Void
    let onStock: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text("No product carries this code").cubbyEyebrow()
                Text(code).font(.cubbyCode).foregroundStyle(.secondary).textSelection(.enabled)
            }
            SheetCard {
                if let catalog {
                    CompactEntityRow(
                        title: catalog.name, imageURL: catalog.imageURL, symbol: .item
                    ) {
                        Text(
                            [catalog.manufacturerOrBrand, "From the barcode catalog"].compactMap { $0 }
                                .joined(separator: " · "))
                    } rail: {
                        EmptyView()
                    } supplement: {
                        EmptyView()
                    }
                    .accessibilityElement(children: .combine)
                } else {
                    Text("The barcode catalog doesn't recognize this code either.")
                        .font(.cubbyBody)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
                choice(
                    "Create product",
                    detail: catalog == nil
                        ? "Adds a new product with this code."
                        : "Adds a new product with this code, named from the catalog.",
                    prominent: true, action: onCreate
                )
                .accessibilityIdentifier("code.unknown.create")
                choice(
                    "Stock at a location",
                    detail: "Opens Capture with this code filled in, to add where it is.",
                    prominent: false, action: onStock
                )
                .accessibilityIdentifier("code.unknown.stock")
                if creating {
                    LoadingIndicator(label: "Creating product").controlSize(.small)
                }
            }
        }
    }

    private func choice(_ title: String, detail: String, prominent: Bool, action: @escaping () -> Void)
        -> some View
    {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            if prominent {
                Button(title, action: action)
                    .buttonStyle(.borderedProminent)
                    .tint(CubbyTokens.interaction)
            } else {
                Button(title, action: action)
                    .buttonStyle(.bordered)
            }
            Text(detail)
                .font(.caption)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .disabled(creating)
    }
}
