import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

package extension TableColumn {
    func width(_ width: EntityTableColumnWidth) -> TableColumn {
        self.width(min: width.min, ideal: width.ideal, max: width.max)
    }
}

/// Mac table rows are dense 34-point figure rows: a 24-point monogram or thumbnail, the title over
/// its mono shortcode and subline, and data-ink cells (bars, pills, two-line values). The system
/// cell adds 4 points above and below its content, so a 26-point content floor lands every row at
/// 34 points. The floor is a minimum, never a clip: larger text sizes grow the row.
enum EntityTableLayout {
    static let rowHeight: CGFloat = 34
    static let cellContentHeight: CGFloat = 26
    static let thumbnailSize: CGFloat = 24
}

extension View {
    /// One Mac table cell: up to two lines, leading, in the 34-point row. The content height is a
    /// floor rather than a cap, so larger Dynamic Type grows the row instead of clipping it.
    func entityTableCell() -> some View {
        lineLimit(2)
            .frame(maxWidth: .infinity, minHeight: EntityTableLayout.cellContentHeight, alignment: .leading)
    }
}

/// The Mac table's title cell, a 2-line figure: the record image (else its emoji, else a
/// domain-hued monogram) at 24 points, then the title over the mono shortcode and the declared
/// `titleSubtitle` subline.
struct EntityTableTitleCell: View {
    let title: String
    let subtitle: String?
    let imageURL: URL?
    let symbol: CubbyIcon
    let emoji: String?
    var shortcode: String? = nil
    var domain: AppDomain? = nil
    var people: [PersonIdentity] = []
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        let lineLimit: Int? = dynamicTypeSize.isAccessibilitySize ? nil : 1
        HStack(spacing: CubbyTokens.Space.sm) {
            if !people.isEmpty, emoji?.isEmpty ?? true {
                PeopleMark(people: people, size: EntityTableLayout.thumbnailSize)
            } else if imageURL == nil, emoji?.isEmpty ?? true, let domain {
                MonogramTile(title: title, domain: domain, size: EntityTableLayout.thumbnailSize)
            } else {
                MediaCover(url: imageURL, size: EntityTableLayout.thumbnailSize, symbol: symbol, emoji: emoji)
            }
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text(title)
                    .font(.body.weight(.medium))
                    .foregroundStyle(CubbyTokens.foreground)
                    .lineLimit(lineLimit)
                    .truncationMode(.tail)
                if shortcode != nil || subtitle != nil {
                    if dynamicTypeSize.isAccessibilitySize {
                        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                            if let shortcode {
                                Text(shortcode).font(.caption.monospaced())
                            }
                            if let subtitle {
                                Text(subtitle).font(.caption)
                            }
                        }
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                    } else {
                        HStack(spacing: CubbyTokens.Space.xs) {
                            if let shortcode {
                                Text(shortcode).font(.caption.monospaced())
                            }
                            if let subtitle {
                                Text(subtitle).font(.caption)
                            }
                        }
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .lineLimit(1)
                        .truncationMode(.tail)
                    }
                }
            }
            .layoutPriority(1)
        }
    }
}
