import SwiftUI

/// The Well step of the flat surface ladder: a recessed 6pt fill, without a stroke, inside a sheet for quoted
/// evidence, raw payloads, inline steppers, and grouped facts.
package struct WellInset<Content: View>: View {
    private let padding: CGFloat
    private let content: Content

    package init(padding: CGFloat = CubbyTokens.Space.sm, @ViewBuilder content: () -> Content) {
        self.padding = padding
        self.content = content()
    }

    package var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) { content }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(padding)
            .sunroomSurface(.well)
    }
}
