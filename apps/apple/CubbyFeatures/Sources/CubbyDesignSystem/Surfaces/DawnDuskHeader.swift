import SwiftUI

/// Today's header: a quiet 3×3 `MeshGradient` whose light follows the household's time of day
/// (dawn peach, midday sun, dusk plum, night ink) and the Light / Warm Dark appearance. It is
/// decoration only; the greeting and date carry the meaning, so the gradient is hidden from
/// accessibility and stands still when Reduce Motion is on.
package struct DawnDuskHeader<Trailing: View>: View {
    package let title: String
    package var subtitle: String? = nil
    /// A fixed moment for previews and tests; nil follows the clock.
    package var date: Date? = nil
    private let trailing: Trailing

    package init(
        title: String, subtitle: String? = nil, date: Date? = nil, @ViewBuilder trailing: () -> Trailing
    ) {
        self.title = title
        self.subtitle = subtitle
        self.date = date
        self.trailing = trailing()
    }

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.calendar) private var calendar

    package var body: some View {
        if let date {
            content(phase: DayPhase(date: date, calendar: calendar))
        } else {
            // Wakes only when the light changes (05:00, 10:00, 17:00, 21:00), not every minute.
            TimelineView(.explicit(DayPhase.boundaries(after: .now, calendar: calendar))) { context in
                content(phase: DayPhase(date: context.date, calendar: calendar))
            }
        }
    }

    private func content(phase: DayPhase) -> some View {
        ZStack(alignment: .bottomLeading) {
            MeshGradient(
                width: 3, height: 3,
                points: [
                    [0, 0], [0.5, 0], [1, 0],
                    [0, 0.5], [0.55, 0.45], [1, 0.5],
                    [0, 1], [0.5, 1], [1, 1],
                ],
                colors: phase.colors(dark: colorScheme == .dark)
            )
            .accessibilityHidden(true)
            HStack(alignment: .bottom, spacing: CubbyTokens.Space.md) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(phase.greeting)
                        .font(.cubbyLabel)
                        .foregroundStyle(CubbyTokens.foregroundSecondary)
                    Text(title)
                        .font(.cubbyHeadline)
                        .foregroundStyle(CubbyTokens.foreground)
                        .accessibilityAddTraits(.isHeader)
                    if let subtitle {
                        Text(subtitle)
                            .font(.subheadline)
                            .foregroundStyle(CubbyTokens.foregroundSecondary)
                    }
                }
                Spacer(minLength: 0)
                trailing
            }
            .padding(CubbyTokens.Space.lg)
        }
        .clipShape(RoundedRectangle(cornerRadius: CubbyTokens.Radius.tray, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: CubbyTokens.Radius.tray, style: .continuous)
                .strokeBorder(CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth)
        )
    }
}

package extension DawnDuskHeader where Trailing == EmptyView {
    init(title: String, subtitle: String? = nil, date: Date? = nil) {
        self.init(title: title, subtitle: subtitle, date: date, trailing: { EmptyView() })
    }
}

/// The four lights of a household day, from the local hour.
package enum DayPhase {
    case dawn, day, dusk, night

    /// The hours dawn, day, dusk and night begin.
    package static let startHours = [5, 10, 17, 21]

    package init(date: Date, calendar: Calendar = .current) {
        switch calendar.component(.hour, from: date) {
        case 5..<10: self = .dawn
        case 10..<17: self = .day
        case 17..<21: self = .dusk
        default: self = .night
        }
    }

    /// `date` itself, then each phase start over the next two days: the only moments the header's
    /// light can change.
    package static func boundaries(after date: Date, calendar: Calendar = .current) -> [Date] {
        let startOfDay = calendar.startOfDay(for: date)
        let starts = (0...2).flatMap { dayOffset in
            startHours.compactMap { hour -> Date? in
                calendar.date(byAdding: .day, value: dayOffset, to: startOfDay).flatMap { day in
                    calendar.date(bySettingHour: hour, minute: 0, second: 0, of: day)
                }
            }
        }
        return [date] + starts.filter { $0 > date }
    }

    package var greeting: String {
        switch self {
        case .dawn: "Good morning"
        case .day: "Good afternoon"
        case .dusk: "Good evening"
        case .night: "Tonight"
        }
    }

    /// Nine stops, row-major. The canvas holds the bottom row so the header melts into the page.
    package func colors(dark: Bool) -> [Color] {
        let canvas = CubbyTokens.canvas
        let tray = CubbyTokens.tray
        let (glow, haze, accent): (UInt32, UInt32, UInt32) =
            switch (self, dark) {
            case (.dawn, false): (0xF7_D9C4, 0xF6_EBC8, 0xEF_DCEB)
            case (.day, false): (0xEE_F3C9, 0xF6_EED8, 0xDC_ECE4)
            case (.dusk, false): (0xF2_CDB8, 0xE9_D5EC, 0xF5_E1C2)
            case (.night, false): (0xDF_DCEF, 0xE8_E3D6, 0xD8_E2EE)
            case (.dawn, true): (0x3A_2A22, 0x33_2D1F, 0x2C_2533)
            case (.day, true): (0x2C_3220, 0x2E_2A20, 0x1F_2D29)
            case (.dusk, true): (0x3D_2722, 0x30_2538, 0x38_2E1F)
            case (.night, true): (0x1F_2033, 0x1B_1A17, 0x1A_2430)
            }
        return [
            Color(hex: glow), Color(hex: haze), Color(hex: accent),
            Color(hex: haze), tray, Color(hex: glow).opacity(0.6),
            canvas, canvas, canvas,
        ]
    }
}
