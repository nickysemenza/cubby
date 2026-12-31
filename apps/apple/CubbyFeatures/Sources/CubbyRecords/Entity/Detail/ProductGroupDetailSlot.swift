import CubbyAPI
import CubbyAPISupport
import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import CubbyRecordWorkflows
import SwiftUI

/// `product.product-group`: renders sibling sizes/versions on a Product detail page using the
/// server-computed title (`Sizes` / `Versions`), differing facts, individual stock/last paid
/// prices, and each member's comparable average unit price (never combined across members).
/// Hidden when `< 2` members.
package struct ProductGroupDetailSlot: View {
    package let productID: ProductCode
    package let productName: String
    package let brandID: String?
    package let inListSection: Bool
    package let preloadedGroup: ProductGroupOut?
    package let onOpenProduct: ((ProductCode) -> Void)?
    package let onLoadState: ((DetailPagePlanner.ReadLoad) -> Void)?

    @Environment(AppModel.self) private var appModel
    @Environment(\.detailRefreshToken) private var detailRefreshToken
    @State private var load = RetainedLoad<ProductGroupOut>(context: "Load product group")
    @State private var loadedKey: LoadKey?
    @State private var pickerRequest: ProductGroupPickerRequest?
    @State private var isMutating = false
    @State private var mutationError: String?

    private struct LoadKey: Hashable {
        let host: String
        let productID: String
        let refreshToken: Int
    }

    package init(
        row: EntityRow,
        inListSection: Bool = true,
        onLoadState: ((DetailPagePlanner.ReadLoad) -> Void)? = nil
    ) {
        self.productID = ProductCode(row.id)
        self.productName = row.title
        self.brandID = row.raw.recordValue("brandId")?.stringValue
        self.inListSection = inListSection
        self.preloadedGroup = nil
        self.onOpenProduct = nil
        self.onLoadState = onLoadState
    }

    package init(
        productID: ProductCode,
        productName: String,
        brandID: String?,
        preloadedGroup: ProductGroupOut,
        inListSection: Bool = false,
        onOpenProduct: ((ProductCode) -> Void)? = nil,
        onLoadState: ((DetailPagePlanner.ReadLoad) -> Void)? = nil
    ) {
        self.productID = productID
        self.productName = productName
        self.brandID = brandID
        self.inListSection = inListSection
        self.preloadedGroup = preloadedGroup
        self.onOpenProduct = onOpenProduct
        self.onLoadState = onLoadState
    }

    private var loadKey: LoadKey {
        LoadKey(host: appModel.host, productID: productID.rawValue, refreshToken: detailRefreshToken)
    }

    private var activeGroup: ProductGroupOut? {
        preloadedGroup ?? load.value
    }

    package var body: some View {
        slotBody
            .task(id: loadKey) {
                guard preloadedGroup == nil else { return }
                if loadedKey == loadKey, load.value != nil, load.failure == nil { return }
                let sameProduct =
                    loadedKey?.host == loadKey.host && loadedKey?.productID == loadKey.productID
                loadedKey = loadKey
                // A pull changes only the token, so the group stays up while it is read again.
                if sameProduct { await refresh() } else { await reload() }
            }
            .reloadsForEntityChanges(of: [.product, .price, .expense]) {
                if preloadedGroup == nil, loadedKey == loadKey { await refresh() }
            }
            .reloadsForImageChanges {
                preloadedGroup == nil && $0.pictures?.isEmpty != true
            } reload: {
                await refresh()
            }
            .sheet(item: $pickerRequest) { request in
                SameBrandProductPickerSheet(request: request) { _ in
                    Task { await refresh() }
                }
                .environment(appModel)
                .nativeSheet(.picker)
            }
    }

    @ViewBuilder
    private var slotBody: some View {
        if let group = activeGroup, group.members.count >= 2 {
            wrapInSectionIfNeeded {
                groupContent(group)
            }
        } else if let message = load.failure, preloadedGroup == nil {
            wrapInSectionIfNeeded {
                InlineLoadFailure(message: message) { await reload() }
            }
        } else {
            // Keep a zero-height mounted anchor so `.task(id:)` always runs on first mount
            // (and stays alive to observe `entityMutationRevision` after "Same item as...").
            Color.clear
                .frame(width: 0, height: 0)
                .listRowInsets(EdgeInsets())
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
                .environment(\.defaultMinListRowHeight, 0)
                .accessibilityHidden(true)
        }
    }

    @ViewBuilder
    private func wrapInSectionIfNeeded<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        if inListSection {
            Section {
                content()
                    .listRowInsets(EdgeInsets())
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
            }
        } else {
            content()
        }
    }

    private func groupContent(_ group: ProductGroupOut) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            HStack(alignment: .center, spacing: CubbyTokens.Space.sm) {
                Text(group.title.rawValue)
                    .font(.headline)
                    .foregroundStyle(CubbyTokens.foreground)
                    .accessibilityAddTraits(.isHeader)

                Text("\(group.members.count)")
                    .font(.caption.weight(.medium).monospacedDigit())
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .padding(.horizontal, CubbyTokens.Space.sm)
                    .padding(.vertical, CubbyTokens.Space.xs)
                    .background(
                        RoundedRectangle(cornerRadius: CubbyTokens.Radius.chip, style: .continuous)
                            .fill(CubbyTokens.well)
                    )

                Spacer(minLength: CubbyTokens.Space.xs)

                if let brandID, !brandID.isEmpty {
                    Button {
                        pickerRequest = ProductGroupPickerRequest(
                            productID: productID,
                            productName: productName,
                            brandID: brandID,
                            existingMemberIDs: Set(group.members.map(\.id.rawValue)),
                            mode: .addMember
                        )
                    } label: {
                        Label("Add a size", icon: .add)
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(CubbyTokens.interaction)
                            .frame(minHeight: CubbyTokens.touchTarget)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(isMutating)
                    .accessibilityIdentifier("productGroup.addSize")
                }
            }

            if let message = load.failure, preloadedGroup == nil {
                InlineLoadFailure(message: message) { await refresh() }
            }

            if let mutationError {
                ActionFailureNotice(title: "Couldn't update group", message: mutationError)
            }

            SheetCard(padding: 0, spacing: 0) {
                ForEach(Array(group.members.enumerated()), id: \.element.id) { index, member in
                    if index > 0 { Separator(inset: CubbyTokens.Space.md) }
                    memberRow(member, in: group)
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("productGroup.section")
    }

    private func memberRow(
        _ member: ProductGroupOutMembersItem,
        in group: ProductGroupOut
    ) -> some View {
        let isCurrent = member.id.rawValue == productID.rawValue

        return HStack(alignment: .top, spacing: CubbyTokens.Space.sm) {
            MediaCover(
                url: member.imageUrl.flatMap(URL.init(string:)),
                size: 40,
                symbol: .product,
                contentMode: .fit
            )
            .padding(.top, CubbyTokens.Space.xs)

            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                if isCurrent {
                    Text(member.name)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(CubbyTokens.foreground)
                        .fixedSize(horizontal: false, vertical: true)
                    Text("Current")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .padding(.horizontal, CubbyTokens.Space.sm)
                        .padding(.vertical, CubbyTokens.Space.xs)
                        .background(
                            RoundedRectangle(cornerRadius: CubbyTokens.Radius.chip, style: .continuous)
                                .fill(CubbyTokens.well)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: CubbyTokens.Radius.chip, style: .continuous)
                                .strokeBorder(CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth)
                        )
                } else {
                    Button {
                        openProduct(member.id)
                    } label: {
                        Text(member.name)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(CubbyTokens.interaction)
                            .multilineTextAlignment(.leading)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("productGroup.member.\(member.id.rawValue)")
                }

                differingFactChips(for: member, differingFacts: group.differingFacts)

                metadataLine(for: member)

                if let unitPrice = member.unitPrice {
                    Text(unitPrice.label)
                        .font(.caption2.weight(.semibold).monospacedDigit())
                        .foregroundStyle(CubbyTokens.interaction)
                        .padding(.horizontal, CubbyTokens.Space.sm)
                        .padding(.vertical, CubbyTokens.Space.xs)
                        .background(
                            RoundedRectangle(cornerRadius: CubbyTokens.Radius.chip, style: .continuous)
                                .fill(CubbyTokens.positiveSurface)
                        )
                        .accessibilityLabel("Unit price \(unitPrice.label)")
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            Menu {
                Button(
                    "Not the same item", systemImage: CubbyIcon.remove.systemName, role: .destructive
                ) {
                    Task { await removeMember(member, in: group) }
                }
            } label: {
                Image(.more)
                    .font(.subheadline)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .frame(width: CubbyTokens.touchTarget, height: CubbyTokens.touchTarget)
                    .contentShape(Rectangle())
            }
            .menuIndicator(.hidden)
            #if os(macOS)
                .menuStyle(.borderlessButton)
                .fixedSize()
            #endif
            .disabled(isMutating)
            .accessibilityLabel("Actions for \(member.name)")
            .accessibilityIdentifier("productGroup.member.actions.\(member.id.rawValue)")
        }
        .padding(.leading, CubbyTokens.Space.md)
        .padding(.trailing, CubbyTokens.Space.xs)
        .padding(.vertical, CubbyTokens.Space.sm + 2)
        .background(isCurrent ? CubbyTokens.well.opacity(0.45) : Color.clear)
    }

    private struct FactPill: Identifiable {
        let id: String
        let label: String
        let value: String
        let color: ProductColorFact?
    }

    @ViewBuilder
    private func differingFactChips(
        for member: ProductGroupOutMembersItem,
        differingFacts: [ProductGroupOutDifferingFactsItem]
    ) -> some View {
        let pills = differingFacts.compactMap { fact -> FactPill? in
            guard
                let val = member.facts[fact.key.rawValue]?.value.trimmingCharacters(
                    in: .whitespacesAndNewlines),
                !val.isEmpty
            else { return nil }
            return FactPill(
                id: fact.key.rawValue, label: fact.label, value: val,
                color: fact.key == .color ? member.color : nil)
        }
        if !pills.isEmpty {
            WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                ForEach(pills) { pill in
                    HStack(spacing: CubbyTokens.Space.xs) {
                        Text(pill.label)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                        if let color = pill.color { ColorSwatch(color, size: .small) }
                        Text(pill.value)
                            .foregroundStyle(CubbyTokens.foreground)
                    }
                    .font(.caption2.weight(.medium))
                    .padding(.horizontal, CubbyTokens.Space.sm)
                    .padding(.vertical, CubbyTokens.Space.xs)
                    .background(
                        RoundedRectangle(cornerRadius: CubbyTokens.Radius.chip, style: .continuous)
                            .fill(CubbyTokens.well)
                    )
                    .accessibilityElement(children: .combine)
                }
            }
        }
    }

    @ViewBuilder
    private func metadataLine(for member: ProductGroupOutMembersItem) -> some View {
        let hasPrice = member.lastPaid != nil
        let onHand = member.onHandUnitsLabel.valueIfPresent ?? nil
        if hasPrice || onHand != nil {
            HStack(spacing: CubbyTokens.Space.sm) {
                if let lastPaid = member.lastPaid {
                    let priceText = ValueFormat.currency(lastPaid.price)
                    let dateText = DatePresentation.absolute(of: lastPaid.date, compact: true)
                    HStack(spacing: CubbyTokens.Space.xs) {
                        Text("Last paid")
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                        Text(priceText)
                            .fontWeight(.semibold)
                            .foregroundStyle(CubbyTokens.foreground)
                        if let dateText {
                            Text("(\(dateText))")
                                .foregroundStyle(CubbyTokens.graphiteSecondary)
                        }
                    }
                }
                if let onHand {
                    HStack(spacing: CubbyTokens.Space.xs) {
                        Text("On hand")
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                        Text(onHand)
                            .fontWeight(.semibold)
                            .foregroundStyle(CubbyTokens.foreground)
                    }
                }
            }
            .font(.caption.monospacedDigit())
        }
    }

    private func openProduct(_ code: ProductCode) {
        if let onOpenProduct {
            onOpenProduct(code)
        } else {
            appModel.navigator.openRecord(RecordSelection(key: .product, id: code.rawValue))
        }
    }

    private func removeMember(
        _ member: ProductGroupOutMembersItem,
        in group: ProductGroupOut
    ) async {
        guard !isMutating else { return }
        let input: ProductGroupCorrectionInput
        if member.id.rawValue != productID.rawValue {
            input = ProductGroupCorrectionInput(
                id: member.id,
                correction: .notWith(.init(productId: productID))
            )
        } else if let peer = group.members.first(where: { $0.id.rawValue != productID.rawValue }) {
            input = ProductGroupCorrectionInput(
                id: productID,
                correction: .notWith(.init(productId: peer.id))
            )
        } else {
            return
        }

        isMutating = true
        mutationError = nil
        defer { isMutating = false }

        do {
            _ = try await appModel.client.correctProductGroup(input)
            appModel.recordEntityMutation(keys: [.product])
            await refresh()
        } catch {
            mutationError = error.userMessage
        }
    }

    private func reload() async {
        load.reset()
        await refresh()
    }

    private func refresh() async {
        let client = appModel.client
        let id = productID
        await load.refresh {
            try await client.productGroup(.init(id: id))
        }
        reportLoadState()
    }

    private func reportLoadState() {
        guard let onLoadState else { return }
        if let group = activeGroup {
            onLoadState(group.members.count >= 2 ? .ready(count: group.members.count) : .empty)
        } else if load.failure != nil {
            onLoadState(.error)
        } else {
            onLoadState(.pending)
        }
    }
}
