import SwiftUI

/// Sunroom button roles. Primary is the Botanica forest (Warm Dark Warm Bone) call to action with `onAccent`
/// ink; secondary is a sheet-filled outline; quiet is a well-filled inline action. Each keeps the
/// platform hit target: 44pt on iPhone, 24pt on Mac.
package struct CubbyButtonStyle: ButtonStyle {
    package enum Role { case primary, secondary, quiet, destructive }

    package var role: Role = .secondary
    package var fullWidth = false

    package init(role: Role = .secondary, fullWidth: Bool = false) {
        self.role = role
        self.fullWidth = fullWidth
    }

    @Environment(\.isEnabled) private var isEnabled

    package func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.subheadline.weight(.semibold))
            // Two lines and a slight squeeze before truncation, so accessibility text sizes keep
            // the whole label in narrow, full-width rows.
            .lineLimit(1...2)
            .minimumScaleFactor(0.85)
            .multilineTextAlignment(.center)
            .foregroundStyle(ink)
            #if os(iOS)
                .padding(.horizontal, CubbyTokens.Space.sm)
                .padding(.vertical, CubbyTokens.Space.xs)
                .frame(maxWidth: fullWidth ? .infinity : nil, minHeight: 32)
            #else
                .padding(.horizontal, CubbyTokens.Space.md)
                .padding(.vertical, CubbyTokens.Space.xs + 2)
                .frame(maxWidth: fullWidth ? .infinity : nil, minHeight: CubbyTokens.hitTarget)
            #endif
            .background(fill, in: Capsule())
            .overlay(
                Capsule().strokeBorder(
                    role == .secondary ? CubbyTokens.hairlineStrong : .clear,
                    lineWidth: CubbyTokens.hairlineWidth)
            )
            #if os(iOS)
                .frame(minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget)
                .contentShape(Rectangle())
            #else
                .contentShape(Capsule())
            #endif
            .opacity(isEnabled ? (configuration.isPressed ? 0.75 : 1) : 0.45)
            .scaleEffect(configuration.isPressed ? 0.98 : 1)
            .animation(.snappy(duration: 0.12), value: configuration.isPressed)
    }

    private var fill: Color {
        switch role {
        case .primary: CubbyTokens.cta
        case .secondary: CubbyTokens.surface
        case .quiet: CubbyTokens.well
        case .destructive: CubbyTokens.destructiveSurface
        }
    }

    private var ink: Color {
        switch role {
        case .primary: CubbyTokens.onAccent
        case .secondary, .quiet: CubbyTokens.foreground
        case .destructive: CubbyTokens.destructive
        }
    }
}

package extension ButtonStyle where Self == CubbyButtonStyle {
    static var cubbyPrimary: CubbyButtonStyle { CubbyButtonStyle(role: .primary) }
    static var cubbySecondary: CubbyButtonStyle { CubbyButtonStyle(role: .secondary) }
    static var cubbyQuiet: CubbyButtonStyle { CubbyButtonStyle(role: .quiet) }
    static var cubbyDestructive: CubbyButtonStyle { CubbyButtonStyle(role: .destructive) }
    static func cubby(_ role: CubbyButtonStyle.Role, fullWidth: Bool = false) -> CubbyButtonStyle {
        CubbyButtonStyle(role: role, fullWidth: fullWidth)
    }
}

/// A labelled Sunroom button: `CubbyButton("Approve", systemImage: "checkmark", role: .primary)`.
package struct CubbyButton: View {
    private let title: String
    private let systemImage: String?
    private let role: CubbyButtonStyle.Role
    private let fullWidth: Bool
    private let action: () -> Void

    package init(
        _ title: String, systemImage: String? = nil, role: CubbyButtonStyle.Role = .secondary,
        fullWidth: Bool = false, action: @escaping () -> Void
    ) {
        self.title = title
        self.systemImage = systemImage
        self.role = role
        self.fullWidth = fullWidth
        self.action = action
    }

    package var body: some View {
        Button(action: action) {
            if let systemImage {
                Label(title, systemImage: systemImage)
            } else {
                Text(title)
            }
        }
        .buttonStyle(CubbyButtonStyle(role: role, fullWidth: fullWidth))
    }
}
