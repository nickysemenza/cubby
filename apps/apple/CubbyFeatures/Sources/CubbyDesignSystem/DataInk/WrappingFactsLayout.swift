import SwiftUI

/// Packs record facts into the available width without hiding them behind horizontal scrolling.
package struct WrappingFactsLayout: Layout {
    package var spacing: CGFloat = 8

    package init(spacing: CGFloat = 8) {
        self.spacing = spacing
    }

    private func arrangement(width: CGFloat, subviews: Subviews) -> (CGSize, [CGRect]) {
        var rows: [[(index: Int, size: CGSize)]] = []
        var currentRow: [(index: Int, size: CGSize)] = []
        var x: CGFloat = 0
        for (index, view) in subviews.enumerated() {
            let ideal = view.sizeThatFits(.unspecified)
            let proposedWidth = width > 0 ? min(ideal.width, width) : ideal.width
            let size = view.sizeThatFits(
                ProposedViewSize(width: proposedWidth, height: nil))
            if !currentRow.isEmpty, x + size.width > width {
                rows.append(currentRow)
                currentRow = []
                x = 0
            }
            currentRow.append((index, size))
            x += size.width + spacing
        }
        if !currentRow.isEmpty {
            rows.append(currentRow)
        }

        var frames = Array(repeating: CGRect.zero, count: subviews.count)
        var y: CGFloat = 0
        var maxRowWidth: CGFloat = 0
        for (rowIndex, row) in rows.enumerated() {
            if rowIndex > 0 { y += spacing }
            let rowHeight = row.map(\.size.height).max() ?? 0
            var rowX: CGFloat = 0
            for item in row {
                let offsetY = (rowHeight - item.size.height) / 2
                frames[item.index] = CGRect(
                    origin: CGPoint(x: rowX, y: y + offsetY),
                    size: item.size
                )
                rowX += item.size.width + spacing
            }
            maxRowWidth = max(maxRowWidth, max(0, rowX - spacing))
            y += rowHeight
        }
        return (CGSize(width: width > 0 ? width : maxRowWidth, height: y), frames)
    }

    package func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width =
            proposal.width.flatMap { $0.isFinite ? $0 : nil }
            ?? (subviews.reduce(0) { $0 + $1.sizeThatFits(.unspecified).width }
                + spacing * CGFloat(max(0, subviews.count - 1)))
        return arrangement(width: max(0, width), subviews: subviews).0
    }

    package func placeSubviews(
        in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()
    ) {
        let (_, frames) = arrangement(width: bounds.width, subviews: subviews)
        for (view, frame) in zip(subviews, frames) {
            view.place(
                at: CGPoint(
                    x: bounds.minX + frame.minX,
                    y: bounds.minY + frame.minY),
                anchor: .topLeading,
                proposal: ProposedViewSize(frame.size))
        }
    }
}
