import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// Pinned above the app once the server's version gate has answered 426. The server still serves
/// this build's reads, so every screen stays open; its writes are refused, and the refused action
/// shows the server's message in place. `RequestTrace.clientUpdateRequired` latches it; only a
/// newer TestFlight build clears it.
struct UpdateAvailableBanner: View {
    var body: some View {
        VStack(spacing: 0) {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: CubbyTokens.Space.sm) {
                    message
                    Spacer(minLength: 0)
                    updateAction
                }
                VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                    message
                    updateAction
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.horizontal, CubbyTokens.Space.md)
            .padding(.vertical, CubbyTokens.Space.sm)
            .frame(maxWidth: .infinity)
            Separator()
        }
        .background(CubbyTokens.warningSurface)
    }

    private var message: some View {
        Label {
            Text("This version of Cubby can't save changes. Update it from TestFlight.")
                .foregroundStyle(CubbyTokens.foreground)
                .fixedSize(horizontal: false, vertical: true)
        } icon: {
            Image(.update)
                .foregroundStyle(CubbyTokens.warningInk)
        }
        .font(.footnote)
    }

    private var updateAction: some View {
        OpenTestFlightButton()
            .font(.footnote.weight(.semibold))
            .buttonStyle(.bordered)
            #if os(macOS)
                .controlSize(.small)
            #endif
    }
}

/// Opens the TestFlight app (`itms-beta://`), falling back to the TestFlight web page when no app
/// takes the scheme. Shared by the banner and Settings › About.
struct OpenTestFlightButton: View {
    @Environment(\.openURL) private var openURL

    var body: some View {
        Button {
            openURL(URL(string: "itms-beta://")!) { accepted in
                if !accepted { openURL(URL(string: "https://testflight.apple.com")!) }
            }
        } label: {
            Text("Open TestFlight")
                .frame(minHeight: CubbyTokens.hitTarget)
                .contentShape(Rectangle())
        }
        .accessibilityIdentifier("update.openTestFlight")
    }
}
