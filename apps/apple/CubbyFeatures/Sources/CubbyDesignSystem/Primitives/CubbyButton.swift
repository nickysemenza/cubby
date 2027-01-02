import CubbyKitCore
import SwiftUI

/// Orchard button roles. Primary is the Orchard green call to action with `onAccent` ink; secondary
/// is a sheet-filled outline; quiet is a well-filled inline action. iOS draws a native capsule
/// inside the 44pt touch target; Mac draws web's desktop control, an 8pt rounded rectangle at least
/// `CubbyTokens.controlHeight` (28pt) tall.
package struct CubbyButtonStyle: ButtonStyle {
    package enum Role { case primary, secondary, quiet, destructive }

    package var role: Role = .secondary
    package var fullWidth = false

    package init(role: Role = .secondary, fullWidth: Bool = false) {
        self.role = role
        self.fullWidth = fullWidth
    }

    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.accessibilityReduceMotion) private var systemReduceMotion
    @Environment(\.previewReduceMotion) private var previewReduceMotion

    private var reduceMotion: Bool { systemReduceMotion || previewReduceMotion }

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
                .padding(.vertical, CubbyTokens.Space.xs)
                .frame(maxWidth: fullWidth ? .infinity : nil, minHeight: CubbyTokens.controlHeight)
            #endif
            .background(fill, in: shape)
            .overlay(
                shape.strokeBorder(
                    role == .secondary ? CubbyTokens.hairlineStrong : .clear,
                    lineWidth: CubbyTokens.hairlineWidth)
            )
            #if os(iOS)
                .frame(minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget)
                .contentShape(Rectangle())
            #else
                .contentShape(shape)
            #endif
            .opacity(isEnabled ? (configuration.isPressed ? 0.75 : 1) : 0.45)
            .scaleEffect(!reduceMotion && configuration.isPressed ? 0.98 : 1)
            .animation(reduceMotion ? nil : .snappy(duration: 0.12), value: configuration.isPressed)
    }

    #if os(iOS)
        private var shape: Capsule { Capsule() }
    #else
        private var shape: RoundedRectangle {
            RoundedRectangle(cornerRadius: CubbyTokens.Radius.control, style: .continuous)
        }
    #endif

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

/// A labelled Sunroom button: `CubbyButton("Approve", icon: .check, role: .primary)`.
package struct CubbyButton: View {
    private let title: String
    private let icon: CubbyIcon?
    private let role: CubbyButtonStyle.Role
    private let fullWidth: Bool
    private let action: () -> Void

    package init(
        _ title: String, icon: CubbyIcon? = nil, role: CubbyButtonStyle.Role = .secondary,
        fullWidth: Bool = false, action: @escaping () -> Void
    ) {
        self.title = title
        self.icon = icon
        self.role = role
        self.fullWidth = fullWidth
        self.action = action
    }

    package var body: some View {
        Button(action: action) {
            if let icon {
                Label(title, icon: icon)
            } else {
                Text(title)
            }
        }
        .buttonStyle(CubbyButtonStyle(role: role, fullWidth: fullWidth))
    }
}

/// A destructive `Button` (`role: .destructive`) tinted with `CubbyTokens.destructive` so its
/// icon renders red alongside its label in `Menu`, `.contextMenu`, and inline actions instead of
/// inheriting the app's green `.tint`.
package struct DestructiveButton<ButtonLabel: View>: View {
    private let action: () -> Void
    private let label: ButtonLabel

    package init(action: @escaping () -> Void, @ViewBuilder label: () -> ButtonLabel) {
        self.action = action
        self.label = label()
    }

    package var body: some View {
        Button(role: .destructive, action: action) {
            label
        }
        .tint(CubbyTokens.destructive)
    }
}

extension DestructiveButton where ButtonLabel == Label<Text, Image> {
    package init(_ title: String, icon: CubbyIcon, action: @escaping () -> Void) {
        self.init(action: action) {
            Label(title, icon: icon)
        }
    }
}
