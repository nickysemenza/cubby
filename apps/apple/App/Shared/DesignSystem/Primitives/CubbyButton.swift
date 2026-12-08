import SwiftUI

/// Sunroom button roles. Primary is the pine (Warm Dark citron) call to action with `onAccent`
/// ink; secondary is a sheet-filled outline; quiet is a well-filled inline action. Each keeps the
/// platform hit target: 44pt on iPhone, 24pt on Mac.
struct CubbyButtonStyle: ButtonStyle {
    enum Role { case primary, secondary, quiet, destructive }

    var role: Role = .secondary
    var fullWidth = false

    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.subheadline.weight(.semibold))
            .lineLimit(1)
            .foregroundStyle(ink)
            .padding(.horizontal, CubbyTokens.Space.md)
            .padding(.vertical, CubbyTokens.Space.xs + 2)
            .frame(maxWidth: fullWidth ? .infinity : nil, minHeight: CubbyTokens.hitTarget)
            .background(fill, in: Capsule())
            .overlay(
                Capsule().strokeBorder(
                    role == .secondary ? CubbyTokens.hairlineStrong : .clear,
                    lineWidth: CubbyTokens.hairlineWidth)
            )
            .contentShape(Capsule())
            .opacity(isEnabled ? (configuration.isPressed ? 0.75 : 1) : 0.45)
            .scaleEffect(configuration.isPressed ? 0.98 : 1)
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

extension ButtonStyle where Self == CubbyButtonStyle {
    static var cubbyPrimary: CubbyButtonStyle { CubbyButtonStyle(role: .primary) }
    static var cubbySecondary: CubbyButtonStyle { CubbyButtonStyle(role: .secondary) }
    static var cubbyQuiet: CubbyButtonStyle { CubbyButtonStyle(role: .quiet) }
    static var cubbyDestructive: CubbyButtonStyle { CubbyButtonStyle(role: .destructive) }
    static func cubby(_ role: CubbyButtonStyle.Role, fullWidth: Bool = false) -> CubbyButtonStyle {
        CubbyButtonStyle(role: role, fullWidth: fullWidth)
    }
}

/// A labelled Sunroom button: `CubbyButton("Approve", systemImage: "checkmark", role: .primary)`.
struct CubbyButton: View {
    private let title: String
    private let systemImage: String?
    private let role: CubbyButtonStyle.Role
    private let fullWidth: Bool
    private let action: () -> Void

    init(
        _ title: String, systemImage: String? = nil, role: CubbyButtonStyle.Role = .secondary,
        fullWidth: Bool = false, action: @escaping () -> Void
    ) {
        self.title = title
        self.systemImage = systemImage
        self.role = role
        self.fullWidth = fullWidth
        self.action = action
    }

    var body: some View {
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
