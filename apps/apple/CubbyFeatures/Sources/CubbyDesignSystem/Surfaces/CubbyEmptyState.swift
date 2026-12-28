import CubbyKitCore
import SwiftUI

/// The one empty-state surface across inline sections and full pages:
/// - `.inline` draws one quiet muted line (matching web's `EmptyState(size: "inline")`), never a
///   dashed box, with optional trailing/stacked actions.
/// - `.page` wraps `ContentUnavailableView` with a registry icon, optional description and actions.
package struct CubbyEmptyState<Actions: View>: View {
    package enum Style {
        case inline
        case page
    }

    private let title: String
    private let icon: CubbyIcon?
    private let description: String?
    private let style: Style
    private let actions: Actions

    package init(
        _ title: String,
        icon: CubbyIcon? = nil,
        description: String? = nil,
        style: Style = .inline,
        @ViewBuilder actions: () -> Actions
    ) {
        self.title = title
        self.icon = icon
        self.description = description
        self.style = style
        self.actions = actions()
    }

    package var body: some View {
        switch style {
        case .inline:
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text(title)
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                if let description, !description.isEmpty {
                    Text(description)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if Actions.self != EmptyView.self {
                    actions
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        case .page:
            ContentUnavailableView {
                if let icon {
                    Label(title, icon: icon)
                } else {
                    Text(title)
                }
            } description: {
                if let description, !description.isEmpty {
                    Text(description)
                }
            } actions: {
                actions
            }
        }
    }
}

package extension CubbyEmptyState where Actions == EmptyView {
    init(
        _ title: String,
        icon: CubbyIcon? = nil,
        description: String? = nil,
        style: Style = .inline
    ) {
        self.init(title, icon: icon, description: description, style: style) { EmptyView() }
    }
}
