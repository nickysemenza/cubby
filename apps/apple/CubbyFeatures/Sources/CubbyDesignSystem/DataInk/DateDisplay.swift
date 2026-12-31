import CubbyKitCore
import SwiftUI

/// One date surface for full dates, compact tables, and relative-only trailing slots; exact seconds
/// and zone remain in help.
public struct DateDisplay: View {
    package let value: String
    /// An instant needs no parse on each minute's re-render.
    private let date: Date?
    package var compact = false
    package var stacked = false
    package var relativeOnly = false
    @Environment(\.locale) private var locale

    public init(_ value: String, compact: Bool = false, stacked: Bool = false, relativeOnly: Bool = false) {
        self.value = value
        self.date = nil
        self.compact = compact
        self.stacked = stacked
        self.relativeOnly = relativeOnly
    }

    public init(date: Date, compact: Bool = false, stacked: Bool = false, relativeOnly: Bool = false) {
        self.value = date.ISO8601Format()
        // Whole seconds, as `value` carries: the relative age must not shift when the same
        // instant arrives as a `Date` instead of its ISO string.
        self.date = Date(timeIntervalSince1970: date.timeIntervalSince1970.rounded(.down))
        self.compact = compact
        self.stacked = stacked
        self.relativeOnly = relativeOnly
    }

    public var body: some View {
        TimelineView(.periodic(from: .now, by: 60)) { context in
            if let display = date.map({
                DatePresentation.timestamp(
                    $0, now: context.date, compact: compact || relativeOnly, locale: locale)
            })
                ?? DatePresentation.value(
                    value, now: context.date, compact: compact || relativeOnly, locale: locale)
            {
                Group {
                    if relativeOnly {
                        Text(display.relative)
                    } else if stacked {
                        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                            Text(display.absolute)
                            Text(display.relative).foregroundStyle(.secondary)
                        }
                    } else {
                        // A narrow cell breaks before the age, never inside it.
                        let age = display.relative.replacing(" ", with: "\u{00A0}")
                        Text("\(display.absolute)\(Text(" · \(age)").foregroundStyle(.secondary))")
                    }
                }
                .monospacedDigit()
                .help(display.exact)
                .accessibilityLabel(display.text)
            } else {
                Text(value)
            }
        }
    }
}
