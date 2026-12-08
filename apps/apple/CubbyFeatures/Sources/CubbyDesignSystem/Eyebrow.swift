import SwiftUI

/// A quiet sentence-case label above a region. Pair with 8pt of spacing below it — that gap is the
/// caller's, so an eyebrow can sit in a stack, a list header, or a panel without fighting insets.
package struct Eyebrow: View {
    private let text: String

    package init(_ text: String) {
        self.text = text
    }

    package var body: some View {
        Text(text)
            .font(.fieldGuideLabel)
            .foregroundStyle(FieldGuideTokens.graphiteSecondary)
            .textCase(nil)
    }
}
