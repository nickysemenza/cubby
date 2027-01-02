#if os(iOS)
    import CubbyDesignSystem
    import CubbyKit
    import SwiftUI

    struct InventoryShelfTile<Action: View>: View {
        @ScaledMetric(relativeTo: .body) private var rowPhotoSize: CGFloat = 48
        let item: InventoryShelfItem
        let layout: InventoryShelfLayout
        let fields: [String]
        let showGarmentFields: Bool
        let showExtraOwner: Bool
        let selectedTag: String?
        let open: () -> Void
        let filterMaker: (InventoryShelfMaker) -> Void
        let editColor: () -> Void
        let editSize: () -> Void
        @ViewBuilder let action: () -> Action

        var body: some View {
            VStack(alignment: .leading, spacing: 0) {
                Button(action: open) {
                    if layout == .grid {
                        VStack(alignment: .leading, spacing: 0) {
                            InventoryShelfPhoto(item: item)
                            recognition
                                .padding(CubbyTokens.Space.sm)
                        }
                    } else {
                        HStack(alignment: .center, spacing: CubbyTokens.Space.md) {
                            InventoryShelfPhoto(item: item)
                                .frame(width: rowPhotoSize, height: rowPhotoSize)
                                .clipShape(.rect(cornerRadius: CubbyTokens.Radius.control))
                            recognition
                            Image(.chevronRight)
                                .font(.caption)
                                .foregroundStyle(CubbyTokens.foregroundSecondary)
                                .accessibilityHidden(true)
                        }
                        .padding(CubbyTokens.Space.sm)
                    }
                }
                .buttonStyle(.plain)
                .accessibilityElement(children: .combine)

                if showsMaker || showsColor || showsSize {
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: CubbyTokens.Space.xs) {
                            makerPill.fixedSize(horizontal: true, vertical: false)
                            colorPill.fixedSize(horizontal: true, vertical: false)
                            sizePill.fixedSize(horizontal: true, vertical: false)
                        }
                        VStack(alignment: .leading, spacing: 0) {
                            makerPill
                            ViewThatFits(in: .horizontal) {
                                HStack(spacing: CubbyTokens.Space.xs) {
                                    colorPill.fixedSize(horizontal: true, vertical: false)
                                    sizePill.fixedSize(horizontal: true, vertical: false)
                                }
                                VStack(alignment: .leading, spacing: 0) {
                                    colorPill
                                    sizePill
                                }
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, CubbyTokens.Space.sm)
                }
                action()
                    .padding(.horizontal, CubbyTokens.Space.sm)
            }
            .background(CubbyTokens.surface)
            .clipShape(.rect(cornerRadius: CubbyTokens.Radius.sheet))
            .overlay {
                RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet)
                    .strokeBorder(CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth)
                    .allowsHitTesting(false)
            }
            .accessibilityElement(children: .contain)
        }

        private var recognition: some View {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                if hasPrice {
                    ViewThatFits(in: .horizontal) {
                        HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                            titleText
                                .fixedSize(horizontal: false, vertical: true)
                            Spacer(minLength: CubbyTokens.Space.xs)
                            priceBadge
                        }
                        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                            titleText
                            priceBadge
                        }
                    }
                } else {
                    titleText
                }
                if !details.isEmpty {
                    Text(details)
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.foregroundSecondary)
                        .lineLimit(layout == .grid ? 3 : nil)
                }
                if let tagSummary {
                    Label(tagSummary, icon: .tags)
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.foregroundSecondary)
                        .lineLimit(layout == .grid ? 2 : nil)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(.rect)
        }

        private var titleText: some View {
            Text(item.title)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(CubbyTokens.foreground)
                .lineLimit(layout == .grid ? 2 : nil)
        }

        private var hasPrice: Bool {
            fields.contains("valuation") && (item.valuation != nil || item.productPrice != nil)
        }

        @ViewBuilder
        private var priceBadge: some View {
            if fields.contains("valuation") {
                if let valuation = item.valuation {
                    Text(ValueFormat.currency(valuation))
                        .font(.caption.monospaced().weight(.semibold))
                        .foregroundStyle(CubbyTokens.foreground)
                        .fixedSize(horizontal: true, vertical: false)
                } else if let productPrice = item.productPrice {
                    Text("List \(ValueFormat.currency(productPrice))")
                        .font(.caption2.monospaced())
                        .foregroundStyle(CubbyTokens.foregroundSecondary)
                        .fixedSize(horizontal: true, vertical: false)
                        .accessibilityLabel("List price \(ValueFormat.currency(productPrice))")
                }
            }
        }

        private var showsMaker: Bool { fields.contains("maker") && item.maker != nil }

        private var canEditColor: Bool { item.isApparel && item.canEdit && item.owner != nil }

        private var showsColor: Bool {
            fields.contains("color") && (canEditColor || item.color.displayName != nil)
        }

        private var cleanSize: String? {
            guard let raw = item.size?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty
            else { return nil }
            return raw
        }

        private var canEditSize: Bool { item.isApparel && item.canEdit && item.owner != nil }

        private var showsSize: Bool {
            fields.contains("size") && (canEditSize || cleanSize != nil)
        }

        @ViewBuilder
        private var makerPill: some View {
            if showsMaker, let maker = item.maker {
                Button {
                    filterMaker(maker)
                } label: {
                    InventoryShelfPill(title: maker.name, selected: true, maxLines: 2)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Filter by maker \(maker.name)")
            }
        }

        @ViewBuilder
        private var colorPill: some View {
            if showsColor {
                if canEditColor {
                    Button(action: editColor) {
                        InventoryShelfPill(
                            title: item.color.displayName ?? "Color",
                            swatch: ColorSwatch(item.color, size: .small),
                            icon: .edit,
                            maxLines: 2
                        )
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Edit color for \(item.title)")
                    .accessibilityValue(item.color.displayName ?? "Unknown")
                } else if let name = item.color.displayName {
                    InventoryShelfPill(
                        title: name, swatch: ColorSwatch(item.color, size: .small), maxLines: 2)
                }
            }
        }

        @ViewBuilder
        private var sizePill: some View {
            if showsSize {
                if canEditSize {
                    Button(action: editSize) {
                        InventoryShelfPill(
                            title: cleanSize ?? "Size",
                            icon: .edit,
                            monospaced: cleanSize != nil,
                            maxLines: 2
                        )
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Edit size for \(item.title)")
                    .accessibilityValue(cleanSize ?? "Unknown")
                } else if let size = cleanSize {
                    InventoryShelfPill(title: size, monospaced: true, maxLines: 2)
                }
            }
        }

        private var details: String {
            var values = fields.compactMap { field -> String? in
                switch field {
                case "category": item.category?.name
                case "location": item.location.name
                case "quantity":
                    selectedTag == nil && !(item.quantity == 1 && item.unit == "each")
                        ? inventoryShelfQuantity(item.quantity, unit: item.unit)
                        : nil
                case "artists": item.artists.joined(separator: ", ")
                case "productTags": item.productTags.joined(separator: ", ")
                case "owner": ownerLabel
                default: nil
                }
            }
            if showGarmentFields, !showsSize, let size = cleanSize {
                values.insert(size, at: 0)
            }
            if showExtraOwner, !fields.contains("owner"), let ownerLabel {
                values.append(ownerLabel)
            }
            return values.filter { !$0.isEmpty }.joined(separator: " · ")
        }

        private var ownerLabel: String? { item.owner?.name ?? (item.canEdit ? "Shared" : nil) }

        private var tagSummary: String? {
            if let selectedTag {
                let matching = inventoryShelfTaggedQuantity(in: item.care.groups, tag: selectedTag)
                return "\(inventoryShelfQuantity(matching, unit: item.unit)) · \(selectedTag)"
            }
            let tags = Set(item.care.groups.flatMap(\.tags))
                .sorted { $0.localizedStandardCompare($1) == .orderedAscending }
            return tags.isEmpty ? nil : tags.joined(separator: " · ")
        }
    }

    struct InventoryShelfPhoto: View {
        let item: InventoryShelfItem

        var body: some View {
            GeometryReader { geometry in
                MediaCover(
                    url: item.cover.flatMap { URL(string: $0.url) },
                    size: min(geometry.size.width, geometry.size.height),
                    width: geometry.size.width,
                    height: geometry.size.height,
                    symbol: item.isApparel ? .apparel : .product,
                    contentMode: .fit
                )
            }
            .aspectRatio(1, contentMode: .fit)
        }
    }

    struct InventoryShelfPill: View {
        let title: String
        var selected = false
        var swatch: ColorSwatch?
        var icon: CubbyIcon?
        var monospaced = false
        var maxLines = 1

        var body: some View {
            HStack(spacing: CubbyTokens.Space.xs) {
                swatch
                Text(title)
                    .lineLimit(maxLines)
                    .fixedSize(horizontal: false, vertical: true)
                if let icon {
                    Image(icon)
                        .font(.caption2.weight(.semibold))
                        .fixedSize()
                        .accessibilityHidden(true)
                }
            }
            .font(
                monospaced
                    ? .caption.monospaced().weight(.medium)
                    : .caption.weight(.medium)
            )
            .foregroundStyle(selected ? CubbyTokens.interaction : CubbyTokens.foreground)
            .padding(.horizontal, CubbyTokens.Space.sm)
            .padding(.vertical, CubbyTokens.Space.xs)
            .background(selected ? CubbyTokens.linkSurface : CubbyTokens.well, in: .capsule)
            .frame(minWidth: CubbyTokens.touchTarget, minHeight: CubbyTokens.touchTarget)
            .contentShape(.rect)
        }
    }

    nonisolated func inventoryShelfQuantity(_ quantity: Double, unit: String) -> String {
        if unit == "each" { return inventoryShelfPieceCount(quantity) }
        return "\(quantity.formatted(.number.precision(.fractionLength(0...6)))) \(unit)"
    }

    nonisolated func inventoryShelfPieceCount(_ quantity: Double) -> String {
        let amount = quantity.formatted(.number.precision(.fractionLength(0...2)))
        return quantity == 1 ? "\(amount) piece" : "\(amount) pieces"
    }
#endif
