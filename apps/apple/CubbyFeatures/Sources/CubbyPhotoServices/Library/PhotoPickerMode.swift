import CubbyKit
import Foundation

/// What one `CubbyPhotoPicker` is for. The mode decides what a tap does and what may be written:
/// only `.library` and `.attach` ever upload, and only through `PendingPhotoCommitQueue`.
package enum PhotoPickerMode {
    /// The Photos tab: browse, multi-select, then Assign in the unified sheet.
    case library(limit: Int)
    /// Attach to one record. With `limit == 1` a tap commits immediately (with Undo); otherwise
    /// the dock adds the selection in one tap. `onAttach` runs once the server confirms the attach.
    case attach(
        to: EntityRef, title: String, referenceDate: Date?, limit: Int,
        onAttach: @MainActor ([String]) -> Void)
    /// Hand the chosen photos back without staging or writing anything (Identify, meal photo
    /// estimates, an editor that uploads on Save). With `limit == 1` a tap returns at once.
    case selectOnly(title: String, limit: Int, onSelect: @MainActor ([PhotoSelectionItem]) -> Void)

    package var limit: Int {
        switch self {
        case .library(let limit), .attach(_, _, _, let limit, _), .selectOnly(_, let limit, _): max(1, limit)
        }
    }

    package var attachTarget: PhotoAttachTarget? {
        guard case .attach(let target, _, let referenceDate, _, _) = self else { return nil }
        return PhotoAttachTarget(shortcode: target.id, referenceDate: referenceDate)
    }

    package var isLibrary: Bool {
        if case .library = self { return true }
        return false
    }

    /// The record's or caller's own name for the selection ("Pantry shelf", "Meal photo").
    package var targetTitle: String? {
        switch self {
        case .library: nil
        case .attach(_, let title, _, _, _), .selectOnly(let title, _, _): title
        }
    }

    /// A single-photo attach or select commits on the first tap, with no dock.
    package var commitsOnTap: Bool {
        switch self {
        case .library: false
        case .attach, .selectOnly: limit == 1
        }
    }
}

extension PhotoPickerMode {
    /// Attach mode for a record screen: suggestions near the record's own date (a meal's time, a
    /// garden entry's day) when its type declares one.
    package static func attach(
        descriptor: EntityDescriptor, row: EntityRow, limit: Int = 20,
        onAttach: @escaping @MainActor ([String]) -> Void = { _ in }
    ) -> PhotoPickerMode {
        .attach(
            to: EntityRef(entity: descriptor.key, id: row.id), title: row.title,
            referenceDate: referenceDate(descriptor: descriptor, row: row), limit: limit, onAttach: onAttach)
    }

    /// The record's capture-day date, read from the same temporal field the chooser filters by.
    package static func referenceDate(
        descriptor: EntityDescriptor, row: EntityRow, calendar: Calendar = .current
    ) -> Date? {
        guard let key = PhotoEntityChooserModel.semanticDateKey(for: descriptor),
            let raw = row.raw.recordValue(key)?.stringValue
        else { return nil }
        return referenceDate(parsing: raw, calendar: calendar)
    }

    package nonisolated static func parseISO8601(_ raw: String) -> Date? {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = formatter.date(from: raw) { return date }
        formatter.formatOptions = [.withInternetDateTime]
        return formatter.date(from: raw)
    }

    /// A timestamp is that instant. A date-only `YYYY-MM-DD` is a day on the member's own calendar,
    /// so it is local midnight in `calendar`'s time zone, never midnight UTC (which is the previous
    /// evening in the Americas and pushed evening photos out of the capture window).
    package static func referenceDate(parsing raw: String, calendar: Calendar = .current) -> Date? {
        if let date = parseISO8601(raw) { return date }
        let parts = raw.split(separator: "-", omittingEmptySubsequences: false)
        guard parts.count == 3, parts[0].count == 4, parts[1].count == 2, parts[2].count == 2,
            let year = Int(parts[0]), let month = Int(parts[1]), let day = Int(parts[2])
        else { return nil }
        let components = DateComponents(year: year, month: month, day: day)
        guard components.isValidDate(in: calendar) else { return nil }
        return calendar.date(from: components)
    }
}

/// One presentation of the picker, for `.sheet(item:)`.
package struct PhotoPickerRequest: Identifiable {
    package let id = UUID()
    package let mode: PhotoPickerMode

    package init(mode: PhotoPickerMode) {
        self.mode = mode
    }
}
