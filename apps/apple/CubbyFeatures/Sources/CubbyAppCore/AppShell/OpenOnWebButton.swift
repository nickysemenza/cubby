import CubbyDesignSystem
import CubbyKitCore
import SwiftUI

/// The one control that opens a web surface in the browser: a `Link` on iOS, `openURL` on Mac
/// (the same default browser, without leaving List selection), with "Copy link" in its context
/// menu. Name it after the web surface ("Open reconciliation on web"), never a bare destination.
package struct OpenOnWebButton<Content: View>: View {
    package let target: WebHandoff.Target
    /// Optional intercept for preview sandboxes so synthetic targets don't open Safari.
    package var onOpenOverride: ((URL) -> Void)?
    private let accessibilityLabelText: String?
    @ViewBuilder package let content: () -> Content

    @Environment(AppModel.self) private var appModel
    #if os(macOS)
        @Environment(\.openURL) private var openURL
    #endif

    package init(
        target: WebHandoff.Target,
        onOpenOverride: ((URL) -> Void)? = nil,
        @ViewBuilder content: @escaping () -> Content
    ) {
        self.target = target
        self.onOpenOverride = onOpenOverride
        self.accessibilityLabelText = nil
        self.content = content
    }

    private init(
        target: WebHandoff.Target,
        onOpenOverride: ((URL) -> Void)? = nil,
        accessibilityLabelText: String?,
        @ViewBuilder content: @escaping () -> Content
    ) {
        self.target = target
        self.onOpenOverride = onOpenOverride
        self.accessibilityLabelText = accessibilityLabelText
        self.content = content
    }

    package var body: some View {
        let url = appModel.webHandoff.url(target)
        let control =
            Group {
                if let onOpenOverride {
                    Button(action: { onOpenOverride(url) }, label: content)
                        .buttonStyle(.plain)
                } else {
                    #if os(iOS)
                        Link(destination: url, label: content)
                    #else
                        // Plain, like the iOS `Link`: a default Mac push button drew a bezel around a
                        // link in List rows and section footers.
                        Button(action: { openURL(url) }, label: content)
                            .buttonStyle(.plain)
                    #endif
                }
            }
            .contentShape(Rectangle())
            .accessibilityHint("Opens in your browser")
            .contextMenu {
                Button("Copy link", systemImage: CubbyIcon.link.systemName) {
                    Clipboard.copy(url.absoluteString)
                }
            }
        if let accessibilityLabelText {
            control.accessibilityLabel(accessibilityLabelText)
        } else {
            control
        }
    }
}

package extension OpenOnWebButton where Content == Label<Text, Image> {
    /// The trailing arrow says the link leaves the app, as on the sidebar's web rows.
    init(
        target: WebHandoff.Target,
        label: String,
        onOpenOverride: ((URL) -> Void)? = nil
    ) {
        self.init(
            target: target, onOpenOverride: onOpenOverride, accessibilityLabelText: label
        ) {
            Label {
                Text("\(label) \(Image(.open))")
            } icon: {
                Image(.openInBrowser)
            }
        }
    }
}
