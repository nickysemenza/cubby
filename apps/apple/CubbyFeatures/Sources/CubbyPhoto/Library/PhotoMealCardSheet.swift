import CubbyDesignSystem
import CubbyKit
import CubbyPhotoServices
import CubbyRecordWorkflows
import SwiftUI

struct PhotoMealCardPresentation: View {
    let card: PhotoMealCard
    let model: PhotoPickerModel
    let library: PhotoLibraryStore
    let onOpenRecord: (String) -> Void
    let onConfirm: (PhotoMealCard) -> Void
    @State private var preview: PhotoPreviewTarget?
    @State private var inspection: PhotoPreviewTarget?

    var body: some View {
        PhotoMealCardSheet(
            card: card, library: library,
            loadDetail: { await model.shelf.detail(for: card) },
            onViewPhoto: { id in preview = PhotoPreviewTarget(id: id) },
            onInspect: { id in inspection = PhotoPreviewTarget(id: id) },
            onConfirm: onConfirm
        )
        .nativeSheet(.photoReview)
        .photoPreviewPresentation(item: $preview) { target in
            PhotoPickerPreview(
                start: target.id, ids: [target.id], model: model,
                allowsSelection: false, onOpenRecord: onOpenRecord)
        }
        .sheet(item: $inspection) { target in
            PhotoPickerInspectionSheet(id: target.id)
        }
    }
}

private struct PhotoMealCardSheet: View {
    let card: PhotoMealCard
    let library: PhotoLibraryStore?
    let loadDetail: () async -> PhotoMealDetail
    let onViewPhoto: (String) -> Void
    let onInspect: (String) -> Void
    let onConfirm: (PhotoMealCard) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var detail: PhotoMealDetail?
    @State private var chosen: Set<String> = []

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                    header
                    if let detail {
                        facts(for: detail.picked)
                        grid(detail.picked)
                        if !detail.leftOut.isEmpty {
                            Text("Left out around then")
                                .font(.cubbyTitle)
                                .accessibilityAddTraits(.isHeader)
                            grid(detail.leftOut)
                        }
                    } else {
                        ProgressView("Finding photos…")
                            .frame(maxWidth: .infinity)
                    }
                }
                .padding(CubbyTokens.Space.md)
                .frame(maxWidth: 660)
                .frame(maxWidth: .infinity)
            }
            .cubbyScreen()
            .navigationTitle("Meal photos")
            #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar(removing: .title)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(card.isNew ? "Create meal" : "Add \(chosen.count)") {
                        onConfirm(card.choosing(chosenPhotos))
                    }
                    .disabled(chosen.isEmpty || (card.isNew && chosenPhotos.first?.creationDate == nil))
                    .accessibilityIdentifier("photos.shelf.confirm")
                }
            }
        }
        .task {
            guard detail == nil else { return }
            let result = await loadDetail()
            guard !Task.isCancelled else { return }
            chosen = Set(result.picked.map(\.id))
            detail = result
        }
    }

    /// Keep the selected photos chronological and lead with a dated photo if there is one.
    private var chosenPhotos: [PhotoGridAssetItem] {
        guard let detail else { return [] }
        return (detail.picked + detail.leftOut)
            .filter { chosen.contains($0.id) }
            .map(\.item)
            .sorted {
                ($0.creationDate ?? .distantFuture, $0.id) < ($1.creationDate ?? .distantFuture, $1.id)
            }
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text(card.title)
                .font(.cubbyHeadline)
                .accessibilityAddTraits(.isHeader)
            Text(
                [card.slotLabel, card.dateLabel(as: .weekdayMonthDay)].compactMap(\.self).joined(
                    separator: ", ")
            )
            .font(.cubbyBody)
            .foregroundStyle(CubbyTokens.foregroundSecondary)
        }
    }

    private func facts(for picked: [PhotoMealDetail.Entry]) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            fact("Time", photoTimeRange(picked))
            Separator(inset: CubbyTokens.Space.sm)
            fact("Place", photoLocation(picked))
        }
        .background(CubbyTokens.surface, in: .rect(cornerRadius: CubbyTokens.Radius.sheet))
        .overlay {
            RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet)
                .strokeBorder(CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth)
        }
    }

    private func fact(_ label: String, _ value: String) -> some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: CubbyTokens.Space.sm) {
                Text(label).fixedSize()
                Spacer(minLength: CubbyTokens.Space.xs)
                Text(value)
                    .foregroundStyle(CubbyTokens.foregroundSecondary)
                    .fixedSize()
            }
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text(label)
                Text(value)
                    .foregroundStyle(CubbyTokens.foregroundSecondary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .font(.cubbyBody)
        .padding(.horizontal, CubbyTokens.Space.sm)
        .padding(.vertical, CubbyTokens.Space.xs)
        .accessibilityElement(children: .combine)
    }

    private func photoTimeRange(_ picked: [PhotoMealDetail.Entry]) -> String {
        let dates = picked.compactMap(\.item.creationDate)
        guard let first = dates.first else { return "Time unavailable" }
        let start = card.clockLabel(first)
        guard let last = dates.last else { return start }
        let end = card.clockLabel(last)
        return end == start ? start : "\(start) to \(end)"
    }

    private func photoLocation(_ picked: [PhotoMealDetail.Entry]) -> String {
        let distances = picked.compactMap { entry -> Int? in
            guard case .picked(let meters) = entry.reason else { return nil }
            return meters
        }
        // The reported distances are from the middle of the suggested photos.
        if distances.contains(where: { $0 > 100 }) { return "Taken in different places" }
        if distances.isEmpty { return "Location unavailable" }
        if picked.count == 1 { return "One photo with a location" }
        if distances.count < picked.count { return "Some photos have no location" }
        return "Taken in one place"
    }

    private func grid(_ entries: [PhotoMealDetail.Entry]) -> some View {
        let columns = Array(
            repeating: GridItem(.flexible(), spacing: CubbyTokens.Space.sm, alignment: .top),
            count: dynamicTypeSize.isAccessibilitySize ? 1 : 2)
        return LazyVGrid(columns: columns, spacing: CubbyTokens.Space.md) {
            ForEach(entries) { entry in
                PhotoMealCardTile(
                    entry: entry,
                    time: entry.item.creationDate.map { card.clockLabel($0) } ?? "Time unavailable",
                    library: library, isChecked: chosen.contains(entry.id),
                    onToggle: {
                        if !chosen.insert(entry.id).inserted { chosen.remove(entry.id) }
                    },
                    onViewPhoto: { onViewPhoto(entry.id) },
                    onInspect: { onInspect(entry.id) })
            }
        }
    }
}

private struct PhotoMealCardTile: View {
    let entry: PhotoMealDetail.Entry
    let time: String
    let library: PhotoLibraryStore?
    let isChecked: Bool
    let onToggle: () -> Void
    let onViewPhoto: () -> Void
    let onInspect: () -> Void
    @Environment(\.locale) private var locale
    @State private var isVisible = false

    var body: some View {
        Button(action: onToggle) {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                PhotoMealThumbnail(item: entry.item, library: library, isVisible: isVisible)
                    .id(entry.item)
                    .aspectRatio(1, contentMode: .fit)
                    .opacity(isChecked ? 1 : 0.45)
                    .clipShape(.rect(cornerRadius: CubbyTokens.Radius.well))
                    .overlay(alignment: .topTrailing) {
                        checkmark.padding(CubbyTokens.Space.sm)
                    }
                Text(time)
                    .font(.cubbyLabel.monospacedDigit())
                Text(reason)
                    .font(.cubbyLabel)
                    .foregroundStyle(CubbyTokens.foregroundSecondary)
                if let evidence {
                    Text(evidence)
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.foregroundSecondary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityValue(isChecked ? "Selected" : "Unselected")
        .accessibilityHint(
            isChecked ? "Removes this photo from the selection" : "Adds this photo to the selection"
        )
        .contextMenu {
            Button("View photo", systemImage: CubbyIcon.image.systemName, action: onViewPhoto)
            Button("Inspect match", systemImage: CubbyIcon.evidence.systemName, action: onInspect)
        }
        .onScrollVisibilityChange(threshold: 0.01) { isVisible = $0 }
    }

    private var checkmark: some View {
        Circle()
            .fill(isChecked ? CubbyTokens.cta : CubbyTokens.surface)
            .overlay { Circle().strokeBorder(CubbyTokens.hairlineStrong) }
            .overlay {
                if isChecked {
                    Image(.check)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(CubbyTokens.onAccent)
                }
            }
            .frame(width: 26, height: 26)
            .accessibilityHidden(true)
    }

    private var reason: String {
        switch entry.reason {
        case .picked: "Fits this meal"
        case .elsewhere(let meters): "Taken \(distance(meters)) away"
        case .apart(let minutes): timeDifference(minutes)
        case .otherMeal(let title): "Fits \(title) better"
        case .doubtful: "Might be food"
        case .notFood: "Doesn’t look like food"
        case .screenshot: "Screenshot"
        case .inCubby: "Already in Cubby"
        case .unchecked: "Waiting to be checked"
        }
    }

    private func distance(_ meters: Int) -> String {
        Measurement(value: Double(meters), unit: UnitLength.meters).formatted(
            .measurement(
                width: .abbreviated, usage: .road,
                numberFormatStyle: .number.precision(.fractionLength(0...1))
            )
            .locale(locale))
    }

    private func timeDifference(_ minutes: Int) -> String {
        if minutes == 0 { return "Taken around the same time" }
        let amount = Duration.seconds(Double(minutes.magnitude) * 60).formatted(
            .units(allowed: [.hours, .minutes], width: .wide, maximumUnitCount: 1).locale(locale))
        return minutes < 0 ? "\(amount) earlier" : "\(amount) later"
    }

    private var evidence: String? {
        switch entry.reason {
        case .picked:
            guard let food = entry.food, !PhotoFoodGuess.canStartMeal(food) else { return nil }
        case .doubtful, .notFood:
            break
        default:
            return nil
        }
        let labels = entry.labels.prefix(2).map { $0.identifier.replacingOccurrences(of: "_", with: " ") }
            .joined(separator: ", ")
        if let food = entry.food {
            let score = food.formatted(.percent.precision(.fractionLength(0)).locale(locale))
            return labels.isEmpty ? "Food \(score)" : "Food \(score), also \(labels)"
        }
        return labels.isEmpty ? nil : "Looks like \(labels)"
    }
}

#Preview("Meal card match reasons") {
    let date = Date(timeIntervalSince1970: 1_797_012_540)
    let reasons: [PhotoMealDetail.Reason] = [
        .picked(meters: 7), .picked(meters: 19), .picked(meters: 12),
        .elsewhere(meters: 4_400), .apart(minutes: -180), .apart(minutes: 72),
        .otherMeal(title: "Afternoon snack"), .doubtful, .notFood, .screenshot, .inCubby, .unchecked,
    ]
    let gaps: [TimeInterval] = [0, 25, 50, -15, -180, 122, -40, 10, 55, 60, 70, 80]
    let entries = zip(reasons, gaps).enumerated().map { index, sample in
        let (reason, minutes) = sample
        return PhotoMealDetail.Entry(
            item: PhotoGridAssetItem(
                id: "example-\(index)", modificationStamp: 0,
                creationDate: date.addingTimeInterval(minutes * 60)),
            reason: reason, food: index == 0 ? 0.31 : (index == 7 ? 0.17 : nil),
            labels: index == 0 || index == 7
                ? [
                    .init(identifier: "bar", confidence: 0.63),
                    .init(identifier: "glass", confidence: 0.52),
                ] : [])
    }
    let detail = PhotoMealDetail(
        picked: Array(entries.prefix(3)),
        leftOut: entries.dropFirst(3).sorted {
            ($0.item.creationDate ?? .distantPast) < ($1.item.creationDate ?? .distantPast)
        })
    let zone = TimeZone(identifier: "Europe/Paris") ?? HouseholdDay.timeZone
    var calendar = HouseholdDay.calendar
    calendar.timeZone = zone
    let meal = PhotoMealShelf.Meal(
        id: "example-meal", title: "Dinner with friends",
        day: PlainDate(date, in: zone).rawValue, slot: "dinner", hasPhotos: false)
    let photos = detail.picked.map { PhotoMealShelf.Photo(item: $0.item, foodConfidence: 1) }
    let card = PhotoMealShelf.cards(photos: photos, meals: [meal], calendar: calendar).first.map {
        var card = $0
        card.timeZone = zone
        return card
    }
    return Group {
        if let card {
            PhotoMealCardSheet(
                card: card, library: nil, loadDetail: { detail },
                onViewPhoto: { _ in }, onInspect: { _ in }, onConfirm: { _ in })
        }
    }
}
