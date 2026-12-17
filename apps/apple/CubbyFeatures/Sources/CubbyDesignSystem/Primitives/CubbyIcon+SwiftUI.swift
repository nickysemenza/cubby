import CubbyKitCore
import SwiftUI

// The two ways to draw a `CubbyIcon` directly. Every other SwiftUI API that takes a symbol name
// gets `systemImage: icon.systemName`; never a string literal.

extension Image {
    /// The SF Symbol for `icon`.
    package init(_ icon: CubbyIcon) {
        self.init(systemName: icon.systemName)
    }
}

extension Label where Title == Text, Icon == Image {
    /// A label whose icon is `icon`'s SF Symbol.
    package init(_ titleKey: LocalizedStringKey, icon: CubbyIcon) {
        self.init(titleKey, systemImage: icon.systemName)
    }

    /// A label whose icon is `icon`'s SF Symbol, with a verbatim title.
    @_disfavoredOverload
    package init<S: StringProtocol>(_ title: S, icon: CubbyIcon) {
        self.init(title, systemImage: icon.systemName)
    }
}

/// An attribute's title with a quiet icon in content views.
package struct AttributeLabel: View {
    private let title: String
    private let icon: CubbyIcon?

    package init(_ title: String, icon: CubbyIcon?) {
        self.title = title
        self.icon = icon
    }

    package var body: some View {
        if let icon {
            Label {
                Text(title)
            } icon: {
                Image(icon)
                    .imageScale(.small)
                    .foregroundStyle(.secondary)
                    .accessibilityHidden(true)
            }
            .labelStyle(.titleAndIcon)
        } else {
            Text(title)
        }
    }
}
