#if os(iOS)
    import CubbyDesignSystem
    import CubbyKit
    import SwiftUI

    struct WardrobeTile: View {
        let item: WardrobeItem
        let showsOwner: Bool
        let open: () -> Void
        let filterBrand: (WardrobeMaker) -> Void
        let editColor: () -> Void

        var body: some View {
            VStack(alignment: .leading, spacing: 0) {
                Button(action: open) {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        WardrobePhoto(item: item)
                        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                            Text(item.title)
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(CubbyTokens.foreground)
                                .lineLimit(2, reservesSpace: true)
                            if let detail {
                                Text(detail)
                                    .font(.caption)
                                    .foregroundStyle(CubbyTokens.foregroundSecondary)
                                    .lineLimit(1)
                            }
                        }
                        .padding(.horizontal, CubbyTokens.Space.sm)
                        .padding(.top, CubbyTokens.Space.sm)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(item.title)
                .accessibilityValue(detail ?? "")

                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 0) {
                        makerPill
                            .fixedSize(horizontal: true, vertical: false)
                        Spacer(minLength: item.maker == nil ? 0 : CubbyTokens.Space.xs)
                        colorPill
                            .fixedSize(horizontal: true, vertical: false)
                    }

                    VStack(alignment: .leading, spacing: 0) {
                        makerPill
                        colorPill
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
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

        @ViewBuilder
        private var makerPill: some View {
            if let maker = item.maker {
                Button {
                    filterBrand(maker)
                } label: {
                    WardrobePill(title: maker.name, selected: true, maxLines: 2)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Filter by maker \(maker.name)")
            }
        }

        @ViewBuilder
        private var colorPill: some View {
            if item.canEdit {
                Button(action: editColor) {
                    WardrobePill(
                        title: item.colorFamily?.rawValue ?? "Color",
                        swatchHex: item.colorSwatchHex,
                        icon: .edit,
                        maxLines: 2
                    )
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Edit color for \(item.title)")
                .accessibilityValue(item.colorFamily?.rawValue ?? "Unknown")
            } else if let color = item.colorFamily?.rawValue {
                WardrobePill(title: color, swatchHex: item.colorSwatchHex, maxLines: 2)
            }
        }

        private var detail: String? {
            let values: [String?] = [
                item.size,
                showsOwner ? (item.owner?.name ?? "No individual owner") : nil,
                item.quantity > 1 ? wardrobePieceCount(item.quantity) : nil,
                item.care.tailoringCount > 0 ? "Needs tailoring" : nil,
                item.care.discardCount > 0 ? "To discard" : nil,
            ]
            let text = values.compactMap { $0 }.joined(separator: " · ")
            return text.isEmpty ? nil : text
        }
    }

    struct WardrobePhoto: View {
        let item: WardrobeItem

        var body: some View {
            GeometryReader { geometry in
                Thumb(
                    url: item.cover.flatMap { URL(string: $0.url) },
                    size: min(geometry.size.width, geometry.size.height),
                    width: geometry.size.width,
                    height: geometry.size.height,
                    symbol: .apparel,
                    contentMode: .fit
                )
            }
            .aspectRatio(1, contentMode: .fit)
        }
    }

    struct WardrobePill: View {
        let title: String
        var selected = false
        var swatchHex: String?
        var icon: CubbyIcon?
        var maxLines = 1

        var body: some View {
            HStack(spacing: CubbyTokens.Space.xs) {
                if let swatchHex {
                    WardrobeSwatch(hex: swatchHex)
                }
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
            .font(.caption.weight(.medium))
            .foregroundStyle(selected ? CubbyTokens.interaction : CubbyTokens.foreground)
            .padding(.horizontal, CubbyTokens.Space.sm)
            .padding(.vertical, CubbyTokens.Space.xs)
            .background(selected ? CubbyTokens.linkSurface : CubbyTokens.well, in: .capsule)
            .frame(minWidth: CubbyTokens.touchTarget, minHeight: CubbyTokens.touchTarget)
            .contentShape(.rect)
        }
    }

    struct WardrobeSwatch: View {
        let hex: String

        var body: some View {
            if let rgb = UInt32(hex.dropFirst(), radix: 16) {
                Circle()
                    .fill(
                        Color(
                            red: Double((rgb >> 16) & 255) / 255,
                            green: Double((rgb >> 8) & 255) / 255,
                            blue: Double(rgb & 255) / 255
                        )
                    )
                    .overlay { Circle().strokeBorder(CubbyTokens.hairline) }
                    .frame(width: 9, height: 9)
                    .accessibilityHidden(true)
            }
        }
    }

    nonisolated func wardrobePieceCount(_ quantity: Double) -> String {
        let amount = quantity.formatted(.number.precision(.fractionLength(0...2)))
        return quantity == 1 ? "\(amount) piece" : "\(amount) pieces"
    }
#endif
