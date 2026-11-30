import SwiftUI

/// A cover and a wrapping name. The subtitle and anything trailing (a checkmark, a chevron, a
/// count) stay with the caller.
struct CoverIdentityRow<Subtitle: View, Trailing: View>: View {
    let title: String
    var titleFont: Font = .fieldGuideBody
    var titleColor: Color = FieldGuideTokens.graphite
    /// `nil` lets the name grow at every text size. A number caps it until accessibility sizes.
    var titleLineLimit: Int? = 2
    var imageURL: URL?
    var symbol: String
    var thumbnailSize: CGFloat = 40
    var minHeight: CGFloat = FieldGuideTokens.touchTarget
    private let subtitle: Subtitle
    private let trailing: Trailing
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    init(
        title: String,
        titleFont: Font = .fieldGuideBody,
        titleColor: Color = FieldGuideTokens.graphite,
        titleLineLimit: Int? = 2,
        imageURL: URL?,
        symbol: String,
        thumbnailSize: CGFloat = 40,
        minHeight: CGFloat = FieldGuideTokens.touchTarget,
        @ViewBuilder subtitle: () -> Subtitle,
        @ViewBuilder trailing: () -> Trailing
    ) {
        self.title = title
        self.titleFont = titleFont
        self.titleColor = titleColor
        self.titleLineLimit = titleLineLimit
        self.imageURL = imageURL
        self.symbol = symbol
        self.thumbnailSize = thumbnailSize
        self.minHeight = minHeight
        self.subtitle = subtitle()
        self.trailing = trailing()
    }

    var body: some View {
        HStack(spacing: FieldGuideTokens.Space.md) {
            Thumb(url: imageURL, size: thumbnailSize, symbol: symbol)
            VStack(alignment: .leading, spacing: 1) {
                Text(title)
                    .font(titleFont)
                    .foregroundStyle(titleColor)
                    .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : titleLineLimit)
                    .fixedSize(horizontal: false, vertical: true)
                subtitle
            }
            .layoutPriority(1)
            Spacer(minLength: FieldGuideTokens.Space.sm)
            trailing
        }
        .frame(minHeight: minHeight)
        .contentShape(Rectangle())
    }

}

extension CoverIdentityRow where Subtitle == EmptyView, Trailing == EmptyView {
    init(
        title: String,
        titleFont: Font = .fieldGuideBody,
        titleColor: Color = FieldGuideTokens.graphite,
        titleLineLimit: Int? = 2,
        imageURL: URL?,
        symbol: String,
        thumbnailSize: CGFloat = 40,
        minHeight: CGFloat = FieldGuideTokens.touchTarget
    ) {
        self.init(
            title: title, titleFont: titleFont, titleColor: titleColor, titleLineLimit: titleLineLimit,
            imageURL: imageURL, symbol: symbol, thumbnailSize: thumbnailSize,
            minHeight: minHeight
        ) {
            EmptyView()
        } trailing: {
            EmptyView()
        }
    }
}

#Preview("Cover identity") {
    List {
        CoverIdentityRow(
            title: "1/4\" hex bits", imageURL: nil, symbol: "mappin"
        ) {
            Text("PACKOUT stack")
                .font(.fieldGuideLabel)
                .foregroundStyle(FieldGuideTokens.graphiteSecondary)
        } trailing: {
            Image(systemName: "checkmark")
                .font(.caption.weight(.semibold))
                .foregroundStyle(FieldGuideTokens.interaction)
        }
    }
    .listStyle(.plain)
}
