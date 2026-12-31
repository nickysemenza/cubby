import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// Mac `Table` column geometry for a field's declared `display.width` bucket, the same buckets
/// web sizes its table columns from. The title column takes `lg`; an undeclared or unknown bucket
/// takes `md`, as on web.
package struct EntityTableColumnWidth: Equatable {
    package let min: CGFloat
    package let ideal: CGFloat
    package let max: CGFloat

    package init(bucket: String?) {
        switch bucket {
        case "xs": (min, ideal, max) = (48, 64, 88)
        case "sm": (min, ideal, max) = (80, 104, 140)
        case "lg": (min, ideal, max) = (180, 240, 400)
        case "xl": (min, ideal, max) = (240, 320, 600)
        default: (min, ideal, max) = (120, 160, 240)
        }
    }

    package init(_ field: FieldDescriptor) {
        self.init(bucket: field.width)
    }

    package static let title = Self(bucket: "lg")
}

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

    var body: some View {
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
                if shortcode != nil || subtitle != nil {
                    HStack(spacing: CubbyTokens.Space.xs) {
                        if let shortcode {
                            Text(shortcode).font(.caption.monospaced())
                        }
                        if let subtitle {
                            Text(subtitle).font(.caption)
                        }
                    }
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
            }
            .layoutPriority(1)
        }
        .lineLimit(1)
        .truncationMode(.tail)
    }
}
