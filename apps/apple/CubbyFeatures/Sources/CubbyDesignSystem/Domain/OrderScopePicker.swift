import CubbyKitCore
import SwiftUI

/// Whose orders a screen shows. Every screen opens on Mine; the choice lasts as long as the
/// screen, so hold it in view or screen-model state and never store it.
package struct OrderScopePicker: View {
    package enum Style {
        /// A one-tap switch beside a heading.
        case strip
        /// A titled choice among a menu's other filters.
        case menu
    }

    private static let title = "Whose orders"
    @Binding var selection: OrderScope
    let style: Style

    package init(selection: Binding<OrderScope>, style: Style = .strip) {
        _selection = selection
        self.style = style
    }

    package var body: some View {
        switch style {
        case .strip:
            ChoiceStrip(
                Self.title, selection: $selection,
                options: OrderScope.allCases.map { ($0, $0.label) }
            )
            .fixedSize()
        case .menu:
            // Titled, so it doesn't read as narrowing the menu's other filters.
            // Toggles, because an inline Picker in a menu drops the section's title.
            Section(Self.title) {
                ForEach(OrderScope.allCases, id: \.self) { scope in
                    Toggle(
                        scope.label,
                        isOn: Binding(
                            get: { selection == scope }, set: { if $0 { selection = scope } }))
                }
            }
        }
    }
}
