import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

extension Color {
    init?(calendarHex hex: String) {
        let digits = hex.hasPrefix("#") ? hex.dropFirst() : hex[...]
        guard digits.utf8.count == 6, let rgb = UInt32(digits, radix: 16) else { return nil }
        self.init(
            .sRGB, red: Double((rgb >> 16) & 255) / 255, green: Double((rgb >> 8) & 255) / 255,
            blue: Double(rgb & 255) / 255)
    }
}

struct CalendarEventAccent: View {
    let calendars: [CalendarEventSourceBadge]

    var body: some View {
        HStack(spacing: 0) {
            ForEach(calendars) { calendar in
                Rectangle().fill(Color(calendarHex: calendar.hexColor) ?? tint)
            }
            if calendars.isEmpty { Rectangle().fill(tint) }
        }
        .frame(width: min(6, CGFloat(max(1, calendars.count)) * 2))
        .accessibilityHidden(true)
    }

    var tint: Color {
        calendars.first.flatMap { Color(calendarHex: $0.hexColor) } ?? CalendarStyle.color(.event)
    }
}

extension View {
    func calendarEventSurface(_ entry: CalendarEntry) -> some View {
        let accent = CalendarEventAccent(calendars: entry.eventCalendars)
        return overlay(alignment: .leading) { accent.allowsHitTesting(false) }
            .background(accent.tint.opacity(0.12))
    }
}

/// A schedule or day-detail row with a quiet calendar-colored surface.
package struct CalendarEventRow: View {
    let entry: CalendarEntry
    let compact: Bool
    let ongoing: Bool
    let showsCalendars: Bool

    package init(
        entry: CalendarEntry, compact: Bool = false, ongoing: Bool = false, showsCalendars: Bool = false
    ) {
        self.entry = entry
        self.compact = compact
        self.ongoing = ongoing
        self.showsCalendars = showsCalendars
    }

    package var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text(entry.title)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(.primary)
                .lineLimit(compact ? 1 : 2)
            if let context {
                Text(context)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            if showsCalendars {
                let sources = entry.eventCalendars.map(\.name) + (entry.isRecurring ? ["Recurring"] : [])
                if !sources.isEmpty {
                    Text(sources.joined(separator: " · "))
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
            }
        }
        .padding(.vertical, CubbyTokens.Space.xs)
        .padding(.horizontal, CubbyTokens.Space.md)
        .frame(maxWidth: .infinity, minHeight: CubbyTokens.hitTarget, alignment: .leading)
        .calendarEventSurface(entry)
        .clipShape(.rect(cornerRadius: CubbyTokens.Radius.control))
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    private var context: String? {
        let time =
            compact && entry.isAllDay
            ? nil : CalendarCard.eventTime(allDay: entry.isAllDay, startAt: entry.startAt, endAt: entry.endAt)
        let parts = [ongoing ? "In progress" : nil, time, entry.location].compactMap { $0 }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}

package struct CalendarEventDetail: View {
    let entry: CalendarEntry
    @Environment(\.openURL) private var openURL
    @Environment(AppModel.self) private var appModel: AppModel?

    package init(entry: CalendarEntry) {
        self.entry = entry
    }

    private func ownerLabel(for calendar: CalendarEventSourceBadge) -> String {
        guard let memberId = calendar.memberId, !memberId.isEmpty else {
            return SharedCopy.Calendar.sharedCalendar
        }
        guard
            let fullName = appModel?.referenceTitles.title(for: .ledgerParty, id: memberId)?.title?
                .trimmingCharacters(in: .whitespacesAndNewlines), !fullName.isEmpty
        else {
            return "Member"
        }
        return fullName.split(whereSeparator: \.isWhitespace).first.map(String.init) ?? fullName
    }

    package var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text(entry.title)
                        .font(.title2.weight(.semibold))
                        .accessibilityAddTraits(.isHeader)
                    Text(
                        entry.isMultiDay
                            ? CalendarStyle.dayRange(entry.start, entry.end - 1)
                            : CalendarStyle.longDay(entry.start))
                    if let time = CalendarCard.eventTime(
                        allDay: entry.isAllDay, startAt: entry.startAt, endAt: entry.endAt)
                    {
                        Text(time).foregroundStyle(.secondary)
                    }
                }
                .padding(CubbyTokens.Space.md)
                .frame(maxWidth: .infinity, alignment: .leading)
                .calendarEventSurface(entry)
                .clipShape(.rect(cornerRadius: CubbyTokens.Radius.control))

                if let location = entry.location {
                    Label(location, systemImage: CubbyIcon.location.systemName)
                }
                if entry.isRecurring {
                    StatusPill(text: SharedCopy.Calendar.recurringEvent)
                }
                ForEach(entry.eventCalendars) { calendar in
                    let color = Color(calendarHex: calendar.hexColor) ?? CalendarStyle.color(.event)
                    Label {
                        Text("\(calendar.name) · \(ownerLabel(for: calendar))")
                            .foregroundStyle(.primary)
                    } icon: {
                        Circle().fill(color).frame(width: 8, height: 8)
                    }
                    .font(.footnote)
                    .padding(.vertical, CubbyTokens.Space.xs)
                    .padding(.horizontal, CubbyTokens.Space.sm)
                    .background(color.opacity(0.12), in: Capsule())
                }
                if let url = entry.htmlLink {
                    Button("Open in Google Calendar", systemImage: CubbyIcon.externalLink.systemName) {
                        openURL(url)
                    }
                    .buttonStyle(.bordered)
                    .frame(minHeight: CubbyTokens.hitTarget)
                }
            }
            .padding(CubbyTokens.Space.md)
        }
        .navigationTitle("Event")
        .task(id: entry.eventCalendars) {
            for calendar in entry.eventCalendars {
                if let memberId = calendar.memberId, !memberId.isEmpty {
                    appModel?.referenceTitles.request(.ledgerParty, id: memberId)
                }
            }
        }
    }
}
