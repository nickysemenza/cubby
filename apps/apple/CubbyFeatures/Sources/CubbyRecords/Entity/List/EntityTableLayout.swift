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

/// Mac table rows are 2-line figure rows, about 38 points: a 28-point monogram or thumbnail, the
/// title over its mono shortcode and subline, and data-ink cells (bars, pills, two-line values).
/// The system cell adds 4 points above and below its content, so a 30-point content frame lands
/// every row at 38 points.
enum EntityTableLayout {
    static let rowHeight: CGFloat = 38
    static let cellContentHeight: CGFloat = 30
    static let thumbnailSize: CGFloat = 28
}

extension View {
    /// One Mac table cell: up to two lines, leading, inside the 38-point row.
    func entityTableCell() -> some View {
        lineLimit(2)
            .frame(maxWidth: .infinity, maxHeight: EntityTableLayout.cellContentHeight, alignment: .leading)
    }
}

/// The Mac table's title cell, a 2-line figure: the record image (else its emoji, else a
/// domain-hued monogram) at 28 points, then the title over the mono shortcode and the declared
/// `titleSubtitle` subline.
struct EntityTableTitleCell: View {
    let title: String
    let subtitle: String?
    let imageURL: URL?
    let symbol: String
    let emoji: String?
    var shortcode: String? = nil
    var domain: AppDomain? = nil

    var body: some View {
        HStack(spacing: CubbyTokens.Space.sm) {
            if imageURL == nil, emoji?.isEmpty ?? true, let domain {
                MonogramTile(title: title, domain: domain, size: EntityTableLayout.thumbnailSize)
            } else {
                Thumb(url: imageURL, size: EntityTableLayout.thumbnailSize, symbol: symbol, emoji: emoji)
            }
            VStack(alignment: .leading, spacing: 1) {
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
