import CubbyKit
import SwiftUI

/// Table column geometry for a field's declared `display.width` bucket, the same buckets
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
